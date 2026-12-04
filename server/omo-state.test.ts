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
        activity: 'unreported',
      },
    })
    expect(parseOmoState({ sessionId: 's-2', model: null, thinkingLevel: 'off' })).toEqual({
      ok: true,
      value: { sessionId: 's-2', sessionFile: null, model: null, thinkingLevel: 'off', activity: 'unreported' },
    })
  })

  test('reads whether OmO still holds work, and takes a report it cannot read as no report', () => {
    const activity = (value: unknown) =>
      parseOmoState({ sessionId: 's', model: null, thinkingLevel: 'off', activity: value as never })
    expect(activity({ busy: true, wakeSources: { 'terminal-monitors': 1 } })).toMatchObject({
      value: { activity: 'busy' },
    })
    expect(activity({ busy: false, wakeSources: {} })).toMatchObject({ value: { activity: 'idle' } })
    expect(activity({ busy: 'no' })).toMatchObject({ value: { activity: 'unreported' } })
  })

  test('refuses a state without a session id or thinking level, or with a model it cannot read', () => {
    expect(parseOmoState({ model: null, thinkingLevel: 'off' }).ok).toBe(false)
    expect(parseOmoState({ sessionId: 's-1', model: null }).ok).toBe(false)
    expect(parseOmoState({ sessionId: 's-1', model: { name: 'x' }, thinkingLevel: 'off' }).ok).toBe(false)
  })
})
