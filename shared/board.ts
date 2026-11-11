export type TaskLiveness = 'alive' | 'orphaned' | 'unknown'
export type DagRunStatus = 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled'
export type DagNodeState =
  | 'pending'
  | 'scheduled'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'skipped'
export type DagNode = {
  id: string
  label: string
  prompt: string
  state: DagNodeState
  dependsOn: string[]
  route: { kind: string; agent?: string; category?: string; model?: string }
  taskId?: string
  attempt: number
  startedAt?: string
  completedAt?: string
  output?: string
  runtimeMs?: number
  tokensPerSecond?: number
  costUsd?: number
}
export type DagRun = {
  runId: string
  name: string
  status: DagRunStatus
  parentSessionId: string
  createdAt: string
  startedAt?: string
  completedAt?: string
  waves: { index: number; nodeIds: string[] }[]
  edges: { from: string; to: string }[]
  nodes: DagNode[]
}
export type BoardRun =
  | { readable: true; run: DagRun; nodeLiveness: Record<string, TaskLiveness>; parentAgentId?: string }
  | { readable: false; runId: string; reason: string }
export type BoardEvent = { type: 'runs'; runs: BoardRun[] } | { type: 'run'; run: BoardRun }
