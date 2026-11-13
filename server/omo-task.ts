import type { ProviderEvent } from '@getpaseo/plugin/server/provider'
import type { JsonValue } from '@getpaseo/protocol/agent-types'
import { match } from 'ts-pattern'
import type { TaskLiveness } from '../shared/board'
import type { ParseError, Result } from '../shared/result'
import { asJsonObject } from './json'
import { extractOmoErrorMessage } from './omo-error'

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
export type ParentState = ({ kind: 'live'; since: string } | { kind: 'closed' }) & { agentId?: string }
export type ParentLiveness = ReadonlyMap<string, ParentState>

export const activeTaskStatuses: readonly OmoTaskStatus[] = ['pending', 'running', 'paused']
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
  const errorMessage = nonEmptyText(record.error_message) ?? nonEmptyText(record.failure_reason)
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
      errorMessage: errorMessage === undefined ? undefined : extractOmoErrorMessage(errorMessage),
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
  now: Date,
): ReadonlyMap<string, TaskLiveness> {
  const liveness = new Map<string, TaskLiveness>()
  for (const task of tasks) {
    if (!activeTaskStatuses.includes(task.status)) continue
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
        const starting = now.getTime() - Date.parse(task.createdAt) < shardStartGraceMs
        return match(host)
          .with({ kind: 'unreachable' }, (): TaskLiveness => (starting ? 'unknown' : 'orphaned'))
          .with({ kind: 'unknown' }, (): TaskLiveness => 'unknown')
          .with({ kind: 'listed' }, ({ workers }): TaskLiveness => {
            if (workers.some((worker) => worker.taskId === task.taskId)) return 'alive'
            return task.status === 'running' && !starting ? 'orphaned' : 'unknown'
          })
          .exhaustive()
      })
      .exhaustive()
    liveness.set(task.taskId, value)
  }
  return liveness
}

export function subagentSessionId(parentSessionId: string, taskId: string): string {
  return `${subagentSessionPrefix}${parentSessionId}:${taskId}`
}

export function parseSubagentSessionId(
  sessionId: string,
): Result<{ parentSessionId: string; taskId: string }, ParseError> {
  const rest = sessionId.startsWith(subagentSessionPrefix) ? sessionId.slice(subagentSessionPrefix.length) : ''
  const split = rest.lastIndexOf(':')
  if (split <= 0 || split === rest.length - 1) {
    return { ok: false, error: { reason: `${sessionId} is not a subtask session id` } }
  }
  return { ok: true, value: { parentSessionId: rest.slice(0, split), taskId: rest.slice(split + 1) } }
}

export function toSubagentEvents(
  parent: { sessionId: string; cwd: string },
  previous: TaskView | undefined,
  next: TaskView,
): ProviderEvent[] {
  const taskId = next.readable ? next.task.taskId : next.taskId
  if (taskId === undefined) {
    return [
      {
        type: 'session.notice',
        sessionId: parent.sessionId,
        notice: {
          id: 'subtask-unreadable',
          severity: 'warning',
          title: 'Could not read a subtask',
          ...(next.readable ? {} : { description: next.reason }),
        },
      },
    ]
  }
  const sessionId = subagentSessionId(parent.sessionId, taskId)
  const notice = (
    id: string,
    severity: 'info' | 'warning',
    title: string,
    description?: string,
    dismissed?: true,
  ): ProviderEvent => ({
    type: 'session.notice',
    sessionId,
    notice: { id, severity, title, ...(description ? { description } : {}), ...(dismissed ? { dismissed } : {}) },
  })
  const opened: ProviderEvent[] =
    previous === undefined
      ? [
          {
            type: 'session.opened',
            sessionId,
            parentSessionId: parent.sessionId,
            capabilities: ['session.can_stop_runtime'],
            restoration: 'parent',
            cwd: parent.cwd,
            ...(next.readable && next.task.summary ? { title: next.task.summary } : {}),
            ...(next.readable && next.task.agentType ? { description: next.task.agentType } : {}),
          },
        ]
      : []
  if (!next.readable) {
    if (previous?.readable === false && previous.reason === next.reason) return opened
    return [...opened, notice('unreadable', 'warning', 'Could not read this subtask', next.reason)]
  }

  const { task, liveness } = next
  const previousStatus = previous?.readable ? previous.task.status : undefined
  const turn = (state: 'started' | 'completed' | 'failed' | 'canceled'): ProviderEvent => ({
    type: 'session.turn',
    sessionId,
    turnId: sessionId,
    state,
    ...(state === 'failed' ? { error: { message: task.errorMessage ?? task.status } } : {}),
  })
  const wasActive = previousStatus !== undefined && activeTaskStatuses.includes(previousStatus)
  const turned =
    previousStatus === task.status
      ? undefined
      : match(task.status)
          .with('pending', 'running', 'paused', () => (wasActive ? undefined : turn('started')))
          .with('completed', () => turn('completed'))
          .with('error', 'interrupted', 'lost', () => turn('failed'))
          .with('cancelled', () => turn('canceled'))
          .exhaustive()
  const readAgain =
    previous?.readable === false ? [notice('unreadable', 'info', 'Read this subtask again', undefined, true)] : []
  const tracked = previous?.readable === true
  const previousLiveness = previous?.readable ? previous.liveness : undefined
  const noticeShown =
    (tracked && (previousLiveness === 'orphaned' || previousLiveness === 'unknown')) || readAgain.length > 0
  const livenessNotice = match(liveness)
    .with('orphaned', (value) =>
      tracked && previousLiveness === value
        ? []
        : [notice('liveness', 'warning', 'Disconnected', 'The process running this subtask is gone')],
    )
    .with('unknown', (value) =>
      tracked && previousLiveness === value
        ? []
        : [notice('liveness', 'info', 'Not confirmed', 'Could not confirm that this subtask still runs')],
    )
    .with('alive', undefined, () => (noticeShown ? [notice('liveness', 'info', 'Running', undefined, true)] : []))
    .exhaustive()
  return [...opened, ...(turned ? [turned] : []), ...readAgain, ...livenessNotice]
}

const shardStartGraceMs = 30_000
const subagentSessionPrefix = 'task:'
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
