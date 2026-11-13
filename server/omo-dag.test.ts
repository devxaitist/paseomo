import { describe, expect, test } from 'bun:test'
import { parseDagRun } from './omo-dag'

describe('parseDagRun', () => {
  test('reads waves, edges and the node details the board shows', () => {
    expect(parseDagRun(JSON.stringify(runFile))).toEqual({
      ok: true,
      value: {
        runId: 'dag_1',
        name: 'notes DAG',
        status: 'running',
        parentSessionId: 'parent-1',
        createdAt: '2026-11-11T02:00:00.000Z',
        startedAt: '2026-11-11T02:00:01.000Z',
        waves: [
          { index: 0, nodeIds: ['a', 'b'] },
          { index: 1, nodeIds: ['c'] },
        ],
        edges: [
          { from: 'a', to: 'c' },
          { from: 'b', to: 'c' },
        ],
        nodes: [
          {
            id: 'a',
            label: 'Count lines',
            prompt: 'Count the lines in notes.txt.',
            state: 'completed',
            dependsOn: [],
            route: { kind: 'agent', agent: 'explore', model: 'google/gemini-3.5-flash' },
            taskId: 'st_1',
            attempt: 1,
            startedAt: '2026-11-11T02:00:01.000Z',
            completedAt: '2026-11-11T02:00:09.000Z',
            output: 'notes.txt has 3 lines.',
            runtimeMs: 8000,
            tokensPerSecond: 250,
            costUsd: 0.02,
          },
          {
            id: 'b',
            label: 'Search',
            prompt: 'Search the notes.',
            state: 'failed',
            dependsOn: [],
            route: { kind: 'category', category: 'quick' },
            attempt: 1,
            completedAt: '2026-11-11T02:00:02.000Z',
            failure: '403 Request rejected for this model.',
          },
          {
            id: 'c',
            label: 'Combine',
            prompt: 'Combine the results.',
            state: 'paused',
            dependsOn: ['a', 'b'],
            route: { kind: 'agent', agent: 'explore', model: 'google/gemini-3.5-flash' },
            attempt: 0,
          },
        ],
      },
    })
  })

  test('refuses a run with an unknown schema version or node state', () => {
    expect(parseDagRun(JSON.stringify({ ...runFile, schemaVersion: 2 })).ok).toBe(false)
    const nodes = [{ ...runFile.nodes[0], state: 'waiting' }]
    expect(parseDagRun(JSON.stringify({ ...runFile, nodes })).ok).toBe(false)
  })
})

const runFile = {
  schemaVersion: 1,
  checkpointSeq: 7,
  runId: 'dag_1',
  runKey: 'notes-dag',
  name: 'notes DAG',
  parentSessionId: 'parent-1',
  status: 'running',
  createdAt: '2026-11-11T02:00:00.000Z',
  startedAt: '2026-11-11T02:00:01.000Z',
  waves: [
    { index: 0, nodeIds: ['a', 'b'] },
    { index: 1, nodeIds: ['c'] },
  ],
  edges: [
    { from: 'a', to: 'c' },
    { from: 'b', to: 'c' },
  ],
  nodes: [
    {
      id: 'a',
      label: 'Count lines',
      prompt: 'Count the lines in notes.txt.',
      route: { kind: 'agent', agent: 'explore', model: 'google/gemini-3.5-flash' },
      dependsOn: [],
      state: 'completed',
      attempt: 1,
      taskId: 'st_1',
      startedAt: '2026-11-11T02:00:01.000Z',
      completedAt: '2026-11-11T02:00:09.000Z',
      output: 'notes.txt has 3 lines.',
      runStats: { runtime_ms: 8000, tokens_per_second: 250, cost_usd: 0.02 },
    },
    {
      id: 'b',
      label: 'Search',
      prompt: 'Search the notes.',
      route: { kind: 'category', category: 'quick' },
      dependsOn: [],
      state: 'failed',
      attempt: 1,
      completedAt: '2026-11-11T02:00:02.000Z',
      error: {
        code: 'task_error',
        message: JSON.stringify({ error: { code: 403, message: 'Request rejected for this model.' } }),
        nodeId: 'b',
        at: '2026-11-11T02:00:02.000Z',
      },
    },
    {
      id: 'c',
      label: 'Combine',
      prompt: 'Combine the results.',
      route: { kind: 'agent', agent: 'explore', model: 'google/gemini-3.5-flash' },
      dependsOn: ['a', 'b'],
      state: 'paused',
      attempt: 0,
    },
  ],
}
