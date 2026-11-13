import { describe, expect, test } from 'bun:test'
import type { TaskLiveness } from '../shared/board'
import type { JsonObject } from './json'
import {
  findTaskLiveness,
  type HostSessions,
  type OmoTask,
  parseOmoTask,
  parseSubagentSessionId,
  parseWorkerSessions,
  subagentSessionId,
  type TaskView,
  toSubagentEvents,
} from './omo-task'

describe('parseOmoTask', () => {
  test('reads a task record and decides where it runs from its execution mode', () => {
    expect(parseOmoTask(taskRecord)).toEqual({
      ok: true,
      value: {
        taskId: 'st_1',
        parentSessionId: 'parent-1',
        status: 'running',
        hosting: 'shard',
        childSessionId: 'child-1',
        agentType: 'explore',
        model: 'google/gemini-3.5-flash',
        summary: 'Count lines',
        liveProgress: 'reading notes.txt',
        createdAt: '2026-11-11T02:00:00.000Z',
        updatedAt: '2026-11-11T02:00:05.000Z',
      },
    })
  })

  test('unwraps the provider error a failed task records', () => {
    const failed = parseOmoTask({
      ...taskRecord,
      status: 'error',
      error_message: JSON.stringify({ error: { code: 403, message: 'Request rejected for this model.' } }),
    })
    expect(failed.ok && failed.value.errorMessage).toBe('403 Request rejected for this model.')
  })

  test('refuses a task whose status or execution mode it does not know', () => {
    expect(parseOmoTask({ ...taskRecord, status: 'queued' }).ok).toBe(false)
    expect(parseOmoTask({ ...taskRecord, execution_mode: 'remote' }).ok).toBe(false)
  })
})

describe('parseWorkerSessions', () => {
  test('keeps worker sessions that belong to a task', () => {
    const answer: JsonObject = {
      sessions: [
        { kind: 'worker', status: 'open', sessionPath: '/agent/children/st_1.jsonl', context: { task_id: 'st_1' } },
        { kind: 'interactive', status: 'open', sessionPath: '/agent/sessions/a.jsonl' },
        { kind: 'worker', status: 'open', sessionPath: '/agent/other.jsonl', context: { role: 'member' } },
      ],
    }
    expect(parseWorkerSessions(answer)).toEqual({
      ok: true,
      value: [{ taskId: 'st_1', sessionPath: '/agent/children/st_1.jsonl', status: 'open' }],
    })
  })
})

describe('findTaskLiveness', () => {
  test('judges a task running inside its parent by the parent process that owns it', () => {
    const parents = new Map([
      ['live-parent', { kind: 'live' as const, since: '2026-11-11T01:00:00.000Z' }],
      ['closed-parent', { kind: 'closed' as const }],
    ])
    const liveness = findTaskLiveness(
      [
        task('st_new', 'parent', 'running', 'live-parent', '2026-11-11T02:00:00.000Z'),
        task('st_old', 'parent', 'running', 'live-parent', '2026-11-11T00:30:00.000Z'),
        task('st_closed', 'parent', 'paused', 'closed-parent'),
        task('st_terminal', 'parent', 'running', 'terminal-parent'),
        task('st_done', 'parent', 'completed', 'live-parent'),
      ],
      parents,
      new Map(),
      new Date('2026-11-11T03:00:00.000Z'),
    )
    expect(Object.fromEntries(liveness)).toEqual({
      st_new: 'alive',
      st_old: 'orphaned',
      st_closed: 'orphaned',
      st_terminal: 'unknown',
    })
  })

  test('judges a shard task by the host list of its parent', () => {
    const hosts = new Map<string, HostSessions>([
      [
        'listed-parent',
        { kind: 'listed', workers: [{ taskId: 'st_listed', sessionPath: '/a.jsonl', status: 'open' }] },
      ],
      ['gone-parent', { kind: 'unreachable' }],
      ['broken-parent', { kind: 'unknown', reason: 'list_sessions timed out' }],
    ])
    const liveness = findTaskLiveness(
      [
        task('st_listed', 'shard', 'running', 'listed-parent'),
        task('st_missing', 'shard', 'running', 'listed-parent'),
        task('st_waiting', 'shard', 'pending', 'listed-parent'),
        task('st_gone', 'shard', 'running', 'gone-parent'),
        task('st_broken', 'shard', 'running', 'broken-parent'),
        task('st_unqueried', 'shard', 'running', 'other-parent'),
      ],
      new Map(),
      hosts,
      new Date('2026-11-11T03:00:00.000Z'),
    )
    expect(Object.fromEntries(liveness)).toEqual({
      st_listed: 'alive',
      st_missing: 'orphaned',
      st_waiting: 'unknown',
      st_gone: 'orphaned',
      st_broken: 'unknown',
      st_unqueried: 'unknown',
    })
  })

  test('does not call a shard task disconnected while its host may still be starting it', () => {
    const hosts = new Map<string, HostSessions>([
      ['listed-parent', { kind: 'listed', workers: [] }],
      ['gone-parent', { kind: 'unreachable' }],
    ])
    const tasks = [
      task('st_unlisted', 'shard', 'running', 'listed-parent', '2026-11-11T02:00:00.000Z'),
      task('st_hostless', 'shard', 'running', 'gone-parent', '2026-11-11T02:00:00.000Z'),
    ]
    const early = findTaskLiveness(tasks, new Map(), hosts, new Date('2026-11-11T02:00:10.000Z'))
    const late = findTaskLiveness(tasks, new Map(), hosts, new Date('2026-11-11T02:00:40.000Z'))
    expect([Object.fromEntries(early), Object.fromEntries(late)]).toEqual([
      { st_unlisted: 'unknown', st_hostless: 'unknown' },
      { st_unlisted: 'orphaned', st_hostless: 'orphaned' },
    ])
  })
})

describe('subagentSessionId', () => {
  test('keeps subtasks of two parents apart even when OmO gives them the same task id', () => {
    expect(subagentSessionId('parent-a', 'st_01a1cb0d')).not.toBe(subagentSessionId('parent-b', 'st_01a1cb0d'))
  })
})

describe('parseSubagentSessionId', () => {
  test('reads back the parent and task of a subagent session id and refuses a parent session id', () => {
    expect(parseSubagentSessionId(subagentSessionId('paseo-parent', 'st_01a1cb0d'))).toEqual({
      ok: true,
      value: { parentSessionId: 'paseo-parent', taskId: 'st_01a1cb0d' },
    })
    expect(parseSubagentSessionId('paseo-parent').ok).toBe(false)
  })
})

describe('toSubagentEvents', () => {
  const parent = { sessionId: 'paseo-parent', cwd: '/work' }

  test('opens the subagent with its state the first time a task appears, warning when it already looks gone', () => {
    expect(toSubagentEvents(parent, undefined, view('running', 'orphaned'))).toEqual([
      {
        type: 'session.opened',
        sessionId: 'task:paseo-parent:st_1',
        parentSessionId: 'paseo-parent',
        capabilities: ['session.can_stop_runtime'],
        restoration: 'parent',
        cwd: '/work',
        title: 'Count lines',
      },
      { type: 'session.turn', sessionId: 'task:paseo-parent:st_1', turnId: 'task:paseo-parent:st_1', state: 'started' },
      notice('liveness', 'warning', 'Disconnected', 'The process running this subtask is gone'),
    ])
    expect(toSubagentEvents(parent, undefined, view('completed')).map((event) => event.type)).toEqual([
      'session.opened',
      'session.turn',
    ])
  })

  test('ends the turn by the final status, stays quiet while it keeps running and clears the liveness notice', () => {
    expect(toSubagentEvents(parent, view('pending', 'orphaned'), view('running', 'orphaned'))).toEqual([])
    expect(toSubagentEvents(parent, view('running', 'orphaned'), view('lost'))).toEqual([
      {
        type: 'session.turn',
        sessionId: 'task:paseo-parent:st_1',
        turnId: 'task:paseo-parent:st_1',
        state: 'failed',
        error: { message: 'host died' },
      },
      {
        type: 'session.notice',
        sessionId: 'task:paseo-parent:st_1',
        notice: { id: 'liveness', severity: 'info', title: 'Running', dismissed: true },
      },
    ])
  })

  test('moves the liveness notice between not confirmed, disconnected and running', () => {
    expect(toSubagentEvents(parent, view('running', 'alive'), view('running', 'unknown'))).toEqual([
      notice('liveness', 'info', 'Not confirmed', 'Could not confirm that this subtask still runs'),
    ])
    expect(toSubagentEvents(parent, view('running', 'unknown'), view('running', 'orphaned'))).toEqual([
      notice('liveness', 'warning', 'Disconnected', 'The process running this subtask is gone'),
    ])
    expect(toSubagentEvents(parent, view('running', 'orphaned'), view('running', 'alive'))).toEqual([
      {
        type: 'session.notice',
        sessionId: 'task:paseo-parent:st_1',
        notice: { id: 'liveness', severity: 'info', title: 'Running', dismissed: true },
      },
    ])
  })

  test('shows a record it cannot read on the subagent and clears that once the record reads again', () => {
    const unreadable = { readable: false as const, taskId: 'st_1', reason: 'unknown status "zombie"' }
    expect(toSubagentEvents(parent, undefined, unreadable)).toEqual([
      expect.objectContaining({ type: 'session.opened', sessionId: 'task:paseo-parent:st_1' }),
      notice('unreadable', 'warning', 'Could not read this subtask', 'unknown status "zombie"'),
    ])
    expect(toSubagentEvents(parent, unreadable, unreadable)).toEqual([])
    expect(toSubagentEvents(parent, unreadable, view('running', 'alive'))).toEqual([
      { type: 'session.turn', sessionId: 'task:paseo-parent:st_1', turnId: 'task:paseo-parent:st_1', state: 'started' },
      {
        type: 'session.notice',
        sessionId: 'task:paseo-parent:st_1',
        notice: { id: 'unreadable', severity: 'info', title: 'Read this subtask again', dismissed: true },
      },
      {
        type: 'session.notice',
        sessionId: 'task:paseo-parent:st_1',
        notice: { id: 'liveness', severity: 'info', title: 'Running', dismissed: true },
      },
    ])
  })

  test('puts a record without a task id on the parent', () => {
    expect(toSubagentEvents(parent, undefined, { readable: false, reason: 'task has no task_id' })).toEqual([
      {
        type: 'session.notice',
        sessionId: 'paseo-parent',
        notice: {
          id: 'subtask-unreadable',
          severity: 'warning',
          title: 'Could not read a subtask',
          description: 'task has no task_id',
        },
      },
    ])
  })
})

const taskRecord: JsonObject = {
  task_id: 'st_1',
  parent_session_id: 'parent-1',
  status: 'running',
  execution_mode: 'process',
  background_mode: 'background',
  child_session_id: 'child-1',
  agent_type: 'explore',
  model: 'google/gemini-3.5-flash',
  task_summary: 'Count lines',
  live_progress: { activity: 'reading notes.txt' },
  created_at: '2026-11-11T02:00:00.000Z',
  updated_at: '2026-11-11T02:00:05.000Z',
}

function task(
  taskId: string,
  hosting: OmoTask['hosting'],
  status: OmoTask['status'],
  parentSessionId: string,
  createdAt = '2026-11-11T02:00:00.000Z',
): OmoTask {
  return { taskId, parentSessionId, status, hosting, createdAt, updatedAt: createdAt }
}

function view(status: OmoTask['status'], liveness?: TaskLiveness): TaskView {
  const base = { ...task('st_1', 'shard', status, 'p'), summary: 'Count lines', errorMessage: 'host died' }
  return { readable: true, task: base, ...(liveness ? { liveness } : {}) }
}

function notice(id: string, severity: 'info' | 'warning', title: string, description?: string) {
  return {
    type: 'session.notice' as const,
    sessionId: 'task:paseo-parent:st_1',
    notice: { id, severity, title, ...(description ? { description } : {}) },
  }
}
