import { describe, expect, test } from 'bun:test'
import type { JsonObject } from './json'
import { type OmoUiRequest, parseOmoUiRequest, parseUiResponse, toPermissionRequest } from './omo-ui'

describe('parseOmoUiRequest', () => {
  test('reads a question request with its questions and timeout', () => {
    expect(parseOmoUiRequest(questionFrame)).toEqual({ ok: true, value: questionRequest })
  })

  test('treats a select with a tool call and the four permission labels as a permission prompt', () => {
    expect(parseOmoUiRequest(permissionFrame)).toEqual({
      ok: true,
      value: {
        kind: 'permission',
        id: 'ui-2',
        title: 'Permission required: bash',
        options: ['allow_once', 'allow_always', 'deny', 'deny_with_feedback'],
        toolCallId: 'call_9',
      },
    })
    expect(parseOmoUiRequest({ ...permissionFrame, options: ['Allow once', 'Ask later'] })).toEqual({
      ok: true,
      value: { kind: 'select', id: 'ui-2', title: 'Permission required: bash', options: ['Allow once', 'Ask later'] },
    })
  })
})

describe('toPermissionRequest', () => {
  test('gives repeated question headers distinct names for the Paseo question card', () => {
    const request = toPermissionRequest(questionRequest)
    expect(request.kind).toBe('question')
    expect(request.input).toEqual({
      questions: [
        {
          question: 'Which folder first?',
          header: 'Folder',
          options: [{ label: 'photos', description: 'Pictures' }, { label: 'documents' }],
          multiSelect: true,
          allowOther: true,
        },
        { question: 'Which folder last?', header: 'Folder (2)', options: [], multiSelect: false, allowOther: true },
      ],
    })
  })

  test('turns a permission prompt into tool approval actions', () => {
    const request = toPermissionRequest({
      kind: 'permission',
      id: 'ui-2',
      title: 'Permission required: bash',
      options: ['allow_once', 'deny'],
      toolCallId: 'call_9',
    })
    expect(request.kind).toBe('tool')
    expect(request.actions?.map((action) => [action.id, action.behavior])).toEqual([
      ['allow_once', 'allow'],
      ['deny', 'deny'],
    ])
  })
})

describe('parseUiResponse', () => {
  test('splits a multi-select answer into options and typed text and skips unanswered questions', () => {
    const response = parseUiResponse(questionRequest, {
      behavior: 'allow',
      updatedInput: { answers: { Folder: 'photos, documents, music' } },
    })
    expect(response).toEqual({
      ok: true,
      value: { kind: 'answers', answers: { q1: { selected: ['photos', 'documents'], text: 'music' } } },
    })
  })

  test('cancels a question the user dismissed', () => {
    expect(parseUiResponse(questionRequest, { behavior: 'deny' })).toEqual({ ok: true, value: { kind: 'cancelled' } })
  })

  test('sends back the label of the permission action the user chose', () => {
    const request: OmoUiRequest = {
      kind: 'permission',
      id: 'ui-2',
      title: 'Permission required: bash',
      options: ['allow_once', 'deny_with_feedback'],
      toolCallId: 'call_9',
    }
    expect(parseUiResponse(request, { behavior: 'deny', selectedActionId: 'deny_with_feedback' })).toEqual({
      ok: true,
      value: { kind: 'value', value: 'Deny with feedback' },
    })
  })

  test('refuses a select answer that is not one of its options', () => {
    const request: OmoUiRequest = { kind: 'select', id: 'ui-3', title: 'Pick', options: ['a', 'b'] }
    expect(parseUiResponse(request, { behavior: 'allow', updatedInput: { answers: { Pick: 'c' } } }).ok).toBe(false)
  })
})

const questionFrame: JsonObject = {
  type: 'extension_ui_request',
  id: 'ui-1',
  method: 'question',
  requestId: 'ask-1',
  questions: [
    {
      id: 'q1',
      header: 'Folder',
      question: 'Which folder first?',
      options: [{ label: 'photos', description: 'Pictures' }, { label: 'documents' }],
      multiSelect: true,
    },
    { id: 'q2', header: 'Folder', question: 'Which folder last?', options: [], multiSelect: false },
  ],
  timeout: 1800000,
}

const questionRequest: OmoUiRequest = {
  kind: 'question',
  id: 'ui-1',
  questions: [
    {
      id: 'q1',
      header: 'Folder',
      question: 'Which folder first?',
      options: [{ label: 'photos', description: 'Pictures' }, { label: 'documents' }],
      multiSelect: true,
    },
    { id: 'q2', header: 'Folder', question: 'Which folder last?', options: [], multiSelect: false },
  ],
  timeoutMs: 1800000,
}

const permissionFrame: JsonObject = {
  type: 'extension_ui_request',
  id: 'ui-2',
  method: 'select',
  title: 'Permission required: bash',
  options: ['Allow once', 'Allow always', 'Deny', 'Deny with feedback'],
  toolCallId: 'call_9',
}
