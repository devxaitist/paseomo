import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { JsonValue } from '@getpaseo/protocol/agent-types'
import { match } from 'ts-pattern'
import type { Result } from '../shared/result'
import type { JsonObject } from './json'
import { type OmoEvent, parseOmoLine } from './omo-line'
import type { OmoSessionRef } from './omo-session-ref'
import type { OmoUiReply } from './omo-ui'

export type OmoRequestError = { kind: 'closed' } | { kind: 'failed'; reason: string }
export type OmoChannelClose = { kind: 'exited'; code: number | null; stderrTail?: string } | { kind: 'disconnected' }
export type OmoChannelInput =
  | { kind: 'event'; sessionId?: string; event: OmoEvent }
  | { kind: 'ignored'; type: string }
  | { kind: 'unreadable'; reason: string }
  | { kind: 'closed'; close: OmoChannelClose }
export type OmoCommand = JsonObject & { type: string }
export type OmoChannel = {
  inputs: AsyncIterable<OmoChannelInput>
  send(line: string): Result<void, { kind: 'closed' }>
  request(command: OmoCommand, deadlineMs: number | undefined): Promise<Result<JsonValue, OmoRequestError>>
  close(): Promise<void>
}
export type OmoMcpServer =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }
  | { type: 'http'; url: string; headers?: Record<string, string> }
export type OmoLaunch = {
  command: string
  args: readonly string[]
  env: Readonly<Record<string, string>>
  cwd: string
  extensionPath: string
}
export type SpawnProcess = (
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; stdio: 'pipe' },
) => ChildProcessWithoutNullStreams
export type LaunchError =
  | { kind: 'not_found'; command: string }
  | { kind: 'not_executable'; command: string }
  | { kind: 'spawn_failed'; command: string; message: string }

export const mcpServersEnvName = 'PASEOMO_MCP_SERVERS'

export function launchOmo(
  spawn: SpawnProcess,
  launch: OmoLaunch,
  session: OmoSessionRef | undefined,
  mcpServers: Readonly<Record<string, OmoMcpServer>>,
): Promise<Result<OmoChannel, LaunchError>> {
  const args = [
    ...launch.args,
    '--mode',
    'rpc',
    '--extension',
    launch.extensionPath,
    ...(session ? ['--session', session.sessionPath] : []),
  ]
  const env = {
    ...launch.env,
    [mcpServersEnvName]: JSON.stringify(mcpServers),
    OMO_RPC_CLIENT_CAPABILITIES: 'question,extension_events',
  }
  const child = spawn(launch.command, args, { cwd: launch.cwd, env, stdio: 'pipe' })
  let stdinWritable = true
  let stderr = ''
  child.stdin.on('error', () => {
    stdinWritable = false
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-stderrTailLength)
  })
  const closed = new Promise<OmoChannelClose>((resolve) => {
    child.once('close', (code: number | null) => {
      const stderrTail = stderr.trim()
      resolve({ kind: 'exited', code, ...(stderrTail ? { stderrTail } : {}) })
    })
  })

  return new Promise((resolve) => {
    child.once('spawn', () => {
      resolve({
        ok: true,
        value: openChannel({
          output: child.stdout,
          write: (text) => {
            if (!stdinWritable) return false
            child.stdin.write(text)
            return true
          },
          closed,
          shutdown: async () => {
            child.stdin.end()
            const kill = setTimeout(() => child.kill('SIGKILL'), closeGraceMs)
            await closed
            clearTimeout(kill)
          },
        }),
      })
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      const command = launch.command
      resolve({
        ok: false,
        error: match(error.code)
          .with('ENOENT', (): LaunchError => ({ kind: 'not_found', command }))
          .with('EACCES', (): LaunchError => ({ kind: 'not_executable', command }))
          .otherwise((): LaunchError => ({ kind: 'spawn_failed', command, message: error.message })),
      })
    })
  })
}

export function replyToOmoUi(channel: OmoChannel, reply: OmoUiReply): Result<void, { kind: 'closed' }> {
  const answer = match(reply.response)
    .with({ kind: 'answers' }, ({ answers }): JsonObject => ({ answers }))
    .with({ kind: 'value' }, ({ value }): JsonObject => ({ value }))
    .with({ kind: 'confirmed' }, ({ confirmed }): JsonObject => ({ confirmed }))
    .with({ kind: 'cancelled' }, (): JsonObject => ({ cancelled: true }))
    .exhaustive()
  return channel.send(JSON.stringify({ type: 'extension_ui_response', id: reply.requestId, ...answer }))
}

const stderrTailLength = 2000
const closeGraceMs = 10_000

function openChannel(io: {
  output: NodeJS.ReadableStream
  write: (text: string) => boolean
  closed: Promise<OmoChannelClose>
  shutdown: () => Promise<void>
}): OmoChannel {
  let open = true
  let nextRequestSeq = 1
  let buffered = ''
  const pending = new Map<string, (result: Result<JsonValue, OmoRequestError>) => void>()
  const queue: { push: (input: OmoChannelInput) => void; end: () => void } = { push: () => {}, end: () => {} }
  const inputs = new ReadableStream<OmoChannelInput>({
    start(controller) {
      queue.push = (input) => controller.enqueue(input)
      queue.end = () => controller.close()
    },
  })
  const accept = (line: string) => {
    const parsed = parseOmoLine(line.endsWith('\r') ? line.slice(0, -1) : line)
    if (!parsed.ok) return queue.push({ kind: 'unreadable', reason: parsed.error.reason })
    match(parsed.value)
      .with({ kind: 'response' }, (response) => {
        const settle = pending.get(response.id)
        if (!settle) return queue.push({ kind: 'ignored', type: 'response' })
        settle(
          response.success
            ? { ok: true, value: response.data }
            : { ok: false, error: { kind: 'failed', reason: response.error } },
        )
      })
      .with({ kind: 'event' }, { kind: 'ignored' }, (input) => queue.push(input))
      .exhaustive()
  }
  io.output.setEncoding('utf8')
  io.output.on('data', (chunk: string) => {
    const lines = (buffered + chunk).split('\n')
    buffered = lines.pop() ?? ''
    lines.forEach(accept)
  })
  void io.closed.then((close) => {
    if (buffered !== '') accept(buffered)
    open = false
    for (const settle of pending.values()) settle({ ok: false, error: { kind: 'closed' } })
    queue.push({ kind: 'closed', close })
    queue.end()
  })
  const send = (line: string): Result<void, { kind: 'closed' }> =>
    open && io.write(`${line}\n`) ? { ok: true, value: undefined } : { ok: false, error: { kind: 'closed' } }

  return {
    inputs,
    send,
    request: (command, deadlineMs) => {
      const id = `paseomo-${nextRequestSeq}`
      nextRequestSeq += 1
      return new Promise((resolve) => {
        const timer =
          deadlineMs === undefined
            ? undefined
            : setTimeout(() => settle({ ok: false, error: { kind: 'failed', reason: 'timeout' } }), deadlineMs)
        const settle = (result: Result<JsonValue, OmoRequestError>) => {
          clearTimeout(timer)
          pending.delete(id)
          resolve(result)
        }
        pending.set(id, settle)
        if (!send(JSON.stringify({ ...command, id })).ok) settle({ ok: false, error: { kind: 'closed' } })
      })
    },
    close: () => io.shutdown(),
  }
}
