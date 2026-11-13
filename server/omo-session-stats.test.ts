import { describe, expect, test } from 'bun:test'
import { parseOmoSessionStats, toProviderUsage } from './omo-session-stats'

describe('parseOmoSessionStats', () => {
  test('reads token counts, cost and context use, and keeps a missing context use apart from one lost to compaction', () => {
    const { contextUsage: _dropped, ...withoutContext } = answer
    const compacted = { ...answer, contextUsage: { tokens: null, contextWindow: 200000, percent: null } }
    expect(parseOmoSessionStats(answer)).toEqual({
      ok: true,
      value: {
        tokens: { input: 50000, output: 10000, cacheRead: 40000 },
        cost: 0.45,
        costUnknown: false,
        contextUsage: { tokens: 60000, contextWindow: 200000 },
      },
    })
    expect([parseOmoSessionStats(withoutContext), parseOmoSessionStats(compacted)]).toEqual([
      { ok: true, value: expect.objectContaining({ contextUsage: undefined }) },
      { ok: true, value: expect.objectContaining({ contextUsage: { tokens: null, contextWindow: 200000 } }) },
    ])
  })

  test('refuses an answer without token counts', () => {
    const { tokens: _dropped, ...withoutTokens } = answer
    expect(parseOmoSessionStats(withoutTokens).ok).toBe(false)
  })
})

describe('toProviderUsage', () => {
  test('leaves out a cost OmO only knows a lower bound of and a context use it lost to compaction', () => {
    const stats = {
      tokens: { input: 5000, output: 1000, cacheRead: 4000 },
      cost: 0.45,
      costUnknown: false,
      contextUsage: { tokens: 6000, contextWindow: 200000 },
    }
    expect(toProviderUsage(stats)).toStrictEqual({
      inputTokens: 5000,
      cachedInputTokens: 4000,
      outputTokens: 1000,
      totalCostUsd: 0.45,
      contextWindowMaxTokens: 200000,
      contextWindowUsedTokens: 6000,
    })
    expect(
      toProviderUsage({ ...stats, costUnknown: true, contextUsage: { tokens: null, contextWindow: 200000 } }),
    ).toStrictEqual({ inputTokens: 5000, cachedInputTokens: 4000, outputTokens: 1000, contextWindowMaxTokens: 200000 })
  })
})

const answer = {
  sessionId: 'abc123',
  userMessages: 5,
  assistantMessages: 5,
  toolCalls: 12,
  toolResults: 12,
  totalMessages: 22,
  tokens: { input: 50000, output: 10000, cacheRead: 40000, cacheWrite: 5000, total: 105000 },
  cost: 0.45,
  contextUsage: { tokens: 60000, contextWindow: 200000, percent: 30 },
}
