import type { ProviderEvent, ProviderTimelineItem, ProviderToolCallDetail } from '@getpaseo/plugin/server/provider'
import { match } from 'ts-pattern'
import { toTimelineItems, toToolCallDetail } from './omo-session-file'
import type { SessionInput } from './session-input'

export type TimelineState = {
  sessionId: string
  extensionPath: string
  prompted: boolean
  nextMessageSeq: number
  message?: { key: string; texts: ReadonlyMap<number, string> }
  runningTools: ReadonlyMap<string, { name: string; detail: ProviderToolCallDetail }>
}

export function applyToTimeline(
  state: TimelineState,
  input: SessionInput,
): { state: TimelineState; events: ProviderEvent[] } {
  const { sessionId, runningTools } = state
  const unchanged = { state, events: [] }
  const publish = (item: ProviderTimelineItem): ProviderEvent => ({ type: 'timeline.item', sessionId, item })
  const openMessage = () =>
    state.message
      ? { message: state.message, nextMessageSeq: state.nextMessageSeq }
      : {
          message: { key: `${sessionId}:${state.nextMessageSeq}`, texts: new Map<number, string>() },
          nextMessageSeq: state.nextMessageSeq + 1,
        }
  const withOutput = (detail: ProviderToolCallDetail, output: string): ProviderToolCallDetail =>
    match(detail)
      .with({ type: 'shell' }, (shell) => ({ ...shell, output }))
      .with({ type: 'unknown' }, (unknown) => ({ ...unknown, output }))
      .otherwise((other) => other)

  return match(input)
    .with({ kind: 'prompt_sent' }, ({ clientMessageId, text }) => ({
      state: { ...state, prompted: true },
      events: [publish({ type: 'user_message', id: `user:${clientMessageId}`, text, clientMessageId })],
    }))
    .with({ kind: 'omo_event' }, ({ event }) =>
      match(event)
        .with({ type: 'message_start' }, ({ role }) => {
          if (role !== 'assistant') return unchanged
          const message = { key: `${sessionId}:${state.nextMessageSeq}`, texts: new Map<number, string>() }
          return { state: { ...state, nextMessageSeq: state.nextMessageSeq + 1, message }, events: [] }
        })
        .with({ type: 'message_delta' }, ({ contentIndex, delta }) => {
          const { message, nextMessageSeq } = openMessage()
          const text = (message.texts.get(contentIndex) ?? '') + delta.text
          const next = {
            ...state,
            nextMessageSeq,
            message: { ...message, texts: new Map(message.texts).set(contentIndex, text) },
          }
          if (text.trim() === '') return { state: next, events: [] }
          const id = `${message.key}:${contentIndex}`
          const item: ProviderTimelineItem =
            delta.kind === 'text' ? { type: 'assistant_message', id, text } : { type: 'reasoning', id, text }
          return { state: next, events: [publish(item)] }
        })
        .with({ type: 'message_end' }, ({ message }) => {
          if (message.role !== 'assistant') return unchanged
          const { message: streamed, nextMessageSeq } = openMessage()
          const events = message.blocks.flatMap((block, index): ProviderEvent[] => {
            const id = `${streamed.key}:${index}`
            if (block.type === 'toolCall' || block.text.trim() === '' || streamed.texts.get(index) === block.text)
              return []
            return [
              publish(
                block.type === 'text'
                  ? { type: 'assistant_message', id, text: block.text }
                  : { type: 'reasoning', id, text: block.text },
              ),
            ]
          })
          return { state: { ...state, nextMessageSeq, message: undefined }, events }
        })
        .with({ type: 'entry_appended' }, ({ entry }) => {
          if (entry.kind !== 'message') return unchanged
          if (entry.message.role !== 'custom') return unchanged
          return { state, events: toTimelineItems([entry]).map(publish) }
        })
        .with({ type: 'tool_start' }, ({ toolCallId, toolName, args }) => {
          const detail = toToolCallDetail(toolName, args)
          const tools = new Map(runningTools).set(toolCallId, { name: toolName, detail })
          const id = `tool:${toolCallId}`
          return {
            state: { ...state, runningTools: tools },
            events: [
              publish({
                type: 'tool_call',
                id,
                callId: toolCallId,
                name: toolName,
                detail,
                status: 'running',
                error: null,
              }),
            ],
          }
        })
        .with({ type: 'tool_update' }, ({ toolCallId, partialText }) => {
          const tool = runningTools.get(toolCallId)
          if (!tool) return unchanged
          const detail = withOutput(tool.detail, partialText)
          const id = `tool:${toolCallId}`
          return {
            state,
            events: [
              publish({
                type: 'tool_call',
                id,
                callId: toolCallId,
                name: tool.name,
                detail,
                status: 'running',
                error: null,
              }),
            ],
          }
        })
        .with({ type: 'tool_end' }, ({ toolCallId, resultText, isError }) => {
          const tool = runningTools.get(toolCallId)
          if (!tool) return unchanged
          const tools = new Map(runningTools)
          tools.delete(toolCallId)
          const detail = withOutput(tool.detail, resultText)
          const id = `tool:${toolCallId}`
          const item: ProviderTimelineItem = isError
            ? {
                type: 'tool_call',
                id,
                callId: toolCallId,
                name: tool.name,
                detail,
                status: 'failed',
                error: resultText,
              }
            : { type: 'tool_call', id, callId: toolCallId, name: tool.name, detail, status: 'completed', error: null }
          return { state: { ...state, runningTools: tools }, events: [publish(item)] }
        })
        .with({ type: 'tools_unavailable' }, ({ reason }) => {
          const notice: ProviderEvent = {
            type: 'session.notice',
            sessionId,
            notice: {
              id: 'paseo-tools-unavailable',
              severity: 'warning',
              title: 'Could not attach Paseo tools',
              description: reason,
            },
          }
          return { state, events: [notice] }
        })
        .with({ type: 'extension_error' }, ({ extensionPath, message }) => {
          if (extensionPath !== state.extensionPath) return unchanged
          const notice: ProviderEvent = {
            type: 'session.notice',
            sessionId,
            notice: {
              id: 'paseo-extension-error',
              severity: 'warning',
              title: 'Paseo tools failed inside OmO',
              description: message,
            },
          }
          return { state, events: [notice] }
        })
        .with({ type: 'notify' }, ({ id, level, message }) =>
          state.prompted
            ? { state, events: [publish({ type: 'notification', id: `notify:${id}`, level, message })] }
            : unchanged,
        )
        .with({ type: 'compaction_start' }, ({ requestId, manual }) => ({
          state,
          events: [
            publish({
              type: 'compaction',
              id: `compaction:${requestId}`,
              status: 'loading',
              trigger: manual ? 'manual' : 'auto',
            }),
          ],
        }))
        .with({ type: 'compaction_end' }, ({ requestId, manual, tokensBefore, errorMessage }) => ({
          state,
          events: [
            publish({
              type: 'compaction',
              id: `compaction:${requestId}`,
              status: 'completed',
              trigger: manual ? 'manual' : 'auto',
              ...(tokensBefore === undefined ? {} : { preTokens: tokensBefore }),
            }),
            ...(errorMessage === undefined
              ? []
              : [
                  publish({
                    type: 'notification',
                    id: `compaction:${requestId}:error`,
                    level: 'warning',
                    message: errorMessage,
                  }),
                ]),
          ],
        }))
        .otherwise(() => unchanged),
    )
    .with({ kind: 'channel_closed' }, () => ({
      state: {
        ...state,
        message: undefined,
        runningTools: new Map<string, { name: string; detail: ProviderToolCallDetail }>(),
      },
      events: [...runningTools].map(([callId, tool]) =>
        publish({
          type: 'tool_call',
          id: `tool:${callId}`,
          callId,
          name: tool.name,
          detail: tool.detail,
          status: 'failed',
          error: 'OmO closed before the tool finished',
        }),
      ),
    }))
    .with(
      { kind: 'prompt_failed' },
      { kind: 'prompt_handled' },
      { kind: 'ui_answered' },
      { kind: 'ui_timed_out' },
      { kind: 'relaunched' },
      { kind: 'relaunch_failed' },
      () => unchanged,
    )
    .exhaustive()
}
