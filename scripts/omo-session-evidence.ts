import type { JsonValue } from '@getpaseo/protocol/agent-types'
import { match } from 'ts-pattern'
import { asJsonObject, parseJsonText } from '../server/json'
import { parseOmoMessage } from '../server/omo-message'
import type { ParseError, Result } from '../shared/result'

export type OmoUserTurn = { text: string; images: Uint8Array[] }
export type OmoToolCall = { id: string; name: string; arguments: JsonValue }
export type OmoToolResult = { toolCallId: string; toolName: string; text: string; isError: boolean; details: JsonValue }
export type OmoSessionEvidence = { userTurns: OmoUserTurn[]; toolCalls: OmoToolCall[]; toolResults: OmoToolResult[] }

export function parseOmoSessionEvidence(sessionText: string): Result<OmoSessionEvidence, ParseError> {
  const [headerLine = '', ...lines] = sessionText.split('\n')
  const header = parseJsonText(headerLine)
  if (!header.ok) return { ok: false, error: { reason: `session header is not JSON: ${header.error.reason}` } }
  if (asJsonObject(header.value)?.type !== 'session') {
    return { ok: false, error: { reason: 'first line is not a session header' } }
  }
  const evidence: OmoSessionEvidence = { userTurns: [], toolCalls: [], toolResults: [] }
  for (const line of lines) {
    const parsed = parseJsonText(line)
    const entry = parsed.ok ? asJsonObject(parsed.value) : undefined
    const raw = entry?.type === 'message' ? asJsonObject(entry.message) : undefined
    if (!raw) continue
    const message = parseOmoMessage(raw)
    if (!message.ok) continue
    match(message.value)
      .with({ role: 'user' }, ({ text }) => {
        const parts = Array.isArray(raw.content) ? raw.content : []
        const images = parts.flatMap((part) => {
          const block = asJsonObject(part)
          return block?.type === 'image' && typeof block.data === 'string'
            ? [new Uint8Array(Buffer.from(block.data, 'base64'))]
            : []
        })
        evidence.userTurns.push({ text, images })
      })
      .with({ role: 'assistant' }, ({ blocks }) => {
        for (const block of blocks) {
          match(block)
            .with({ type: 'toolCall' }, ({ id, name, arguments: input }) =>
              evidence.toolCalls.push({ id, name, arguments: input }),
            )
            .with({ type: 'text' }, { type: 'thinking' }, () => {})
            .exhaustive()
        }
      })
      .with({ role: 'toolResult' }, ({ toolCallId, toolName, text, isError }) => {
        evidence.toolResults.push({ toolCallId, toolName, text, isError, details: raw.details ?? null })
      })
      .with({ role: 'bashExecution' }, { role: 'custom' }, { role: 'compactionSummary' }, () => {})
      .exhaustive()
  }
  return { ok: true, value: evidence }
}
