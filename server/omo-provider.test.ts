import { describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import * as fsPromises from 'node:fs/promises'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderConnectRequest, ProviderEvent, ProviderInput } from '@getpaseo/plugin/server/provider'
import type { SpawnProcess } from './omo-channel'
import { omoExtensionSource } from './omo-extension-source'
import { omoProjectDir } from './omo-paths'
import { connectOmoProvider } from './omo-provider'

describe('connectOmoProvider', () => {
  test("answers the catalog from a throwaway OmO without a session file, with OmO's current model as the default", async () => {
    const omo = fakeOmo()
    const connection = connectOmoProvider(omo.spawn, createConnection, fsPromises, new Map(), connectRequest)
    const events = collect(connection)
    await connection.send({ type: 'catalog', requestId: 'c1', cwd: tmpdir() })
    const [args] = omo.launches()
    const extensionPath = args?.[args.indexOf('--extension') + 1] ?? ''
    expect(readFileSync(extensionPath, 'utf8')).toBe(omoExtensionSource)
    rmSync(extensionPath)
    expect(args?.slice(0, 2)).toEqual(['--profile', '--no-session'])
    expect(events).toEqual([
      {
        type: 'catalog',
        requestId: 'c1',
        catalog: {
          models: [
            {
              id: 'anthropic/claude-sonnet-9',
              label: 'Claude Sonnet 9',
              description: 'anthropic',
              thinkingOptions: [{ id: 'off', label: 'off' }],
            },
          ],
          modes: [],
          defaultModel: 'anthropic/claude-sonnet-9',
        },
      },
    ])
  })

  test('opens a session with the session environment over the launch environment and lets idle cleanup stop it and its subtask views', async () => {
    const omo = fakeOmo()
    const connection = connectOmoProvider(omo.spawn, createConnection, fsPromises, new Map(), connectRequest)
    const events = collect(connection)
    await connection.send(openInput)
    await connection.send({ type: 'session.can_stop_runtime', requestId: 'r2', sessionId: 's1' })
    await connection.send({ type: 'session.can_stop_runtime', requestId: 'r3', sessionId: 'task:s1:st_1' })
    await connection.send({ type: 'session.close', requestId: 'r4', sessionId: 's1' })
    const [args] = omo.launches()
    rmSync(args?.[args.indexOf('--extension') + 1] ?? '')
    expect(omo.envs()[0]).toMatchObject({ PATH: '/launch/bin', PASEO_AGENT_ID: 'agent-1', LANG: 'ko_KR.UTF-8' })
    expect(events.map((event) => event.type)).toEqual([
      'session.opened',
      'session.config',
      'session.usage',
      'session.commands',
      'session.ready',
      'session.can_stop_runtime',
      'session.can_stop_runtime',
      'request.completed',
    ])
    expect(events.slice(5, 7)).toEqual([
      { type: 'session.can_stop_runtime', requestId: 'r2', sessionId: 's1', canStop: true },
      { type: 'session.can_stop_runtime', requestId: 'r3', sessionId: 'task:s1:st_1', canStop: true },
    ])
    expect(omo.exitCodes()).toEqual([0])
  })

  test('serves a prompt sent as soon as the session is ready while the task records are still being read', async () => {
    const agentDir = mkdtempSync(join(tmpdir(), 'paseomo-agent-'))
    const taskDir = join(omoProjectDir(agentDir, realpathSync(tmpdir())), 'senpi-task', 'tasks')
    mkdirSync(taskDir, { recursive: true })
    for (let index = 0; index < 500; index++) {
      writeFileSync(
        join(taskDir, `st_${index}.json`),
        JSON.stringify({
          task_id: `st_${index}`,
          parent_session_id: 'another-parent',
          created_at: '2026-11-12T00:00:00.000Z',
          updated_at: '2026-11-12T00:00:00.000Z',
          status: 'completed',
          execution_mode: 'in-process',
        }),
      )
    }
    const omo = fakeOmo()
    const connection = connectOmoProvider(omo.spawn, createConnection, fsPromises, new Map(), connectRequest)
    const events = collect(connection)
    const answered = new Promise<void>((resolve) =>
      connection.onEvent((event) => {
        if (event.type === 'session.ready') setTimeout(() => void connection.send(promptInput), 0)
        if (event.type === 'session.prompt_result') resolve()
      }),
    )
    await connection.send({
      ...openInput,
      config: { ...openInput.config, env: { ...openInput.config.env, FAKE_AGENT_DIR: agentDir } },
    })
    await Promise.race([answered, Bun.sleep(2000)])
    await connection.send({ type: 'session.close', requestId: 'r3', sessionId: 's1' })
    const [args] = omo.launches()
    rmSync(args?.[args.indexOf('--extension') + 1] ?? '')
    rmSync(agentDir, { recursive: true, force: true })
    expect(events.filter((event) => event.type === 'session.prompt_result')).toEqual([
      {
        type: 'session.prompt_result',
        sessionId: 's1',
        clientMessageId: 'm1',
        result: { type: 'turn', turnId: expect.any(String) },
      },
    ])
  })

  test('lists the newest OmO sessions of a folder that have a prompt, under the session path OmO reports', async () => {
    const agentDir = mkdtempSync(join(tmpdir(), 'paseomo-agent-'))
    const work = mkdtempSync(join(tmpdir(), 'paseomo-work-'))
    const other = mkdtempSync(join(tmpdir(), 'paseomo-other-'))
    const workPath = realpathSync(work)
    const sessionsDir = join(agentDir, 'sessions', '--work--')
    mkdirSync(sessionsDir, { recursive: true })
    const write = (name: string, cwd: string, prompts: string[], minutesAgo: number) => {
      const path = join(sessionsDir, name)
      writeFileSync(path, sessionFile(cwd, prompts))
      const time = new Date(Date.now() - minutesAgo * 60_000)
      utimesSync(path, time, time)
      return path
    }
    write('older.jsonl', workPath, ['older question'], 30)
    const newest = write('newest.jsonl', workPath, ['newest question'], 20)
    write('other.jsonl', realpathSync(other), ['other folder'], 10)
    write('silent.jsonl', workPath, [], 5)
    const omo = fakeOmo()
    const connection = connectOmoProvider(omo.spawn, createConnection, fsPromises, new Map(), {
      ...connectRequest,
      capabilities: [...connectRequest.capabilities, 'session.list'],
      launch: { command: 'omo', args: [], env: { PATH: '/launch/bin', FAKE_AGENT_DIR: agentDir } },
    })
    const events = collect(connection)
    await connection.send({ type: 'sessions', requestId: 'r1', cwd: work, limit: 1 })
    const [args] = omo.launches()
    rmSync(args?.[args.indexOf('--extension') + 1] ?? '')
    for (const dir of [agentDir, work, other]) rmSync(dir, { recursive: true, force: true })
    expect(connection.capabilities).toContain('session.list')
    expect(events).toEqual([
      {
        type: 'sessions',
        requestId: 'r1',
        sessions: [
          {
            persistence: { version: 1, data: { sessionPath: newest } },
            cwd: workPath,
            title: 'newest question',
            description: 'newest question',
            updatedAt: expect.any(String),
          },
        ],
      },
    ])
  })

  test('fails a request it cannot serve with the reason', async () => {
    const launches: string[][] = []
    const recordingSpawn: SpawnProcess = (command, args, options) => {
      launches.push(args)
      return spawn(command, args, options)
    }
    const missing = connectOmoProvider(recordingSpawn, createConnection, fsPromises, new Map(), {
      ...connectRequest,
      launch: { command: '/nonexistent/omo', args: [], env: {} },
    })
    const events = collect(missing)
    await missing.send(openInput)
    await missing.send({
      ...openInput,
      requestId: 'open-2',
      sessionId: 's2',
      config: { ...openInput.config, cwd: '/nonexistent/paseomo-work' },
    })
    await missing.send({
      type: 'session.archive',
      requestId: 'r2',
      persistence: { version: 1, data: { sessionPath: '/agent/sessions/old.jsonl' } },
    })
    await missing.send({ type: 'session.interrupt', requestId: 'r3', sessionId: 's1' })
    await missing.send({ type: 'session.can_stop_runtime', requestId: 'r4', sessionId: 's1' })
    const [args] = launches
    rmSync(args?.[args.indexOf('--extension') + 1] ?? '')
    expect(events).toEqual([
      { type: 'request.failed', requestId: 'open-1', error: { message: 'OmO was not found: /nonexistent/omo' } },
      {
        type: 'request.failed',
        requestId: 'open-2',
        error: { message: 'The working folder does not exist: /nonexistent/paseomo-work' },
      },
      { type: 'request.failed', requestId: 'r2', error: { message: 'paseomo does not support session.archive' } },
      { type: 'request.failed', requestId: 'r3', error: { message: 'Unknown session s1' } },
      { type: 'request.failed', requestId: 'r4', error: { message: 'Unknown session s1' } },
    ])
  })
})

const connectRequest: ProviderConnectRequest = {
  launch: { command: 'omo', args: ['--profile'], env: { PATH: '/launch/bin', LANG: 'en_US.UTF-8' } },
  versions: [1],
  capabilities: ['prompt.message', 'permission'],
}

const openInput: Extract<ProviderInput, { type: 'session.open' }> = {
  type: 'session.open',
  requestId: 'open-1',
  sessionId: 's1',
  config: {
    cwd: tmpdir(),
    env: { PASEO_AGENT_ID: 'agent-1', LANG: 'ko_KR.UTF-8' },
    mcpServers: {},
    settings: {},
    persist: true,
  },
  history: 'skip',
}

const promptInput: ProviderInput = {
  type: 'session.prompt',
  sessionId: 's1',
  prompt: {
    clientMessageId: 'm1',
    delivery: 'auto',
    input: { type: 'message', content: [{ type: 'text', text: 'hi' }] },
  },
}

const fakeOmoScript = `
const write = (record) => process.stdout.write(JSON.stringify(record) + '\\n')
const answers = {
  get_protocol_info: { agentDir: process.env.FAKE_AGENT_DIR ?? '/nonexistent-agent', protocolVersion: 1 },
  get_available_models: {
    models: [{ provider: 'anthropic', id: 'claude-sonnet-9', name: 'Claude Sonnet 9', supportedThinkingLevels: ['off'] }],
  },
  get_state: { sessionId: 'omo-catalog', model: { provider: 'anthropic', id: 'claude-sonnet-9' }, thinkingLevel: 'off' },
  get_session_stats: { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 },
  get_commands: { commands: [] },
}
let buffered = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  const lines = (buffered + chunk).split('\\n')
  buffered = lines.pop()
  for (const line of lines) {
    const command = JSON.parse(line)
    write({ type: 'response', id: command.id, command: command.type, success: true, data: answers[command.type] })
  }
})
process.stdin.on('end', () => process.exit(0))
`

function fakeOmo() {
  const launches: string[][] = []
  const envs: Record<string, string>[] = []
  const children: ReturnType<SpawnProcess>[] = []
  const fakeSpawn: SpawnProcess = (_command, args, options) => {
    launches.push(args)
    envs.push(options.env)
    const child = spawn(process.execPath, ['-e', fakeOmoScript], { cwd: options.cwd, env: options.env, stdio: 'pipe' })
    children.push(child)
    return child
  }
  return {
    spawn: fakeSpawn,
    launches: () => launches,
    envs: () => envs,
    exitCodes: () => children.map((child) => child.exitCode),
  }
}

function collect(connection: ReturnType<typeof connectOmoProvider>): ProviderEvent[] {
  const events: ProviderEvent[] = []
  connection.onEvent((event) => events.push(event))
  return events
}

function sessionFile(cwd: string, prompts: string[]): string {
  const header = { type: 'session', version: 3, id: crypto.randomUUID(), timestamp: '2026-11-13T00:00:00.000Z', cwd }
  const entries = prompts.map((text, index) => ({
    type: 'message',
    id: `u${index}`,
    parentId: index === 0 ? null : `u${index - 1}`,
    message: { role: 'user', content: text, timestamp: 0 },
  }))
  return [header, ...entries].map((line) => JSON.stringify(line)).join('\n')
}
