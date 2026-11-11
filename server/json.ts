import type { JsonValue } from '@getpaseo/protocol/agent-types'
import type { ParseError, Result } from '../shared/result'

export type JsonObject = { [key: string]: JsonValue }

export function asJsonObject(value: JsonValue | undefined): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined
}

export function parseJsonText(text: string): Result<JsonValue, ParseError> {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch (error) {
    return { ok: false, error: { reason: error instanceof Error ? error.message : String(error) } }
  }
}
