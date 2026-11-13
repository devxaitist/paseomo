import { describe, expect, test } from 'bun:test'
import {
  failRunningToolCalls,
  parseOmoSessionEntry,
  parseOmoSessionFile,
  toProviderSessionSummary,
  toTimelineItems,
  toToolCallDetail,
} from './omo-session-file'

describe('parseOmoSessionEntry', () => {
  test('reads a compaction entry as a compaction summary message', () => {
    expect(parseOmoSessionEntry({ type: 'compaction', id: 'c1', parentId: 'u1', summary: 'earlier work' })).toEqual({
      ok: true,
      value: { kind: 'message', id: 'c1', parentId: 'u1', message: { role: 'compactionSummary' } },
    })
  })

  test('refuses an entry without an id', () => {
    expect(parseOmoSessionEntry({ type: 'message', parentId: null }).ok).toBe(false)
  })
})

describe('parseOmoSessionFile', () => {
  test('refuses a session file whose header is not version 3 or has no working folder', () => {
    const { cwd: _dropped, ...withoutCwd } = header
    expect([
      parseOmoSessionFile(lines({ ...header, version: 2 })).ok,
      parseOmoSessionFile(lines(withoutCwd)).ok,
    ]).toEqual([false, false])
  })

  test('keeps entries of unknown types for the tree and skips a half-written last line', () => {
    const file = `${lines(header, userEntry('u1', null, 'hello'), { type: 'model_change', id: 'm1', parentId: 'u1' })}\n{"type":"mess`
    expect(parseOmoSessionFile(file)).toEqual({
      ok: true,
      value: {
        cwd: '/work',
        entries: [
          { kind: 'message', id: 'u1', parentId: null, message: { role: 'user', text: 'hello' } },
          { kind: 'other', id: 'm1', parentId: 'u1' },
        ],
      },
    })
  })
})

describe('toTimelineItems', () => {
  test('draws only the path that ends at the last line of the file', () => {
    const file = lines(
      header,
      userEntry('u1', null, 'root'),
      userEntry('a1', 'u1', 'branch A'),
      userEntry('a2', 'a1', 'branch A again'),
      userEntry('b1', 'u1', 'branch B'),
    )
    expect(textsOf(file)).toEqual(['root', 'branch B'])
  })

  test('marks a tool call completed or failed from its result and keeps the shell output', () => {
    const file = lines(
      header,
      userEntry('u1', null, 'list files'),
      {
        type: 'message',
        id: 'x1',
        parentId: 'u1',
        message: {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'call_ok', name: 'bash', arguments: { command: 'ls' } },
            { type: 'toolCall', id: 'call_bad', name: 'read', arguments: { path: '/missing.txt' } },
          ],
        },
      },
      toolResultEntry('r1', 'x1', 'call_ok', 'notes.txt', false),
      toolResultEntry('r2', 'r1', 'call_bad', 'no such file', true),
    )
    const parsed = parseOmoSessionFile(file)
    if (!parsed.ok) throw new Error(parsed.error.reason)
    const tools = toTimelineItems(parsed.value.entries).filter((item) => item.type === 'tool_call')
    expect(tools).toEqual([
      {
        type: 'tool_call',
        id: 'tool:call_ok',
        callId: 'call_ok',
        name: 'bash',
        detail: { type: 'shell', command: 'ls', output: 'notes.txt' },
        status: 'completed',
        error: null,
      },
      {
        type: 'tool_call',
        id: 'tool:call_bad',
        callId: 'call_bad',
        name: 'read',
        detail: { type: 'read', filePath: '/missing.txt' },
        status: 'failed',
        error: 'no such file',
      },
    ])
  })
})

describe('failRunningToolCalls', () => {
  test('fails the tool calls that never got a result and leaves every other item as it was', () => {
    const parsed = parseOmoSessionFile(
      lines(
        header,
        userEntry('u1', null, 'list files'),
        {
          type: 'message',
          id: 'x1',
          parentId: 'u1',
          message: {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'call_done', name: 'bash', arguments: { command: 'ls' } },
              { type: 'toolCall', id: 'call_open', name: 'read', arguments: { path: '/notes.txt' } },
            ],
          },
        },
        toolResultEntry('r1', 'x1', 'call_done', 'notes.txt', false),
      ),
    )
    if (!parsed.ok) throw new Error(parsed.error.reason)
    const items = failRunningToolCalls(toTimelineItems(parsed.value.entries), 'OmO closed before the tool finished')
    expect(
      items.map((item) => (item.type === 'tool_call' ? [item.callId, item.status, item.error] : [item.type])),
    ).toEqual([
      ['user_message'],
      ['call_done', 'completed', null],
      ['call_open', 'failed', 'OmO closed before the tool finished'],
    ])
  })
})

describe('toProviderSessionSummary', () => {
  test('takes the first and last prompt of the kept conversation path, cut at 100 characters, and skips a session without a prompt', () => {
    const assistant = {
      type: 'message',
      id: 'r0',
      parentId: null,
      message: { role: 'assistant', content: [{ type: 'text', text: 'ready' }] },
    }
    const long = `${'x'.repeat(99)}😀tail`
    const kept = parseOmoSessionFile(
      lines(
        header,
        assistant,
        userEntry('a1', 'r0', 'abandoned question'),
        userEntry('b1', 'r0', '  kept question  '),
        userEntry('b2', 'b1', long),
      ),
    )
    const silent = parseOmoSessionFile(lines(header, assistant))
    if (!kept.ok || !silent.ok) throw new Error('fixture does not parse')
    const updatedAt = new Date('2026-11-13T00:00:00.000Z')
    expect(toProviderSessionSummary(kept.value, '/agent/sessions/--work--/s.jsonl', updatedAt)).toEqual({
      persistence: { version: 1, data: { sessionPath: '/agent/sessions/--work--/s.jsonl' } },
      cwd: '/work',
      title: 'kept question',
      description: `${'x'.repeat(99)}😀`,
      updatedAt: '2026-11-13T00:00:00.000Z',
    })
    expect(toProviderSessionSummary(silent.value, '/agent/sessions/--work--/t.jsonl', updatedAt)).toBeUndefined()
  })
})

describe('toToolCallDetail', () => {
  test('reads the line range of a read call and keeps the arguments of a tool it does not describe', () => {
    expect(toToolCallDetail('read', { path: '/notes.txt', offset: 10, limit: 5 })).toEqual({
      type: 'read',
      filePath: '/notes.txt',
      offset: 10,
      limit: 5,
    })
    expect(toToolCallDetail('edit', { path: '/notes.txt', oldText: 'a', newText: 'b' })).toEqual({
      type: 'unknown',
      input: { path: '/notes.txt', oldText: 'a', newText: 'b' },
      output: null,
    })
  })
})

const header = {
  type: 'session',
  version: 3,
  id: '0a000000-0000-4000-8000-000000000001',
  timestamp: '2026-11-11T00:00:00.000Z',
  cwd: '/work',
}

function lines(...objects: object[]): string {
  return objects.map((object) => JSON.stringify(object)).join('\n')
}

function userEntry(id: string, parentId: string | null, text: string) {
  return { type: 'message', id, parentId, message: { role: 'user', content: text, timestamp: 0 } }
}

function toolResultEntry(id: string, parentId: string, toolCallId: string, text: string, isError: boolean) {
  return {
    type: 'message',
    id,
    parentId,
    message: { role: 'toolResult', toolCallId, toolName: '', content: [{ type: 'text', text }], isError, timestamp: 0 },
  }
}

function textsOf(file: string): string[] {
  const parsed = parseOmoSessionFile(file)
  if (!parsed.ok) throw new Error(parsed.error.reason)
  return toTimelineItems(parsed.value.entries).flatMap((item) => (item.type === 'user_message' ? [item.text] : []))
}
