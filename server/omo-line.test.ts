import { describe, expect, test } from 'bun:test'
import { parseOmoLine } from './omo-line'

describe('parseOmoLine', () => {
  test('reads a failed response by its request id', () => {
    expect(
      parseOmoLine(line({ type: 'response', id: 'r1', command: 'prompt', success: false, error: 'busy' })),
    ).toEqual({ ok: true, value: { kind: 'response', id: 'r1', success: false, error: 'busy' } })
  })

  test('keeps the reason when OmO could not read a request and so names none', () => {
    const error = 'RPC input line exceeds 16777216 characters.'
    expect(parseOmoLine(line({ type: 'response', command: 'parse', success: false, error }))).toEqual({
      ok: true,
      value: { kind: 'unread_request', error },
    })
  })

  test('keeps the routing session id of a multi-session event', () => {
    expect(parseOmoLine(line({ type: 'agent_settled', sessionId: 'rpc-1' }))).toEqual({
      ok: true,
      value: { kind: 'event', sessionId: 'rpc-1', event: { type: 'agent_settled' } },
    })
  })

  test('takes the stop reason and error of the last assistant message when a run ends, unwrapping a provider error', () => {
    const errorMessage = JSON.stringify({ error: { code: 429, message: 'rate limited' } })
    const ended = parseOmoLine(
      line({
        type: 'agent_end',
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: [], stopReason: 'error', errorMessage },
        ],
        willRetry: false,
      }),
    )
    expect(ended).toEqual({
      ok: true,
      value: {
        kind: 'event',
        event: {
          type: 'agent_end',
          stopReason: 'error',
          errorMessage: '429 rate limited',
          policyRefusal: false,
          willRetry: false,
        },
      },
    })
  })

  test('tells a run the provider refused under its usage policy apart from other failures', () => {
    const ended = (category: string) =>
      parseOmoLine(
        line({
          type: 'agent_end',
          messages: [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'refused' }],
          willRetry: false,
          failure: { category, reason: 'r', action: 'a' },
        }),
      )
    expect(ended('policy_refusal')).toMatchObject({ ok: true, value: { event: { policyRefusal: true } } })
    expect(ended('rate_limit')).toMatchObject({ ok: true, value: { event: { policyRefusal: false } } })
  })

  test('turns a text delta into a message delta and ignores other stream events', () => {
    expect(
      parseOmoLine(
        line({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Hel' } }),
      ),
    ).toEqual({
      ok: true,
      value: { kind: 'event', event: { type: 'message_delta', contentIndex: 1, delta: { kind: 'text', text: 'Hel' } } },
    })
    expect(
      parseOmoLine(
        line({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 2 } }),
      ),
    ).toEqual({ ok: true, value: { kind: 'ignored', type: 'message_update' } })
  })

  test('reads notifications with info as the default level, refuses one without an id and ignores progress lines', () => {
    const notify = (record: object) =>
      parseOmoLine(line({ type: 'extension_ui_request', method: 'notify', message: 'Command blocked', ...record }))
    expect([notify({ id: 'n-1', notifyType: 'warning' }), notify({ id: 'n-2' })]).toEqual([
      {
        ok: true,
        value: { kind: 'event', event: { type: 'notify', id: 'n-1', level: 'warning', message: 'Command blocked' } },
      },
      {
        ok: true,
        value: { kind: 'event', event: { type: 'notify', id: 'n-2', level: 'info', message: 'Command blocked' } },
      },
    ])
    expect(notify({}).ok).toBe(false)
    expect(parseOmoLine(line({ type: 'compaction_progress', reason: 'manual', delta: '## 1. User' }))).toEqual({
      ok: true,
      value: { kind: 'ignored', type: 'compaction_progress' },
    })
  })

  test('reads a compaction start and its end with the tokens before it or its failure, keyed by the request id', () => {
    const start = parseOmoLine(line({ type: 'compaction_start', reason: 'threshold', requestId: 'c1' }))
    const done = parseOmoLine(
      line({
        type: 'compaction_end',
        reason: 'threshold',
        requestId: 'c1',
        result: { summary: '## 1. User Requests', tokensBefore: 84278, estimatedTokensAfter: 25627 },
        aborted: false,
        willRetry: false,
      }),
    )
    const failed = parseOmoLine(
      line({
        type: 'compaction_end',
        reason: 'manual',
        requestId: 'c2',
        aborted: false,
        willRetry: false,
        errorMessage: 'Compaction failed: There is nothing older to summarize yet',
      }),
    )
    expect([start, done, failed]).toEqual([
      { ok: true, value: { kind: 'event', event: { type: 'compaction_start', requestId: 'c1', manual: false } } },
      {
        ok: true,
        value: {
          kind: 'event',
          event: { type: 'compaction_end', requestId: 'c1', manual: false, tokensBefore: 84278 },
        },
      },
      {
        ok: true,
        value: {
          kind: 'event',
          event: {
            type: 'compaction_end',
            requestId: 'c2',
            manual: true,
            errorMessage: 'Compaction failed: There is nothing older to summarize yet',
          },
        },
      },
    ])
    expect(parseOmoLine(line({ type: 'compaction_end', reason: 'manual', aborted: false })).ok).toBe(false)
  })

  test('reads dialogs as ui requests and ignores fire-and-forget extension ui methods', () => {
    const dialog = parseOmoLine(
      line({ type: 'extension_ui_request', id: 'ui-1', method: 'confirm', title: 'Delete?', message: 'notes.txt' }),
    )
    expect(dialog).toEqual({
      ok: true,
      value: {
        kind: 'event',
        event: { type: 'ui_request', request: { kind: 'confirm', id: 'ui-1', title: 'Delete?', message: 'notes.txt' } },
      },
    })
    expect(parseOmoLine(line({ type: 'extension_ui_request', id: 'ui-2', method: 'setStatus', text: 'busy' }))).toEqual(
      { ok: true, value: { kind: 'ignored', type: 'extension_ui_request' } },
    )
  })

  test('reads the task snapshot that the OmO task extension emits', () => {
    const snapshot = parseOmoLine(
      line({
        type: 'extension_event',
        name: 'omo.task.updated',
        data: { parent_session_id: 'parent-1', tasks: [{ task_id: 'st_1', status: 'running' }] },
      }),
    )
    expect(snapshot).toEqual({
      ok: true,
      value: {
        kind: 'event',
        event: { type: 'task_update', parentSessionId: 'parent-1', tasks: [{ task_id: 'st_1', status: 'running' }] },
      },
    })
  })

  test('refuses a question_resolved with an outcome it does not know', () => {
    expect(parseOmoLine(line({ type: 'question_resolved', id: 'ui-1', outcome: 'skipped' })).ok).toBe(false)
  })
})

function line(record: object): string {
  return JSON.stringify(record)
}
