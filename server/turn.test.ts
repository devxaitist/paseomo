import { describe, expect, test } from 'bun:test'
import type { ProviderEvent } from '@getpaseo/plugin/server/provider'
import type { SessionInput } from './session-input'
import { applyToTurn, type TurnState } from './turn'

describe('applyToTurn', () => {
  test('accepts a prompt as a new turn and steers a prompt sent while a turn runs', () => {
    const { events, state } = run(idle, [prompt('m1'), prompt('m2')])
    expect(events).toEqual([
      {
        type: 'session.prompt_result',
        sessionId: 's',
        clientMessageId: 'm1',
        result: { type: 'turn', turnId: 'turn-1' },
      },
      { type: 'session.turn', sessionId: 's', turnId: 'turn-1', state: 'started' },
      {
        type: 'session.prompt_result',
        sessionId: 's',
        clientMessageId: 'm2',
        result: { type: 'steer', turnId: 'turn-1' },
      },
    ])
    expect(state.kind).toBe('running')
  })

  test('ends the turn only when OmO settles, with the outcome of the last run end', () => {
    const failed = run(idle, [prompt('m1'), end('error', '429 rate limited'), settled])
    expect(failed.events.at(-1)).toEqual({
      type: 'session.turn',
      sessionId: 's',
      turnId: 'turn-1',
      state: 'failed',
      error: { message: '429 rate limited' },
    })
    const retried = run(idle, [prompt('m1'), end('error', 'overloaded', true), end('stop'), settled])
    expect(retried.events.at(-1)).toEqual({
      type: 'session.turn',
      sessionId: 's',
      turnId: 'turn-1',
      state: 'completed',
    })
    const aborted = run(idle, [prompt('m1'), end('aborted'), settled])
    expect(aborted.events.at(-1)).toEqual({ type: 'session.turn', sessionId: 's', turnId: 'turn-1', state: 'canceled' })
    expect(aborted.state).toEqual({ kind: 'idle', sessionId: 's', nextTurnSeq: 2 })
  })

  test('opens an autonomous turn when OmO wakes up on its own', () => {
    const { events } = run(idle, [{ kind: 'omo_event', event: { type: 'agent_start' } }, settled])
    expect(events).toEqual([
      { type: 'session.turn', sessionId: 's', turnId: 'turn-1', state: 'started' },
      { type: 'session.turn', sessionId: 's', turnId: 'turn-1', state: 'completed' },
    ])
  })

  test('shows a rejected steer as an error and leaves the turn running', () => {
    const { events, state } = run(idle, [
      prompt('m1'),
      prompt('m2'),
      prompt('m3'),
      { kind: 'prompt_failed', clientMessageId: 'm2', error: { kind: 'failed', reason: 'turn_conflict' } },
      { kind: 'prompt_failed', clientMessageId: 'm3', error: { kind: 'closed' } },
    ])
    expect(events.slice(4)).toEqual([
      {
        type: 'timeline.item',
        sessionId: 's',
        item: { type: 'error', id: 'prompt:m2:error', message: 'Message was not delivered: turn_conflict' },
      },
    ])
    expect(state.kind).toBe('running')
  })

  test('keeps the running turn when a command steered into it was handled by OmO', () => {
    const { state } = run(idle, [prompt('m1'), prompt('m2'), { kind: 'prompt_handled', clientMessageId: 'm2' }])
    expect(state).toMatchObject({ kind: 'running', turnId: 'turn-1' })
  })

  test('fails the running turn when the prompt request fails or OmO exits', () => {
    const rejected = run(idle, [
      prompt('m1'),
      { kind: 'prompt_failed', clientMessageId: 'm1', error: { kind: 'failed', reason: 'timeout' } },
    ])
    expect(rejected.events.at(-1)).toMatchObject({ state: 'failed', error: { message: 'timeout' } })
    const exited = run(idle, [
      prompt('m1'),
      { kind: 'channel_closed', close: { kind: 'exited', code: 1, stderrTail: 'boom' } },
    ])
    expect(exited.events.at(-1)).toMatchObject({ state: 'failed', error: { message: 'OmO exited with code 1: boom' } })
    expect(exited.state.kind).toBe('idle')
  })
})

const idle: TurnState = { kind: 'idle', sessionId: 's', nextTurnSeq: 1 }
const settled: SessionInput = { kind: 'omo_event', event: { type: 'agent_settled' } }

function prompt(clientMessageId: string): SessionInput {
  return { kind: 'prompt_sent', clientMessageId, text: 'hi' }
}

function end(stopReason: 'stop' | 'error' | 'aborted', errorMessage?: string, willRetry = false): SessionInput {
  return {
    kind: 'omo_event',
    event: { type: 'agent_end', stopReason, ...(errorMessage ? { errorMessage } : {}), willRetry },
  }
}

function run(state: TurnState, inputs: SessionInput[]): { state: TurnState; events: ProviderEvent[] } {
  return inputs.reduce(
    (acc, input) => {
      const next = applyToTurn(acc.state, input)
      return { state: next.state, events: [...acc.events, ...next.events] }
    },
    { state, events: [] as ProviderEvent[] },
  )
}
