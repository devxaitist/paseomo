import type { ProviderEvent } from '@getpaseo/plugin/server/provider'
import { match } from 'ts-pattern'
import { describeOmoClose, describeOmoError } from './omo-channel'
import type { SessionInput } from './session-input'

export type TurnState =
  | { kind: 'idle'; sessionId: string; nextTurnSeq: number; relaunch: Relaunch }
  | {
      kind: 'running'
      sessionId: string
      nextTurnSeq: number
      relaunch: Relaunch
      turnId: string
      origin: TurnOrigin
      ending?: TurnEnding
    }

export function applyToTurn(state: TurnState, input: SessionInput): { state: TurnState; events: ProviderEvent[] } {
  const { sessionId, nextTurnSeq, relaunch } = state
  const unchanged = { state, events: [] }
  const start = (origin: TurnOrigin) => {
    const turnId = `turn-${sessionId}-${nextTurnSeq}`
    const running: TurnState = { kind: 'running', sessionId, nextTurnSeq: nextTurnSeq + 1, relaunch, turnId, origin }
    const started: ProviderEvent = { type: 'session.turn', sessionId, turnId, state: 'started' }
    return { running, turnId, started }
  }
  const finish = (turnId: string, ending: TurnEnding | { kind: 'completed' }, nextRelaunch: Relaunch = relaunch) => {
    const turn = match(ending)
      .with(
        { kind: 'failed' },
        ({ message }): ProviderEvent => ({
          type: 'session.turn',
          sessionId,
          turnId,
          state: 'failed',
          error: { message: message ?? 'OmO run failed' },
        }),
      )
      .with(
        { kind: 'completed' },
        { kind: 'canceled' },
        ({ kind }): ProviderEvent => ({
          type: 'session.turn',
          sessionId,
          turnId,
          state: kind,
        }),
      )
      .exhaustive()
    const idle: TurnState = { kind: 'idle', sessionId, nextTurnSeq, relaunch: nextRelaunch }
    return { state: idle, events: [turn] }
  }
  const withStaleNote = (message: string) => (relaunch === 'pending' ? `${message}\n\n${staleOmoNote}` : message)
  const isRunningPrompt = (clientMessageId: string) =>
    state.kind === 'running' && state.origin.kind === 'prompt' && state.origin.clientMessageId === clientMessageId
  const notDelivered = (clientMessageId: string, message: string) => {
    const item: ProviderEvent = {
      type: 'timeline.item',
      sessionId,
      item: { type: 'error', id: `prompt:${clientMessageId}:error`, message: `Message was not delivered: ${message}` },
    }
    return { state, events: [item] }
  }

  return match(input)
    .with({ kind: 'prompt_sent' }, ({ clientMessageId }) => {
      if (state.kind === 'running') {
        const steer: ProviderEvent = {
          type: 'session.prompt_result',
          sessionId,
          clientMessageId,
          result: { type: 'steer', turnId: state.turnId },
        }
        return { state, events: [steer] }
      }
      const { running, turnId, started } = start({ kind: 'prompt', clientMessageId })
      const accepted: ProviderEvent = {
        type: 'session.prompt_result',
        sessionId,
        clientMessageId,
        result: { type: 'turn', turnId },
      }
      return { state: running, events: [accepted, started] }
    })
    .with({ kind: 'prompt_failed' }, ({ clientMessageId, error }) => {
      if (state.kind !== 'running' || !isRunningPrompt(clientMessageId)) {
        return match(error)
          .with({ kind: 'closed' }, () => unchanged)
          .with({ kind: 'failed' }, ({ reason }) => notDelivered(clientMessageId, withStaleNote(reason)))
          .exhaustive()
      }
      const message = match(error)
        .with({ kind: 'closed' }, () => 'OmO closed before accepting the prompt')
        .with({ kind: 'failed' }, ({ reason }) => reason)
        .exhaustive()
      return finish(state.turnId, { kind: 'failed', message: withStaleNote(message) })
    })
    .with({ kind: 'prompt_handled' }, ({ clientMessageId }) =>
      state.kind === 'running' && isRunningPrompt(clientMessageId)
        ? finish(state.turnId, { kind: 'completed' })
        : unchanged,
    )
    .with({ kind: 'omo_event' }, ({ event }) =>
      match(event)
        .with({ type: 'agent_start' }, () => {
          if (state.kind === 'running') return unchanged
          const { running, started } = start({ kind: 'autonomous' })
          return { state: running, events: [started] }
        })
        .with({ type: 'agent_end' }, ({ stopReason, errorMessage, policyRefusal, willRetry }) => {
          if (state.kind !== 'running' || willRetry) return unchanged
          if (stopReason === 'error' && policyRefusal) {
            const refused: TurnEnding = { kind: 'failed', message: describeRefusal(errorMessage, relaunch) }
            const nextRelaunch: Relaunch = relaunch === 'unavailable' ? 'unavailable' : 'pending'
            return { state: { ...state, relaunch: nextRelaunch, ending: refused }, events: [] }
          }
          const failed = errorMessage ?? 'OmO run failed'
          const ending = match(stopReason)
            .with('error', (): TurnEnding | undefined => ({
              kind: 'failed',
              message: state.origin.kind === 'prompt' ? withStaleNote(failed) : failed,
            }))
            .with('aborted', (): TurnEnding | undefined => ({ kind: 'canceled' }))
            .with('stop', 'other', (): TurnEnding | undefined => undefined)
            .exhaustive()
          return { state: { ...state, ending }, events: [] }
        })
        .with({ type: 'agent_settled' }, () => {
          if (state.kind !== 'running') return unchanged
          return finish(state.turnId, state.ending ?? { kind: 'completed' })
        })
        .otherwise(() => unchanged),
    )
    .with({ kind: 'channel_closed' }, ({ close }) => {
      const nextRelaunch: Relaunch = relaunch === 'pending' ? 'not_needed' : relaunch
      if (state.kind !== 'running') return { state: { ...state, relaunch: nextRelaunch }, events: [] }
      return finish(state.turnId, { kind: 'failed', message: describeOmoClose(close) }, nextRelaunch)
    })
    .with({ kind: 'relaunched' }, () =>
      relaunch === 'pending' ? { state: { ...state, relaunch: 'not_needed' as const }, events: [] } : unchanged,
    )
    .with({ kind: 'relaunch_failed' }, ({ clientMessageId, error }) => {
      const message = `Could not open OmO again after the refused turn: ${describeOmoError(error)}`
      if (state.kind !== 'running' || !isRunningPrompt(clientMessageId)) return notDelivered(clientMessageId, message)
      return finish(state.turnId, { kind: 'failed', message })
    })
    .with({ kind: 'ui_answered' }, { kind: 'ui_timed_out' }, () => unchanged)
    .exhaustive()
}

type Relaunch = 'unavailable' | 'not_needed' | 'pending'
type TurnOrigin = { kind: 'prompt'; clientMessageId: string } | { kind: 'autonomous' }
type TurnEnding = { kind: 'failed'; message?: string } | { kind: 'canceled' }

const staleOmoNote =
  'paseomo has to open OmO again after the refused turn, but OmO still holds work or did not say whether it does, so paseomo did not open it again. Send your message again when that work ends, or refresh the agent to open OmO again now.'

function describeRefusal(errorMessage: string | undefined, relaunch: Relaunch): string {
  const refused = errorMessage ?? 'The provider refused this turn under its usage policy.'
  const next =
    relaunch === 'unavailable'
      ? 'OmO left this turn out of the conversation. Send your message again.'
      : 'OmO left this turn out of the conversation. Send your message again; paseomo opens OmO again before sending it.'
  return `${refused}\n\n${next}`
}
