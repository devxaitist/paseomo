import { match } from 'ts-pattern'
import type { BoardList, BoardRun, DagNode, DagNodeState, DagRunStatus, TaskLiveness } from '../shared/board'
import type { Result } from '../shared/result'

export type RpcState<T> =
  | { kind: 'loading' }
  | { kind: 'failed'; reason: string }
  | { kind: 'loaded'; value: T }
  | { kind: 'stale'; value: T; reason: string }
export type RunRow =
  | { kind: 'run'; runId: string; title: string; status: DagRunStatus; age: string }
  | { kind: 'unreadable'; runId: string; reason: string }
export type NodeCard = {
  id: string
  label: string
  state: DagNodeState
  liveness?: TaskLiveness
  agent?: string
  model?: string
  elapsed?: string
}
export type WaveColumn = { index: number; nodes: NodeCard[] }
export type NodeDetail = NodeCard & {
  prompt: string
  attempt: number
  stats: string[]
  dependencyLabels: string[]
  failure?: string
  output?: { text: string; truncated: boolean }
}
export type BoardView =
  | { kind: 'no_directory' }
  | { kind: 'loading' }
  | { kind: 'failed'; reason: string }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'list'; rows: RunRow[]; refreshFailure?: string }
  | {
      kind: 'run'
      runId: string
      title: string
      status: DagRunStatus
      columns: WaveColumn[]
      detail?: NodeDetail
      parentAgentId?: string
      refreshFailure?: string
    }
  | { kind: 'run_unreadable'; runId: string; reason: string }
  | { kind: 'run_missing'; runId: string }

export function applyRpcAnswer<T>(previous: RpcState<T>, answer: Result<T, string>): RpcState<T> {
  if (answer.ok) return { kind: 'loaded', value: answer.value }
  return match(previous)
    .with(
      { kind: 'loaded' },
      { kind: 'stale' },
      ({ value }): RpcState<T> => ({
        kind: 'stale',
        value,
        reason: answer.error,
      }),
    )
    .with({ kind: 'loading' }, { kind: 'failed' }, (): RpcState<T> => ({ kind: 'failed', reason: answer.error }))
    .exhaustive()
}

export function canStillChange(answer: BoardRun): boolean {
  return match(answer)
    .with({ kind: 'run' }, ({ run }) =>
      match(run.status)
        .with('pending', 'running', 'paused', () => true)
        .with('completed', 'failed', 'cancelled', () => false)
        .exhaustive(),
    )
    .with({ kind: 'missing' }, { kind: 'unreadable' }, { kind: 'unavailable' }, () => true)
    .exhaustive()
}

export function toBoardView(
  directory: string | null,
  list: RpcState<BoardList>,
  selected: { runId: string; run: RpcState<BoardRun>; nodeId?: string } | undefined,
  now: Date,
): BoardView {
  if (directory === null) return { kind: 'no_directory' }
  if (selected) {
    const { runId, run } = selected
    if (run.kind === 'loading' || run.kind === 'failed') return run
    const shown = run.value
    const refreshFailure = run.kind === 'stale' ? run.reason : undefined
    if (shown.kind === 'unavailable') return shown
    if (shown.kind === 'missing') return { kind: 'run_missing', runId }
    if (shown.kind === 'unreadable') return { kind: 'run_unreadable', runId, reason: shown.reason }
    const card = (node: DagNode): NodeCard => {
      const active = node.state === 'scheduled' || node.state === 'running' || node.state === 'paused'
      const end = node.completedAt ? Date.parse(node.completedAt) : active ? now.getTime() : undefined
      const elapsedMs =
        node.runtimeMs ?? (node.startedAt && end !== undefined ? end - Date.parse(node.startedAt) : undefined)
      const agent = node.route.agent ?? node.route.category
      const liveness = shown.nodeLiveness[node.id]
      return {
        id: node.id,
        label: node.label,
        state: node.state,
        ...(liveness ? { liveness } : {}),
        ...(agent ? { agent } : {}),
        ...(node.route.model ? { model: node.route.model } : {}),
        ...(elapsedMs === undefined ? {} : { elapsed: formatDuration(elapsedMs) }),
      }
    }
    const nodes = new Map(shown.run.nodes.map((node) => [node.id, node]))
    const columns = [...shown.run.waves]
      .sort((a, b) => a.index - b.index)
      .map((wave) => ({
        index: wave.index,
        nodes: wave.nodeIds.flatMap((id) => {
          const node = nodes.get(id)
          return node ? [card(node)] : []
        }),
      }))
    const picked = selected.nodeId === undefined ? undefined : nodes.get(selected.nodeId)
    const detail: NodeDetail | undefined = picked && {
      ...card(picked),
      prompt: picked.prompt,
      attempt: picked.attempt,
      stats: [
        ...(picked.runtimeMs === undefined ? [] : [`Ran for ${formatDuration(picked.runtimeMs)}`]),
        ...(picked.tokensPerSecond === undefined ? [] : [`${Math.round(picked.tokensPerSecond)} tokens/s`]),
        ...(picked.costUsd === undefined ? [] : [`$${picked.costUsd.toFixed(picked.costUsd < 0.01 ? 4 : 2)}`]),
      ],
      dependencyLabels: picked.dependsOn.flatMap((id) => {
        const dependency = nodes.get(id)
        return dependency ? [dependency.label] : []
      }),
      ...(picked.failure ? { failure: picked.failure } : {}),
      ...(picked.output
        ? { output: { text: picked.output, truncated: shown.truncatedOutputNodeIds.includes(picked.id) } }
        : {}),
    }
    return {
      kind: 'run',
      runId,
      title: shown.run.name,
      status: shown.run.status,
      columns,
      ...(detail ? { detail } : {}),
      ...(shown.parentAgentId ? { parentAgentId: shown.parentAgentId } : {}),
      ...(refreshFailure ? { refreshFailure } : {}),
    }
  }
  if (list.kind === 'loading' || list.kind === 'failed') return list
  if (list.value.kind === 'unavailable') return list.value
  return {
    kind: 'list',
    ...(list.kind === 'stale' ? { refreshFailure: list.reason } : {}),
    rows: list.value.runs.map(
      (run): RunRow =>
        run.kind === 'run'
          ? {
              kind: 'run',
              runId: run.runId,
              title: run.name,
              status: run.status,
              age: `${formatDuration(now.getTime() - Date.parse(run.createdAt))} ago`,
            }
          : run,
    ),
  }
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} min ${seconds % 60} s`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} h ${minutes % 60} min`
  return `${Math.floor(hours / 24)} d ${hours % 24} h`
}
