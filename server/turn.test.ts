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
        result: { type: 'turn', turnId: 'turn-s-1' },
      },
      { type: 'session.turn', sessionId: 's', turnId: 'turn-s-1', state: 'started' },
      {
        type: 'session.prompt_result',
        sessionId: 's',
        clientMessageId: 'm2',
        result: { type: 'steer', turnId: 'turn-s-1' },
      },
    ])
    expect(state.kind).toBe('running')
  })

  test('gives a session opened again for the same agent turn ids the earlier session did not use', () => {
    const [earlier, reopened] = ['s1', 's2'].map((sessionId) => run({ ...idle, sessionId }, [prompt('m1')]).state)
    expect(earlier).toMatchObject({ kind: 'running', turnId: 'turn-s1-1' })
    expect(reopened).toMatchObject({ kind: 'running', turnId: 'turn-s2-1' })
  })

  test('ends the turn only when OmO settles, with the outcome of the last run end', () => {
    const failed = run(idle, [prompt('m1'), end('error', '429 rate limited'), settled])
    expect(failed.events.at(-1)).toEqual({
      type: 'session.turn',
      sessionId: 's',
      turnId: 'turn-s-1',
      state: 'failed',
      error: { message: '429 rate limited' },
    })
    const retried = run(idle, [prompt('m1'), end('error', 'overloaded', true), end('stop'), settled])
    expect(retried.events.at(-1)).toEqual({
      type: 'session.turn',
      sessionId: 's',
      turnId: 'turn-s-1',
      state: 'completed',
    })
    const aborted = run(idle, [prompt('m1'), end('aborted'), settled])
    expect(aborted.events.at(-1)).toEqual({
      type: 'session.turn',
      sessionId: 's',
      turnId: 'turn-s-1',
      state: 'canceled',
    })
    expect(aborted.state).toEqual({ kind: 'idle', sessionId: 's', nextTurnSeq: 2, relaunch: 'not_needed' })
  })

  test('opens an autonomous turn when OmO wakes up on its own', () => {
    const { events } = run(idle, [{ kind: 'omo_event', event: { type: 'agent_start' } }, settled])
    expect(events).toEqual([
      { type: 'session.turn', sessionId: 's', turnId: 'turn-s-1', state: 'started' },
      { type: 'session.turn', sessionId: 's', turnId: 'turn-s-1', state: 'completed' },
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
    expect(state).toMatchObject({ kind: 'running', turnId: 'turn-s-1' })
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

  test('shows a refusal with how to go on and waits to open OmO again, but promises no reopen it cannot do', () => {
    const reopenable = run(idle, [prompt('m1'), refused('Claude refused this request (reasoning_extraction)'), settled])
    expect(reopenable.events.at(-1)).toMatchObject({
      state: 'failed',
      error: {
        message:
          'Claude refused this request (reasoning_extraction)\n\nOmO left this turn out of the conversation. Send your message again; paseomo opens OmO again before sending it.',
      },
    })
    expect(reopenable.state.relaunch).toBe('pending')
    const unsaved = run({ ...idle, relaunch: 'unavailable' }, [prompt('m1'), refused(), settled])
    expect(unsaved.events.at(-1)).toMatchObject({
      error: {
        message:
          'The provider refused this turn under its usage policy.\n\nOmO left this turn out of the conversation. Send your message again.',
      },
    })
    expect(unsaved.state.relaunch).toBe('unavailable')
  })

  test('says why a message failed on the OmO it did not open again, but not once OmO was opened again', () => {
    const pending: TurnState = { ...idle, relaunch: 'pending' }
    const note = /\n\npaseomo has to open OmO again after the refused turn, but OmO still holds work/
    const rejected = run(pending, [
      prompt('m2'),
      { kind: 'prompt_failed', clientMessageId: 'm2', error: { kind: 'failed', reason: 'block.thinking.length' } },
    ])
    expect(rejected.events.at(-1)).toMatchObject({ state: 'failed', error: { message: expect.stringMatching(note) } })
    const failedRun = run(pending, [prompt('m2'), end('error', 'overloaded'), settled])
    expect(failedRun.events.at(-1)).toMatchObject({ error: { message: expect.stringMatching(note) } })
    const reopened = run(pending, [
      { kind: 'relaunched' },
      prompt('m2'),
      { kind: 'prompt_failed', clientMessageId: 'm2', error: { kind: 'failed', reason: 'timeout' } },
    ])
    expect(reopened.events.at(-1)).toMatchObject({ error: { message: 'timeout' } })
    expect(reopened.state.relaunch).toBe('not_needed')
  })

  test('fails the message with the reason when OmO cannot be opened again, and keeps waiting to open it', () => {
    const { events, state } = run({ ...idle, relaunch: 'pending' }, [
      prompt('m2'),
      { kind: 'relaunch_failed', clientMessageId: 'm2', error: { kind: 'not_found', command: 'omo' } },
    ])
    expect(events.at(-1)).toMatchObject({
      state: 'failed',
      error: { message: 'Could not open OmO again after the refused turn: OmO was not found: omo' },
    })
    expect(state).toMatchObject({ kind: 'idle', relaunch: 'pending' })
  })

  test('stops waiting to open OmO again once OmO exits on its own, and fails the turn without the note', () => {
    const pending: TurnState = { ...idle, relaunch: 'pending' }
    const exit: SessionInput = { kind: 'channel_closed', close: { kind: 'exited', code: 1 } }
    expect(run(pending, [exit]).state.relaunch).toBe('not_needed')
    const running = run(pending, [prompt('m2'), exit])
    expect(running.events.at(-1)).toMatchObject({ error: { message: 'OmO exited with code 1' } })
    expect(running.state.relaunch).toBe('not_needed')
  })
})

const idle: TurnState = { kind: 'idle', sessionId: 's', nextTurnSeq: 1, relaunch: 'not_needed' }
const settled: SessionInput = { kind: 'omo_event', event: { type: 'agent_settled' } }

function prompt(clientMessageId: string): SessionInput {
  return { kind: 'prompt_sent', clientMessageId, text: 'hi' }
}

function end(stopReason: 'stop' | 'error' | 'aborted', errorMessage?: string, willRetry = false): SessionInput {
  return {
    kind: 'omo_event',
    event: {
      type: 'agent_end',
      stopReason,
      ...(errorMessage ? { errorMessage } : {}),
      policyRefusal: false,
      willRetry,
    },
  }
}

function refused(errorMessage?: string): SessionInput {
  return {
    kind: 'omo_event',
    event: {
      type: 'agent_end',
      stopReason: 'error',
      ...(errorMessage ? { errorMessage } : {}),
      policyRefusal: true,
      willRetry: false,
    },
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
