import { describe, expect, test } from 'bun:test'
import type { JsonObject } from './json'
import { parseOmoModels, parseProviderModelId, toProviderModels } from './omo-models'

describe('parseOmoModels', () => {
  test('reads each model OmO offers and skips rows without a provider or id', () => {
    expect(parseOmoModels(answer)).toEqual({
      ok: true,
      value: [
        {
          provider: 'anthropic',
          id: 'claude-sonnet-9',
          name: 'Claude Sonnet 9',
          contextWindow: 200000,
          thinkingLevels: ['off', 'high'],
        },
        { provider: 'openrouter', id: 'vendor/model-x', name: 'vendor/model-x', thinkingLevels: [] },
      ],
    })
    expect(parseOmoModels({ data: [] }).ok).toBe(false)
  })
})

describe('toProviderModels', () => {
  test('gives Paseo a model id that parseProviderModelId turns back into the OmO model, also when the id has a slash', () => {
    const parsed = parseOmoModels(answer)
    if (!parsed.ok) throw new Error(parsed.error.reason)
    const models = toProviderModels(parsed.value)
    expect(models[0]).toEqual({
      id: 'anthropic/claude-sonnet-9',
      label: 'Claude Sonnet 9',
      description: 'anthropic',
      contextWindowMaxTokens: 200000,
      thinkingOptions: [
        { id: 'off', label: 'off' },
        { id: 'high', label: 'high' },
      ],
    })
    expect(models.map((model) => parseProviderModelId(model.id))).toEqual([
      { ok: true, value: { provider: 'anthropic', id: 'claude-sonnet-9' } },
      { ok: true, value: { provider: 'openrouter', id: 'vendor/model-x' } },
    ])
  })
})

describe('parseProviderModelId', () => {
  test('refuses a model id without a provider', () => {
    expect(parseProviderModelId('claude-sonnet-9').ok).toBe(false)
    expect(parseProviderModelId('/claude-sonnet-9').ok).toBe(false)
  })
})

const answer: JsonObject = {
  models: [
    {
      id: 'claude-sonnet-9',
      name: 'Claude Sonnet 9',
      provider: 'anthropic',
      reasoning: true,
      supportedThinkingLevels: ['off', 'high'],
      contextWindow: 200000,
    },
    { id: 'vendor/model-x', provider: 'openrouter' },
    { name: 'No provider' },
  ],
}
