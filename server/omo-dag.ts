import type { JsonValue } from '@getpaseo/protocol/agent-types'
import type { DagNode, DagNodeState, DagRun, DagRunStatus } from '../shared/board'
import type { ParseError, Result } from '../shared/result'
import { asJsonObject, parseJsonText } from './json'
import { extractOmoErrorMessage } from './omo-error'

export function parseDagRun(text: string): Result<DagRun, ParseError> {
  const parsed = parseJsonText(text)
  if (!parsed.ok) return parsed
  const run = asJsonObject(parsed.value)
  if (!run) return { ok: false, error: { reason: 'run file is not an object' } }
  if (run.schemaVersion !== 1) {
    return { ok: false, error: { reason: `unsupported run schemaVersion ${String(run.schemaVersion)}` } }
  }
  const { runId, name, parentSessionId, createdAt } = run
  if (typeof runId !== 'string' || typeof parentSessionId !== 'string' || typeof createdAt !== 'string') {
    return { ok: false, error: { reason: 'run has no runId, parentSessionId or createdAt' } }
  }
  const status = runStatuses.find((known) => known === run.status)
  if (!status) return { ok: false, error: { reason: `run ${runId} has unknown status ${String(run.status)}` } }
  const nodes: DagNode[] = []
  for (const value of Array.isArray(run.nodes) ? run.nodes : []) {
    const node = parseDagNode(value)
    if (!node.ok) return { ok: false, error: { reason: `run ${runId}: ${node.error.reason}` } }
    nodes.push(node.value)
  }
  const waves = (Array.isArray(run.waves) ? run.waves : []).flatMap((value) => {
    const wave = asJsonObject(value)
    if (typeof wave?.index !== 'number' || !Array.isArray(wave.nodeIds)) return []
    return [{ index: wave.index, nodeIds: wave.nodeIds.filter((id) => typeof id === 'string') }]
  })
  const edges = (Array.isArray(run.edges) ? run.edges : []).flatMap((value) => {
    const edge = asJsonObject(value)
    return typeof edge?.from === 'string' && typeof edge.to === 'string' ? [{ from: edge.from, to: edge.to }] : []
  })
  return {
    ok: true,
    value: {
      runId,
      name: typeof name === 'string' ? name : runId,
      status,
      parentSessionId,
      createdAt,
      startedAt: nonEmptyText(run.startedAt),
      completedAt: nonEmptyText(run.completedAt),
      waves,
      edges,
      nodes,
    },
  }
}

const runStatuses: readonly DagRunStatus[] = ['pending', 'running', 'paused', 'completed', 'failed', 'cancelled']
const nodeStates: readonly DagNodeState[] = [
  'pending',
  'scheduled',
  'running',
  'paused',
  'completed',
  'failed',
  'cancelled',
  'skipped',
]

function parseDagNode(value: JsonValue): Result<DagNode, ParseError> {
  const node = asJsonObject(value)
  if (typeof node?.id !== 'string') return { ok: false, error: { reason: 'node has no id' } }
  const state = nodeStates.find((known) => known === node.state)
  if (!state) return { ok: false, error: { reason: `node ${node.id} has unknown state ${String(node.state)}` } }
  const route = asJsonObject(node.route)
  const stats = asJsonObject(node.runStats)
  const failure = nonEmptyText(asJsonObject(node.error)?.message)
  return {
    ok: true,
    value: {
      id: node.id,
      label: typeof node.label === 'string' ? node.label : node.id,
      prompt: typeof node.prompt === 'string' ? node.prompt : '',
      state,
      dependsOn: Array.isArray(node.dependsOn) ? node.dependsOn.filter((id) => typeof id === 'string') : [],
      route: {
        kind: typeof route?.kind === 'string' ? route.kind : 'unknown',
        agent: nonEmptyText(route?.agent),
        category: nonEmptyText(route?.category),
        model: nonEmptyText(route?.model),
      },
      taskId: nonEmptyText(node.taskId),
      attempt: typeof node.attempt === 'number' ? node.attempt : 0,
      startedAt: nonEmptyText(node.startedAt),
      completedAt: nonEmptyText(node.completedAt),
      output: nonEmptyText(node.output),
      failure: failure === undefined ? undefined : extractOmoErrorMessage(failure),
      runtimeMs: optionalNumber(stats?.runtime_ms),
      tokensPerSecond: optionalNumber(stats?.tokens_per_second),
      costUsd: optionalNumber(stats?.cost_usd),
    },
  }
}

function nonEmptyText(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function optionalNumber(value: JsonValue | undefined): number | undefined {
  return typeof value === 'number' ? value : undefined
}
