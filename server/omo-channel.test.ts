import { afterAll, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import * as fsPromises from 'node:fs/promises'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JsonObject } from './json'
import {
  connectOmoHost,
  describeOmoClose,
  describeOmoError,
  launchOmo,
  mcpServersEnvName,
  type OmoChannel,
  type OmoChannelInput,
  type OmoLaunch,
  readOmoAnswer,
  replyToOmoUi,
  type SpawnProcess,
} from './omo-channel'

describe('launchOmo', () => {
  test('starts OmO in RPC mode with our extension, the session to resume and the Paseo tools', async () => {
    const calls: Parameters<SpawnProcess>[] = []
    const mcpServers = { paseo: { type: 'http' as const, url: 'http://127.0.0.1:6767/mcp' } }
    const resumed = await launched(fakeOmo(calls), { sessionPath: '/sessions/work.jsonl' }, mcpServers)
    const fresh = await launched(fakeOmo(calls), undefined, {})
    await Promise.all([resumed.close(), fresh.close()])
    expect(calls.map(([command, args]) => [command, args])).toEqual([
      [
        'omo',
        [
          '--profile',
          'work',
          '--mode',
          'rpc',
          '--extension',
          '/plugin/omo-extension.js',
          '--session',
          '/sessions/work.jsonl',
        ],
      ],
      ['omo', ['--profile', 'work', '--mode', 'rpc', '--extension', '/plugin/omo-extension.js']],
    ])
    const [, , options] = calls[0] ?? []
    expect(options?.cwd).toBe(launch.cwd)
    expect(JSON.parse(options?.env[mcpServersEnvName] ?? '')).toEqual(mcpServers)
    expect(options?.env.OMO_RPC_CLIENT_CAPABILITIES).toBe('question,extension_events')
    expect(options?.env.SENPI_PROMPT_SURFACE).toBe('app')
    expect(options?.env.LANG).toBe('ko_KR.UTF-8')
  })

  test('reads lines split inside a character, keeps U+2028 inside a line and reports a line it cannot read', async () => {
    const channel = await launched(fakeOmo(), undefined, {})
    const inputs = await take(channel, 2)
    await channel.close()
    expect(inputs).toEqual([
      { kind: 'event', event: { type: 'tools_unavailable', reason: '도구\u2028없음' } },
      { kind: 'unreadable', reason: expect.any(String) },
    ])
  })

  test('matches each answer to its request by id, also when OmO answers out of order', async () => {
    const channel = await launched(fakeOmo(), undefined, {})
    const [slow, fast, refused] = await Promise.all([
      channel.request({ type: 'get_state', delayMs: 80 }, 5000),
      channel.request({ type: 'get_commands' }, 5000),
      channel.request({ type: 'refuse' }, 5000),
    ])
    await channel.close()
    expect(slow).toEqual({ ok: true, value: { type: 'get_state' } })
    expect(fast).toEqual({ ok: true, value: { type: 'get_commands' } })
    expect(refused).toEqual({ ok: false, error: { kind: 'failed', reason: 'refused' } })
  })

  test('fails the longest waiting request when OmO found one too long to read', async () => {
    const channel = await launched(fakeOmo(), undefined, {})
    const [short, long] = await Promise.all([
      channel.request({ type: 'get_state', delayMs: 80 }, 5000),
      channel.request({ type: 'prompt', message: 'x'.repeat(2000) }, 5000),
    ])
    await channel.close()
    expect(short).toEqual({ ok: true, value: { type: 'get_state' } })
    expect(long).toEqual({
      ok: false,
      error: { kind: 'failed', reason: 'OmO could not read the request: RPC input line exceeds 1000 characters.' },
    })
  })

  test('gives up on a request at its deadline and waits for one without a deadline', async () => {
    const channel = await launched(fakeOmo(), undefined, {})
    const [hung, prompt] = await Promise.all([
      channel.request({ type: 'hang' }, 50),
      channel.request({ type: 'prompt', delayMs: 120 }, undefined),
    ])
    await channel.close()
    expect(hung).toEqual({ ok: false, error: { kind: 'failed', reason: 'timeout' } })
    expect(prompt).toEqual({ ok: true, value: { type: 'prompt' } })
  })

  test('ends waiting requests and the inputs when OmO exits, and refuses to send afterwards', async () => {
    const channel = await launched(fakeOmo(), undefined, {})
    const waiting = channel.request({ type: 'hang' }, undefined)
    channel.send(JSON.stringify({ type: 'exit' }))
    const inputs = await drain(channel)
    expect(await waiting).toEqual({ ok: false, error: { kind: 'closed' } })
    expect(inputs.at(-1)).toEqual({ kind: 'closed', close: { kind: 'exited', code: 3, stderrTail: 'boom' } })
    expect(channel.send('{}')).toEqual({ ok: false, error: { kind: 'closed' } })
    expect(await channel.request({ type: 'get_state' }, 5000)).toEqual({ ok: false, error: { kind: 'closed' } })
  })

  test('stops OmO by ending its input', async () => {
    const channel = await launched(fakeOmo(), undefined, {})
    await channel.close()
    expect((await drain(channel)).at(-1)).toEqual({ kind: 'closed', close: { kind: 'exited', code: 0 } })
  })

  test('reports a command that is missing or not executable', async () => {
    const notExecutable = join(scratch, 'omo')
    writeFileSync(notExecutable, '#!/bin/sh\n', { mode: 0o644 })
    const missing = await launchOmo(spawn, { ...launch, command: join(scratch, 'missing') }, undefined, {})
    const refused = await launchOmo(spawn, { ...launch, command: notExecutable }, undefined, {})
    expect(missing).toEqual({ ok: false, error: { kind: 'not_found', command: join(scratch, 'missing') } })
    expect(refused).toEqual({ ok: false, error: { kind: 'not_executable', command: notExecutable } })
  })
})

describe('describeOmoClose', () => {
  test('names the signal that stopped OmO without stderr, and adds stderr only to a failing exit code', () => {
    expect([
      describeOmoClose({ kind: 'killed', signal: 'SIGKILL' }),
      describeOmoClose({ kind: 'exited', code: 0, stderrTail: 'model profile has no available model' }),
      describeOmoClose({ kind: 'exited', code: 3, stderrTail: 'boom' }),
    ]).toEqual(['OmO was stopped by SIGKILL', 'OmO exited', 'OmO exited with code 3: boom'])
  })
})

describe('describeOmoError', () => {
  test('names the command whose answer failed with the reason inside it, and the command OmO could not start from', () => {
    expect([
      describeOmoError({ kind: 'request_failed', command: 'get_state', error: { kind: 'failed', reason: 'timeout' } }),
      describeOmoError({ kind: 'not_found', command: '/usr/local/bin/omo' }),
    ]).toEqual(['get_state: timeout', 'OmO was not found: /usr/local/bin/omo'])
  })
})

describe('replyToOmoUi', () => {
  test('writes each kind of answer as the extension_ui_response OmO reads', () => {
    const sent: string[] = []
    const channel: OmoChannel = {
      inputs: new ReadableStream<OmoChannelInput>(),
      send: (line) => {
        sent.push(line)
        return { ok: true, value: undefined }
      },
      request: async () => ({ ok: false, error: { kind: 'closed' } }),
      close: async () => {},
    }
    replyToOmoUi(channel, {
      requestId: 'q1',
      response: { kind: 'answers', answers: { scope: { selected: ['Small'], text: 'only the parser' } } },
    })
    replyToOmoUi(channel, { requestId: 'd1', response: { kind: 'value', value: 'Allow once' } })
    replyToOmoUi(channel, { requestId: 'd2', response: { kind: 'confirmed', confirmed: false } })
    replyToOmoUi(channel, { requestId: 'd3', response: { kind: 'cancelled' } })
    expect(sent.map((line) => JSON.parse(line))).toEqual([
      {
        type: 'extension_ui_response',
        id: 'q1',
        answers: { scope: { selected: ['Small'], text: 'only the parser' } },
      },
      { type: 'extension_ui_response', id: 'd1', value: 'Allow once' },
      { type: 'extension_ui_response', id: 'd2', confirmed: false },
      { type: 'extension_ui_response', id: 'd3', cancelled: true },
    ])
  })
})

describe('readOmoAnswer', () => {
  test('tells a refused request apart from an answer it cannot read', async () => {
    const channel = await launched(fakeOmo(), undefined, {})
    const readType = (data: unknown) =>
      typeof data === 'object' && data !== null && 'type' in data && data.type === 'get_state'
        ? { ok: true as const, value: 'state' }
        : { ok: false as const, error: { reason: 'not a state' } }
    const [read, refused, unreadable] = await Promise.all([
      readOmoAnswer(channel, { type: 'get_state' }, readType, 5000),
      readOmoAnswer(channel, { type: 'refuse' }, readType, 5000),
      readOmoAnswer(channel, { type: 'get_commands' }, readType, 5000),
    ])
    await channel.close()
    expect([read, refused, unreadable]).toEqual([
      { ok: true, value: 'state' },
      { ok: false, error: { kind: 'request_failed', command: 'refuse', error: { kind: 'failed', reason: 'refused' } } },
      { ok: false, error: { kind: 'response_unreadable', command: 'get_commands', reason: 'not a state' } },
    ])
  })
})

describe('connectOmoHost', () => {
  test('proves the host key before the first command and then talks over the channel', async () => {
    const agentDir = agentFolder({ record: true })
    const host = await fakeHost({ agentDir, proof: 'correct' })
    const connected = await connectOmoHost(connectAfterListeners, fsPromises, host.socketPath, agentDir)
    if (!connected.ok) throw new Error(connected.error.kind)
    const listed = await connected.value.request({ type: 'list_sessions', include_workers: true }, 5000)
    await connected.value.close()
    host.close()
    expect(listed).toEqual({ ok: true, value: { sessions: [] } })
    expect(host.received()).toEqual(['get_protocol_info', 'authenticate', 'list_sessions'])
    expect(host.authenticated()).toBe(true)
  })

  test('refuses a host that cannot prove the key or whose key record is unsafe, without sending a proof', async () => {
    const agentDir = agentFolder({ record: true })
    const impostor = await fakeHost({ agentDir, proof: 'wrong' })
    const unproven = await connectOmoHost(connectAfterListeners, fsPromises, impostor.socketPath, agentDir)
    const exposed = agentFolder({ record: true })
    chmodSync(join(exposed, 'rpc', 'keys', launchId), 0o644)
    const host = await fakeHost({ agentDir: exposed, proof: 'correct' })
    const unsafe = await connectOmoHost(connectAfterListeners, fsPromises, host.socketPath, exposed)
    impostor.close()
    host.close()
    expect(unproven).toEqual({ ok: false, error: { kind: 'host_identity_unproven' } })
    expect(unsafe).toEqual({ ok: false, error: { kind: 'unsafe_key_record', reason: expect.any(String) } })
    expect([impostor.received(), host.received()]).toEqual([['get_protocol_info'], ['get_protocol_info']])
  })

  test('connects without a proof to a host that sends no challenge or whose key record is missing', async () => {
    const agentDir = agentFolder({ record: false })
    const legacy = await fakeHost({ agentDir, proof: 'none' })
    const unrecorded = await fakeHost({ agentDir, proof: 'correct' })
    const results = await Promise.all(
      [legacy, unrecorded].map((host) => connectOmoHost(connectAfterListeners, fsPromises, host.socketPath, agentDir)),
    )
    for (const result of results) if (result.ok) await result.value.close()
    legacy.close()
    unrecorded.close()
    expect(results.map((result) => result.ok)).toEqual([true, true])
    expect([legacy.received(), unrecorded.received()]).toEqual([['get_protocol_info'], ['get_protocol_info']])
  })

  test('reports a socket nobody listens on as unreachable', async () => {
    const socketPath = join(scratch, 'nobody.sock')
    expect(await connectOmoHost(connectAfterListeners, fsPromises, socketPath, scratch)).toEqual({
      ok: false,
      error: { kind: 'unreachable', socketPath },
    })
  })
})

const scratch = mkdtempSync(join(tmpdir(), 'paseomo-channel-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const launchId = '0a000000-0000-4000-8000-000000000001'
const hostKey = Buffer.from('ef'.repeat(32), 'hex')

function agentFolder({ record }: { record: boolean }): string {
  const agentDir = mkdtempSync(join(scratch, 'agent-'))
  mkdirSync(join(agentDir, 'rpc', 'keys'), { recursive: true })
  chmodSync(agentDir, 0o700)
  chmodSync(join(agentDir, 'rpc'), 0o755)
  chmodSync(join(agentDir, 'rpc', 'keys'), 0o700)
  if (record) {
    writeFileSync(
      join(agentDir, 'rpc', 'keys', launchId),
      JSON.stringify({ version: 1, launch_id: launchId, key: hostKey.toString('hex') }),
      { mode: 0o600 },
    )
  }
  return agentDir
}

async function fakeHost({ agentDir, proof }: { agentDir: string; proof: 'correct' | 'wrong' | 'none' }) {
  const socketPath = join(scratch, `${randomUUID().slice(0, 8)}.sock`)
  const received: string[] = []
  let authenticated = false
  const serverNonce = 'ab'.repeat(32)
  const hmac = (parts: string[]) => createHmac('sha256', hostKey).update(parts.join('\n'), 'utf8').digest('hex')
  const server = createServer((socket) => {
    let buffered = ''
    let clientNonce = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      const lines = (buffered + chunk).split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines) {
        const command: JsonObject = JSON.parse(line)
        received.push(String(command.type))
        const respond = (data: JsonObject, success = true) =>
          socket.write(
            `${JSON.stringify({ type: 'response', id: command.id, command: command.type, success, data, error: 'auth_failed' })}\n`,
          )
        if (command.type === 'get_protocol_info') {
          const auth = command.auth
          clientNonce =
            typeof auth === 'object' && auth !== null && !Array.isArray(auth) ? String(auth.client_nonce) : ''
          const serverProof =
            proof === 'wrong' ? 'cd'.repeat(32) : hmac(['senpi-rpc-server', launchId, clientNonce, serverNonce])
          respond(
            proof === 'none'
              ? { agentDir }
              : { agentDir, auth: { launch_id: launchId, server_nonce: serverNonce, server_proof: serverProof } },
          )
        } else if (command.type === 'authenticate') {
          authenticated = command.client_proof === hmac(['senpi-rpc-client', launchId, serverNonce, clientNonce])
          respond({}, authenticated)
        } else {
          respond({ sessions: [] })
        }
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  return {
    socketPath,
    received: () => received,
    authenticated: () => authenticated,
    close: () => server.close(),
  }
}

const launch: OmoLaunch = {
  command: 'omo',
  args: ['--profile', 'work'],
  env: { LANG: 'ko_KR.UTF-8' },
  cwd: tmpdir(),
  extensionPath: '/plugin/omo-extension.js',
}

const fakeOmoScript = `
const write = (record) => process.stdout.write(JSON.stringify(record) + '\\n')
const notice = Buffer.from(JSON.stringify({
  type: 'extension_event',
  name: 'paseomo.tools_unavailable',
  data: { reason: '도구\\u2028없음' },
}) + '\\r\\n')
const middleOfCharacter = notice.indexOf(Buffer.from('도')) + 1
process.stdout.write(notice.subarray(0, middleOfCharacter))
process.stdin.on('end', () => process.exit(0))
setTimeout(() => {
  process.stdout.write(notice.subarray(middleOfCharacter))
  process.stdout.write('not json\\n')
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', answer)
}, 30)
let buffered = ''
function answer(chunk) {
  const lines = (buffered + chunk).split('\\n')
  buffered = lines.pop()
  for (const line of lines) {
    if (line.length > 1000) {
      write({ type: 'response', command: 'parse', success: false, error: 'RPC input line exceeds 1000 characters.' })
      continue
    }
    const command = JSON.parse(line)
    if (command.type === 'hang') continue
    if (command.type === 'exit') {
      process.stderr.write('boom\\n')
      process.exit(3)
    }
    setTimeout(() => write({
      type: 'response',
      id: command.id,
      command: command.type,
      success: command.type !== 'refuse',
      data: { type: command.type },
      error: 'refused',
    }), command.delayMs ?? 0)
  }
}
`

function fakeOmo(calls: Parameters<SpawnProcess>[] = []): SpawnProcess {
  return (command, args, options) => {
    calls.push([command, args, options])
    return spawn(process.execPath, ['-e', fakeOmoScript], { cwd: options.cwd, env: options.env, stdio: 'pipe' })
  }
}

async function launched(
  spawnProcess: SpawnProcess,
  session: { sessionPath: string } | undefined,
  mcpServers: Parameters<typeof launchOmo>[3],
): Promise<OmoChannel> {
  const result = await launchOmo(spawnProcess, launch, session, mcpServers)
  if (!result.ok) throw new Error(result.error.kind)
  return result.value
}

async function take(channel: OmoChannel, count: number): Promise<OmoChannelInput[]> {
  const iterator = channel.inputs[Symbol.asyncIterator]()
  const inputs: OmoChannelInput[] = []
  while (inputs.length < count) {
    const next = await iterator.next()
    if (next.done) break
    inputs.push(next.value)
  }
  return inputs
}

async function drain(channel: OmoChannel): Promise<OmoChannelInput[]> {
  const inputs: OmoChannelInput[] = []
  for await (const input of channel.inputs) inputs.push(input)
  return inputs
}

function connectAfterListeners(path: string): Socket {
  const socket = new Socket()
  setImmediate(() => socket.connect(path))
  return socket
}
