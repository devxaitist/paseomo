import { afterAll, describe, expect, test } from 'bun:test'
import * as fsPromises from 'node:fs/promises'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, Socket } from 'node:net'
import { join } from 'node:path'
import type { ProviderEvent } from '@getpaseo/plugin/server/provider'
import { shardSocketPath } from './omo-paths'
import { listOmoHostSessions, watchOmoSubagents } from './omo-subagents'
import type { ParentState } from './omo-task'

describe('listOmoHostSessions', () => {
  test('lists the workers of a host and tells a missing host apart from one it cannot read', async () => {
    const agentDir = agentFolder()
    const missing = await listOmoHostSessions(connectAfterListeners, fsPromises, agentDir, 'parent-1')
    const host = await fakeHost(agentDir, 'parent-1', { sessions: [worker('st_1')] })
    const listed = await listOmoHostSessions(connectAfterListeners, fsPromises, agentDir, 'parent-1')
    host.close()
    const broken = await fakeHost(agentDir, 'parent-1', { rows: 'not a list' })
    const unreadable = await listOmoHostSessions(connectAfterListeners, fsPromises, agentDir, 'parent-1')
    broken.close()
    expect(missing).toEqual({ kind: 'unreachable' })
    expect(listed).toEqual({
      kind: 'listed',
      workers: [{ taskId: 'st_1', sessionPath: '/agent/st_1.jsonl', status: 'open' }],
    })
    expect(unreadable).toEqual({ kind: 'unknown', reason: 'list_sessions: response_unreadable' })
  })
})

describe('watchOmoSubagents', () => {
  test('shows the subtasks the parent already has when it opens, with their conversation, and skips other records', async () => {
    const project = projectFolder()
    writeTask(project, record('st_1', { status: 'completed' }))
    writeTask(project, record('st_2', { parent_session_id: 'other-parent' }))
    writeFileSync(join(project, 'senpi-task', 'tasks', 'broken.json'), '{')
    writeConversation(project, 'st_1', 'count the lines')
    const watched = await watch(project)
    watched.subagents.close()
    expect(watched.events.map(describeEvent)).toEqual([
      'session.opened task:paseo-parent:st_1',
      'session.turn task:paseo-parent:st_1 completed',
      'timeline.item task:paseo-parent:st_1 user_message',
    ])
  })

  test('follows a running subtask: starts it, shows the conversation as its file grows and ends it', async () => {
    const project = projectFolder()
    const watched = await watch(project)
    watched.subagents.update([item('st_1', { status: 'running' })])
    await until(() => watched.events.some((event) => event.type === 'session.turn'))
    writeConversation(project, 'st_1', 'count the lines')
    await until(() => watched.events.some((event) => event.type === 'timeline.item'), 5000)
    watched.subagents.update([item('st_1', { status: 'completed' })])
    await until(() => watched.events.filter((event) => event.type === 'session.turn').length === 2)
    watched.subagents.close()
    expect(watched.events.map(describeEvent)).toEqual([
      'session.opened task:paseo-parent:st_1',
      'session.turn task:paseo-parent:st_1 started',
      'timeline.item task:paseo-parent:st_1 user_message',
      'session.turn task:paseo-parent:st_1 completed',
    ])
  })

  test('fails the unanswered tool call of a subtask that ends while its conversation file stays the same', async () => {
    const project = projectFolder()
    const watched = await watch(project)
    watched.subagents.update([item('st_1', { status: 'running' })])
    await until(() => watched.events.some((event) => event.type === 'session.turn'))
    writeConversation(project, 'st_1', 'list files', {
      type: 'message',
      id: 'e2',
      parentId: 'e1',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'ls' } }],
      },
    })
    const toolStates = () =>
      watched.events.flatMap((event) =>
        event.type === 'timeline.item' && event.item.type === 'tool_call' ? [event.item.status] : [],
      )
    await until(() => toolStates().length === 1, 5000)
    watched.subagents.update([item('st_1', { status: 'completed' })])
    await until(() => toolStates().length === 2)
    watched.subagents.close()
    expect(toolStates()).toEqual(['running', 'failed'])
  })

  test('marks a subtask running inside the parent as disconnected once the parent OmO closes', async () => {
    const watched = await watch(projectFolder())
    watched.subagents.update([item('st_1', { status: 'running' })])
    await until(() => watched.events.some((event) => event.type === 'session.turn'))
    watched.parents.set('parent-1', { kind: 'closed' })
    await until(() => watched.events.some((event) => event.type === 'session.notice'), 5000)
    watched.subagents.close()
    expect(watched.events.at(-1)).toMatchObject({
      type: 'session.notice',
      notice: { id: 'liveness', title: 'Disconnected' },
    })
  })

  test('asks the shard host about background subtasks: listed is fine, just started is not confirmed, gone is disconnected', async () => {
    const agentDir = agentFolder()
    const listedHost = await fakeHost(agentDir, 'parent-1', { sessions: [worker('st_1')] })
    const listed = await watch(projectFolder(), agentDir)
    listed.subagents.update([item('st_1', { status: 'running', execution_mode: 'process' })])
    await until(() => listed.events.some((event) => event.type === 'session.turn'))
    listed.subagents.close()
    listedHost.close()
    const alone = await watch(projectFolder(), agentFolder())
    const startedAt = new Date().toISOString()
    alone.subagents.update([
      item('st_2', { status: 'running', execution_mode: 'process', created_at: startedAt }),
      item('st_3', { status: 'running', execution_mode: 'process' }),
    ])
    await until(() => alone.events.filter((event) => event.type === 'session.notice').length === 2)
    alone.subagents.close()
    expect(listed.events.some((event) => event.type === 'session.notice')).toBe(false)
    expect(
      alone.events.flatMap((event) => (event.type === 'session.notice' ? [[event.sessionId, event.notice.title]] : [])),
    ).toEqual([
      ['task:paseo-parent:st_2', 'Not confirmed'],
      ['task:paseo-parent:st_3', 'Disconnected'],
    ])
  })

  test('asks the shard host on events at most every two seconds and sees a worker that came up after the first answer', async () => {
    const agentDir = agentFolder()
    const listing: { sessions: object[] } = { sessions: [] }
    const host = await fakeHost(agentDir, 'parent-1', listing)
    const watched = await watch(projectFolder(), agentDir)
    const startedAt = new Date().toISOString()
    const running = (taskId: string) =>
      item(taskId, { status: 'running', execution_mode: 'process', created_at: startedAt })
    const titles = (taskId: string) =>
      watched.events.flatMap((event) =>
        event.type === 'session.notice' && event.sessionId === `task:paseo-parent:${taskId}`
          ? [event.notice.title]
          : [],
      )
    watched.subagents.update([running('st_1')])
    await until(() => titles('st_1').length === 1)
    listing.sessions = [worker('st_1')]
    for (let repeat = 0; repeat < 4; repeat += 1) watched.subagents.update([running('st_1')])
    watched.subagents.update([running('st_2')])
    await until(() => titles('st_2').length === 1)
    const askedFirst = host.connections()
    await Bun.sleep(2100)
    watched.subagents.update([running('st_1')])
    await until(() => titles('st_1').length === 2)
    watched.subagents.close()
    host.close()
    expect([askedFirst, host.connections()]).toEqual([1, 2])
    expect(titles('st_1')).toEqual(['Not confirmed', 'Running'])
  })

  test('says a subtask may still run unless it ended or was found disconnected', async () => {
    const watched = await watch(projectFolder(), agentFolder())
    const noticed = (taskId: string, title: string) =>
      watched.events.some(
        (event) =>
          event.type === 'session.notice' &&
          event.sessionId === `task:paseo-parent:${taskId}` &&
          event.notice.title === title,
      )
    watched.subagents.update([item('st_1', { status: 'running', execution_mode: 'process' })])
    await until(() => noticed('st_1', 'Disconnected'))
    const disconnected = watched.subagents.mayHaveLiveTasks()
    watched.subagents.update([
      item('st_2', { status: 'running', execution_mode: 'process', created_at: new Date().toISOString() }),
    ])
    await until(() => noticed('st_2', 'Not confirmed'))
    const unconfirmed = watched.subagents.mayHaveLiveTasks()
    watched.subagents.update([item('st_2', { status: 'completed', execution_mode: 'process' })])
    await until(() =>
      watched.events.some(
        (event) =>
          event.type === 'session.turn' && event.sessionId === 'task:paseo-parent:st_2' && event.state === 'completed',
      ),
    )
    const ended = watched.subagents.mayHaveLiveTasks()
    watched.subagents.close()
    expect([disconnected, unconfirmed, ended]).toEqual([false, true, false])
  })

  test('shows a record it cannot read and a finished subtask without its conversation file', async () => {
    const watched = await watch(projectFolder())
    watched.subagents.update([item('st_1', { status: 'zombie' }), item('st_2', { status: 'completed' })])
    await until(() => watched.events.filter((event) => event.type === 'session.notice').length === 2)
    watched.subagents.close()
    expect(watched.events.filter((event) => event.type === 'session.notice')).toEqual([
      expect.objectContaining({
        sessionId: 'task:paseo-parent:st_1',
        notice: expect.objectContaining({ id: 'unreadable' }),
      }),
      expect.objectContaining({
        sessionId: 'task:paseo-parent:st_2',
        notice: expect.objectContaining({ id: 'conversation' }),
      }),
    ])
  })
})

const scratch = mkdtempSync('/tmp/psm-')
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

function agentFolder(): string {
  const agentDir = mkdtempSync(join(scratch, 'a'))
  mkdirSync(join(agentDir, 'rpc', 'shards'), { recursive: true })
  return agentDir
}

function projectFolder(): string {
  const project = mkdtempSync(join(scratch, 'p'))
  mkdirSync(join(project, 'senpi-task', 'tasks'), { recursive: true })
  return project
}

function record(taskId: string, overrides: Record<string, string>) {
  return {
    task_id: taskId,
    parent_session_id: 'parent-1',
    status: 'running',
    execution_mode: 'in-process',
    child_session_id: `child-${taskId}`,
    task_summary: 'Count lines',
    created_at: '2026-11-11T02:00:00.000Z',
    updated_at: '2026-11-11T02:00:05.000Z',
    ...overrides,
  }
}

function item(taskId: string, overrides: Record<string, string>) {
  const { parent_session_id: _parent, ...fields } = record(taskId, overrides)
  return fields
}

function writeTask(project: string, task: Record<string, string>) {
  writeFileSync(join(project, 'senpi-task', 'tasks', `${task.task_id}.json`), JSON.stringify(task))
}

function writeConversation(project: string, taskId: string, text: string, ...after: object[]) {
  const dir = join(project, 'senpi-task', 'children', taskId, 'sessions', taskId)
  mkdirSync(dir, { recursive: true })
  const file = join(
    dir,
    `2026-11-11T02-00-00.000Z_8b3e0751-a6df-4335-9cca-${taskId.padStart(12, '0').slice(-12)}.jsonl`,
  )
  const header = {
    type: 'session',
    version: 3,
    id: `child-${taskId}`,
    timestamp: '2026-11-11T02:00:00.000Z',
    cwd: '/work',
  }
  const message = { type: 'message', id: 'e1', parentId: null, message: { role: 'user', content: text, timestamp: 0 } }
  appendFileSync(file, `${[header, message, ...after].map((line) => JSON.stringify(line)).join('\n')}\n`)
}

function worker(taskId: string) {
  return { kind: 'worker', status: 'open', sessionPath: `/agent/${taskId}.jsonl`, context: { task_id: taskId } }
}

async function watch(projectDir: string, agentDir = agentFolder()) {
  const events: ProviderEvent[] = []
  const parents = new Map<string, ParentState>([['parent-1', { kind: 'live', since: '2026-11-11T01:00:00.000Z' }]])
  const parent = { sessionId: 'paseo-parent', cwd: '/work', omoSessionId: 'parent-1', agentDir, projectDir }
  const subagents = await watchOmoSubagents(connectAfterListeners, fsPromises, parents, parent, (event) =>
    events.push(event),
  )
  return { subagents, events, parents }
}

async function fakeHost(agentDir: string, parentSessionId: string, listing: object) {
  let connections = 0
  const server = createServer((socket) => {
    connections += 1
    let buffered = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      const lines = (buffered + chunk).split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines) {
        const command = JSON.parse(line)
        const data = command.type === 'get_protocol_info' ? { agentDir } : listing
        socket.write(
          `${JSON.stringify({ type: 'response', id: command.id, command: command.type, success: true, data })}\n`,
        )
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(shardSocketPath(agentDir, parentSessionId), resolve))
  return { close: () => server.close(), connections: () => connections }
}

function describeEvent(event: ProviderEvent): string {
  if (event.type === 'session.turn') return `${event.type} ${event.sessionId} ${event.state}`
  if (event.type === 'timeline.item') return `${event.type} ${event.sessionId} ${event.item.type}`
  if (event.type === 'session.opened' || event.type === 'session.notice') return `${event.type} ${event.sessionId}`
  return event.type
}

async function until(condition: () => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await Bun.sleep(10)
  }
}

function connectAfterListeners(path: string): Socket {
  const socket = new Socket()
  setImmediate(() => socket.connect(path))
  return socket
}
