import type { ProviderEvent } from '@getpaseo/plugin/server/provider'
import { match } from 'ts-pattern'
import { type OmoUiReply, type OmoUiRequest, parseUiResponse, toPermissionRequest } from './omo-ui'
import type { SessionInput } from './session-input'

export type PendingUiState = { sessionId: string; requests: ReadonlyMap<string, OmoUiRequest> }

export function applyToPendingUi(
  state: PendingUiState,
  input: SessionInput,
): { state: PendingUiState; events: ProviderEvent[]; replies: OmoUiReply[] } {
  const { sessionId, requests } = state
  const unchanged = { state, events: [], replies: [] }
  const resolved = (requestId: string): ProviderEvent => ({
    type: 'session.permission_resolved',
    sessionId,
    permissionId: requestId,
  })
  const settle = (requestId: string, replies: OmoUiReply[]) => {
    const rest = new Map(requests)
    rest.delete(requestId)
    return { state: { sessionId, requests: rest }, events: [resolved(requestId)], replies }
  }

  return match(input)
    .with({ kind: 'omo_event' }, ({ event }) =>
      match(event)
        .with({ type: 'ui_request' }, ({ request }) => {
          const asked: ProviderEvent = { type: 'session.permission', sessionId, request: toPermissionRequest(request) }
          const waiting = new Map(requests).set(request.id, request)
          return { state: { sessionId, requests: waiting }, events: [asked], replies: [] }
        })
        .with({ type: 'question_resolved' }, ({ requestId }) =>
          requests.has(requestId) ? settle(requestId, []) : unchanged,
        )
        .otherwise(() => unchanged),
    )
    .with({ kind: 'ui_answered' }, ({ requestId, response }) => {
      const request = requests.get(requestId)
      if (!request) return unchanged
      const parsed = parseUiResponse(request, response)
      return settle(requestId, [{ requestId, response: parsed.ok ? parsed.value : { kind: 'cancelled' } }])
    })
    .with({ kind: 'ui_timed_out' }, ({ requestId }) => {
      const request = requests.get(requestId)
      if (!request || request.kind === 'question') return unchanged
      return settle(requestId, [])
    })
    .with({ kind: 'channel_closed' }, () => ({
      state: { sessionId, requests: new Map<string, OmoUiRequest>() },
      events: [...requests.keys()].map(resolved),
      replies: [],
    }))
    .with(
      { kind: 'prompt_sent' },
      { kind: 'prompt_failed' },
      { kind: 'prompt_handled' },
      { kind: 'relaunched' },
      { kind: 'relaunch_failed' },
      () => unchanged,
    )
    .exhaustive()
}
