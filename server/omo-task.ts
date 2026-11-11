import type { ProviderEvent } from '@getpaseo/plugin/server/provider'
import type { JsonValue } from '@getpaseo/protocol/agent-types'
import { match } from 'ts-pattern'
import type { ParseError, Result } from '../shared/result'
import { asJsonObject } from './json'

export type OmoTaskStatus =
  | 'pending'
  | 'running'
  | 'paused'
  | 'completed'
  | 'error'
  | 'cancelled'
  | 'interrupted'
  | 'lost'
export type OmoTaskHosting = 'parent' | 'shard'
export type OmoTask = {
  taskId: string
  parentSessionId: string
  status: OmoTaskStatus
  hosting: OmoTaskHosting
  childSessionId?: string
  agentType?: string
  category?: string
  model?: string
  summary?: string
  liveProgress?: string
  finalResponse?: string
  errorMessage?: string
  createdAt: string
  updatedAt: string
}
export type WorkerSession = { taskId: string; sessionPath: string; status: string }
export type HostSessions =
  | { kind: 'listed'; workers: WorkerSession[] }
  | { kind: 'unreachable' }
  | { kind: 'unknown'; reason: string }
export type ParentLiveness = ReadonlyMap<string, { kind: 'live'; since: string } | { kind: 'closed' }>
export type TaskLiveness = 'alive' | 'orphaned' | 'unknown'
export type TaskView =
  | { readable: true; task: OmoTask; liveness?: TaskLiveness }
  | { readable: false; taskId?: string; reason: string }

export function parseOmoTask(value: JsonValue): Result<OmoTask, ParseError> {
  const record = asJsonObject(value)
  if (!record) return { ok: false, error: { reason: 'task is not an object' } }
  const { task_id: taskId, parent_session_id: parentSessionId, created_at: createdAt, updated_at: updatedAt } = record
  if (typeof taskId !== 'string') return { ok: false, error: { reason: 'task has no task_id' } }
  if (typeof parentSessionId !== 'string') return { ok: false, error: { reason: `task ${taskId} has no parent` } }
  if (typeof createdAt !== 'string' || typeof updatedAt !== 'string') {
    return { ok: false, error: { reason: `task ${taskId} has no created_at or updated_at` } }
  }
  const status = taskStatuses.find((known) => known === record.status)
  if (!status) return { ok: false, error: { reason: `task ${taskId} has unknown status ${String(record.status)}` } }
  const hosting = hostingByExecutionMode.find(([mode]) => mode === record.execution_mode)?.[1]
  if (!hosting) {
    return {
      ok: false,
      error: { reason: `task ${taskId} has unknown execution_mode ${String(record.execution_mode)}` },
    }
  }
  return {
    ok: true,
    value: {
      taskId,
      parentSessionId,
      status,
      hosting,
      childSessionId: nonEmptyText(record.child_session_id),
      agentType: nonEmptyText(record.agent_type),
      category: nonEmptyText(record.category),
      model: nonEmptyText(record.model),
      summary: nonEmptyText(record.task_summary) ?? nonEmptyText(record.name),
      liveProgress: nonEmptyText(record.live_progress) ?? nonEmptyText(asJsonObject(record.live_progress)?.activity),
      finalResponse: nonEmptyText(record.final_response),
      errorMessage: nonEmptyText(record.error_message) ?? nonEmptyText(record.failure_reason),
      createdAt,
      updatedAt,
    },
  }
}

export function parseWorkerSessions(data: JsonValue): Result<WorkerSession[], ParseError> {
  const sessions = asJsonObject(data)?.sessions
  if (!Array.isArray(sessions)) return { ok: false, error: { reason: 'list_sessions answer has no sessions' } }
  return {
    ok: true,
    value: sessions.flatMap((value): WorkerSession[] => {
      const row = asJsonObject(value)
      const taskId = asJsonObject(row?.context)?.task_id
      if (row?.kind !== 'worker' || typeof taskId !== 'string' || typeof row.sessionPath !== 'string') return []
      return [{ taskId, sessionPath: row.sessionPath, status: typeof row.status === 'string' ? row.status : '' }]
    }),
  }
}

export function findTaskLiveness(
  tasks: OmoTask[],
  parents: ParentLiveness,
  hosts: ReadonlyMap<string, HostSessions>,
): ReadonlyMap<string, TaskLiveness> {
  const liveness = new Map<string, TaskLiveness>()
  for (const task of tasks) {
    if (task.status !== 'pending' && task.status !== 'running' && task.status !== 'paused') continue
    const value = match(task.hosting)
      .with('parent', (): TaskLiveness => {
        const parent = parents.get(task.parentSessionId)
        if (!parent) return 'unknown'
        if (parent.kind === 'closed') return 'orphaned'
        return Date.parse(task.createdAt) >= Date.parse(parent.since) ? 'alive' : 'orphaned'
      })
      .with('shard', (): TaskLiveness => {
        const host = hosts.get(task.parentSessionId)
        if (!host) return 'unknown'
        return match(host)
          .with({ kind: 'unreachable' }, (): TaskLiveness => 'orphaned')
          .with({ kind: 'unknown' }, (): TaskLiveness => 'unknown')
          .with({ kind: 'listed' }, ({ workers }): TaskLiveness => {
            if (workers.some((worker) => worker.taskId === task.taskId)) return 'alive'
            return task.status === 'running' ? 'orphaned' : 'unknown'
          })
          .exhaustive()
      })
      .exhaustive()
    liveness.set(task.taskId, value)
  }
  return liveness
}

export function toSubagentEvents(
  parent: { sessionId: string; cwd: string },
  previous: OmoTaskStatus | undefined,
  next: OmoTask,
): ProviderEvent[] {
  if (previous === next.status) return []
  const sessionId = `task:${next.taskId}`
  const opened: ProviderEvent[] =
    previous === undefined
      ? [
          {
            type: 'session.opened',
            sessionId,
            parentSessionId: parent.sessionId,
            capabilities: [],
            restoration: 'parent',
            cwd: parent.cwd,
            ...(next.summary ? { title: next.summary } : {}),
            ...(next.agentType ? { description: next.agentType } : {}),
          },
        ]
      : []
  const turn = (state: 'started' | 'completed' | 'failed' | 'canceled'): ProviderEvent => ({
    type: 'session.turn',
    sessionId,
    turnId: sessionId,
    state,
    ...(state === 'failed' ? { error: { message: next.errorMessage ?? next.status } } : {}),
  })
  const wasActive = previous === 'pending' || previous === 'running' || previous === 'paused'
  const state = match(next.status)
    .with('pending', 'running', 'paused', () => (wasActive ? undefined : turn('started')))
    .with('completed', () => turn('completed'))
    .with('error', 'interrupted', 'lost', () => turn('failed'))
    .with('cancelled', () => turn('canceled'))
    .exhaustive()
  return state ? [...opened, state] : opened
}

const taskStatuses: readonly OmoTaskStatus[] = [
  'pending',
  'running',
  'paused',
  'completed',
  'error',
  'cancelled',
  'interrupted',
  'lost',
]
const hostingByExecutionMode: readonly [string, OmoTaskHosting][] = [
  ['in-process', 'parent'],
  ['process', 'shard'],
]

function nonEmptyText(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}
