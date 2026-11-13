import { describe, expect, test } from 'bun:test'
import type { ProviderEvent, ProviderTimelineItem } from '@getpaseo/plugin/server/provider'
import type { OmoEvent } from './omo-line'
import type { SessionInput } from './session-input'
import { applyToTimeline, type TimelineState } from './timeline'

describe('applyToTimeline', () => {
  test('shows a sent prompt as a user message that Paseo can match to its own', () => {
    const { events } = run(start, [{ kind: 'prompt_sent', clientMessageId: 'm1', text: 'hello' }])
    expect(items(events)).toEqual([{ type: 'user_message', id: 'user:m1', text: 'hello', clientMessageId: 'm1' }])
  })

  test('streams each block of an assistant message under one id and gives the next message new ids', () => {
    const { events } = run(start, [
      omo({ type: 'message_start', role: 'assistant' }),
      omo({ type: 'message_delta', contentIndex: 0, delta: { kind: 'thinking', text: 'Let me' } }),
      omo({ type: 'message_delta', contentIndex: 1, delta: { kind: 'text', text: 'Hel' } }),
      omo({ type: 'message_delta', contentIndex: 1, delta: { kind: 'text', text: 'lo' } }),
      omo({
        type: 'message_end',
        message: {
          role: 'assistant',
          blocks: [
            { type: 'thinking', text: 'Let me check' },
            { type: 'text', text: 'Hello' },
          ],
        },
      }),
      omo({ type: 'message_start', role: 'assistant' }),
      omo({ type: 'message_delta', contentIndex: 0, delta: { kind: 'text', text: 'Done' } }),
    ])
    expect(items(events)).toEqual([
      { type: 'reasoning', id: 's:1:0', text: 'Let me' },
      { type: 'assistant_message', id: 's:1:1', text: 'Hel' },
      { type: 'assistant_message', id: 's:1:1', text: 'Hello' },
      { type: 'reasoning', id: 's:1:0', text: 'Let me check' },
      { type: 'assistant_message', id: 's:2:0', text: 'Done' },
    ])
  })

  test('draws a tool call until it ends and fails the calls still running when OmO goes away', () => {
    const { events, state } = run(start, [
      omo({ type: 'tool_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } }),
      omo({ type: 'tool_update', toolCallId: 'c1', partialText: 'a.txt' }),
      omo({ type: 'tool_end', toolCallId: 'c1', resultText: 'a.txt\nb.txt', isError: false }),
      omo({ type: 'tool_start', toolCallId: 'c2', toolName: 'read', args: { path: '/missing.txt' } }),
      omo({ type: 'tool_end', toolCallId: 'c2', resultText: 'no such file', isError: true }),
      omo({ type: 'tool_start', toolCallId: 'c3', toolName: 'bash', args: { command: 'sleep 60' } }),
      { kind: 'channel_closed', close: { kind: 'disconnected' } },
    ])
    expect(items(events)).toEqual([
      tool('c1', 'bash', { type: 'shell', command: 'ls' }, 'running'),
      tool('c1', 'bash', { type: 'shell', command: 'ls', output: 'a.txt' }, 'running'),
      tool('c1', 'bash', { type: 'shell', command: 'ls', output: 'a.txt\nb.txt' }, 'completed'),
      tool('c2', 'read', { type: 'read', filePath: '/missing.txt' }, 'running'),
      {
        ...tool('c2', 'read', { type: 'read', filePath: '/missing.txt' }, 'running'),
        status: 'failed',
        error: 'no such file',
      },
      tool('c3', 'bash', { type: 'shell', command: 'sleep 60' }, 'running'),
      {
        ...tool('c3', 'bash', { type: 'shell', command: 'sleep 60' }, 'running'),
        status: 'failed',
        error: 'OmO closed before the tool finished',
      },
    ])
    expect(state.runningTools.size).toBe(0)
  })

  test('draws only the recorded entries that do not stream, under the same id as the history', () => {
    const { events } = run(start, [
      omo({
        type: 'entry_appended',
        entry: {
          kind: 'message',
          id: 'e1',
          parentId: 'p1',
          message: { role: 'custom', text: 'Task done', display: true },
        },
      }),
      omo({
        type: 'entry_appended',
        entry: {
          kind: 'message',
          id: 'e2',
          parentId: 'e1',
          message: { role: 'assistant', blocks: [{ type: 'text', text: 'Hello' }] },
        },
      }),
    ])
    expect(items(events)).toEqual([{ type: 'notification', id: 'e1', level: 'info', message: 'Task done' }])
  })

  test('opens a compaction as loading and closes it under the same id, warning with the reason when it failed', () => {
    const { events } = run(start, [
      omo({ type: 'compaction_start', requestId: 'c1', manual: false }),
      omo({ type: 'compaction_end', requestId: 'c1', manual: false, tokensBefore: 84278 }),
      omo({ type: 'compaction_start', requestId: 'c2', manual: true }),
      omo({ type: 'compaction_end', requestId: 'c2', manual: true, errorMessage: 'Compaction failed: nothing older' }),
    ])
    expect(items(events)).toEqual([
      { type: 'compaction', id: 'compaction:c1', status: 'loading', trigger: 'auto' },
      { type: 'compaction', id: 'compaction:c1', status: 'completed', trigger: 'auto', preTokens: 84278 },
      { type: 'compaction', id: 'compaction:c2', status: 'loading', trigger: 'manual' },
      { type: 'compaction', id: 'compaction:c2', status: 'completed', trigger: 'manual' },
      {
        type: 'notification',
        id: 'compaction:c2:error',
        level: 'warning',
        message: 'Compaction failed: nothing older',
      },
    ])
  })

  test('warns with the reason when the Paseo tools could not be attached', () => {
    const { events } = run(start, [omo({ type: 'tools_unavailable', reason: 'invalid server config' })])
    expect(events).toMatchObject([
      { type: 'session.notice', sessionId: 's', notice: { severity: 'warning', description: 'invalid server config' } },
    ])
  })

  test('warns when our extension fails inside OmO and ignores the errors of other extensions', () => {
    const { events } = run(start, [
      omo({ type: 'extension_error', extensionPath: '/plugin/omo-extension.ts', message: 'boom' }),
      omo({ type: 'extension_error', extensionPath: '/other/extension.ts', message: 'other' }),
    ])
    expect(events).toEqual([
      {
        type: 'session.notice',
        sessionId: 's',
        notice: {
          id: 'paseo-extension-error',
          severity: 'warning',
          title: 'Paseo tools failed inside OmO',
          description: 'boom',
        },
      },
    ])
  })
})

const start: TimelineState = {
  sessionId: 's',
  extensionPath: '/plugin/omo-extension.ts',
  prompted: false,
  nextMessageSeq: 1,
  runningTools: new Map(),
}

function omo(event: OmoEvent): SessionInput {
  return { kind: 'omo_event', event }
}

function tool(
  callId: string,
  name: string,
  detail: Extract<ProviderTimelineItem, { type: 'tool_call' }>['detail'],
  status: 'running' | 'completed',
): Extract<ProviderTimelineItem, { type: 'tool_call' }> {
  return { type: 'tool_call', id: `tool:${callId}`, callId, name, detail, status, error: null }
}

function items(events: ProviderEvent[]): ProviderTimelineItem[] {
  return events.flatMap((event) => (event.type === 'timeline.item' ? [event.item] : []))
}

function run(state: TimelineState, inputs: SessionInput[]): { state: TimelineState; events: ProviderEvent[] } {
  return inputs.reduce(
    (acc, input) => {
      const next = applyToTimeline(acc.state, input)
      return { state: next.state, events: [...acc.events, ...next.events] }
    },
    { state, events: [] as ProviderEvent[] },
  )
}
