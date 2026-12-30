import type { JsonValue } from '@getpaseo/protocol/agent-types'
import type { ParseError, Result } from '../shared/result'
import { asJsonObject, type JsonObject, parseJsonText } from './json'
import { extractOmoErrorMessage } from './omo-error'
import { type OmoMessage, parseOmoMessage } from './omo-message'
import { type OmoSessionEntry, parseOmoSessionEntry } from './omo-session-file'
import { type OmoUiRequest, parseOmoUiRequest } from './omo-ui'

export type OmoQuestionOutcome = 'answered' | 'comment-submitted' | 'timed_out' | 'cancelled'
export type OmoEvent =
  | { type: 'agent_start' }
  | {
      type: 'agent_end'
      stopReason: 'stop' | 'error' | 'aborted' | 'other'
      errorMessage?: string
      policyRefusal: boolean
      willRetry: boolean
    }
  | { type: 'agent_settled' }
  | { type: 'message_start'; role: string }
  | { type: 'message_delta'; contentIndex: number; delta: { kind: 'text' | 'thinking'; text: string } }
  | { type: 'message_end'; message: OmoMessage }
  | { type: 'entry_appended'; entry: OmoSessionEntry }
  | { type: 'tool_start'; toolCallId: string; toolName: string; args: JsonValue }
  | { type: 'tool_update'; toolCallId: string; partialText: string }
  | { type: 'tool_end'; toolCallId: string; resultText: string; isError: boolean }
  | { type: 'ui_request'; request: OmoUiRequest }
  | { type: 'question_resolved'; requestId: string; outcome: OmoQuestionOutcome }
  | { type: 'task_update'; parentSessionId: string; tasks: JsonValue[] }
  | { type: 'tools_unavailable'; reason: string }
  | { type: 'extension_error'; extensionPath: string; message: string }
  | { type: 'notify'; id: string; level: 'info' | 'warning' | 'error'; message: string }
  | { type: 'compaction_start'; requestId: string; manual: boolean }
  | { type: 'compaction_end'; requestId: string; manual: boolean; tokensBefore?: number; errorMessage?: string }
export type OmoLine =
  | { kind: 'response'; id: string; success: true; data: JsonValue }
  | { kind: 'response'; id: string; success: false; error: string }
  | { kind: 'unread_request'; error: string }
  | { kind: 'event'; sessionId?: string; event: OmoEvent }
  | { kind: 'ignored'; type: string }

export const toolsUnavailableEventName = 'paseomo.tools_unavailable'

export function parseOmoLine(line: string): Result<OmoLine, ParseError> {
  const parsed = parseJsonText(line)
  if (!parsed.ok) return parsed
  const record = asJsonObject(parsed.value)
  if (!record || typeof record.type !== 'string') return { ok: false, error: { reason: 'line has no type' } }
  const type = record.type
  if (type === 'response') {
    if (typeof record.id !== 'string') {
      return record.command === 'parse' && typeof record.error === 'string'
        ? { ok: true, value: { kind: 'unread_request', error: record.error } }
        : { ok: true, value: { kind: 'ignored', type } }
    }
    return record.success === true
      ? { ok: true, value: { kind: 'response', id: record.id, success: true, data: record.data ?? null } }
      : {
          ok: true,
          value: {
            kind: 'response',
            id: record.id,
            success: false,
            error: typeof record.error === 'string' ? record.error : 'request failed',
          },
        }
  }
  const event = parseEvent(type, record)
  if (!event.ok) return event
  if (event.value === undefined) return { ok: true, value: { kind: 'ignored', type } }
  const sessionId = typeof record.sessionId === 'string' ? { sessionId: record.sessionId } : {}
  return { ok: true, value: { kind: 'event', ...sessionId, event: event.value } }
}

const dialogMethods = new Set(['question', 'select', 'confirm', 'input', 'editor'])
const notifyLevels = ['info', 'warning', 'error'] as const
const questionOutcomes: readonly OmoQuestionOutcome[] = ['answered', 'comment-submitted', 'timed_out', 'cancelled']

function parseEvent(type: string, record: JsonObject): Result<OmoEvent | undefined, ParseError> {
  if (type === 'agent_start' || type === 'agent_settled') return { ok: true, value: { type } }
  if (type === 'agent_end') {
    const messages = Array.isArray(record.messages) ? record.messages : []
    const last = messages.map((message) => asJsonObject(message)).findLast((message) => message?.role === 'assistant')
    const stopReason =
      last?.stopReason === 'error' || last?.stopReason === 'aborted'
        ? last.stopReason
        : typeof last?.stopReason === 'string'
          ? 'stop'
          : 'other'
    const errorMessage =
      typeof last?.errorMessage === 'string' ? { errorMessage: extractOmoErrorMessage(last.errorMessage) } : {}
    const policyRefusal = asJsonObject(record.failure)?.category === 'policy_refusal'
    return {
      ok: true,
      value: { type, stopReason, ...errorMessage, policyRefusal, willRetry: record.willRetry === true },
    }
  }
  if (type === 'message_start') {
    return { ok: true, value: { type, role: String(asJsonObject(record.message)?.role ?? '') } }
  }
  if (type === 'message_update') {
    const update = asJsonObject(record.assistantMessageEvent)
    const kind = update?.type === 'text_delta' ? 'text' : update?.type === 'thinking_delta' ? 'thinking' : undefined
    if (!kind || typeof update?.delta !== 'string') return { ok: true, value: undefined }
    const contentIndex = typeof update.contentIndex === 'number' ? update.contentIndex : 0
    return { ok: true, value: { type: 'message_delta', contentIndex, delta: { kind, text: update.delta } } }
  }
  if (type === 'message_end') {
    const message = parseOmoMessage(record.message ?? null)
    return message.ok ? { ok: true, value: { type, message: message.value } } : { ok: true, value: undefined }
  }
  if (type === 'entry_appended') {
    const entry = parseOmoSessionEntry(record.entry ?? null)
    return entry.ok ? { ok: true, value: { type, entry: entry.value } } : entry
  }
  if (type === 'tool_execution_start' && typeof record.toolCallId === 'string') {
    const toolName = typeof record.toolName === 'string' ? record.toolName : ''
    return {
      ok: true,
      value: { type: 'tool_start', toolCallId: record.toolCallId, toolName, args: record.args ?? null },
    }
  }
  if (type === 'tool_execution_update' && typeof record.toolCallId === 'string') {
    const partialText = textOfResult(record.partialResult)
    return { ok: true, value: { type: 'tool_update', toolCallId: record.toolCallId, partialText } }
  }
  if (type === 'tool_execution_end' && typeof record.toolCallId === 'string') {
    return {
      ok: true,
      value: {
        type: 'tool_end',
        toolCallId: record.toolCallId,
        resultText: textOfResult(record.result),
        isError: record.isError === true,
      },
    }
  }
  if (type === 'extension_ui_request') {
    if (record.method === 'notify') {
      if (typeof record.id !== 'string' || typeof record.message !== 'string') {
        return { ok: false, error: { reason: 'notify has no id or message' } }
      }
      const level = notifyLevels.find((known) => known === record.notifyType) ?? 'info'
      return { ok: true, value: { type: 'notify', id: record.id, level, message: record.message } }
    }
    if (typeof record.method !== 'string' || !dialogMethods.has(record.method)) return { ok: true, value: undefined }
    const request = parseOmoUiRequest(record)
    return request.ok ? { ok: true, value: { type: 'ui_request', request: request.value } } : request
  }
  if (type === 'question_resolved') {
    const outcome = questionOutcomes.find((known) => known === record.outcome)
    if (typeof record.id !== 'string' || outcome === undefined) {
      return { ok: false, error: { reason: 'question_resolved has no id or a known outcome' } }
    }
    return { ok: true, value: { type, requestId: record.id, outcome } }
  }
  if (type === 'extension_event') {
    const data = asJsonObject(record.data)
    if (record.name === 'omo.task.updated') {
      if (typeof data?.parent_session_id !== 'string' || !Array.isArray(data.tasks)) {
        return { ok: false, error: { reason: 'omo.task.updated has no parent_session_id or tasks' } }
      }
      return { ok: true, value: { type: 'task_update', parentSessionId: data.parent_session_id, tasks: data.tasks } }
    }
    if (record.name === toolsUnavailableEventName) {
      const reason = typeof data?.reason === 'string' ? data.reason : 'unknown reason'
      return { ok: true, value: { type: 'tools_unavailable', reason } }
    }
    return { ok: true, value: undefined }
  }
  if (type === 'compaction_start' || type === 'compaction_end') {
    if (typeof record.requestId !== 'string') return { ok: false, error: { reason: `${type} has no requestId` } }
    const manual = record.reason === 'manual'
    if (type === 'compaction_start') return { ok: true, value: { type, requestId: record.requestId, manual } }
    const tokensBefore = asJsonObject(record.result)?.tokensBefore
    return {
      ok: true,
      value: {
        type,
        requestId: record.requestId,
        manual,
        ...(typeof tokensBefore === 'number' ? { tokensBefore } : {}),
        ...(typeof record.errorMessage === 'string' ? { errorMessage: record.errorMessage } : {}),
      },
    }
  }
  if (type === 'extension_error' && typeof record.extensionPath === 'string') {
    const message = typeof record.error === 'string' ? record.error : 'extension error'
    return { ok: true, value: { type, extensionPath: record.extensionPath, message } }
  }
  return { ok: true, value: undefined }
}

function textOfResult(value: JsonValue | undefined): string {
  const content = asJsonObject(value)?.content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => asJsonObject(part))
    .flatMap((part) => (part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
    .join('\n')
}
