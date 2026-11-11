import type { ProviderPermissionRequest, ProviderPermissionResponse } from '@getpaseo/plugin/server/provider'
import type { JsonValue } from '@getpaseo/protocol/agent-types'
import { match } from 'ts-pattern'
import type { ParseError, Result } from '../shared/result'
import { asJsonObject, type JsonObject } from './json'

export type QuestionId = string
export type OmoQuestionItem = {
  id: QuestionId
  header: string
  question: string
  options: { label: string; description?: string }[]
  multiSelect: boolean
}
export type OmoPermissionOption = 'allow_once' | 'allow_always' | 'deny' | 'deny_with_feedback'
export type OmoUiRequest =
  | { kind: 'question'; id: string; questions: OmoQuestionItem[]; timeoutMs?: number }
  | {
      kind: 'permission'
      id: string
      title: string
      options: OmoPermissionOption[]
      toolCallId: string
      timeoutMs?: number
    }
  | { kind: 'select'; id: string; title: string; options: string[]; timeoutMs?: number }
  | { kind: 'confirm'; id: string; title: string; message: string; timeoutMs?: number }
  | { kind: 'input'; id: string; title: string; placeholder?: string; timeoutMs?: number }
  | { kind: 'editor'; id: string; title: string; prefill?: string; timeoutMs?: number }
export type OmoUiResponse =
  | { kind: 'answers'; answers: Record<QuestionId, { selected: string[]; text?: string }> }
  | { kind: 'value'; value: string }
  | { kind: 'confirmed'; confirmed: boolean }
  | { kind: 'cancelled' }
export type OmoUiReply = { requestId: string; response: OmoUiResponse }

export function parseOmoUiRequest(request: JsonObject): Result<OmoUiRequest, ParseError> {
  const id = request.id
  if (typeof id !== 'string') return { ok: false, error: { reason: 'ui request has no id' } }
  const timeout = typeof request.timeout === 'number' ? { timeoutMs: request.timeout } : {}
  const title = typeof request.title === 'string' ? request.title : ''
  if (request.method === 'question') {
    const questions = Array.isArray(request.questions) ? request.questions.flatMap(questionItemOf) : []
    if (questions.length === 0) return { ok: false, error: { reason: 'question request has no questions' } }
    return { ok: true, value: { kind: 'question', id, questions, ...timeout } }
  }
  if (request.method === 'select') {
    const options = Array.isArray(request.options) ? request.options.filter((o) => typeof o === 'string') : []
    const permissionOptions = options.flatMap((label) => {
      const option = permissionOptionLabels.find(([, text]) => text === label)
      return option ? [option[0]] : []
    })
    if (typeof request.toolCallId === 'string' && options.length > 0 && permissionOptions.length === options.length) {
      return {
        ok: true,
        value: {
          kind: 'permission',
          id,
          title,
          options: permissionOptions,
          toolCallId: request.toolCallId,
          ...timeout,
        },
      }
    }
    return { ok: true, value: { kind: 'select', id, title, options, ...timeout } }
  }
  if (request.method === 'confirm') {
    const message = typeof request.message === 'string' ? request.message : ''
    return { ok: true, value: { kind: 'confirm', id, title, message, ...timeout } }
  }
  if (request.method === 'input') {
    const placeholder = typeof request.placeholder === 'string' ? { placeholder: request.placeholder } : {}
    return { ok: true, value: { kind: 'input', id, title, ...placeholder, ...timeout } }
  }
  if (request.method === 'editor') {
    const prefill = typeof request.prefill === 'string' ? { prefill: request.prefill } : {}
    return { ok: true, value: { kind: 'editor', id, title, ...prefill, ...timeout } }
  }
  return { ok: false, error: { reason: `unknown ui method ${String(request.method)}` } }
}

export function toPermissionRequest(request: OmoUiRequest): ProviderPermissionRequest {
  return match(request)
    .with({ kind: 'question' }, (r): ProviderPermissionRequest => {
      const headers = uniqueHeaders(r.questions.map((q) => q.header))
      const questions = r.questions.map(
        (q, index): JsonObject => ({
          question: q.question,
          header: headers[index] ?? q.header,
          options: q.options.map(
            (o): JsonObject => (o.description ? { label: o.label, description: o.description } : { label: o.label }),
          ),
          multiSelect: q.multiSelect,
          allowOther: true,
        }),
      )
      return { id: r.id, name: 'ask_user_question', kind: 'question', title: 'Question', input: { questions } }
    })
    .with(
      { kind: 'select' },
      (r): ProviderPermissionRequest => ({
        id: r.id,
        name: 'select',
        kind: 'question',
        title: r.title,
        input: {
          questions: [
            { question: r.title, header: r.title, options: r.options.map((label) => ({ label })), multiSelect: false },
          ],
        },
      }),
    )
    .with({ kind: 'input' }, { kind: 'editor' }, (r): ProviderPermissionRequest => {
      const placeholder = r.kind === 'input' ? r.placeholder : r.prefill
      return {
        id: r.id,
        name: r.kind,
        kind: 'question',
        title: r.title,
        input: {
          questions: [
            {
              question: r.title,
              header: r.title,
              options: [],
              multiSelect: false,
              allowOther: true,
              allowEmpty: true,
              ...(placeholder ? { placeholder } : {}),
            },
          ],
        },
      }
    })
    .with(
      { kind: 'confirm' },
      (r): ProviderPermissionRequest => ({
        id: r.id,
        name: 'confirm',
        kind: 'other',
        title: r.title,
        description: r.message,
        actions: [
          { id: 'yes', label: 'Yes', behavior: 'allow', variant: 'primary' },
          { id: 'no', label: 'No', behavior: 'deny', variant: 'secondary' },
        ],
      }),
    )
    .with(
      { kind: 'permission' },
      (r): ProviderPermissionRequest => ({
        id: r.id,
        name: 'permission',
        kind: 'tool',
        title: r.title,
        input: { toolCallId: r.toolCallId },
        actions: r.options.map((option) => ({
          id: option,
          label: permissionOptionText(option),
          behavior: option === 'allow_once' || option === 'allow_always' ? 'allow' : 'deny',
          variant: option === 'allow_once' ? 'primary' : option === 'deny' ? 'danger' : 'secondary',
        })),
      }),
    )
    .exhaustive()
}

export function parseUiResponse(
  request: OmoUiRequest,
  response: ProviderPermissionResponse,
): Result<OmoUiResponse, ParseError> {
  const answers = asJsonObject(asJsonObject(response.behavior === 'allow' ? response.updatedInput : undefined)?.answers)
  return match(request)
    .with({ kind: 'question' }, (r): Result<OmoUiResponse, ParseError> => {
      if (response.behavior === 'deny') return { ok: true, value: { kind: 'cancelled' } }
      const headers = uniqueHeaders(r.questions.map((q) => q.header))
      const result: Record<QuestionId, { selected: string[]; text?: string }> = {}
      r.questions.forEach((q, index) => {
        const answer = answers?.[headers[index] ?? q.header]
        if (typeof answer !== 'string' || answer.trim() === '') return
        const labels = new Set(q.options.map((o) => o.label))
        const parts = q.multiSelect ? answer.split(', ') : [answer]
        const selected = parts.filter((part) => labels.has(part))
        const typed = parts.filter((part) => !labels.has(part)).join(', ')
        result[q.id] = typed === '' ? { selected } : { selected, text: typed }
      })
      return { ok: true, value: { kind: 'answers', answers: result } }
    })
    .with({ kind: 'select' }, (r): Result<OmoUiResponse, ParseError> => {
      if (response.behavior === 'deny') return { ok: true, value: { kind: 'cancelled' } }
      const answer = answers?.[r.title]
      if (typeof answer === 'string' && r.options.includes(answer))
        return { ok: true, value: { kind: 'value', value: answer } }
      return { ok: false, error: { reason: 'select answer is not one of the options' } }
    })
    .with({ kind: 'input' }, { kind: 'editor' }, (r): Result<OmoUiResponse, ParseError> => {
      if (response.behavior === 'deny') return { ok: true, value: { kind: 'cancelled' } }
      const answer = answers?.[r.title]
      if (typeof answer === 'string') return { ok: true, value: { kind: 'value', value: answer } }
      return { ok: false, error: { reason: 'text answer is missing' } }
    })
    .with(
      { kind: 'confirm' },
      (): Result<OmoUiResponse, ParseError> => ({
        ok: true,
        value: { kind: 'confirmed', confirmed: response.behavior === 'allow' },
      }),
    )
    .with({ kind: 'permission' }, (r): Result<OmoUiResponse, ParseError> => {
      const option = r.options.find((o) => o === response.selectedActionId)
      if (option) return { ok: true, value: { kind: 'value', value: permissionOptionText(option) } }
      return { ok: false, error: { reason: `unknown permission action ${String(response.selectedActionId)}` } }
    })
    .exhaustive()
}

const permissionOptionLabels: [OmoPermissionOption, string][] = [
  ['allow_once', 'Allow once'],
  ['allow_always', 'Allow always'],
  ['deny', 'Deny'],
  ['deny_with_feedback', 'Deny with feedback'],
]

function permissionOptionText(option: OmoPermissionOption): string {
  return permissionOptionLabels.find(([value]) => value === option)?.[1] ?? option
}

function questionItemOf(value: JsonValue): OmoQuestionItem[] {
  const item = asJsonObject(value)
  if (typeof item?.id !== 'string' || typeof item.header !== 'string' || typeof item.question !== 'string') return []
  const options = (Array.isArray(item.options) ? item.options : []).flatMap((option) => {
    const o = asJsonObject(option)
    if (typeof o?.label !== 'string') return []
    return [typeof o.description === 'string' ? { label: o.label, description: o.description } : { label: o.label }]
  })
  return [
    { id: item.id, header: item.header, question: item.question, options, multiSelect: item.multiSelect === true },
  ]
}

function uniqueHeaders(headers: string[]): string[] {
  const seen = new Map<string, number>()
  return headers.map((header) => {
    const count = (seen.get(header) ?? 0) + 1
    seen.set(header, count)
    return count === 1 ? header : `${header} (${count})`
  })
}
