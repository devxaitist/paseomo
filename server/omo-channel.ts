import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type * as fsPromises from 'node:fs/promises'
import type { Socket } from 'node:net'
import type { JsonValue } from '@getpaseo/protocol/agent-types'
import { match } from 'ts-pattern'
import type { ParseError, Result } from '../shared/result'
import type { JsonObject } from './json'
import { readOmoHostKey } from './omo-host-key'
import { type OmoEvent, parseOmoLine } from './omo-line'
import { parseOmoProtocolInfo } from './omo-protocol-info'
import type { OmoSessionRef } from './omo-session-ref'
import type { OmoUiReply } from './omo-ui'

export type OmoRequestError = { kind: 'closed' } | { kind: 'failed'; reason: string }
export type OmoReadError =
  | { kind: 'request_failed'; command: string; error: OmoRequestError }
  | { kind: 'response_unreadable'; command: string; reason: string }
export type ConnectSocket = (path: string) => Socket
export type ConnectError =
  | { kind: 'unreachable'; socketPath: string }
  | { kind: 'host_identity_unproven' }
  | { kind: 'unsafe_key_record'; reason: string }
  | OmoReadError
export type OmoChannelClose =
  | { kind: 'exited'; code: number | null; stderrTail?: string }
  | { kind: 'killed'; signal: NodeJS.Signals }
  | { kind: 'disconnected' }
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
    SENPI_PROMPT_SURFACE: 'app',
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
    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (signal !== null) return resolve({ kind: 'killed', signal })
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

export function describeOmoClose(close: OmoChannelClose): string {
  return match(close)
    .with({ kind: 'killed' }, ({ signal }) => `OmO was stopped by ${signal}`)
    .with({ kind: 'exited', code: 0 }, () => 'OmO exited')
    .with(
      { kind: 'exited' },
      ({ code, stderrTail }) => `OmO exited with code ${String(code)}${stderrTail ? `: ${stderrTail}` : ''}`,
    )
    .with({ kind: 'disconnected' }, () => 'OmO disconnected')
    .exhaustive()
}

export function describeOmoError(error: LaunchError | OmoReadError | OmoRequestError): string {
  return match(error)
    .with({ kind: 'not_found' }, ({ command }) => `OmO was not found: ${command}`)
    .with({ kind: 'not_executable' }, ({ command }) => `OmO is not executable: ${command}`)
    .with({ kind: 'spawn_failed' }, ({ command, message }) => `Could not start OmO (${command}): ${message}`)
    .with({ kind: 'request_failed' }, ({ command, error }) => `${command}: ${describeOmoError(error)}`)
    .with({ kind: 'response_unreadable' }, ({ command, reason }) => `Could not read the ${command} answer: ${reason}`)
    .with({ kind: 'closed' }, () => 'OmO closed')
    .with({ kind: 'failed' }, ({ reason }) => reason)
    .exhaustive()
}

export async function readOmoAnswer<T>(
  channel: OmoChannel,
  command: OmoCommand,
  parse: (data: JsonValue) => Result<T, ParseError>,
  deadlineMs: number | undefined,
): Promise<Result<T, OmoReadError>> {
  const answer = await channel.request(command, deadlineMs)
  if (!answer.ok) return { ok: false, error: { kind: 'request_failed', command: command.type, error: answer.error } }
  const parsed = parse(answer.value)
  if (!parsed.ok) {
    return { ok: false, error: { kind: 'response_unreadable', command: command.type, reason: parsed.error.reason } }
  }
  return parsed
}

export async function connectOmoHost(
  connect: ConnectSocket,
  fs: Pick<typeof fsPromises, 'lstat' | 'open'>,
  socketPath: string,
  agentDir: string,
): Promise<Result<OmoChannel, ConnectError>> {
  const socket = connect(socketPath)
  const connected = await new Promise<boolean>((resolve) => {
    socket.once('connect', () => resolve(true))
    socket.on('error', () => {
      resolve(false)
      socket.destroy()
    })
  })
  if (!connected) return { ok: false, error: { kind: 'unreachable', socketPath } }
  const closed = new Promise<OmoChannelClose>((resolve) =>
    socket.once('close', () => resolve({ kind: 'disconnected' })),
  )
  const channel = openChannel({
    output: socket,
    write: (text) => {
      if (!socket.writable) return false
      socket.write(text)
      return true
    },
    closed,
    shutdown: async () => {
      socket.end()
      const destroy = setTimeout(() => socket.destroy(), closeGraceMs)
      await closed
      clearTimeout(destroy)
    },
  })
  const fail = async (error: ConnectError): Promise<Result<OmoChannel, ConnectError>> => {
    await channel.close()
    return { ok: false, error }
  }

  const clientNonce = randomBytes(32).toString('hex')
  const info = await readOmoAnswer(
    channel,
    { type: 'get_protocol_info', auth: { client_nonce: clientNonce } },
    parseOmoProtocolInfo,
    hostDeadlineMs,
  )
  if (!info.ok) return fail(info.error)
  const auth = info.value.auth
  if (!auth) return { ok: true, value: channel }
  const key = await readOmoHostKey(fs, agentDir, auth.launchId)
  if (!key.ok) {
    return match(key.error)
      .with({ kind: 'missing' }, async (): Promise<Result<OmoChannel, ConnectError>> => {
        console.warn(`paseomo: OmO host ${socketPath} has no key record under ${agentDir}, connecting without a proof`)
        return { ok: true, value: channel }
      })
      .with({ kind: 'unsafe' }, ({ reason }) => fail({ kind: 'unsafe_key_record', reason }))
      .exhaustive()
  }
  const hostKey = key.value
  const proof = (label: string, first: string, second: string) =>
    createHmac('sha256', hostKey).update([label, auth.launchId, first, second].join('\n'), 'utf8').digest()
  if (
    !timingSafeEqual(proof('senpi-rpc-server', clientNonce, auth.serverNonce), Buffer.from(auth.serverProof, 'hex'))
  ) {
    return fail({ kind: 'host_identity_unproven' })
  }
  const authenticated = await readOmoAnswer(
    channel,
    { type: 'authenticate', client_proof: proof('senpi-rpc-client', auth.serverNonce, clientNonce).toString('hex') },
    (): Result<undefined, ParseError> => ({ ok: true, value: undefined }),
    hostDeadlineMs,
  )
  if (!authenticated.ok) return fail(authenticated.error)
  return { ok: true, value: channel }
}

const stderrTailLength = 2000
const closeGraceMs = 10_000
const hostDeadlineMs = 10_000

function openChannel(io: {
  output: NodeJS.ReadableStream
  write: (text: string) => boolean
  closed: Promise<OmoChannelClose>
  shutdown: () => Promise<void>
}): OmoChannel {
  let open = true
  let nextRequestSeq = 1
  let buffered = ''
  const pending = new Map<string, { length: number; settle: (result: Result<JsonValue, OmoRequestError>) => void }>()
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
        const request = pending.get(response.id)
        if (!request) return queue.push({ kind: 'ignored', type: 'response' })
        request.settle(
          response.success
            ? { ok: true, value: response.data }
            : { ok: false, error: { kind: 'failed', reason: response.error } },
        )
      })
      .with({ kind: 'unread_request' }, ({ error }) => {
        const [longest] = [...pending.values()].sort((a, b) => b.length - a.length)
        if (!longest) return queue.push({ kind: 'ignored', type: 'response' })
        longest.settle({ ok: false, error: { kind: 'failed', reason: `OmO could not read the request: ${error}` } })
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
    for (const { settle } of pending.values()) settle({ ok: false, error: { kind: 'closed' } })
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
        const line = JSON.stringify({ ...command, id })
        pending.set(id, { length: line.length, settle })
        if (!send(line).ok) settle({ ok: false, error: { kind: 'closed' } })
      })
    },
    close: () => io.shutdown(),
  }
}
