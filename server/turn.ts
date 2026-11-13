import type { ProviderEvent } from '@getpaseo/plugin/server/provider'
import { match } from 'ts-pattern'
import { describeOmoClose } from './omo-channel'
import type { SessionInput } from './session-input'

export type TurnState =
  | { kind: 'idle'; sessionId: string; nextTurnSeq: number }
  | {
      kind: 'running'
      sessionId: string
      nextTurnSeq: number
      turnId: string
      origin: TurnOrigin
      ending?: TurnEnding
    }

export function applyToTurn(state: TurnState, input: SessionInput): { state: TurnState; events: ProviderEvent[] } {
  const { sessionId, nextTurnSeq } = state
  const unchanged = { state, events: [] }
  const start = (origin: TurnOrigin) => {
    const turnId = `turn-${nextTurnSeq}`
    const running: TurnState = { kind: 'running', sessionId, nextTurnSeq: nextTurnSeq + 1, turnId, origin }
    const started: ProviderEvent = { type: 'session.turn', sessionId, turnId, state: 'started' }
    return { running, turnId, started }
  }
  const finish = (turnId: string, ending: TurnEnding | { kind: 'completed' }) => {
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
    const idle: TurnState = { kind: 'idle', sessionId, nextTurnSeq }
    return { state: idle, events: [turn] }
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
      if (
        state.kind !== 'running' ||
        state.origin.kind !== 'prompt' ||
        state.origin.clientMessageId !== clientMessageId
      ) {
        return match(error)
          .with({ kind: 'closed' }, () => unchanged)
          .with({ kind: 'failed' }, ({ reason }) => {
            const notDelivered: ProviderEvent = {
              type: 'timeline.item',
              sessionId,
              item: {
                type: 'error',
                id: `prompt:${clientMessageId}:error`,
                message: `Message was not delivered: ${reason}`,
              },
            }
            return { state, events: [notDelivered] }
          })
          .exhaustive()
      }
      const message = match(error)
        .with({ kind: 'closed' }, () => 'OmO closed before accepting the prompt')
        .with({ kind: 'failed' }, ({ reason }) => reason)
        .exhaustive()
      return finish(state.turnId, { kind: 'failed', message })
    })
    .with({ kind: 'prompt_handled' }, ({ clientMessageId }) =>
      state.kind === 'running' && state.origin.kind === 'prompt' && state.origin.clientMessageId === clientMessageId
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
        .with({ type: 'agent_end' }, ({ stopReason, errorMessage, willRetry }) => {
          if (state.kind !== 'running' || willRetry) return unchanged
          const ending = match(stopReason)
            .with('error', (): TurnEnding | undefined => ({ kind: 'failed', message: errorMessage }))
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
      if (state.kind !== 'running') return unchanged
      return finish(state.turnId, { kind: 'failed', message: describeOmoClose(close) })
    })
    .with({ kind: 'ui_answered' }, { kind: 'ui_timed_out' }, () => unchanged)
    .exhaustive()
}

type TurnOrigin = { kind: 'prompt'; clientMessageId: string } | { kind: 'autonomous' }
type TurnEnding = { kind: 'failed'; message?: string } | { kind: 'canceled' }
