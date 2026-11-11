import { describe, expect, test } from 'bun:test'
import type { ProviderEvent, ProviderPermissionResponse } from '@getpaseo/plugin/server/provider'
import type { OmoUiReply, OmoUiRequest } from './omo-ui'
import { applyToPendingUi, type PendingUiState } from './pending-ui'
import type { SessionInput } from './session-input'

describe('applyToPendingUi', () => {
  test('shows a request as a permission card and keeps it until it ends', () => {
    const { events, state } = run(empty, [ask(question)])
    expect(events).toMatchObject([
      { type: 'session.permission', sessionId: 's', request: { id: 'q1', kind: 'question' } },
    ])
    expect([...state.requests.keys()]).toEqual(['q1'])
  })

  test('sends the first answer to OmO, closes the card and ignores a later answer', () => {
    const { events, replies, state } = run(empty, [
      ask(question),
      answered('q1', { behavior: 'allow', updatedInput: { answers: { Scope: 'Small' } } }),
      answered('q1', { behavior: 'deny' }),
    ])
    expect(replies).toEqual([
      { requestId: 'q1', response: { kind: 'answers', answers: { scope: { selected: ['Small'] } } } },
    ])
    expect(events.slice(1)).toEqual([resolved('q1')])
    expect(state.requests.size).toBe(0)
  })

  test('cancels the request when the answer cannot be read', () => {
    const { replies } = run(empty, [
      ask(select),
      answered('d1', { behavior: 'allow', updatedInput: { answers: { Pick: 'neither' } } }),
    ])
    expect(replies).toEqual([{ requestId: 'd1', response: { kind: 'cancelled' } }])
  })

  test('closes the card without a reply when OmO ends the request itself', () => {
    const { events, replies, state } = run(empty, [
      ask(question),
      ask(select),
      { kind: 'ui_timed_out', requestId: 'q1' },
      { kind: 'ui_timed_out', requestId: 'd1' },
      { kind: 'omo_event', event: { type: 'question_resolved', requestId: 'q1', outcome: 'timed_out' } },
    ])
    expect(events.slice(2)).toEqual([resolved('d1'), resolved('q1')])
    expect(replies).toEqual([])
    expect(state.requests.size).toBe(0)
  })

  test('closes every card when OmO goes away', () => {
    const { events, replies, state } = run(empty, [
      ask(question),
      ask(select),
      { kind: 'channel_closed', close: { kind: 'exited', code: 1 } },
    ])
    expect(events.slice(2)).toEqual([resolved('q1'), resolved('d1')])
    expect(replies).toEqual([])
    expect(state.requests.size).toBe(0)
  })
})

const empty: PendingUiState = { sessionId: 's', requests: new Map() }
const question: OmoUiRequest = {
  kind: 'question',
  id: 'q1',
  questions: [
    {
      id: 'scope',
      header: 'Scope',
      question: 'How big should the change be?',
      options: [{ label: 'Small' }, { label: 'Large' }],
      multiSelect: false,
    },
  ],
}
const select: OmoUiRequest = { kind: 'select', id: 'd1', title: 'Pick', options: ['left', 'right'], timeoutMs: 30000 }

function ask(request: OmoUiRequest): SessionInput {
  return { kind: 'omo_event', event: { type: 'ui_request', request } }
}

function answered(requestId: string, response: ProviderPermissionResponse): SessionInput {
  return { kind: 'ui_answered', requestId, response }
}

function resolved(permissionId: string): ProviderEvent {
  return { type: 'session.permission_resolved', sessionId: 's', permissionId }
}

function run(
  state: PendingUiState,
  inputs: SessionInput[],
): { state: PendingUiState; events: ProviderEvent[]; replies: OmoUiReply[] } {
  return inputs.reduce(
    (acc, input) => {
      const next = applyToPendingUi(acc.state, input)
      return { state: next.state, events: [...acc.events, ...next.events], replies: [...acc.replies, ...next.replies] }
    },
    { state, events: [] as ProviderEvent[], replies: [] as OmoUiReply[] },
  )
}
