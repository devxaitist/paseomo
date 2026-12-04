import type { JsonValue } from '@getpaseo/protocol/agent-types'
import type { ParseError, Result } from '../shared/result'
import { asJsonObject } from './json'
import type { OmoModelRef } from './omo-models'

export type OmoState = {
  sessionId: string
  sessionFile: string | null
  model: OmoModelRef | null
  thinkingLevel: string
  activity: 'busy' | 'idle' | 'unreported'
}

export function parseOmoState(data: JsonValue): Result<OmoState, ParseError> {
  const state = asJsonObject(data)
  if (!state) return { ok: false, error: { reason: 'get_state answer is not an object' } }
  const { sessionId, thinkingLevel } = state
  if (typeof sessionId !== 'string') return { ok: false, error: { reason: 'get_state answer has no sessionId' } }
  const sessionFile = state.sessionFile ?? null
  if (sessionFile !== null && typeof sessionFile !== 'string') {
    return { ok: false, error: { reason: 'get_state answer has a sessionFile that is not a path' } }
  }
  if (typeof thinkingLevel !== 'string')
    return { ok: false, error: { reason: 'get_state answer has no thinkingLevel' } }
  const busy = asJsonObject(state.activity)?.busy
  const activity: OmoState['activity'] = busy === true ? 'busy' : busy === false ? 'idle' : 'unreported'
  if (state.model === null) return { ok: true, value: { sessionId, sessionFile, model: null, thinkingLevel, activity } }
  const model = asJsonObject(state.model)
  if (typeof model?.provider !== 'string' || typeof model.id !== 'string') {
    return { ok: false, error: { reason: 'get_state answer has a model without provider and id' } }
  }
  return {
    ok: true,
    value: { sessionId, sessionFile, model: { provider: model.provider, id: model.id }, thinkingLevel, activity },
  }
}
