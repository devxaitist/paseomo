import type * as fsPromises from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { execCommand } from '@getpaseo/plugin/server'
import type { ProviderLaunch } from '@getpaseo/plugin/server/provider'
import { match } from 'ts-pattern'
import type { BoardList, BoardRun, BoardRunSummary, DagRun, TaskLiveness } from '../shared/board'
import type { ParseError, Result } from '../shared/result'
import { parseJsonText } from './json'
import { parseOmoAgentDir } from './omo-agent-dir'
import type { ConnectSocket } from './omo-channel'
import { parseDagRun } from './omo-dag'
import { omoProjectDir } from './omo-paths'
import { listOmoHostSessions } from './omo-subagents'
import {
  activeTaskStatuses,
  findTaskLiveness,
  type HostSessions,
  type OmoTask,
  type ParentLiveness,
  parseOmoTask,
} from './omo-task'

export type BoardFs = Pick<typeof fsPromises, 'realpath' | 'readdir' | 'stat' | 'readFile' | 'lstat' | 'open'>
export type OmoBoard = {
  runs(directory: string): Promise<BoardList>
  run(directory: string, runId: string): Promise<BoardRun>
  runsFolder(directory: string): Promise<Result<string, string>>
}

export function createOmoBoard(
  exec: typeof execCommand,
  connect: ConnectSocket,
  fs: BoardFs,
  parents: ParentLiveness,
  launch: () => ProviderLaunch | undefined,
): OmoBoard {
  const agentDirs = new Map<string, { launch: ProviderLaunch; agentDir: string }>()
  const agentDirLookups = new Map<
    string,
    { launch: ProviderLaunch; startedAt: number; agentDir: Promise<Result<string, string>> }
  >()
  const runFiles = new Map<string, { version: string; run: Result<DagRun, ParseError>; sortKey: string }>()
  const hostChecks = new Map<string, { checkedAt: number; hosts: HostSessions }>()

  const locate = async (directory: string): Promise<Result<{ agentDir: string; projectDir: string }, string>> => {
    const current = launch()
    if (!current) return { ok: false, error: 'Open an OmO agent once so paseomo knows how Paseo starts OmO' }
    const cwd = await fs.realpath(directory).then(
      (path): Result<string, string> => ({ ok: true, value: path }),
      (error): Result<string, string> => ({
        ok: false,
        error: isMissing(error)
          ? `The working folder does not exist: ${directory}`
          : `Cannot open ${directory}: ${describe(error)}`,
      }),
    )
    if (!cwd.ok) return cwd
    const known = agentDirs.get(cwd.value)
    if (known?.launch === current) {
      return { ok: true, value: { agentDir: known.agentDir, projectDir: omoProjectDir(known.agentDir, cwd.value) } }
    }
    let lookup = agentDirLookups.get(cwd.value)
    if (lookup?.launch !== current || Date.now() - lookup.startedAt >= agentDirRetryMs) {
      lookup = {
        launch: current,
        startedAt: Date.now(),
        agentDir: exec(current.command, [...current.args, 'config', 'agent-dir', '--json'], {
          cwd: cwd.value,
          env: current.env,
          timeout: agentDirTimeoutMs,
        })
          .then(
            ({ stdout, stderr }): Result<{ stdout: string; stderr: string; exitCode: number }, string> => ({
              ok: true,
              value: { stdout, stderr, exitCode: 0 },
            }),
            (error: {
              code?: unknown
              stdout?: unknown
              stderr?: unknown
              killed?: boolean
            }): Result<{ stdout: string; stderr: string; exitCode: number }, string> =>
              typeof error.code === 'number'
                ? {
                    ok: true,
                    value: {
                      stdout: String(error.stdout ?? ''),
                      stderr: String(error.stderr ?? ''),
                      exitCode: error.code,
                    },
                  }
                : {
                    ok: false,
                    error: error.killed
                      ? `OmO config agent-dir did not answer within ${agentDirTimeoutMs / 1000} seconds`
                      : `Could not run ${current.command}: ${describe(error)}`,
                  },
          )
          .then((answer): Result<string, string> => {
            if (!answer.ok) return answer
            const parsed = parseOmoAgentDir(answer.value)
            return parsed.ok ? parsed : { ok: false, error: parsed.error.reason }
          }),
      }
      agentDirLookups.set(cwd.value, lookup)
    }
    const agentDir = await lookup.agentDir
    if (!agentDir.ok) return agentDir
    agentDirs.set(cwd.value, { launch: current, agentDir: agentDir.value })
    return { ok: true, value: { agentDir: agentDir.value, projectDir: omoProjectDir(agentDir.value, cwd.value) } }
  }

  const readRun = async (path: string): Promise<{ run: Result<DagRun, ParseError>; sortKey: string } | undefined> => {
    const found = await fs.stat(path).then(
      (stat): Result<{ size: number; mtimeMs: number }, unknown> => ({ ok: true, value: stat }),
      (error): Result<{ size: number; mtimeMs: number }, unknown> => ({ ok: false, error }),
    )
    if (!found.ok) {
      if (isMissing(found.error)) return undefined
      return { run: { ok: false, error: { reason: describe(found.error) } }, sortKey: '' }
    }
    const stat = found.value
    const version = `${stat.size}:${stat.mtimeMs}`
    const cached = runFiles.get(path)
    if (cached?.version === version) return cached
    const text = await fs.readFile(path, 'utf8').then(
      (found): Result<string, ParseError> => ({ ok: true, value: found }),
      (error): Result<string, ParseError> => ({ ok: false, error: { reason: describe(error) } }),
    )
    const run = text.ok ? parseDagRun(text.value) : text
    const entry = { version, run, sortKey: run.ok ? run.value.createdAt : new Date(stat.mtimeMs).toISOString() }
    runFiles.set(path, entry)
    return entry
  }

  const hostsOf = async (agentDir: string, parentSessionId: string): Promise<HostSessions> => {
    const checked = hostChecks.get(parentSessionId)
    if (checked && Date.now() - checked.checkedAt < hostCheckMs) return checked.hosts
    const hosts = await listOmoHostSessions(connect, fs, agentDir, parentSessionId)
    hostChecks.set(parentSessionId, { checkedAt: Date.now(), hosts })
    return hosts
  }

  return {
    runs: async (directory) => {
      const located = await locate(directory)
      if (!located.ok) return { kind: 'unavailable', reason: located.error }
      const runsDir = join(located.value.projectDir, 'senpi-task', 'dag', 'runs')
      const names = await fs.readdir(runsDir).then(
        (found): Result<string[], string> => ({ ok: true, value: found.filter((name) => name.endsWith('.json')) }),
        (error): Result<string[], string> =>
          isMissing(error)
            ? { ok: true, value: [] }
            : { ok: false, error: `Cannot read ${runsDir}: ${describe(error)}` },
      )
      if (!names.ok) return { kind: 'unavailable', reason: names.error }
      for (const path of runFiles.keys()) {
        if (dirname(path) === runsDir && !names.value.includes(basename(path))) runFiles.delete(path)
      }
      const read = await Promise.all(
        names.value.map(async (name) => ({
          runId: name.slice(0, -'.json'.length),
          entry: await readRun(join(runsDir, name)),
        })),
      )
      const runs = read
        .flatMap(({ runId, entry }) => (entry ? [{ runId, entry }] : []))
        .sort((a, b) => b.entry.sortKey.localeCompare(a.entry.sortKey))
        .map(
          ({ runId, entry }): BoardRunSummary =>
            entry.run.ok
              ? {
                  kind: 'run',
                  runId: entry.run.value.runId,
                  name: entry.run.value.name,
                  status: entry.run.value.status,
                  createdAt: entry.run.value.createdAt,
                }
              : { kind: 'unreadable', runId, reason: entry.run.error.reason },
        )
      return { kind: 'runs', runs }
    },
    run: async (directory, runId) => {
      const located = await locate(directory)
      if (!located.ok) return { kind: 'unavailable', reason: located.error }
      const { agentDir, projectDir } = located.value
      const entry = await readRun(join(projectDir, 'senpi-task', 'dag', 'runs', `${runId}.json`))
      if (!entry) return { kind: 'missing', runId }
      if (!entry.run.ok) return { kind: 'unreadable', runId, reason: entry.run.error.reason }
      const run = entry.run.value
      const records = await Promise.all(
        run.nodes
          .filter((node) => node.state === 'scheduled' || node.state === 'running' || node.state === 'paused')
          .flatMap((node) => (node.taskId ? [{ nodeId: node.id, taskId: node.taskId }] : []))
          .map(async ({ nodeId, taskId }) => {
            const text = await fs.readFile(join(projectDir, 'senpi-task', 'tasks', `${taskId}.json`), 'utf8').then(
              (found) => found,
              () => undefined,
            )
            const parsed = text === undefined ? undefined : parseJsonText(text)
            const task = parsed?.ok ? parseOmoTask(parsed.value) : undefined
            return { nodeId, task: task?.ok ? task.value : undefined }
          }),
      )
      const tasks = records.flatMap(({ task }): OmoTask[] => (task ? [task] : []))
      const shardParents = new Set(
        tasks
          .filter((task) => task.hosting === 'shard' && activeTaskStatuses.includes(task.status))
          .map((task) => task.parentSessionId),
      )
      const hosts = new Map<string, HostSessions>()
      for (const parentSessionId of shardParents) hosts.set(parentSessionId, await hostsOf(agentDir, parentSessionId))
      const liveness = findTaskLiveness(tasks, parents, hosts, new Date())
      const nodeLiveness: Record<string, TaskLiveness> = {}
      for (const { nodeId, task } of records) {
        const judged = task ? liveness.get(task.taskId) : 'unknown'
        if (judged) nodeLiveness[nodeId] = judged
      }
      const parentAgentId = parents.get(run.parentSessionId)?.agentId
      const truncatedOutputNodeIds = run.nodes.flatMap((node) =>
        node.output && node.output.length > outputLimit ? [node.id] : [],
      )
      return {
        kind: 'run',
        run: {
          ...run,
          nodes: run.nodes.map((node) =>
            truncatedOutputNodeIds.includes(node.id) ? { ...node, output: node.output?.slice(0, outputLimit) } : node,
          ),
        },
        nodeLiveness,
        ...(parentAgentId ? { parentAgentId } : {}),
        truncatedOutputNodeIds,
      }
    },
    runsFolder: async (directory) => {
      const located = await locate(directory)
      if (!located.ok) return located
      return { ok: true, value: join(located.value.projectDir, 'senpi-task', 'dag', 'runs') }
    },
  }
}

export function canStillChange(answer: BoardRun): boolean {
  return match(answer)
    .with({ kind: 'run' }, ({ run }) =>
      match(run.status)
        .with('pending', 'running', 'paused', () => true)
        .with('completed', 'failed', 'cancelled', () => false)
        .exhaustive(),
    )
    .with({ kind: 'missing' }, { kind: 'unreadable' }, { kind: 'unavailable' }, () => true)
    .exhaustive()
}

const agentDirTimeoutMs = 10_000
const agentDirRetryMs = 30_000
const hostCheckMs = 30_000
const outputLimit = 4000

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
