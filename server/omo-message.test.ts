import { describe, expect, test } from 'bun:test'
import type { JsonValue } from '@getpaseo/protocol/agent-types'
import { parseOmoMessage } from './omo-message'

describe('parseOmoMessage', () => {
  test('keeps text, thinking and tool calls of an assistant message in order, drops unknown blocks and unwraps its provider error', () => {
    expect(parseOmoMessage(assistantMessage)).toEqual({
      ok: true,
      value: {
        role: 'assistant',
        blocks: [
          { type: 'thinking', text: 'Checking the notes.' },
          { type: 'text', text: 'Reading it now.' },
          { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: '/work/notes.txt' } },
        ],
        errorMessage: 'rate limited',
      },
    })
  })

  test('joins the text blocks of a tool result', () => {
    expect(parseOmoMessage(toolResultMessage)).toEqual({
      ok: true,
      value: { role: 'toolResult', toolCallId: 'call_1', toolName: 'read', text: 'line one\nline two', isError: false },
    })
  })

  test('refuses a role it does not know', () => {
    expect(parseOmoMessage({ role: 'branchSummary', summary: 'earlier path' }).ok).toBe(false)
  })
})

const assistantMessage: JsonValue = {
  role: 'assistant',
  content: [
    { type: 'thinking', thinking: 'Checking the notes.' },
    { type: 'text', text: 'Reading it now.' },
    { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: '/work/notes.txt' } },
    { type: 'image', data: 'AAAA', mimeType: 'image/png' },
  ],
  stopReason: 'error',
  errorMessage: JSON.stringify({ error: { message: 'rate limited' } }),
}

const toolResultMessage: JsonValue = {
  role: 'toolResult',
  toolCallId: 'call_1',
  toolName: 'read',
  content: [
    { type: 'text', text: 'line one' },
    { type: 'text', text: 'line two' },
  ],
  isError: false,
}
