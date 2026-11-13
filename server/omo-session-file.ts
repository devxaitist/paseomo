import type {
  ProviderSessionSummary,
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from '@getpaseo/plugin/server/provider'
import type { JsonValue } from '@getpaseo/protocol/agent-types'
import { match } from 'ts-pattern'
import type { ParseError, Result } from '../shared/result'
import { asJsonObject, parseJsonText } from './json'
import { type OmoMessage, parseOmoMessage } from './omo-message'

export type OmoSessionEntry =
  | { kind: 'message'; id: string; parentId: string | null; message: OmoMessage }
  | { kind: 'other'; id: string; parentId: string | null }
export type OmoSessionFile = { cwd: string; entries: OmoSessionEntry[] }

export function parseOmoSessionFile(text: string): Result<OmoSessionFile, ParseError> {
  const [headerLine = '', ...lines] = text.split('\n')
  const header = parseJsonText(headerLine)
  if (!header.ok) return { ok: false, error: { reason: `session header is not JSON: ${header.error.reason}` } }
  const headerObject = asJsonObject(header.value)
  if (headerObject?.type !== 'session') return { ok: false, error: { reason: 'first line is not a session header' } }
  if (headerObject.version !== 3) {
    return { ok: false, error: { reason: `unsupported session version ${String(headerObject.version)}` } }
  }
  if (typeof headerObject.cwd !== 'string') return { ok: false, error: { reason: 'session header has no cwd' } }
  const entries = lines.flatMap((line): OmoSessionEntry[] => {
    if (line.trim() === '') return []
    const parsed = parseJsonText(line)
    if (!parsed.ok) return []
    const entry = parseOmoSessionEntry(parsed.value)
    return entry.ok ? [entry.value] : []
  })
  return { ok: true, value: { cwd: headerObject.cwd, entries } }
}

export function parseOmoSessionEntry(value: JsonValue): Result<OmoSessionEntry, ParseError> {
  const entry = asJsonObject(value)
  if (typeof entry?.id !== 'string') return { ok: false, error: { reason: 'session entry has no id' } }
  const parentId = typeof entry.parentId === 'string' ? entry.parentId : null
  const message =
    entry.type === 'message'
      ? parseOmoMessage(entry.message ?? null)
      : entry.type === 'compaction'
        ? parseOmoMessage({ role: 'compactionSummary' })
        : undefined
  return {
    ok: true,
    value: message?.ok
      ? { kind: 'message', id: entry.id, parentId, message: message.value }
      : { kind: 'other', id: entry.id, parentId },
  }
}

export function toTimelineItems(entries: OmoSessionEntry[]): ProviderTimelineItem[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const path: OmoSessionEntry[] = []
  const seen = new Set<string>()
  let current = entries.at(-1)
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    path.unshift(current)
    current = current.parentId === null ? undefined : byId.get(current.parentId)
  }

  const items: ProviderTimelineItem[] = []
  const toolItemIndex = new Map<string, number>()
  for (const entry of path) {
    if (entry.kind === 'other') continue
    const id = entry.id
    match(entry.message)
      .with({ role: 'user' }, (message) => {
        items.push({ type: 'user_message', id, text: message.text })
      })
      .with({ role: 'assistant' }, (message) => {
        message.blocks.forEach((block, index) => {
          match(block)
            .with({ type: 'text' }, ({ text }) => {
              if (text.trim() !== '') items.push({ type: 'assistant_message', id: `${id}:${index}`, text })
            })
            .with({ type: 'thinking' }, ({ text }) => {
              if (text.trim() !== '') items.push({ type: 'reasoning', id: `${id}:${index}`, text })
            })
            .with({ type: 'toolCall' }, (call) => {
              toolItemIndex.set(call.id, items.length)
              items.push({
                type: 'tool_call',
                id: `tool:${call.id}`,
                callId: call.id,
                name: call.name,
                detail: toToolCallDetail(call.name, call.arguments),
                status: 'running',
                error: null,
              })
            })
            .exhaustive()
        })
        if (message.errorMessage) items.push({ type: 'error', id: `${id}:error`, message: message.errorMessage })
      })
      .with({ role: 'toolResult' }, (message) => {
        const index = toolItemIndex.get(message.toolCallId)
        const call = index === undefined ? undefined : items[index]
        if (index === undefined || call?.type !== 'tool_call') return
        const detail = match(call.detail)
          .with({ type: 'unknown' }, (detail) => ({ ...detail, output: message.text }))
          .with({ type: 'shell' }, (detail) => ({ ...detail, output: message.text }))
          .otherwise((detail) => detail)
        items[index] = message.isError
          ? { ...call, detail, status: 'failed', error: message.text }
          : { ...call, detail, status: 'completed', error: null }
      })
      .with({ role: 'bashExecution' }, (message) => {
        items.push({
          type: 'tool_call',
          id: `tool:${id}`,
          callId: id,
          name: 'bash',
          detail: { type: 'shell', command: message.command, output: message.output, exitCode: message.exitCode },
          status: 'completed',
          error: null,
        })
      })
      .with({ role: 'custom' }, (message) => {
        if (message.display && message.text.trim() !== '') {
          items.push({ type: 'notification', id, level: 'info', message: message.text })
        }
      })
      .with({ role: 'compactionSummary' }, () => {
        items.push({ type: 'compaction', id, status: 'completed' })
      })
      .exhaustive()
  }
  return items
}

export function toProviderSessionSummary(
  file: OmoSessionFile,
  sessionPath: string,
  updatedAt: Date,
): ProviderSessionSummary | undefined {
  const prompts = toTimelineItems(file.entries).flatMap((item) => (item.type === 'user_message' ? [item.text] : []))
  const first = prompts.at(0)
  const last = prompts.at(-1)
  if (first === undefined || last === undefined) return undefined
  const preview = (text: string) => [...text.trim()].slice(0, sessionPreviewLength).join('')
  return {
    persistence: { version: 1, data: { sessionPath } },
    cwd: file.cwd,
    title: preview(first),
    description: preview(last),
    updatedAt: updatedAt.toISOString(),
  }
}

export function failRunningToolCalls(items: ProviderTimelineItem[], error: string): ProviderTimelineItem[] {
  return items.map(
    (item): ProviderTimelineItem =>
      item.type === 'tool_call' && item.status === 'running' ? { ...item, status: 'failed', error } : item,
  )
}

export function toToolCallDetail(name: string, args: JsonValue): ProviderToolCallDetail {
  const input = asJsonObject(args)
  if (name === 'read' && typeof input?.path === 'string') {
    return {
      type: 'read',
      filePath: input.path,
      ...(typeof input.offset === 'number' ? { offset: input.offset } : {}),
      ...(typeof input.limit === 'number' ? { limit: input.limit } : {}),
    }
  }
  if (name === 'bash' && typeof input?.command === 'string') return { type: 'shell', command: input.command }
  return { type: 'unknown', input: args, output: null }
}

const sessionPreviewLength = 100
