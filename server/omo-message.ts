import type { JsonValue } from '@getpaseo/protocol/agent-types'
import type { ParseError, Result } from '../shared/result'
import { asJsonObject } from './json'
import { extractOmoErrorMessage } from './omo-error'

export type OmoAssistantBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'toolCall'; id: string; name: string; arguments: JsonValue }

export type OmoMessage =
  | { role: 'user'; text: string }
  | { role: 'assistant'; blocks: OmoAssistantBlock[]; errorMessage?: string }
  | { role: 'toolResult'; toolCallId: string; toolName: string; text: string; isError: boolean }
  | { role: 'bashExecution'; command: string; output: string; exitCode: number | null }
  | { role: 'custom'; text: string; display: boolean }
  | { role: 'compactionSummary' }

export function parseOmoMessage(value: JsonValue): Result<OmoMessage, ParseError> {
  const message = asJsonObject(value)
  if (!message) return { ok: false, error: { reason: 'message is not an object' } }
  const role = message.role
  if (role === 'user') {
    return { ok: true, value: { role, text: textOf(message.content) } }
  }
  if (role === 'assistant') {
    const content = Array.isArray(message.content) ? message.content : []
    const blocks = content.flatMap((part): OmoAssistantBlock[] => {
      const block = asJsonObject(part)
      if (block?.type === 'text' && typeof block.text === 'string') return [{ type: 'text', text: block.text }]
      if (block?.type === 'thinking' && typeof block.thinking === 'string') {
        return [{ type: 'thinking', text: block.thinking }]
      }
      if (block?.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string') {
        return [{ type: 'toolCall', id: block.id, name: block.name, arguments: block.arguments ?? null }]
      }
      return []
    })
    const errorMessage =
      typeof message.errorMessage === 'string' ? extractOmoErrorMessage(message.errorMessage) : undefined
    return { ok: true, value: { role, blocks, ...(errorMessage ? { errorMessage } : {}) } }
  }
  if (role === 'toolResult') {
    if (typeof message.toolCallId !== 'string') return { ok: false, error: { reason: 'tool result has no toolCallId' } }
    return {
      ok: true,
      value: {
        role,
        toolCallId: message.toolCallId,
        toolName: typeof message.toolName === 'string' ? message.toolName : '',
        text: textOf(message.content),
        isError: message.isError === true,
      },
    }
  }
  if (role === 'bashExecution' && typeof message.command === 'string') {
    return {
      ok: true,
      value: {
        role,
        command: message.command,
        output: typeof message.output === 'string' ? message.output : '',
        exitCode: typeof message.exitCode === 'number' ? message.exitCode : null,
      },
    }
  }
  if (role === 'custom') {
    return { ok: true, value: { role, text: textOf(message.content), display: message.display === true } }
  }
  if (role === 'compactionSummary') return { ok: true, value: { role } }
  return { ok: false, error: { reason: `unknown message role ${String(role)}` } }
}

function textOf(content: JsonValue | undefined): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => asJsonObject(part))
    .flatMap((part) => (part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
    .join('\n')
}
