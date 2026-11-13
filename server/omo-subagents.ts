import type * as fsPromises from 'node:fs/promises'
import { join } from 'node:path'
import type { ProviderEvent } from '@getpaseo/plugin/server/provider'
import type { JsonValue } from '@getpaseo/protocol/agent-types'
import { match } from 'ts-pattern'
import { asJsonObject, parseJsonText } from './json'
import { type ConnectSocket, connectOmoHost, readOmoAnswer } from './omo-channel'
import { shardSocketPath } from './omo-paths'
import { failRunningToolCalls, parseOmoSessionFile, toTimelineItems } from './omo-session-file'
import {
  activeTaskStatuses,
  findTaskLiveness,
  type HostSessions,
  type OmoTask,
  type ParentLiveness,
  parseOmoTask,
  parseWorkerSessions,
  subagentSessionId,
  type TaskView,
  toSubagentEvents,
} from './omo-task'

export type SubagentFs = Pick<typeof fsPromises, 'readdir' | 'readFile' | 'stat' | 'lstat' | 'open'>
export type OmoSubagents = { update(tasks: JsonValue[]): void; mayHaveLiveTasks(): boolean; close(): void }

export async function listOmoHostSessions(
  connect: ConnectSocket,
  fs: Pick<typeof fsPromises, 'lstat' | 'open'>,
  agentDir: string,
  parentSessionId: string,
): Promise<HostSessions> {
  const connected = await connectOmoHost(connect, fs, shardSocketPath(agentDir, parentSessionId), agentDir)
  if (!connected.ok) {
    return match(connected.error)
      .with({ kind: 'unreachable' }, (): HostSessions => ({ kind: 'unreachable' }))
      .with(
        { kind: 'host_identity_unproven' },
        (): HostSessions => ({ kind: 'unknown', reason: 'host identity unproven' }),
      )
      .with({ kind: 'unsafe_key_record' }, ({ reason }): HostSessions => ({ kind: 'unknown', reason }))
      .with(
        { kind: 'request_failed' },
        ({ command, error }): HostSessions => ({
          kind: 'unknown',
          reason: `${command}: ${error.kind === 'failed' ? error.reason : 'host closed'}`,
        }),
      )
      .with(
        { kind: 'response_unreadable' },
        ({ command, reason }): HostSessions => ({
          kind: 'unknown',
          reason: `${command}: ${reason}`,
        }),
      )
      .exhaustive()
  }
  const channel = connected.value
  const workers = await readOmoAnswer(
    channel,
    { type: 'list_sessions', include_workers: true },
    parseWorkerSessions,
    hostQueryDeadlineMs,
  )
  await channel.close()
  if (workers.ok) return { kind: 'listed', workers: workers.value }
  return { kind: 'unknown', reason: `list_sessions: ${workers.error.kind}` }
}

export async function watchOmoSubagents(
  connect: ConnectSocket,
  fs: SubagentFs,
  parents: ParentLiveness,
  parent: { sessionId: string; cwd: string; omoSessionId: string; agentDir: string; projectDir: string },
  emit: (event: ProviderEvent) => void,
): Promise<OmoSubagents> {
  const tasks = new Map<string, OmoTask>()
  const views = new Map<string, TaskView>()
  const files = new Map<string, string>()
  const conversationFailures = new Map<string, string>()
  let hosts = new Map<string, HostSessions>()
  let hostQuery: Promise<void> | undefined
  let hostQueryStartedAt = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let ticks = 0
  let busy = false
  let closed = false

  const publish = (key: string, next: TaskView) => {
    for (const event of toSubagentEvents(parent, views.get(key), next)) emit(event)
    if (key !== '') views.set(key, next)
  }
  const judge = () => {
    const readable = [...tasks.values()]
    const liveness = findTaskLiveness(readable, parents, hosts, new Date())
    for (const task of readable) {
      const judged = liveness.get(task.taskId)
      publish(task.taskId, { readable: true, task, ...(judged ? { liveness: judged } : {}) })
    }
  }
  const queryHost = () => {
    if (!hostQuery) {
      hostQueryStartedAt = Date.now()
      hostQuery = listOmoHostSessions(connect, fs, parent.agentDir, parent.omoSessionId)
        .then((found) => {
          hosts = new Map([[parent.omoSessionId, found]])
        })
        .finally(() => {
          hostQuery = undefined
        })
    }
    return hostQuery
  }
  const runningShardTasks = () => [...tasks.values()].filter((task) => task.hosting === 'shard' && isActive(task))
  const showConversationFailure = (taskId: string, reason: string | undefined) => {
    if (conversationFailures.get(taskId) === reason) return
    const sessionId = subagentSessionId(parent.sessionId, taskId)
    if (reason === undefined) {
      conversationFailures.delete(taskId)
      emit({
        type: 'session.notice',
        sessionId,
        notice: { id: 'conversation', severity: 'info', title: 'Conversation shown', dismissed: true },
      })
      return
    }
    conversationFailures.set(taskId, reason)
    emit({
      type: 'session.notice',
      sessionId,
      notice: {
        id: 'conversation',
        severity: 'warning',
        title: 'Could not show the conversation',
        description: reason,
      },
    })
  }
  const showConversation = async (task: OmoTask) => {
    const dir = join(parent.projectDir, 'senpi-task', 'children', task.taskId, 'sessions', task.taskId)
    const names = await fs.readdir(dir).then(
      (found) => found.filter((name) => name.endsWith('.jsonl')),
      (): string[] => [],
    )
    const name = names.sort().at(-1)
    if (!name) {
      if (!isActive(task)) showConversationFailure(task.taskId, 'The conversation file of this subtask is missing')
      return
    }
    const path = join(dir, name)
    try {
      const stat = await fs.stat(path)
      const active = isActive(task)
      const version = `${stat.size}:${stat.mtimeMs}:${active}`
      if (files.get(task.taskId) === version) return
      files.set(task.taskId, version)
      const entries = parseOmoSessionFile(await fs.readFile(path, 'utf8'))
      if (!entries.ok) return showConversationFailure(task.taskId, entries.error.reason)
      showConversationFailure(task.taskId, undefined)
      const items = toTimelineItems(entries.value)
      for (const item of active ? items : failRunningToolCalls(items, 'The subtask ended before the tool finished'))
        emit({ type: 'timeline.item', sessionId: subagentSessionId(parent.sessionId, task.taskId), item })
    } catch (error) {
      showConversationFailure(task.taskId, error instanceof Error ? error.message : String(error))
    }
  }
  const schedule = () => {
    const active = [...tasks.values()].some(isActive)
    if (closed || !active) {
      clearInterval(timer)
      timer = undefined
    } else if (!timer) {
      timer = setInterval(() => void tick(), tickMs)
    }
  }
  const tick = async () => {
    if (busy) return
    busy = true
    ticks += 1
    if (ticks % hostQueryEveryTicks === 0 && runningShardTasks().length > 0) await queryHost()
    judge()
    for (const task of [...tasks.values()].filter(isActive)) await showConversation(task)
    busy = false
  }
  const accept = (values: JsonValue[], source: 'scan' | 'event'): OmoTask[] => {
    const changed: OmoTask[] = []
    for (const value of values) {
      const item = asJsonObject(value)
      const parsed = parseOmoTask(
        source === 'event' && item && item.parent_session_id === undefined
          ? { ...item, parent_session_id: parent.omoSessionId }
          : value,
      )
      if (parsed.ok) {
        if (parsed.value.parentSessionId !== parent.omoSessionId) continue
        tasks.set(parsed.value.taskId, parsed.value)
        changed.push(parsed.value)
        continue
      }
      if (source === 'scan') {
        console.warn(`paseomo: skipped a task record: ${parsed.error.reason}`)
        continue
      }
      const taskId = item?.task_id
      if (typeof taskId !== 'string') {
        publish('', { readable: false, reason: parsed.error.reason })
        continue
      }
      tasks.delete(taskId)
      publish(taskId, { readable: false, taskId, reason: parsed.error.reason })
    }
    return changed
  }

  const taskDir = join(parent.projectDir, 'senpi-task', 'tasks')
  const recordNames = await fs.readdir(taskDir).then(
    (names) => names.filter((name) => name.endsWith('.json')),
    (): string[] => [],
  )
  const records = await Promise.all(
    recordNames.map((name) =>
      fs.readFile(join(taskDir, name), 'utf8').then(
        (text) => {
          const parsed = parseJsonText(text)
          return parsed.ok ? parsed.value : null
        },
        () => null,
      ),
    ),
  )
  const started = accept(records, 'scan')
  if (runningShardTasks().length > 0) await queryHost()
  judge()
  for (const task of started) await showConversation(task)
  schedule()

  return {
    update: (values) => {
      void (async () => {
        const changed = accept(values, 'event')
        const listed = hosts.get(parent.omoSessionId)
        const unlisted = runningShardTasks().some(
          (task) => listed?.kind !== 'listed' || !listed.workers.some((worker) => worker.taskId === task.taskId),
        )
        if (unlisted && Date.now() - hostQueryStartedAt >= tickMs) await queryHost()
        judge()
        for (const task of changed) await showConversation(task)
        schedule()
      })()
    },
    mayHaveLiveTasks: () =>
      [...tasks.values()].some((task) => {
        if (!isActive(task)) return false
        const view = views.get(task.taskId)
        return !(view?.readable === true && view.liveness === 'orphaned')
      }),
    close: () => {
      closed = true
      judge()
      schedule()
    },
  }
}

const tickMs = 2000
const hostQueryEveryTicks = 15
const hostQueryDeadlineMs = 10_000

function isActive(task: OmoTask): boolean {
  return activeTaskStatuses.includes(task.status)
}
