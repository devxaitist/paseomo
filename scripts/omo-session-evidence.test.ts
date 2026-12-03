import { describe, expect, test } from 'bun:test'
import { parseOmoSessionEvidence } from './omo-session-evidence'

describe('parseOmoSessionEvidence', () => {
  test('keeps the exact image bytes and the text of each user turn', () => {
    const parsed = parseOmoSessionEvidence(
      lines(
        header,
        message('u1', {
          role: 'user',
          content: [
            { type: 'text', text: 'Name the colors. MARK-1' },
            { type: 'image', data: Buffer.from(pngBytes).toString('base64'), mimeType: 'image/png' },
          ],
        }),
        message('u2', { role: 'user', content: 'ulw Reply with exactly: pong. MARK-2' }),
      ),
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.userTurns).toEqual([
      { text: 'Name the colors. MARK-1', images: [pngBytes] },
      { text: 'ulw Reply with exactly: pong. MARK-2', images: [] },
    ])
  })

  test('links tool calls to their results and keeps the result details, so a dismissed question reads as cancelled, not as an error', () => {
    const parsed = parseOmoSessionEvidence(
      lines(
        header,
        message('a1', {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Asking.' },
            { type: 'toolCall', id: 'call-1', name: 'request_user_input', arguments: { questions: [] } },
          ],
        }),
        message('r1', {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'request_user_input',
          content: [{ type: 'text', text: 'The user dismissed the question.' }],
          isError: false,
          details: { answers: {}, status: 'cancelled' },
        }),
      ),
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.toolCalls).toEqual([{ id: 'call-1', name: 'request_user_input', arguments: { questions: [] } }])
    expect(parsed.value.toolResults).toEqual([
      {
        toolCallId: 'call-1',
        toolName: 'request_user_input',
        text: 'The user dismissed the question.',
        isError: false,
        details: { answers: {}, status: 'cancelled' },
      },
    ])
  })

  test('skips a half-written last line and refuses a file that does not start with a session header', () => {
    const halfWritten = `${lines(header, message('u1', { role: 'user', content: 'MARK-3' }))}\n{"type":"message","id":"u2"`
    const parsed = parseOmoSessionEvidence(halfWritten)
    expect(parsed.ok && parsed.value.userTurns.map((turn) => turn.text)).toEqual(['MARK-3'])
    expect(parseOmoSessionEvidence(lines(message('u1', { role: 'user', content: 'MARK-4' }))).ok).toBe(false)
  })
})

const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 255])

const header = { type: 'session', version: 3, id: 'session-1', cwd: '/work' }

function message(id: string, body: object) {
  return { type: 'message', id, parentId: null, timestamp: '2026-12-03T00:00:00.000Z', message: body }
}

function lines(...objects: object[]): string {
  return objects.map((object) => JSON.stringify(object)).join('\n')
}
