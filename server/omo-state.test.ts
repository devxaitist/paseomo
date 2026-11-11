import { describe, expect, test } from 'bun:test'
import { parseOmoState } from './omo-state'

describe('parseOmoState', () => {
  test('reads the session file, model and thinking level, also from OmO started with --no-session and no model', () => {
    expect(
      parseOmoState({
        sessionFile: '/agent/sessions/a.jsonl',
        model: { provider: 'anthropic', id: 'claude-sonnet-9', name: 'Claude Sonnet 9' },
        thinkingLevel: 'high',
        isStreaming: false,
      }),
    ).toEqual({
      ok: true,
      value: {
        sessionFile: '/agent/sessions/a.jsonl',
        model: { provider: 'anthropic', id: 'claude-sonnet-9' },
        thinkingLevel: 'high',
      },
    })
    expect(parseOmoState({ model: null, thinkingLevel: 'off' })).toEqual({
      ok: true,
      value: { sessionFile: null, model: null, thinkingLevel: 'off' },
    })
  })

  test('refuses a state without a thinking level or with a model it cannot read', () => {
    expect(parseOmoState({ sessionFile: null, model: null }).ok).toBe(false)
    expect(parseOmoState({ sessionFile: null, model: { name: 'x' }, thinkingLevel: 'off' }).ok).toBe(false)
  })
})
