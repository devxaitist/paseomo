import type * as fsPromises from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  negotiateProviderCapabilities,
  type ProviderConnectRequest,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderSessionSummary,
} from '@getpaseo/plugin/server/provider'
import { match } from 'ts-pattern'
import type { ParseError, Result } from '../shared/result'
import {
  type ConnectSocket,
  launchOmo,
  type OmoLaunch,
  type OmoRequestError,
  readOmoAnswer,
  type SpawnProcess,
} from './omo-channel'
import { writeOmoExtension } from './omo-extension-file'
import { omoExtensionSource } from './omo-extension-source'
import { parseOmoModels, toProviderModels } from './omo-models'
import { parseOmoProtocolInfo } from './omo-protocol-info'
import {
  type ConfigureError,
  omoCapabilities,
  type OmoSession,
  type OpenSessionError,
  openOmoSession,
} from './omo-session'
import { type OmoSessionFile, parseOmoSessionFile, toProviderSessionSummary } from './omo-session-file'
import { type ParentState, parseSubagentSessionId } from './omo-task'
import { parseOmoState } from './omo-state'

export type OmoFs = Pick<
  typeof fsPromises,
  'mkdir' | 'writeFile' | 'rename' | 'readFile' | 'realpath' | 'readdir' | 'stat' | 'lstat' | 'open'
>

export function connectOmoProvider(
  spawn: SpawnProcess,
  connect: ConnectSocket,
  fs: OmoFs,
  parents: Map<string, ParentState>,
  request: ProviderConnectRequest,
): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>()
  const emit = (event: ProviderEvent) => listeners.forEach((listener) => listener(event))
  const sessions = new Map<string, OmoSession>()
  const fail = (requestId: string, message: string) => emit({ type: 'request.failed', requestId, error: { message } })
  const prepareLaunch = async (
    cwd: string,
    env: Readonly<Record<string, string>>,
    persist: boolean,
  ): Promise<Result<OmoLaunch, string>> => {
    if (!request.launch) return { ok: false, error: 'Paseo did not pass the command that starts OmO' }
    const missing = await fs.stat(cwd).then(
      () => false,
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    )
    if (missing) return { ok: false, error: `The working folder does not exist: ${cwd}` }
    const extension = await writeOmoExtension(fs, join(tmpdir(), 'paseomo'), omoExtensionSource)
    if (!extension.ok) return { ok: false, error: `Could not write the OmO extension: ${extension.error.message}` }
    return {
      ok: true,
      value: {
        command: request.launch.command,
        args: [...request.launch.args, ...(persist ? [] : ['--no-session'])],
        env: { ...request.launch.env, ...env },
        cwd,
        extensionPath: extension.value,
      },
    }
  }

  const send = async (input: ProviderInput): Promise<void> => {
    await match(input)
      .with({ type: 'session.open' }, async (open) => {
        const launch = await prepareLaunch(open.config.cwd, open.config.env, open.config.persist)
        if (!launch.ok) return fail(open.requestId, launch.error)
        const opened = await openOmoSession(spawn, connect, fs, parents, launch.value, open, emit)
        if (!opened.ok) return fail(open.requestId, describeError(opened.error))
        sessions.set(open.sessionId, opened.value)
      })
      .with({ type: 'session.prompt' }, ({ sessionId, prompt }) => sessions.get(sessionId)?.prompt(prompt))
      .with({ type: 'session.permission' }, ({ sessionId, permissionId, response }) =>
        sessions.get(sessionId)?.answer(permissionId, response),
      )
      .with({ type: 'session.interrupt' }, async ({ requestId, sessionId }) => {
        const session = sessions.get(sessionId)
        if (!session) return fail(requestId, `Unknown session ${sessionId}`)
        const interrupted = await session.interrupt()
        if (!interrupted.ok) return fail(requestId, describeError(interrupted.error))
        emit({ type: 'request.completed', requestId })
      })
      .with({ type: 'session.configure' }, async ({ requestId, sessionId, changes }) => {
        const session = sessions.get(sessionId)
        if (!session) return fail(requestId, `Unknown session ${sessionId}`)
        const configured = await session.configure(changes)
        if (!configured.ok) return fail(requestId, describeError(configured.error))
        emit({ type: 'request.completed', requestId })
      })
      .with({ type: 'session.can_stop_runtime' }, ({ requestId, sessionId }) => {
        const session = sessions.get(sessionId)
        if (!session && !parseSubagentSessionId(sessionId).ok) return fail(requestId, `Unknown session ${sessionId}`)
        emit({ type: 'session.can_stop_runtime', requestId, sessionId, canStop: session?.canStopRuntime() ?? true })
      })
      .with({ type: 'session.close' }, async ({ requestId, sessionId }) => {
        await sessions.get(sessionId)?.close()
        sessions.delete(sessionId)
        emit({ type: 'request.completed', requestId })
      })
      .with({ type: 'catalog' }, async ({ requestId, cwd }) => {
        const launch = await prepareLaunch(cwd ?? homedir(), {}, false)
        if (!launch.ok) return fail(requestId, launch.error)
        const launched = await launchOmo(spawn, launch.value, undefined, {})
        if (!launched.ok) return fail(requestId, describeError(launched.error))
        const channel = launched.value
        const modelsAnswer = await channel.request({ type: 'get_available_models' }, catalogDeadlineMs)
        const stateAnswer = await channel.request({ type: 'get_state' }, catalogDeadlineMs)
        await channel.close()
        if (!modelsAnswer.ok) return fail(requestId, `get_available_models: ${describeError(modelsAnswer.error)}`)
        if (!stateAnswer.ok) return fail(requestId, `get_state: ${describeError(stateAnswer.error)}`)
        const models = parseOmoModels(modelsAnswer.value)
        if (!models.ok) return fail(requestId, models.error.reason)
        const state = parseOmoState(stateAnswer.value)
        if (!state.ok) return fail(requestId, state.error.reason)
        const current = state.value.model
        emit({
          type: 'catalog',
          requestId,
          catalog: {
            models: toProviderModels(models.value),
            modes: [],
            ...(current ? { defaultModel: `${current.provider}/${current.id}` } : {}),
          },
        })
      })
      .with({ type: 'sessions' }, async ({ requestId, cwd, limit }) => {
        const launch = await prepareLaunch(cwd ?? homedir(), {}, false)
        if (!launch.ok) return fail(requestId, launch.error)
        const launched = await launchOmo(spawn, launch.value, undefined, {})
        if (!launched.ok) return fail(requestId, describeError(launched.error))
        const info = await readOmoAnswer(
          launched.value,
          { type: 'get_protocol_info' },
          parseOmoProtocolInfo,
          sessionListDeadlineMs,
        )
        await launched.value.close()
        if (!info.ok) return fail(requestId, describeError(info.error))
        const sessionsDir = join(info.value.agentDir, 'sessions')
        const folder =
          cwd === undefined
            ? undefined
            : await fs.realpath(cwd).then(
                (path) => path,
                () => cwd,
              )
        const dirs = await fs.readdir(sessionsDir).then(
          (names) => names,
          (): string[] => [],
        )
        const paths = await Promise.all(
          dirs.map((dir) =>
            fs.readdir(join(sessionsDir, dir)).then(
              (names) => names.filter((name) => name.endsWith('.jsonl')).map((name) => join(sessionsDir, dir, name)),
              (): string[] => [],
            ),
          ),
        )
        const dated = await Promise.all(
          paths.flat().map((path) =>
            fs.stat(path).then(
              (stat) => [{ path, mtime: stat.mtime }],
              () => [],
            ),
          ),
        )
        const newest = dated
          .flat()
          .sort((a, b) => b.mtime.getTime() - a.mtime.getTime())
          .slice(0, sessionScanLimit)
        const sessions: ProviderSessionSummary[] = []
        const unreadable: string[] = []
        for (const { path, mtime } of newest) {
          if (sessions.length >= (limit ?? sessionListLimit)) break
          const file = await fs.readFile(path, 'utf8').then(
            (text) => parseOmoSessionFile(text),
            (error): Result<OmoSessionFile, ParseError> => ({ ok: false, error: { reason: String(error) } }),
          )
          if (!file.ok) {
            unreadable.push(`${path}: ${file.error.reason}`)
            continue
          }
          if (folder !== undefined && file.value.cwd !== folder) continue
          const summary = toProviderSessionSummary(file.value, path, mtime)
          if (summary) sessions.push(summary)
        }
        if (unreadable.length > 0) {
          console.warn(`paseomo: skipped ${unreadable.length} OmO session files, first: ${unreadable[0]}`)
        }
        emit({ type: 'sessions', requestId, sessions })
      })
      .with(
        { type: 'session.revert' },
        { type: 'session.archive' },
        { type: 'session.unarchive' },
        ({ type, requestId }) => fail(requestId, `paseomo does not support ${type}`),
      )
      .with({ type: 'request.cancel' }, () => undefined)
      .exhaustive()
  }

  return {
    version: 1,
    capabilities: negotiateProviderCapabilities(request.capabilities, omoCapabilities),
    send,
    onEvent: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close: async () => {
      await Promise.all([...sessions.values()].map((session) => session.close()))
      sessions.clear()
    },
  }
}

const catalogDeadlineMs = 60_000
const sessionListDeadlineMs = 60_000
const sessionListLimit = 20
const sessionScanLimit = 200

function describeError(error: OpenSessionError | ConfigureError | OmoRequestError): string {
  return match(error)
    .with({ kind: 'not_found' }, ({ command }) => `OmO was not found: ${command}`)
    .with({ kind: 'not_executable' }, ({ command }) => `OmO is not executable: ${command}`)
    .with({ kind: 'spawn_failed' }, ({ command, message }) => `Could not start OmO (${command}): ${message}`)
    .with({ kind: 'persistence_unreadable' }, ({ reason }) => `Could not tell which OmO session to resume: ${reason}`)
    .with({ kind: 'request_failed' }, ({ command, error }) => `${command}: ${describeError(error)}`)
    .with({ kind: 'response_unreadable' }, ({ command, reason }) => `Could not read the ${command} answer: ${reason}`)
    .with({ kind: 'unsupported' }, ({ field }) => `OmO cannot change ${field} from Paseo`)
    .with({ kind: 'model_unreadable' }, ({ reason }) => reason)
    .with({ kind: 'options_unreadable' }, ({ reason }) => `Could not change the OmO options: ${reason}`)
    .with({ kind: 'closed' }, () => 'OmO closed')
    .with({ kind: 'failed' }, ({ reason }) => reason)
    .exhaustive()
}
