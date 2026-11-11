import { describe, expect, test } from 'bun:test'
import type { JsonObject } from './json'
import {
  findTaskLiveness,
  type HostSessions,
  type OmoTask,
  parseOmoTask,
  parseWorkerSessions,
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
})

describe('toSubagentEvents', () => {
  const parent = { sessionId: 'paseo-parent', cwd: '/work' }

  test('opens the subagent and starts its turn the first time a task appears', () => {
    expect(toSubagentEvents(parent, undefined, task('st_1', 'shard', 'running', 'p'))).toEqual([
      {
        type: 'session.opened',
        sessionId: 'task:st_1',
        parentSessionId: 'paseo-parent',
        capabilities: [],
        restoration: 'parent',
        cwd: '/work',
      },
      { type: 'session.turn', sessionId: 'task:st_1', turnId: 'task:st_1', state: 'started' },
    ])
  })

  test('ends the turn by the final status and stays quiet while the task keeps running', () => {
    expect(toSubagentEvents(parent, 'pending', task('st_1', 'shard', 'running', 'p'))).toEqual([])
    expect(
      toSubagentEvents(parent, 'running', { ...task('st_1', 'shard', 'lost', 'p'), errorMessage: 'host died' }),
    ).toEqual([
      {
        type: 'session.turn',
        sessionId: 'task:st_1',
        turnId: 'task:st_1',
        state: 'failed',
        error: { message: 'host died' },
      },
    ])
    expect(toSubagentEvents(parent, 'running', task('st_1', 'shard', 'cancelled', 'p'))).toEqual([
      { type: 'session.turn', sessionId: 'task:st_1', turnId: 'task:st_1', state: 'canceled' },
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
