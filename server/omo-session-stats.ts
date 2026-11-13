import type { ProviderUsage } from '@getpaseo/plugin/server/provider'
import type { JsonValue } from '@getpaseo/protocol/agent-types'
import type { ParseError, Result } from '../shared/result'
import { asJsonObject } from './json'

export type OmoSessionStats = {
  tokens: { input: number; output: number; cacheRead: number }
  cost: number
  costUnknown: boolean
  contextUsage: { tokens: number | null; contextWindow: number } | undefined
}

export function parseOmoSessionStats(data: JsonValue): Result<OmoSessionStats, ParseError> {
  const stats = asJsonObject(data)
  const tokens = asJsonObject(stats?.tokens)
  const { input, output, cacheRead } = tokens ?? {}
  if (
    typeof input !== 'number' ||
    typeof output !== 'number' ||
    typeof cacheRead !== 'number' ||
    typeof stats?.cost !== 'number'
  ) {
    return { ok: false, error: { reason: 'get_session_stats answer has no token counts and cost' } }
  }
  const contextUsage = asJsonObject(stats.contextUsage)
  const contextWindow = contextUsage?.contextWindow
  return {
    ok: true,
    value: {
      tokens: { input, output, cacheRead },
      cost: stats.cost,
      costUnknown: stats.costUnknown === true,
      contextUsage:
        typeof contextWindow === 'number'
          ? { tokens: typeof contextUsage?.tokens === 'number' ? contextUsage.tokens : null, contextWindow }
          : undefined,
    },
  }
}

export function toProviderUsage(stats: OmoSessionStats): ProviderUsage {
  const usedTokens = stats.contextUsage?.tokens
  return {
    inputTokens: stats.tokens.input,
    cachedInputTokens: stats.tokens.cacheRead,
    outputTokens: stats.tokens.output,
    ...(stats.costUnknown ? {} : { totalCostUsd: stats.cost }),
    ...(stats.contextUsage === undefined ? {} : { contextWindowMaxTokens: stats.contextUsage.contextWindow }),
    ...(typeof usedTokens === 'number' ? { contextWindowUsedTokens: usedTokens } : {}),
  }
}
