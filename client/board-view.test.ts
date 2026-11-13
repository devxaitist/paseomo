import { describe, expect, test } from 'bun:test'
import type { BoardRun, DagRun } from '../shared/board'
import { applyRpcAnswer, canStillChange, toBoardView } from './board-view'

describe('applyRpcAnswer', () => {
  test('keeps the last answer when a refresh fails and fails only when there is no earlier answer', () => {
    const first = applyRpcAnswer<string>({ kind: 'loading' }, { ok: true, value: 'runs at 10:00' })
    const once = applyRpcAnswer(first, { ok: false, error: 'timed out' })
    const twice = applyRpcAnswer(once, { ok: false, error: 'plugin stopped' })
    const back = applyRpcAnswer(twice, { ok: true, value: 'runs at 10:01' })
    expect([first, once, twice, back]).toEqual([
      { kind: 'loaded', value: 'runs at 10:00' },
      { kind: 'stale', value: 'runs at 10:00', reason: 'timed out' },
      { kind: 'stale', value: 'runs at 10:00', reason: 'plugin stopped' },
      { kind: 'loaded', value: 'runs at 10:01' },
    ])
    expect(applyRpcAnswer<string>({ kind: 'loading' }, { ok: false, error: 'timed out' })).toEqual({
      kind: 'failed',
      reason: 'timed out',
    })
  })
})

describe('canStillChange', () => {
  test('keeps reading a paused run and an answer that is not a run, and stops at a cancelled run', () => {
    const withStatus = (status: DagRun['status']) => {
      const answer = selectedRun(undefined).run.value
      if (answer.kind !== 'run') throw new Error(answer.kind)
      return { ...answer, run: { ...answer.run, status } }
    }
    expect([
      canStillChange(withStatus('paused')),
      canStillChange({ kind: 'unavailable', reason: 'Open an OmO agent once' }),
      canStillChange(withStatus('cancelled')),
    ]).toEqual([true, true, false])
  })
})

describe('toBoardView', () => {
  test('shows what the panel can draw before it has runs: no folder, loading, a failed call and OmO unavailable', () => {
    expect(toBoardView(null, loaded({ kind: 'runs', runs: [] }), undefined, now)).toEqual({ kind: 'no_directory' })
    expect(toBoardView('/work', { kind: 'loading' }, undefined, now)).toEqual({ kind: 'loading' })
    expect(toBoardView('/work', { kind: 'failed', reason: 'plugin stopped' }, undefined, now)).toEqual({
      kind: 'failed',
      reason: 'plugin stopped',
    })
    expect(
      toBoardView('/work', loaded({ kind: 'unavailable', reason: 'Open an OmO agent once' }), undefined, now),
    ).toEqual({ kind: 'unavailable', reason: 'Open an OmO agent once' })
  })

  test('lists runs in the order the daemon sent them, with their age, and keeps the ones it cannot read', () => {
    const view = toBoardView(
      '/work',
      loaded({
        kind: 'runs',
        runs: [
          { kind: 'unreadable', runId: 'dag_x', reason: 'unsupported run schemaVersion 9' },
          { kind: 'run', runId: 'dag_1', name: 'notes DAG', status: 'running', createdAt: '2026-11-11T02:55:30.000Z' },
          { kind: 'run', runId: 'dag_0', name: 'old DAG', status: 'completed', createdAt: '2026-11-10T01:00:00.000Z' },
        ],
      }),
      undefined,
      now,
    )
    expect(view).toEqual({
      kind: 'list',
      rows: [
        { kind: 'unreadable', runId: 'dag_x', reason: 'unsupported run schemaVersion 9' },
        { kind: 'run', runId: 'dag_1', title: 'notes DAG', status: 'running', age: '4 min 30 s ago' },
        { kind: 'run', runId: 'dag_0', title: 'old DAG', status: 'completed', age: '1 d 2 h ago' },
      ],
    })
  })

  test('draws a run wave by wave with state, liveness, agent or category, model and time of each node', () => {
    const view = toBoardView('/work', loaded({ kind: 'runs', runs: [] }), selectedRun(undefined), now)
    if (view.kind !== 'run') throw new Error(view.kind)
    expect(view.columns).toEqual([
      {
        index: 0,
        nodes: [
          {
            id: 'count',
            label: 'Count lines',
            state: 'completed',
            agent: 'explore',
            model: 'google/gemini-3.5-flash',
            elapsed: '8 s',
          },
          {
            id: 'search',
            label: 'Search',
            state: 'running',
            liveness: 'orphaned',
            agent: 'quick',
            elapsed: '1 min 0 s',
          },
        ],
      },
      { index: 1, nodes: [{ id: 'combine', label: 'Combine', state: 'failed' }] },
    ])
    expect(view).not.toHaveProperty('detail')
    expect(view.parentAgentId).toBe('agent-7')
  })

  test('opens the detail of a node with its task, stats, failure, dependencies and output, saying when the output was cut', () => {
    const view = toBoardView('/work', loaded({ kind: 'runs', runs: [] }), selectedRun('count'), now)
    const failed = toBoardView('/work', loaded({ kind: 'runs', runs: [] }), selectedRun('combine'), now)
    if (view.kind !== 'run' || failed.kind !== 'run') throw new Error(`${view.kind} ${failed.kind}`)
    expect(view.detail).toEqual({
      id: 'count',
      label: 'Count lines',
      state: 'completed',
      agent: 'explore',
      model: 'google/gemini-3.5-flash',
      elapsed: '8 s',
      prompt: 'Count the lines in notes.txt.',
      attempt: 1,
      stats: ['Ran for 8 s', '250 tokens/s', '$0.0020'],
      dependencyLabels: [],
      output: { text: 'notes.txt has 3 lines.', truncated: false },
    })
    expect(failed.detail).toMatchObject({
      failure: 'Category "quick" has no usable model',
      dependencyLabels: ['Count lines', 'Search'],
      output: { text: 'Combined until it failed', truncated: true },
    })
  })

  test('shows the last runs with a warning when a refresh fails, but not over a screen that already says what is wrong', () => {
    const stale = <T>(value: T) => ({ kind: 'stale' as const, value, reason: 'timed out' })
    const list = toBoardView('/work', stale({ kind: 'runs' as const, runs: [] }), undefined, now)
    const run = toBoardView(
      '/work',
      loaded({ kind: 'runs', runs: [] }),
      { ...selectedRun(undefined), run: stale(selectedRun(undefined).run.value) },
      now,
    )
    const unavailable = toBoardView(
      '/work',
      loaded({ kind: 'runs', runs: [] }),
      { runId: 'dag_1', run: stale<BoardRun>({ kind: 'unavailable', reason: 'Open an OmO agent once' }) },
      now,
    )
    expect(list).toEqual({ kind: 'list', rows: [], refreshFailure: 'timed out' })
    expect(run).toMatchObject({ kind: 'run', runId: 'dag_1', refreshFailure: 'timed out' })
    expect(unavailable).toEqual({ kind: 'unavailable', reason: 'Open an OmO agent once' })
  })

  test('tells a selected run that disappeared from one it cannot read or cannot fetch', () => {
    const select = (run: BoardRun) => ({ runId: 'dag_1', run: loaded(run) })
    const list = loaded({ kind: 'runs' as const, runs: [] })
    expect(toBoardView('/work', list, select({ kind: 'missing', runId: 'dag_1' }), now)).toEqual({
      kind: 'run_missing',
      runId: 'dag_1',
    })
    expect(
      toBoardView('/work', list, select({ kind: 'unreadable', runId: 'dag_1', reason: 'bad state' }), now),
    ).toEqual({
      kind: 'run_unreadable',
      runId: 'dag_1',
      reason: 'bad state',
    })
    expect(
      toBoardView('/work', list, { runId: 'dag_1', run: { kind: 'failed', reason: 'daemon unreachable' } }, now),
    ).toEqual({ kind: 'failed', reason: 'daemon unreachable' })
  })
})

const now = new Date('2026-11-11T03:00:00.000Z')

function loaded<T>(value: T) {
  return { kind: 'loaded' as const, value }
}

function selectedRun(nodeId: string | undefined) {
  const run: DagRun = {
    runId: 'dag_1',
    name: 'notes DAG',
    status: 'running',
    parentSessionId: 'parent-1',
    createdAt: '2026-11-11T02:55:00.000Z',
    waves: [
      { index: 1, nodeIds: ['combine'] },
      { index: 0, nodeIds: ['count', 'search'] },
    ],
    edges: [],
    nodes: [
      {
        id: 'count',
        label: 'Count lines',
        prompt: 'Count the lines in notes.txt.',
        state: 'completed',
        dependsOn: [],
        route: { kind: 'agent', agent: 'explore', model: 'google/gemini-3.5-flash' },
        attempt: 1,
        startedAt: '2026-11-11T02:56:00.000Z',
        completedAt: '2026-11-11T02:56:09.000Z',
        output: 'notes.txt has 3 lines.',
        runtimeMs: 8000,
        tokensPerSecond: 250.4,
        costUsd: 0.002,
      },
      {
        id: 'search',
        label: 'Search',
        prompt: 'Search the notes.',
        state: 'running',
        dependsOn: [],
        route: { kind: 'category', category: 'quick' },
        attempt: 1,
        startedAt: '2026-11-11T02:59:00.000Z',
      },
      {
        id: 'combine',
        label: 'Combine',
        prompt: 'Combine.',
        state: 'failed',
        dependsOn: ['count', 'search'],
        route: { kind: 'agent' },
        attempt: 1,
        output: 'Combined until it failed',
        failure: 'Category "quick" has no usable model',
      },
    ],
  }
  return {
    runId: 'dag_1',
    run: loaded<BoardRun>({
      kind: 'run',
      run,
      nodeLiveness: { search: 'orphaned' },
      parentAgentId: 'agent-7',
      truncatedOutputNodeIds: ['combine'],
    }),
    ...(nodeId ? { nodeId } : {}),
  }
}
