import type * as fsPromises from 'node:fs/promises'
import type {
  ProviderConfigChanges,
  ProviderConfigState,
  ProviderEvent,
  ProviderInput,
  ProviderPermissionResponse,
  ProviderPrompt,
  ProviderTimelineItem,
} from '@getpaseo/plugin/server/provider'
import { match } from 'ts-pattern'
import type { ParseError, Result } from '../shared/result'
import { asJsonObject } from './json'
import {
  type ConnectSocket,
  describeOmoClose,
  describeOmoError,
  type LaunchError,
  launchOmo,
  type OmoChannel,
  type OmoCommand,
  type OmoLaunch,
  type OmoMcpServer,
  type OmoReadError,
  type OmoRequestError,
  readOmoAnswer,
  replyToOmoUi,
  type SpawnProcess,
} from './omo-channel'
import { parseOmoCommands } from './omo-commands'
import { parseOmoModels, parseProviderModelId, toProviderModels } from './omo-models'
import { defaultOmoOptions, type OmoOptions, parseOmoOptions, toOmoOptionControls } from './omo-options'
import { omoProjectDir } from './omo-paths'
import { parseOmoProtocolInfo } from './omo-protocol-info'
import { failRunningToolCalls, parseOmoSessionFile, toTimelineItems } from './omo-session-file'
import { parseOmoSessionRef } from './omo-session-ref'
import { parseOmoSessionStats, toProviderUsage } from './omo-session-stats'
import { type OmoState, parseOmoState } from './omo-state'
import { type SubagentFs, watchOmoSubagents } from './omo-subagents'
import type { ParentState } from './omo-task'
import { applyToPendingUi, type PendingUiState } from './pending-ui'
import { toPromptText } from './prompt-text'
import type { SessionInput } from './session-input'
import { applyToTimeline, type TimelineState } from './timeline'
import { applyToTurn, type TurnState } from './turn'

export type OmoSession = {
  prompt(prompt: ProviderPrompt): void
  answer(permissionId: string, response: ProviderPermissionResponse): void
  interrupt(): Promise<Result<void, OmoRequestError>>
  configure(changes: ProviderConfigChanges): Promise<Result<void, ConfigureError>>
  canStopRuntime(): Promise<boolean>
  close(): Promise<void>
}
export type OpenSessionError = LaunchError | { kind: 'persistence_unreadable'; reason: string } | OmoReadError
export type ConfigureError =
  | { kind: 'unsupported'; field: 'mode' | 'settings' | 'model' | 'thinkingOption' }
  | { kind: 'model_unreadable'; reason: string }
  | { kind: 'options_unreadable'; reason: string }
  | OmoReadError

export const omoCapabilities = [
  'prompt.message',
  'prompt.command',
  'prompt.image',
  'prompt.steer',
  'session.can_stop_runtime',
  'session.configure',
  'session.list',
  'session.persistence',
  'session.subsession',
  'permission',
] as const

export async function openOmoSession(
  spawn: SpawnProcess,
  connect: ConnectSocket,
  fs: SubagentFs & Pick<typeof fsPromises, 'realpath'>,
  parents: Map<string, ParentState>,
  launch: OmoLaunch,
  open: Extract<ProviderInput, { type: 'session.open' }>,
  emit: (event: ProviderEvent) => void,
): Promise<Result<OmoSession, OpenSessionError>> {
  const { requestId, sessionId, config } = open
  const resumed = open.persistence === undefined ? undefined : parseOmoSessionRef(open.persistence)
  if (resumed && !resumed.ok)
    return { ok: false, error: { kind: 'persistence_unreadable', reason: resumed.error.reason } }
  const sessionRef = resumed?.value
  const warnings: string[] = []

  let history: ProviderTimelineItem[] = []
  if (sessionRef && open.history === 'replay') {
    const text = await fs.readFile(sessionRef.sessionPath, 'utf8').then(
      (value): Result<string, ParseError> => ({ ok: true, value }),
      (error): Result<string, ParseError> => ({ ok: false, error: { reason: String(error) } }),
    )
    const file = text.ok ? parseOmoSessionFile(text.value) : text
    if (file.ok)
      history = failRunningToolCalls(toTimelineItems(file.value.entries), 'OmO closed before the tool finished')
    else warnings.push(`Could not show the earlier conversation: ${file.error.reason}`)
  }

  const mcpServers: Record<string, OmoMcpServer> = {}
  for (const [name, server] of Object.entries(config.mcpServers)) {
    match(server)
      .with({ type: 'stdio' }, ({ command, args, env }) => {
        mcpServers[name] = { type: 'stdio', command, ...(args ? { args } : {}), ...(env ? { env } : {}) }
      })
      .with({ type: 'http' }, ({ url, headers }) => {
        mcpServers[name] = { type: 'http', url, ...(headers ? { headers } : {}) }
      })
      .with({ type: 'sse' }, () => {
        warnings.push(`OmO cannot use the SSE MCP server ${name}`)
      })
      .exhaustive()
  }

  const givenOptions = parseOmoOptions(config.providerOptions ?? {})
  if (!givenOptions.ok) {
    warnings.push(`Ultrawork is off because the OmO options could not be read: ${givenOptions.error.reason}`)
  }
  let options: OmoOptions = givenOptions.ok ? { ...defaultOmoOptions, ...givenOptions.value } : defaultOmoOptions

  const since = new Date().toISOString()
  const launched = await launchOmo(spawn, launch, sessionRef, mcpServers)
  if (!launched.ok) return { ok: false, error: launched.error }
  let channel = launched.value

  if (config.model !== undefined) {
    const model = parseProviderModelId(config.model)
    const switched = model.ok
      ? await channel.request(
          { type: 'set_model', provider: model.value.provider, modelId: model.value.id, scope: 'session' },
          requestDeadlineMs,
        )
      : undefined
    if (!model.ok) warnings.push(`Kept the current model: ${model.error.reason}`)
    else if (switched && !switched.ok) {
      warnings.push(`OmO kept its current model instead of ${config.model}: ${describeOmoError(switched.error)}`)
    }
  }
  if (config.thinkingOption !== undefined) {
    const switched = await channel.request(
      { type: 'set_thinking_level', level: config.thinkingOption, scope: 'turn' },
      requestDeadlineMs,
    )
    if (!switched.ok) {
      warnings.push(
        `OmO kept its thinking level instead of ${config.thinkingOption}: ${describeOmoError(switched.error)}`,
      )
    }
  }

  const opened = await readConfig(channel, options)
  if (!opened.ok) {
    await channel.close()
    return { ok: false, error: opened.error }
  }
  const info = await readOmoAnswer(channel, { type: 'get_protocol_info' }, parseOmoProtocolInfo, requestDeadlineMs)
  if (!info.ok) {
    await channel.close()
    return { ok: false, error: info.error }
  }
  const { sessionFile, sessionId: omoSessionId } = opened.value.state
  const resumablePath = config.persist ? sessionFile : null
  const agentId = config.env.PASEO_AGENT_ID
  parents.set(omoSessionId, { kind: 'live', since, ...(agentId ? { agentId } : {}) })
  emit({
    type: 'session.opened',
    requestId,
    sessionId,
    capabilities: omoCapabilities,
    restoration: 'core',
    cwd: config.cwd,
    ...(sessionFile ? { persistence: { version: 1, data: { sessionPath: sessionFile } } } : {}),
    ...(config.title ? { title: config.title } : {}),
  })
  warnings.forEach((title, index) =>
    emit({ type: 'session.notice', sessionId, notice: { id: `open-warning-${index}`, severity: 'warning', title } }),
  )
  for (const item of history) emit({ type: 'timeline.item', sessionId, item })
  emit({ type: 'session.config', sessionId, config: opened.value.config })

  const { agentDir } = info.value
  const projectDir = await fs.realpath(config.cwd).then(
    (cwd) => omoProjectDir(agentDir, cwd),
    (error) => {
      emit({
        type: 'session.notice',
        sessionId,
        notice: {
          id: 'subtasks-unavailable',
          severity: 'warning',
          title: 'Cannot follow subtasks',
          description: String(error),
        },
      })
      return undefined
    },
  )
  const subagents =
    projectDir === undefined
      ? undefined
      : await watchOmoSubagents(
          connect,
          fs,
          parents,
          { sessionId, cwd: config.cwd, omoSessionId, agentDir, projectDir },
          emit,
        )

  let turn: TurnState = {
    kind: 'idle',
    sessionId,
    nextTurnSeq: 1,
    relaunch: resumablePath === null ? 'unavailable' : 'not_needed',
  }
  let timeline: TimelineState = {
    sessionId,
    extensionPath: launch.extensionPath,
    prompted: false,
    nextMessageSeq: 1,
    runningTools: new Map(),
  }
  let pendingUi: PendingUiState = { sessionId, requests: new Map() }
  let closing = false
  let exited = false
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const reportUsage = async (turnId: string | undefined) => {
    const stats = await readOmoAnswer(channel, { type: 'get_session_stats' }, parseOmoSessionStats, requestDeadlineMs)
    if (!stats.ok) {
      match(stats.error)
        .with({ kind: 'request_failed', error: { kind: 'closed' } }, () => {})
        .with({ kind: 'request_failed', error: { kind: 'failed' } }, ({ error }) =>
          console.warn(`paseomo: get_session_stats failed: ${error.reason}`),
        )
        .with({ kind: 'response_unreadable' }, ({ reason }) => console.warn(`paseomo: ${reason}`))
        .exhaustive()
      return
    }
    if (closing) return
    emit({ type: 'session.usage', sessionId, ...(turnId ? { turnId } : {}), usage: toProviderUsage(stats.value) })
  }
  const apply = (input: SessionInput) => {
    const turned = applyToTurn(turn, input)
    const drawn = applyToTimeline(timeline, input)
    const asked = applyToPendingUi(pendingUi, input)
    const endedTurnId = turn.kind === 'running' && turned.state.kind === 'idle' ? turn.turnId : undefined
    turn = turned.state
    timeline = drawn.state
    pendingUi = asked.state
    for (const event of [...turned.events, ...drawn.events, ...asked.events]) emit(event)
    for (const reply of asked.replies) replyToOmoUi(channel, reply)
    if (endedTurnId !== undefined && input.kind !== 'channel_closed') void reportUsage(endedTurnId)
  }

  const retired = new WeakSet<OmoChannel>()
  const follow = (source: OmoChannel) => {
    void (async () => {
      for await (const input of source.inputs) {
        if (retired.has(source)) continue
        match(input)
          .with({ kind: 'event' }, ({ event }) => {
            apply({ kind: 'omo_event', event })
            if (event.type === 'task_update' && event.parentSessionId === omoSessionId) subagents?.update(event.tasks)
            if (event.type !== 'ui_request' || event.request.timeoutMs === undefined) return
            const requestId = event.request.id
            const timer = setTimeout(() => {
              timers.delete(timer)
              apply({ kind: 'ui_timed_out', requestId })
            }, event.request.timeoutMs)
            timers.add(timer)
          })
          .with({ kind: 'ignored' }, () => {})
          .with({ kind: 'unreadable' }, ({ reason }) => console.warn(`paseomo: skipped an OmO line: ${reason}`))
          .with({ kind: 'closed' }, ({ close }) => {
            timers.forEach(clearTimeout)
            timers.clear()
            exited = true
            apply({ kind: 'channel_closed', close })
            parents.set(omoSessionId, { kind: 'closed', ...(agentId ? { agentId } : {}) })
            subagents?.close()
            if (closing) return
            emit({ type: 'session.runtime_failed', sessionId, error: { message: describeOmoClose(close) } })
          })
          .exhaustive()
      }
    })()
  }
  let queued: Promise<unknown> = Promise.resolve()
  const afterQueued = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queued.then(work)
    queued = next.catch((error: unknown) => console.warn(`paseomo: ${String(error)}`))
    return next
  }
  let relaunchFailure: LaunchError | OmoReadError | undefined
  const relaunch = async (sessionPath: string): Promise<Result<void, LaunchError | OmoReadError>> => {
    retired.add(channel)
    if (!exited) await channel.close()
    const gone = (error: LaunchError | OmoReadError): Result<void, LaunchError | OmoReadError> => {
      exited = true
      relaunchFailure = error
      parents.set(omoSessionId, { kind: 'closed', ...(agentId ? { agentId } : {}) })
      return { ok: false, error }
    }
    const relaunchedSince = new Date().toISOString()
    const next = await launchOmo(spawn, launch, { sessionPath }, mcpServers)
    if (!next.ok) return gone(next.error)
    const reopened = await readConfig(next.value, options)
    if (!reopened.ok) {
      await next.value.close()
      return gone(reopened.error)
    }
    channel = next.value
    exited = false
    relaunchFailure = undefined
    follow(channel)
    parents.set(omoSessionId, { kind: 'live', since: relaunchedSince, ...(agentId ? { agentId } : {}) })
    if (!closing) emit({ type: 'session.config', sessionId, config: reopened.value.config })
    return { ok: true, value: undefined }
  }

  follow(channel)

  await reportUsage(undefined)
  const commands = await readOmoAnswer(channel, { type: 'get_commands' }, parseOmoCommands, requestDeadlineMs)
  if (commands.ok) emit({ type: 'session.commands', sessionId, commands: commands.value })
  else
    match(commands.error)
      .with({ kind: 'request_failed', error: { kind: 'closed' } }, () => {})
      .with({ kind: 'request_failed', error: { kind: 'failed' } }, ({ error }) =>
        console.warn(`paseomo: get_commands failed: ${error.reason}`),
      )
      .with({ kind: 'response_unreadable' }, ({ reason }) => console.warn(`paseomo: ${reason}`))
      .exhaustive()
  emit({ type: 'session.ready', requestId, sessionId })
  return {
    ok: true,
    value: {
      prompt: (prompt) => {
        const { clientMessageId } = prompt
        const { text, shown, images } = match(prompt.input)
          .with({ type: 'message' }, ({ content }) => {
            const text = content.flatMap((part) => (part.type === 'image' ? [] : [toPromptText(part)])).join('\n\n')
            return {
              text: options.ultrawork && !text.startsWith('/') && !text.startsWith('$') ? `ulw ${text}` : text,
              shown: content
                .flatMap((part) => (part.type === 'text' && !('mimeType' in part) ? [part.text] : []))
                .join('\n')
                .trim(),
              images: content.flatMap((part) =>
                part.type === 'image' ? [{ type: 'image', data: part.data, mimeType: part.mimeType }] : [],
              ),
            }
          })
          .with({ type: 'command' }, ({ name, arguments: args }) => {
            const text = args === '' ? `/${name}` : `/${name} ${args}`
            return { text, shown: text, images: [] }
          })
          .exhaustive()
        const steering = turn.kind === 'running'
        const relaunchDue =
          turn.relaunch === 'pending' &&
          !steering &&
          pendingUi.requests.size === 0 &&
          !(subagents?.mayHaveLiveTasks() ?? false)
        apply({ kind: 'prompt_sent', clientMessageId, text: shown })
        void afterQueued(async () => {
          if (closing) return
          if (relaunchDue && resumablePath !== null) {
            const idle =
              exited ||
              (await readOmoAnswer(channel, { type: 'get_state' }, parseOmoState, activityDeadlineMs).then(
                (state) => state.ok && state.value.activity === 'idle',
              ))
            if (idle) {
              const relaunched = await relaunch(resumablePath)
              if (closing) return
              if (!relaunched.ok) return apply({ kind: 'relaunch_failed', clientMessageId, error: relaunched.error })
              apply({ kind: 'relaunched' })
            }
          }
          if (relaunchFailure) return apply({ kind: 'relaunch_failed', clientMessageId, error: relaunchFailure })
          void channel
            .request(
              {
                type: 'prompt',
                message: text,
                ...(images.length > 0 ? { images } : {}),
                ...(steering ? { streamingBehavior: 'steer' } : {}),
              },
              undefined,
            )
            .then((sent) => {
              if (!sent.ok) return apply({ kind: 'prompt_failed', clientMessageId, error: sent.error })
              if (asJsonObject(sent.value)?.disposition === 'handled')
                apply({ kind: 'prompt_handled', clientMessageId })
            })
        })
      },
      answer: (permissionId, response) => apply({ kind: 'ui_answered', requestId: permissionId, response }),
      interrupt: () =>
        afterQueued(async (): Promise<Result<void, OmoRequestError>> => {
          const aborted = await channel.request({ type: 'abort' }, requestDeadlineMs)
          return aborted.ok ? { ok: true, value: undefined } : aborted
        }),
      configure: (changes) =>
        afterQueued(async (): Promise<Result<void, ConfigureError>> => {
          const unsupported =
            changes.mode !== undefined
              ? 'mode'
              : Object.keys(changes.settings ?? {}).length > 0
                ? 'settings'
                : changes.model === null
                  ? 'model'
                  : changes.thinkingOption === null
                    ? 'thinkingOption'
                    : undefined
          if (unsupported) return { ok: false, error: { kind: 'unsupported', field: unsupported } }
          const changedOptions =
            changes.providerOptions === undefined ? undefined : parseOmoOptions(changes.providerOptions)
          if (changedOptions && !changedOptions.ok) {
            return { ok: false, error: { kind: 'options_unreadable', reason: changedOptions.error.reason } }
          }
          const model = typeof changes.model === 'string' ? parseProviderModelId(changes.model) : undefined
          if (model && !model.ok) return { ok: false, error: { kind: 'model_unreadable', reason: model.error.reason } }
          const commands: OmoCommand[] = [
            ...(model?.ok
              ? [{ type: 'set_model', provider: model.value.provider, modelId: model.value.id, scope: 'session' }]
              : []),
            ...(changes.thinkingOption
              ? [{ type: 'set_thinking_level', level: changes.thinkingOption, scope: 'turn' }]
              : []),
          ]
          if (commands.length === 0 && changedOptions === undefined) return { ok: true, value: undefined }
          let failure: OmoReadError | undefined
          for (const command of commands) {
            const answer = await channel.request(command, requestDeadlineMs)
            if (answer.ok) continue
            failure = { kind: 'request_failed', command: command.type, error: answer.error }
            break
          }
          const nextOptions =
            failure === undefined && changedOptions ? { ...options, ...changedOptions.value } : options
          const configured = await readConfig(channel, nextOptions)
          if (configured.ok) {
            options = nextOptions
            emit({ type: 'session.config', sessionId, config: configured.value.config })
          }
          if (failure) return { ok: false, error: failure }
          return configured.ok ? { ok: true, value: undefined } : { ok: false, error: configured.error }
        }),
      canStopRuntime: async () => {
        const quiet = () =>
          turn.kind === 'idle' && pendingUi.requests.size === 0 && !(subagents?.mayHaveLiveTasks() ?? false)
        if (exited) return true
        if (!quiet()) return false
        const state = await readOmoAnswer(channel, { type: 'get_state' }, parseOmoState, activityDeadlineMs)
        return exited || (state.ok && state.value.activity !== 'busy' && quiet())
      },
      close: async () => {
        closing = true
        subagents?.close()
        await queued
        await channel.close()
      },
    },
  }
}

const requestDeadlineMs = 60_000
const activityDeadlineMs = 10_000

async function readConfig(
  channel: OmoChannel,
  options: OmoOptions,
): Promise<Result<{ state: OmoState; config: ProviderConfigState }, OmoReadError>> {
  const models = await readOmoAnswer(channel, { type: 'get_available_models' }, parseOmoModels, requestDeadlineMs)
  if (!models.ok) return models
  const state = await readOmoAnswer(channel, { type: 'get_state' }, parseOmoState, requestDeadlineMs)
  if (!state.ok) return state
  const providerModels = toProviderModels(models.value)
  const current = state.value.model
  const model = current ? `${current.provider}/${current.id}` : undefined
  return {
    ok: true,
    value: {
      state: state.value,
      config: {
        ...(model ? { model } : {}),
        thinkingOption: state.value.thinkingLevel,
        models: providerModels,
        modes: [],
        thinkingOptions: providerModels.find((candidate) => candidate.id === model)?.thinkingOptions ?? [],
        controls: toOmoOptionControls(options),
        providerOptions: options,
      },
    },
  }
}
