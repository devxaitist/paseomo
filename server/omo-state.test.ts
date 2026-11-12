import { describe, expect, test } from 'bun:test'
import { parseOmoState } from './omo-state'

describe('parseOmoState', () => {
  test('reads the session, file, model and thinking level, also from OmO started with --no-session and no model', () => {
    expect(
      parseOmoState({
        sessionId: 's-1',
        sessionFile: '/agent/sessions/a.jsonl',
        model: { provider: 'anthropic', id: 'claude-sonnet-9', name: 'Claude Sonnet 9' },
        thinkingLevel: 'high',
        isStreaming: false,
      }),
    ).toEqual({
      ok: true,
      value: {
        sessionId: 's-1',
        sessionFile: '/agent/sessions/a.jsonl',
        model: { provider: 'anthropic', id: 'claude-sonnet-9' },
        thinkingLevel: 'high',
      },
    })
    expect(parseOmoState({ sessionId: 's-2', model: null, thinkingLevel: 'off' })).toEqual({
      ok: true,
      value: { sessionId: 's-2', sessionFile: null, model: null, thinkingLevel: 'off' },
    })
  })

  test('refuses a state without a session id or thinking level, or with a model it cannot read', () => {
    expect(parseOmoState({ model: null, thinkingLevel: 'off' }).ok).toBe(false)
    expect(parseOmoState({ sessionId: 's-1', model: null }).ok).toBe(false)
    expect(parseOmoState({ sessionId: 's-1', model: { name: 'x' }, thinkingLevel: 'off' }).ok).toBe(false)
  })
})
