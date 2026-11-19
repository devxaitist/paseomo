import { afterAll, describe, expect, test } from 'bun:test'
import * as fsPromises from 'node:fs/promises'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, Socket } from 'node:net'
import { join } from 'node:path'
import type { ProviderLaunch } from '@getpaseo/plugin/server/provider'
import { boardRunSubscription, boardRunsSubscription } from '../shared/board'
import { canStillChange, createOmoBoard } from './omo-board'
import { omoProjectDir, shardSocketPath } from './omo-paths'
import type { ParentState } from './omo-task'

describe('createOmoBoard runs', () => {
  test('lists the runs of a folder newest first, keeps a run it cannot read and shows none before the first workflow', async () => {
    const setup = folders()
    writeRun(setup, { ...run('dag_old'), createdAt: '2026-11-11T01:00:00.000Z' })
    writeRun(setup, { ...run('dag_new'), createdAt: '2026-11-11T03:00:00.000Z', status: 'completed' })
    writeFileSync(join(runsDir(setup), 'dag_broken.json'), '{')
    const board = boardFor(setup)
    board.setLaunch(launch)
    const listed = await board.board.runs(setup.workspace)
    const empty = await board.board.runs(setup.otherWorkspace)
    expect(boardRunsSubscription.event.parse(listed)).toEqual(listed)
    expect(listed).toEqual({
      kind: 'runs',
      runs: [
        expect.objectContaining({ kind: 'unreadable', runId: 'dag_broken' }),
        {
          kind: 'run',
          runId: 'dag_new',
          name: 'notes DAG',
          status: 'completed',
          createdAt: '2026-11-11T03:00:00.000Z',
        },
        { kind: 'run', runId: 'dag_old', name: 'notes DAG', status: 'running', createdAt: '2026-11-11T01:00:00.000Z' },
      ],
    })
    expect(empty).toEqual({ kind: 'runs', runs: [] })
  })

  test('asks OmO for its agent folder with the launch Paseo gave, once per folder and launch', async () => {
    const setup = folders()
    const board = boardFor(setup)
    const withoutLaunch = await board.board.runs(setup.workspace)
    board.setLaunch(launch)
    await board.board.runs(setup.workspace)
    await board.board.runs(setup.workspace)
    board.setLaunch({ ...launch, env: { OMO_CODING_AGENT_DIR: setup.agentDir } })
    await board.board.runs(setup.workspace)
    expect(withoutLaunch).toEqual({ kind: 'unavailable', reason: expect.stringContaining('Open an OmO agent') })
    expect(board.calls()).toEqual([
      { command: 'omo', args: ['--profile', 'config', 'agent-dir', '--json'], cwd: setup.workspace, env: launch.env },
      {
        command: 'omo',
        args: ['--profile', 'config', 'agent-dir', '--json'],
        cwd: setup.workspace,
        env: { OMO_CODING_AGENT_DIR: setup.agentDir },
      },
    ])
  })

  test("shows OmO's reason or its error output when it cannot pick its agent folder, and a working folder that is gone", async () => {
    const setup = folders()
    const refused = boardFor(setup, async () => {
      throw Object.assign(new Error('Command failed'), {
        code: 1,
        stdout: JSON.stringify({ version: 1, ok: false, code: 'selection_failed', message: 'agent folder is a file' }),
        stderr: '',
      })
    })
    refused.setLaunch(launch)
    const rejected = boardFor(setup, async () => {
      throw Object.assign(new Error('Command failed'), {
        code: 1,
        stdout: '',
        stderr: 'Error: Unknown options: --profile, --json\n',
      })
    })
    rejected.setLaunch(launch)
    const gone = boardFor(setup)
    gone.setLaunch(launch)
    expect(await refused.board.runs(setup.workspace)).toEqual({
      kind: 'unavailable',
      reason: 'OmO could not choose its agent folder: agent folder is a file',
    })
    expect(await rejected.board.runs(setup.workspace)).toEqual({
      kind: 'unavailable',
      reason: 'OmO config agent-dir gave no version 1 answer (exit code 1): Error: Unknown options: --profile, --json',
    })
    expect(await gone.board.runs(join(setup.workspace, 'removed'))).toEqual({
      kind: 'unavailable',
      reason: `The working folder does not exist: ${join(setup.workspace, 'removed')}`,
    })
  })

  test('shares one lookup between requests that arrive together and reuses its recent failure only for the same launch', async () => {
    const setup = folders()
    const failing = boardFor(setup, async () => {
      await Bun.sleep(50)
      throw Object.assign(new Error('Command failed'), {
        code: 1,
        stdout: JSON.stringify({ version: 1, ok: false, code: 'selection_failed', message: 'agent folder is a file' }),
      })
    })
    failing.setLaunch(launch)
    const together = await Promise.all([failing.board.runs(setup.workspace), failing.board.runs(setup.workspace)])
    const right = await failing.board.runs(setup.workspace)
    const askedOnce = failing.calls().length
    failing.setLaunch({ ...launch, env: { OMO_CODING_AGENT_DIR: setup.agentDir } })
    await failing.board.runs(setup.workspace)
    const refused = {
      kind: 'unavailable',
      reason: 'OmO could not choose its agent folder: agent folder is a file',
    } as const
    expect([...together, right]).toEqual([refused, refused, refused])
    expect([askedOnce, failing.calls().length]).toEqual([1, 2])
  })
})

describe('createOmoBoard run', () => {
  test('judges each running node by its parent or host, marks one without a task record unknown, links the parent agent and names the outputs it cut', async () => {
    const setup = folders()
    writeRun(setup, run('dag_1'))
    writeTask(setup, task('st_parent', 'in-process'))
    writeTask(setup, task('st_shard', 'process'))
    const host = await fakeHost(setup.agentDir, 'parent-1', ['st_shard'])
    const board = boardFor(setup)
    board.setLaunch(launch)
    board.parents.set('parent-1', { kind: 'live', since: '2026-11-11T01:00:00.000Z', agentId: 'agent-7' })
    const shown = await board.board.run(setup.workspace, 'dag_1')
    host.close()
    expect(boardRunSubscription.event.parse(shown)).toEqual(shown)
    if (shown.kind !== 'run') throw new Error(shown.kind)
    expect(shown.nodeLiveness).toEqual({ in_parent: 'alive', in_shard: 'alive', no_record: 'unknown' })
    expect(shown.parentAgentId).toBe('agent-7')
    expect(shown.run.nodes.find((node) => node.id === 'done')?.output).toHaveLength(4000)
    expect(shown.truncatedOutputNodeIds).toEqual(['done'])
  })

  test('does not ask the shard host when the task of a running node has already ended', async () => {
    const setup = folders()
    writeRun(setup, run('dag_1'))
    const ended = { ...task('st_shard', 'process'), status: 'lost' }
    writeTask(setup, ended)
    const board = boardFor(setup)
    board.setLaunch(launch)
    expect(await board.board.run(setup.workspace, 'dag_1')).toMatchObject({ kind: 'run' })
    expect(board.connects()).toBe(0)
  })

  test('reports a run that disappeared and one it cannot read', async () => {
    const setup = folders()
    writeFileSync(join(runsDir(setup), 'dag_broken.json'), JSON.stringify({ ...run('dag_broken'), schemaVersion: 9 }))
    const board = boardFor(setup)
    board.setLaunch(launch)
    expect(await board.board.run(setup.workspace, 'dag_gone')).toEqual({ kind: 'missing', runId: 'dag_gone' })
    expect(await board.board.run(setup.workspace, 'dag_broken')).toEqual({
      kind: 'unreadable',
      runId: 'dag_broken',
      reason: expect.stringContaining('schemaVersion'),
    })
  })
})

describe('createOmoBoard runsFolder', () => {
  test('gives the runs folder of the OmO project for a working folder, and the reason before an OmO agent opened', async () => {
    const setup = folders()
    const board = boardFor(setup)
    const withoutLaunch = await board.board.runsFolder(setup.workspace)
    board.setLaunch(launch)
    expect(withoutLaunch).toEqual({ ok: false, error: expect.stringContaining('Open an OmO agent') })
    expect(await board.board.runsFolder(setup.workspace)).toEqual({ ok: true, value: runsDir(setup) })
  })
})

describe('canStillChange', () => {
  test('keeps a paused run and an answer that is not a run, and stops at a cancelled run', async () => {
    const setup = folders()
    writeRun(setup, { ...run('dag_paused'), status: 'paused' })
    writeRun(setup, { ...run('dag_cancelled'), status: 'cancelled' })
    const board = boardFor(setup)
    const unavailable = await board.board.run(setup.workspace, 'dag_paused')
    board.setLaunch(launch)
    expect([
      canStillChange(await board.board.run(setup.workspace, 'dag_paused')),
      canStillChange(unavailable),
      canStillChange(await board.board.run(setup.workspace, 'dag_cancelled')),
    ]).toEqual([true, true, false])
  })
})

const scratch = mkdtempSync('/tmp/psb-')
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const launch: ProviderLaunch = { command: 'omo', args: ['--profile'], env: { PATH: '/usr/bin' } }

function folders() {
  const root = realpathSync(mkdtempSync(join(scratch, 'f')))
  const agentDir = join(root, 'agent')
  const workspace = join(root, 'work')
  const otherWorkspace = join(root, 'other')
  mkdirSync(join(agentDir, 'rpc', 'shards'), { recursive: true })
  mkdirSync(workspace)
  mkdirSync(otherWorkspace)
  const projectDir = omoProjectDir(agentDir, workspace)
  mkdirSync(join(projectDir, 'senpi-task', 'dag', 'runs'), { recursive: true })
  mkdirSync(join(projectDir, 'senpi-task', 'tasks'), { recursive: true })
  return { agentDir, workspace, otherWorkspace, projectDir }
}

function runsDir(setup: ReturnType<typeof folders>): string {
  return join(setup.projectDir, 'senpi-task', 'dag', 'runs')
}

function boardFor(
  setup: ReturnType<typeof folders>,
  exec: Parameters<typeof createOmoBoard>[0] = async () => ({
    stdout: JSON.stringify({ version: 1, ok: true, dir: setup.agentDir, source: 'default', rule: 'home-default' }),
    stderr: '',
  }),
) {
  const calls: { command: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }[] = []
  const parents = new Map<string, ParentState>()
  let current: ProviderLaunch | undefined
  const recordingExec: Parameters<typeof createOmoBoard>[0] = (command, args, options) => {
    calls.push({ command, args, cwd: options?.cwd, env: options?.env })
    return exec(command, args, options)
  }
  let connects = 0
  const countingConnect: Parameters<typeof createOmoBoard>[1] = (path) => {
    connects += 1
    return connectAfterListeners(path)
  }
  const board = createOmoBoard(recordingExec, countingConnect, fsPromises, parents, () => current)
  return {
    board,
    parents,
    calls: () => calls,
    connects: () => connects,
    setLaunch: (next: ProviderLaunch) => {
      current = next
    },
  }
}

function run(runId: string) {
  return {
    schemaVersion: 1,
    runId,
    name: 'notes DAG',
    parentSessionId: 'parent-1',
    status: 'running',
    createdAt: '2026-11-11T02:00:00.000Z',
    waves: [{ index: 0, nodeIds: ['in_parent', 'in_shard', 'no_record', 'done'] }],
    edges: [],
    nodes: [
      { ...node('in_parent', 'running', 'st_parent'), output: 'counting so far' },
      node('in_shard', 'running', 'st_shard'),
      node('no_record', 'running', 'st_missing'),
      { ...node('done', 'completed', 'st_done'), output: 'x'.repeat(5000) },
    ],
  }
}

function node(id: string, state: string, taskId: string) {
  return {
    id,
    label: id,
    prompt: `Do ${id}`,
    route: { kind: 'agent', agent: 'explore' },
    dependsOn: [],
    state,
    attempt: 1,
    taskId,
  }
}

function task(taskId: string, executionMode: string) {
  return {
    task_id: taskId,
    parent_session_id: 'parent-1',
    status: 'running',
    execution_mode: executionMode,
    created_at: '2026-11-11T02:00:00.000Z',
    updated_at: '2026-11-11T02:00:05.000Z',
  }
}

function writeRun(setup: ReturnType<typeof folders>, value: ReturnType<typeof run>) {
  writeFileSync(join(runsDir(setup), `${value.runId}.json`), JSON.stringify(value))
}

function writeTask(setup: ReturnType<typeof folders>, value: { task_id: string }) {
  writeFileSync(join(setup.projectDir, 'senpi-task', 'tasks', `${value.task_id}.json`), JSON.stringify(value))
}

async function fakeHost(agentDir: string, parentSessionId: string, taskIds: string[]) {
  const server = createServer((socket) => {
    let buffered = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      const lines = (buffered + chunk).split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines) {
        const command = JSON.parse(line)
        const sessions = taskIds.map((taskId) => ({
          kind: 'worker',
          status: 'open',
          sessionPath: `/agent/${taskId}.jsonl`,
          context: { task_id: taskId },
        }))
        const data = command.type === 'get_protocol_info' ? { agentDir } : { sessions }
        socket.write(
          `${JSON.stringify({ type: 'response', id: command.id, command: command.type, success: true, data })}\n`,
        )
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(shardSocketPath(agentDir, parentSessionId), resolve))
  return { close: () => server.close() }
}

function connectAfterListeners(path: string): Socket {
  const socket = new Socket()
  setImmediate(() => socket.connect(path))
  return socket
}
