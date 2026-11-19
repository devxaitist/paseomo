import { defineSubscription } from '@getpaseo/plugin'
import { z } from 'zod'

export type TaskLiveness = z.infer<typeof taskLivenessSchema>
export type DagRunStatus = z.infer<typeof dagRunStatusSchema>
export type DagNodeState = z.infer<typeof dagNodeStateSchema>
export type DagNode = z.infer<typeof dagNodeSchema>
export type DagRun = z.infer<typeof dagRunSchema>
export type BoardRunSummary = z.infer<typeof boardRunSummarySchema>
export type BoardList = z.infer<typeof boardListSchema>
export type BoardRun = z.infer<typeof boardRunSchema>

export const boardRunsSubscription = defineSubscription({
  name: 'board.runs',
  input: z.object({ directory: z.string() }),
  event: z.lazy(() => boardListSchema),
})
export const boardRunSubscription = defineSubscription({
  name: 'board.run',
  input: z.object({ directory: z.string(), runId: z.string().regex(/^[\w.-]+$/) }),
  event: z.lazy(() => boardRunSchema),
})

const taskLivenessSchema = z.enum(['alive', 'orphaned', 'unknown'])
const dagRunStatusSchema = z.enum(['pending', 'running', 'paused', 'completed', 'failed', 'cancelled'])
const dagNodeStateSchema = z.enum([
  'pending',
  'scheduled',
  'running',
  'paused',
  'completed',
  'failed',
  'cancelled',
  'skipped',
])
const dagNodeSchema = z.object({
  id: z.string(),
  label: z.string(),
  prompt: z.string(),
  state: dagNodeStateSchema,
  dependsOn: z.array(z.string()),
  route: z.object({
    kind: z.string(),
    agent: z.string().optional(),
    category: z.string().optional(),
    model: z.string().optional(),
  }),
  taskId: z.string().optional(),
  attempt: z.number(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  output: z.string().optional(),
  failure: z.string().optional(),
  runtimeMs: z.number().optional(),
  tokensPerSecond: z.number().optional(),
  costUsd: z.number().optional(),
})
const dagRunSchema = z.object({
  runId: z.string(),
  name: z.string(),
  status: dagRunStatusSchema,
  parentSessionId: z.string(),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  waves: z.array(z.object({ index: z.number(), nodeIds: z.array(z.string()) })),
  edges: z.array(z.object({ from: z.string(), to: z.string() })),
  nodes: z.array(dagNodeSchema),
})
const boardRunSummarySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('run'),
    runId: z.string(),
    name: z.string(),
    status: dagRunStatusSchema,
    createdAt: z.string(),
  }),
  z.object({ kind: z.literal('unreadable'), runId: z.string(), reason: z.string() }),
])
const boardListSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('runs'), runs: z.array(boardRunSummarySchema) }),
  z.object({ kind: z.literal('unavailable'), reason: z.string() }),
])
const boardRunSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('run'),
    run: dagRunSchema,
    nodeLiveness: z.record(z.string(), taskLivenessSchema),
    parentAgentId: z.string().optional(),
    truncatedOutputNodeIds: z.array(z.string()),
  }),
  z.object({ kind: z.literal('unreadable'), runId: z.string(), reason: z.string() }),
  z.object({ kind: z.literal('missing'), runId: z.string() }),
  z.object({ kind: z.literal('unavailable'), reason: z.string() }),
])
