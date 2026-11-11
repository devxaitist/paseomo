import { afterAll, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  launchOmo,
  mcpServersEnvName,
  type OmoChannel,
  type OmoChannelInput,
  type OmoLaunch,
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

const scratch = mkdtempSync(join(tmpdir(), 'paseomo-channel-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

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
