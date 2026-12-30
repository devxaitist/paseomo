import { randomUUID } from 'node:crypto'
import * as fsPromises from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPaseoApi } from '@getpaseo/client'
import { createHostClient } from '@getpaseo/client/node'
import { match } from 'ts-pattern'
import { asJsonObject, parseJsonText } from '../server/json'
import { boardRunSubscription, boardRunsSubscription } from '../shared/board'
import type { Result } from '../shared/result'
import { type OmoSessionEvidence, parseOmoSessionEvidence } from './omo-session-evidence'

type RunCommand = (
  command: string[],
  options: { timeoutMs: number },
) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>
type CheckFs = Pick<
  typeof fsPromises,
  'access' | 'mkdtemp' | 'mkdir' | 'copyFile' | 'writeFile' | 'readFile' | 'readdir' | 'chmod' | 'rm'
>
type CheckHome = {
  root: string
  paseoHome: string
  paseoCommand: string[]
  omoHome: string
  workspaceDir: string
  omoLaunchLog: string
  port: number
}
type PaseoApi = ReturnType<typeof createPaseoApi>
type DaemonClient = ReturnType<typeof createHostClient>
type CheckContext = {
  paseo: PaseoApi
  daemon: DaemonClient
  fs: CheckFs
  home: CheckHome
  model: string
  deadlineMs: number
}
type Scenario =
  | 'text'
  | 'image'
  | 'long_message'
  | 'attachments'
  | 'subagent'
  | 'board'
  | 'ultrawork'
  | 'model_list'
  | 'question'
  | 'paseo_tools'
type ScenarioResult = {
  scenario: Scenario
  outcome: 'passed' | 'failed' | 'unverified'
  detail: string
  reply?: string
}
type PrepareError =
  | { kind: 'omo_config_missing'; path: string }
  | { kind: 'write_failed'; path: string; message: string }
type StartError = { kind: 'daemon_failed'; message: string } | { kind: 'plugin_failed'; message: string }
type SetupError =
  | { kind: 'command_missing'; command: 'omo' | 'paseo' }
  | { kind: 'model_missing' }
  | { kind: 'model_unavailable'; model: string }
  | { kind: 'connect_failed'; message: string }
  | PrepareError
  | StartError
type CheckOptions = { model: string; omoPath: string; paseoPath: string; keepHome: boolean }

async function main(argv: string[]): Promise<number> {
  const options = parseCheckOptions(argv)
  if (!options.ok) return reportSetupError(options.error)
  const omoDir = join(homedir(), '.omo')
  const realOmoFiles = [join(omoDir, 'omo.jsonc'), join(omoDir, 'agent', 'models.json')]
  const readRealOmoFiles = () =>
    Promise.all(realOmoFiles.map((path) => fsPromises.readFile(path, 'utf8').catch(() => '')))
  const realOmoBefore = await readRealOmoFiles()
  const prepared = await prepareCheckHome(fsPromises, {
    repoDir: join(import.meta.dir, '..'),
    omoPath: options.value.omoPath,
    omoDir,
    port: await findFreePort(),
  })
  if (!prepared.ok) return reportSetupError(prepared.error)
  const home = prepared.value
  const results: ScenarioResult[] = []
  const ran = await runScenarios(home, options.value, results).then(
    (setupError): { setupError?: SetupError; crash?: string } => ({ setupError }),
    (error: unknown): { setupError?: SetupError; crash?: string } => ({ crash: describeError(error) }),
  )
  const [paseoVersion, omoVersion] = await Promise.all([
    runCommand([options.value.paseoPath, '--version'], { timeoutMs: 30_000 }),
    runCommand(['env', `HOME=${home.omoHome}`, options.value.omoPath, '--version'], { timeoutMs: 60_000 }),
  ])
  const stopped = await stopCheckDaemon(runCommand, home)
  const removed: Awaited<ReturnType<typeof removeCheckHome>> = options.value.keepHome
    ? { ok: true, value: undefined }
    : await removeCheckHome(fsPromises, home)
  const realOmoAfter = await readRealOmoFiles()
  const changedOmoFiles = realOmoFiles.filter((_, index) => realOmoBefore[index] !== realOmoAfter[index])
  console.log(`paseomo real OmO check, model ${options.value.model}`)
  console.log(`paseo ${paseoVersion.stdout.trim()}, ${omoVersion.stdout.trim()}`)
  for (const result of results) {
    console.log(`${result.outcome.toUpperCase().padEnd(10)} ${result.scenario.padEnd(11)} ${result.detail}`)
    if (result.reply !== undefined)
      console.log(`${''.padEnd(22)}reply: ${result.reply.replaceAll('\n', ' ').slice(0, 300)}`)
  }
  if (!stopped.ok) console.log(`cleanup: processes left running: ${stopped.error.pids.join(' ')}`)
  if (!removed.ok) console.log(`cleanup: could not remove ${removed.error.path}: ${removed.error.message}`)
  for (const path of changedOmoFiles) console.log(`cleanup: ${path} changed during the check`)
  if (options.value.keepHome) console.log(`kept the temporary home: ${home.root}`)
  if (ran.crash !== undefined) console.log(`the check stopped on an unexpected error: ${ran.crash}`)
  if (ran.setupError) return reportSetupError(ran.setupError)
  const passed = ran.crash === undefined && results.every((result) => result.outcome === 'passed')
  return passed && stopped.ok && removed.ok && changedOmoFiles.length === 0 ? 0 : 1
}

async function runScenarios(
  home: CheckHome,
  options: CheckOptions,
  results: ScenarioResult[],
): Promise<SetupError | undefined> {
  const started = await startCheckDaemon(runCommand, home)
  if (!started.ok) return started.error
  const deadlineMs = 5 * 60_000
  const modelList = await withDeadline(
    'model_list',
    checkModelList(runCommand, fsPromises, home, deadlineMs),
    deadlineMs,
  )
  results.push(modelList)
  const daemon = createHostClient(`127.0.0.1:${home.port}`, {
    clientId: `paseomo-check-${randomUUID()}`,
    clientType: 'cli',
    legacyLocalCredential: await fsPromises.readFile(join(home.paseoHome, 'local-credential'), 'utf8').then(
      (text) => text.trim(),
      () => undefined,
    ),
  })
  const connectFailure = await daemon.connect().then(
    () => undefined,
    (error: unknown) => describeError(error),
  )
  if (connectFailure !== undefined) return { kind: 'connect_failed', message: connectFailure }
  const paseo = createPaseoApi(daemon)
  if (modelList.outcome === 'passed') {
    const listed = await paseo.providers.listModels('omo').catch(() => undefined)
    const known = listed === undefined || (listed.models ?? []).some((model) => model.id === options.model)
    if (!known) {
      await daemon.close().catch(() => undefined)
      return { kind: 'model_unavailable', model: options.model }
    }
  }
  const context: CheckContext = { paseo, daemon, fs: fsPromises, home, model: options.model, deadlineMs }
  const checks: [Scenario, (context: CheckContext) => Promise<ScenarioResult>][] = [
    ['text', checkText],
    ['image', checkImage],
    ['long_message', checkLongMessage],
    ['attachments', checkAttachments],
    ['ultrawork', checkUltrawork],
    ['question', checkQuestion],
    ['subagent', checkSubagent],
    ['board', checkBoard],
    ['paseo_tools', checkPaseoTools],
  ]
  for (const [scenario, check] of checks) results.push(await withDeadline(scenario, check(context), deadlineMs))
  await daemon.close().catch(() => undefined)
  return undefined
}

async function prepareCheckHome(
  fs: CheckFs,
  input: { repoDir: string; omoPath: string; omoDir: string; port: number },
): Promise<Result<CheckHome, PrepareError>> {
  const omoConfig = join(input.omoDir, 'omo.jsonc')
  const omoModels = join(input.omoDir, 'agent', 'models.json')
  for (const path of [omoConfig, omoModels]) {
    const exists = await fs.access(path).then(
      () => true,
      () => false,
    )
    if (!exists) return { ok: false, error: { kind: 'omo_config_missing', path } }
  }
  const made = await fs.mkdtemp(join(tmpdir(), 'paseomo-check-')).then(
    (root): Result<string, string> => ({ ok: true, value: root }),
    (error: unknown): Result<string, string> => ({ ok: false, error: describeError(error) }),
  )
  if (!made.ok) return { ok: false, error: { kind: 'write_failed', path: tmpdir(), message: made.error } }
  const root = made.value
  const paseoHome = join(root, 'paseo')
  const daemonHome = join(root, 'daemon-home')
  const home: CheckHome = {
    root,
    paseoHome,
    paseoCommand: ['env', `HOME=${daemonHome}`, 'paseo', '--home', paseoHome],
    omoHome: join(root, 'omo-home'),
    workspaceDir: join(root, 'workspace'),
    omoLaunchLog: join(root, 'omo-launches.log'),
    port: input.port,
  }
  const omoAgentDir = join(home.omoHome, '.omo', 'agent')
  const wrapper = join(root, 'omo')
  const paseoConfig = {
    daemon: { listen: `127.0.0.1:${home.port}`, mcp: { injectIntoAgents: true } },
    pluginsEnabled: true,
    plugins: { paseomo: { source: 'directory', path: input.repoDir, enabled: true } },
    agents: { providers: { omo: { command: [wrapper], env: { HOME: home.omoHome } } } },
  }
  const steps: [string, () => Promise<unknown>][] = [
    [home.paseoHome, () => fs.mkdir(home.paseoHome, { recursive: true })],
    [daemonHome, () => fs.mkdir(daemonHome, { recursive: true })],
    [omoAgentDir, () => fs.mkdir(omoAgentDir, { recursive: true })],
    [home.workspaceDir, () => fs.mkdir(home.workspaceDir, { recursive: true })],
    [omoConfig, () => fs.copyFile(omoConfig, join(home.omoHome, '.omo', 'omo.jsonc'))],
    [omoModels, () => fs.copyFile(omoModels, join(omoAgentDir, 'models.json'))],
    [omoModels, () => fs.chmod(join(omoAgentDir, 'models.json'), 0o600)],
    [omoAgentDir, () => fs.writeFile(join(omoAgentDir, 'settings.json'), '{}\n')],
    [
      wrapper,
      () =>
        fs.writeFile(
          wrapper,
          `#!/bin/sh\nprintf '%s\\n' "$*" >> '${home.omoLaunchLog}'\nexec '${input.omoPath}' "$@"\n`,
        ),
    ],
    [wrapper, () => fs.chmod(wrapper, 0o755)],
    [home.paseoHome, () => fs.writeFile(join(home.paseoHome, 'config.json'), JSON.stringify(paseoConfig, null, 2))],
  ]
  for (const [path, step] of steps) {
    const failure = await step().then(
      () => undefined,
      (error: unknown) => describeError(error),
    )
    if (failure !== undefined) {
      await fs.rm(root, { recursive: true, force: true }).catch(() => undefined)
      return { ok: false, error: { kind: 'write_failed', path, message: failure } }
    }
  }
  return { ok: true, value: home }
}

async function startCheckDaemon(run: RunCommand, home: CheckHome): Promise<Result<void, StartError>> {
  const started = await run([...home.paseoCommand, 'daemon', 'start'], { timeoutMs: 120_000 })
  if (started.exitCode !== 0) {
    return { ok: false, error: { kind: 'daemon_failed', message: (started.stderr || started.stdout).trim() } }
  }
  return waitForPlugin(run, home, 120_000)
}

async function checkModelList(
  run: RunCommand,
  fs: CheckFs,
  home: CheckHome,
  deadlineMs: number,
): Promise<ScenarioResult> {
  const timeoutMs = deadlineMs / 4
  const catalogLaunches = async () =>
    (await fs.readFile(home.omoLaunchLog, 'utf8').catch(() => ''))
      .split('\n')
      .filter((line) => line.includes('--no-session')).length
  const listModels = () => run([...home.paseoCommand, 'provider', 'models', 'omo', '--json'], { timeoutMs })
  const first = await listModels()
  const afterFirst = await catalogLaunches()
  const second = await listModels()
  const afterSecond = await catalogLaunches()
  const restarted = await run([...home.paseoCommand, 'daemon', 'restart'], { timeoutMs })
  const ready = restarted.exitCode === 0 ? await waitForPlugin(run, home, timeoutMs) : undefined
  const third = await listModels()
  const afterThird = await catalogLaunches()
  const counts = `omo model list launches: ${afterFirst} after the first request, ${afterSecond} after the second, ${afterThird} after a daemon restart`
  const failedRequest = [first, second, third].find((answer) => answer.exitCode !== 0)
  if (restarted.exitCode !== 0 || !ready?.ok) {
    return {
      scenario: 'model_list',
      outcome: 'failed',
      detail: `the daemon did not restart: ${restarted.stderr.trim()}`,
    }
  }
  if (failedRequest) {
    return {
      scenario: 'model_list',
      outcome: 'failed',
      detail: `a model request failed: ${failedRequest.stderr.trim()}`,
    }
  }
  const models = parseJsonText(third.stdout)
  const count = models.ok && Array.isArray(models.value) ? models.value.length : 0
  const onDemand = afterFirst === 1 && afterSecond === 1 && afterThird === 1
  return {
    scenario: 'model_list',
    outcome: onDemand && count > 0 ? 'passed' : 'failed',
    detail: `${counts}; ${count} models`,
  }
}

async function checkText(context: CheckContext): Promise<ScenarioResult> {
  const marker = newMarker('text')
  const agent = await createAgent(context, 'text')
  const finish = await agent.run(`Reply with exactly: pong. ${marker}`, { timeoutMs: context.deadlineMs })
  const reply = finish.lastMessage ?? ''
  if (finish.status !== 'idle') return failedTurn('text', finish)
  return {
    scenario: 'text',
    outcome: reply.trim() === '' ? 'failed' : 'passed',
    detail: reply.trim() === '' ? 'the turn ended without a reply' : 'the turn ended with a reply',
    reply,
  }
}

async function checkImage(context: CheckContext): Promise<ScenarioResult> {
  const marker = newMarker('image')
  const agent = await createAgent(context, 'image')
  const finish = await agent.run(
    `The image has three vertical stripes. Name their colors from left to right in three lowercase words. ${marker}`,
    { timeoutMs: context.deadlineMs, images: [{ data: stripesPng, mimeType: 'image/png' }] },
  )
  if (finish.status !== 'idle') return failedTurn('image', finish)
  const evidence = await readEvidence(context, marker)
  if (!evidence.ok) return { scenario: 'image', outcome: 'failed', detail: evidence.error }
  const turn = evidence.value.userTurns.find((candidate) => candidate.text.includes(marker))
  const sent = Buffer.from(stripesPng, 'base64')
  const same = turn?.images.some((image) => Buffer.from(image).equals(sent)) ?? false
  return {
    scenario: 'image',
    outcome: same ? 'passed' : 'failed',
    detail: same
      ? 'OmO received the same image bytes'
      : `OmO received ${turn?.images.length ?? 0} images, none equal to the sent PNG`,
    reply: finish.lastMessage ?? '',
  }
}

async function checkLongMessage(context: CheckContext): Promise<ScenarioResult> {
  const agent = await createAgent(context, 'long_message')
  const refused = await agent.run('x'.repeat(lengthOmoRefuses), { timeoutMs: context.deadlineMs })
  if (refused.status !== 'error') {
    return {
      scenario: 'long_message',
      outcome: 'failed',
      detail: `the turn of a message too long for OmO ended as ${refused.status} instead of an error`,
    }
  }
  const next = await agent.run('Reply with exactly: pong.', { timeoutMs: context.deadlineMs })
  if (next.status !== 'idle') return failedTurn('long_message', next)
  return {
    scenario: 'long_message',
    outcome: 'passed',
    detail: `the turn failed with "${refused.error}" and the next message got a reply`,
    reply: next.lastMessage ?? '',
  }
}

async function checkAttachments(context: CheckContext): Promise<ScenarioResult> {
  const marker = newMarker('attachments')
  const notes = join(context.home.workspaceDir, 'check-notes.txt')
  const content = `Notes for ${marker}\n`
  await context.fs.writeFile(notes, content)
  const agent = await createAgent(context, 'attachments')
  const issueTitle = `Login fails after restart ${marker}`
  const finish = await agent.run(`Reply with the issue number from the attached issue. ${marker}`, {
    timeoutMs: context.deadlineMs,
    attachments: [
      {
        type: 'github_issue',
        mimeType: 'application/github-issue',
        number: 4242,
        title: issueTitle,
        url: 'https://github.com/example/check/issues/4242',
        body: 'The login form stays empty.',
      },
      {
        type: 'uploaded_file',
        id: `check-notes-${marker}`,
        fileName: 'check-notes.txt',
        mimeType: 'text/plain',
        size: Buffer.byteLength(content),
        path: notes,
      },
    ],
  })
  if (finish.status !== 'idle') return failedTurn('attachments', finish)
  const evidence = await readEvidence(context, marker)
  if (!evidence.ok) return { scenario: 'attachments', outcome: 'failed', detail: evidence.error }
  const text = evidence.value.userTurns
    .filter((turn) => turn.text.includes(marker))
    .map((turn) => turn.text)
    .join('\n')
  const missing = [
    text.includes(issueTitle) ? undefined : 'the issue title',
    text.includes(notes) ? undefined : 'the uploaded file path',
  ].filter((part) => part !== undefined)
  return {
    scenario: 'attachments',
    outcome: missing.length === 0 ? 'passed' : 'failed',
    detail:
      missing.length === 0
        ? 'OmO received the issue title and the uploaded file path as text'
        : `OmO did not receive ${missing.join(' and ')}`,
    reply: finish.lastMessage ?? '',
  }
}

async function checkUltrawork(context: CheckContext): Promise<ScenarioResult> {
  const on = newMarker('ultrawork-on')
  const off = newMarker('ultrawork-off')
  const agent = await createAgent(context, 'ultrawork', { ultrawork: true })
  const first = await agent.run(`Reply with exactly: pong. ${on}`, { timeoutMs: context.deadlineMs })
  if (first.status !== 'idle') return failedTurn('ultrawork', first)
  await agent.setOptions({ ultrawork: false })
  const second = await agent.run(`Reply with exactly: pong. ${off}`, { timeoutMs: context.deadlineMs })
  if (second.status !== 'idle') return failedTurn('ultrawork', second)
  const evidence = await readEvidence(context, on)
  if (!evidence.ok) return { scenario: 'ultrawork', outcome: 'failed', detail: evidence.error }
  const turnOn = evidence.value.userTurns.find((turn) => turn.text.includes(on))
  const turnOff = evidence.value.userTurns.find((turn) => turn.text.includes(off))
  const prefixedOn = turnOn?.text.startsWith('ulw ') === true
  const prefixedOff = turnOff?.text.startsWith('ulw ') === true
  return {
    scenario: 'ultrawork',
    outcome: prefixedOn && turnOff !== undefined && !prefixedOff ? 'passed' : 'failed',
    detail: `with the toggle on OmO received ${prefixedOn ? 'ulw first' : 'no ulw'}, with it off ${
      turnOff === undefined ? 'nothing' : prefixedOff ? 'ulw first' : 'no ulw'
    }`,
    reply: second.lastMessage ?? '',
  }
}

async function checkQuestion(context: CheckContext): Promise<ScenarioResult> {
  const answerMarker = newMarker('question-answer')
  const declineMarker = newMarker('question-decline')
  const agent = await createAgent(context, 'question')
  const answered = await askQuestion(context, agent, answerMarker, 'answer')
  const declined = await askQuestion(context, agent, declineMarker, 'decline')
  const evidence = await readEvidence(context, answerMarker)
  if (!evidence.ok) return { scenario: 'question', outcome: 'failed', detail: evidence.error }
  const used = toolUse(evidence.value, questionTools)
  if (used.calls.length === 0) {
    return { scenario: 'question', outcome: 'unverified', detail: 'the model did not call a question tool' }
  }
  if (!answered.cardShown || !declined.cardShown) {
    return { scenario: 'question', outcome: 'failed', detail: 'OmO asked, but Paseo showed no question card' }
  }
  const details = used.results.map((result) => JSON.stringify(result.details))
  const gotAnswer = details.some((text) => text.includes(answered.label) && !text.includes('"cancelled"'))
  const gotCancel = details.some((text) => text.includes('"cancelled"'))
  return {
    scenario: 'question',
    outcome: gotAnswer && gotCancel ? 'passed' : 'failed',
    detail: `answer ${gotAnswer ? 'reached' : 'did not reach'} OmO, denial ${gotCancel ? 'reached' : 'did not reach'} OmO as cancelled`,
    reply: `${answered.reply} / ${declined.reply}`,
  }
}

async function checkSubagent(context: CheckContext): Promise<ScenarioResult> {
  const marker = newMarker('subagent')
  const agent = await createAgent(context, 'subagent')
  const finish = await agent.run(
    `Use the task tool to delegate one subtask in the quick category whose prompt is: Reply with exactly: pong. Wait for its result, then reply with exactly the text the subtask returned. ${marker}`,
    { timeoutMs: context.deadlineMs },
  )
  if (finish.status !== 'idle') return failedTurn('subagent', finish)
  const evidence = await readEvidence(context, marker)
  if (!evidence.ok) return { scenario: 'subagent', outcome: 'failed', detail: evidence.error }
  const used = toolUse(evidence.value, ['task'])
  if (used.calls.length === 0) {
    return { scenario: 'subagent', outcome: 'unverified', detail: 'the model did not call task' }
  }
  if (used.results.length < used.calls.length || used.results.some((result) => result.isError)) {
    return { scenario: 'subagent', outcome: 'failed', detail: 'task returned an error or no result' }
  }
  const deadline = Date.now() + 60_000
  let subagents = (await context.daemon.listProviderSubagents(agent.id)).subagents
  while (subagents.length === 0 && Date.now() < deadline) {
    await Bun.sleep(2_000)
    subagents = (await context.daemon.listProviderSubagents(agent.id)).subagents
  }
  const subagent = subagents[0]
  if (!subagent) return { scenario: 'subagent', outcome: 'failed', detail: 'Paseo lists no subagent under the parent' }
  const timeline = await context.daemon.fetchProviderSubagentTimeline(agent.id, subagent.id)
  return {
    scenario: 'subagent',
    outcome: timeline.rows.length > 0 ? 'passed' : 'failed',
    detail: `Paseo lists ${subagents.length} subagent(s); the first has ${timeline.rows.length} timeline rows`,
    reply: finish.lastMessage ?? '',
  }
}

async function checkBoard(context: CheckContext): Promise<ScenarioResult> {
  const marker = newMarker('board')
  const agent = await createAgent(context, 'board')
  const finish = await agent.run(
    `Use the workflow tool to run a small workflow with two independent nodes in the quick category. Node alpha replies with exactly: alpha. Node beta replies with exactly: beta. Wait until the workflow finishes, then reply with the two words separated by a space. ${marker}`,
    { timeoutMs: context.deadlineMs },
  )
  if (finish.status !== 'idle') return failedTurn('board', finish)
  const evidence = await readEvidence(context, marker)
  if (!evidence.ok) return { scenario: 'board', outcome: 'failed', detail: evidence.error }
  const used = toolUse(evidence.value, ['workflow'])
  if (used.calls.length === 0)
    return { scenario: 'board', outcome: 'unverified', detail: 'the model did not call workflow' }
  const directory = context.home.workspaceDir
  const listEvent = await firstPluginEvent(context.daemon, boardRunsSubscription.name, { directory })
  const list = boardRunsSubscription.event.safeParse(listEvent.ok ? listEvent.value : undefined)
  if (!list.success || list.data.kind !== 'runs') {
    return {
      scenario: 'board',
      outcome: 'failed',
      detail: `board.runs did not list runs: ${JSON.stringify(listEvent)}`,
    }
  }
  const summary = list.data.runs.find((run) => run.kind === 'run')
  if (!summary) return { scenario: 'board', outcome: 'failed', detail: 'board.runs listed no readable run' }
  const runEvent = await firstPluginEvent(context.daemon, boardRunSubscription.name, {
    directory,
    runId: summary.runId,
  })
  const run = boardRunSubscription.event.safeParse(runEvent.ok ? runEvent.value : undefined)
  if (!run.success || run.data.kind !== 'run') {
    return {
      scenario: 'board',
      outcome: 'failed',
      detail: `board.run did not return the run: ${JSON.stringify(runEvent)}`,
    }
  }
  const { waves, nodes } = run.data.run
  return {
    scenario: 'board',
    outcome: waves.length > 0 && nodes.length >= 2 ? 'passed' : 'failed',
    detail: `board.run returned ${waves.length} wave(s) and ${nodes.length} node(s)`,
    reply: finish.lastMessage ?? '',
  }
}

async function checkPaseoTools(context: CheckContext): Promise<ScenarioResult> {
  const marker = newMarker('paseo-tools')
  const agent = await createAgent(context, 'paseo_tools')
  const finish = await agent.run(
    `Call the Paseo tool list_agents once, then reply with exactly the number of agents it returned. ${marker}`,
    { timeoutMs: context.deadlineMs },
  )
  if (finish.status !== 'idle') return failedTurn('paseo_tools', finish)
  const evidence = await readEvidence(context, marker)
  if (!evidence.ok) return { scenario: 'paseo_tools', outcome: 'failed', detail: evidence.error }
  const used = toolUse(evidence.value, ['mcp_paseo_list_agents'])
  if (used.calls.length === 0) {
    return { scenario: 'paseo_tools', outcome: 'unverified', detail: 'the model did not call mcp_paseo_list_agents' }
  }
  const ok = used.results.length === used.calls.length && used.results.every((result) => !result.isError)
  return {
    scenario: 'paseo_tools',
    outcome: ok ? 'passed' : 'failed',
    detail: `mcp_paseo_list_agents ${ok ? 'returned a result' : 'returned an error or no result'}`,
    reply: finish.lastMessage ?? '',
  }
}

async function stopCheckDaemon(
  run: RunCommand,
  home: CheckHome,
): Promise<Result<void, { kind: 'processes_left'; pids: number[] }>> {
  await run([...home.paseoCommand, 'daemon', 'stop'], { timeoutMs: 60_000 })
  const left = async () =>
    (await run(['pgrep', '-f', home.root], { timeoutMs: 10_000 })).stdout
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map(Number)
  const leftAfter = async (ms: number) => {
    const deadline = Date.now() + ms
    let pids = await left()
    while (pids.length > 0 && Date.now() < deadline) {
      await Bun.sleep(1_000)
      pids = await left()
    }
    return pids
  }
  let pids = await leftAfter(20_000)
  if (pids.length > 0) {
    await run(['kill', ...pids.map(String)], { timeoutMs: 10_000 })
    pids = await leftAfter(15_000)
  }
  return pids.length === 0 ? { ok: true, value: undefined } : { ok: false, error: { kind: 'processes_left', pids } }
}

async function removeCheckHome(
  fs: CheckFs,
  home: CheckHome,
): Promise<Result<void, { kind: 'remove_failed'; path: string; message: string }>> {
  return fs.rm(home.root, { recursive: true, force: true }).then(
    () => ({ ok: true, value: undefined }),
    (error: unknown) => ({
      ok: false,
      error: { kind: 'remove_failed', path: home.root, message: describeError(error) },
    }),
  )
}

async function waitForPlugin(run: RunCommand, home: CheckHome, timeoutMs: number): Promise<Result<void, StartError>> {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    const listed = await run([...home.paseoCommand, 'plugin', 'ls', '--json'], { timeoutMs: 30_000 })
    const parsed = parseJsonText(listed.stdout)
    const plugin = (parsed.ok && Array.isArray(parsed.value) ? parsed.value : [])
      .map((value) => asJsonObject(value))
      .find((value) => value?.id === 'paseomo')
    last = plugin ? JSON.stringify(plugin.status) : (listed.stderr || listed.stdout).trim()
    if (plugin?.status === 'running') return { ok: true, value: undefined }
    if (typeof plugin?.status === 'string' && /fail|error/.test(plugin.status)) {
      return { ok: false, error: { kind: 'plugin_failed', message: JSON.stringify(plugin) } }
    }
    await Bun.sleep(2_000)
  }
  return { ok: false, error: { kind: 'plugin_failed', message: `paseomo did not start running: ${last}` } }
}

async function createAgent(context: CheckContext, scenario: Scenario, options?: { ultrawork: boolean }) {
  return context.paseo.agents.create({
    config: { provider: `omo/${context.model}`, ...(options ? { options } : {}) },
    cwd: context.home.workspaceDir,
    title: `paseomo check ${scenario}`,
  })
}

async function askQuestion(
  context: CheckContext,
  agent: Awaited<ReturnType<typeof createAgent>>,
  marker: string,
  response: 'answer' | 'decline',
): Promise<{ cardShown: boolean; label: string; reply: string }> {
  const asked = await agent.run(
    `Use your tool for asking the user a question to ask me exactly one question: pick a color, with the two options red and blue. After the tool returns, reply with exactly the option I picked, or exactly none if I declined. Do not use any other tool. ${marker}`,
    { timeoutMs: context.deadlineMs },
  )
  if (asked.status !== 'permission') return { cardShown: false, label: '', reply: asked.lastMessage ?? '' }
  await agent.refresh()
  const request = (agent.pendingPermissions ?? []).find((pending) => pending.kind === 'question')
  if (!request) return { cardShown: false, label: '', reply: '' }
  const question = asJsonObject(Array.isArray(request.input?.questions) ? request.input.questions[0] : undefined)
  const header = typeof question?.header === 'string' ? question.header : ''
  const firstOption = asJsonObject(Array.isArray(question?.options) ? question.options[0] : undefined)
  const label = typeof firstOption?.label === 'string' ? firstOption.label : ''
  await agent.respondToPermission({
    requestId: request.id,
    response:
      response === 'answer'
        ? { behavior: 'allow', updatedInput: { answers: { [header]: label } } }
        : { behavior: 'deny', message: 'Declined by the paseomo check' },
  })
  const deadline = Date.now() + context.deadlineMs
  let finish = await agent.waitForFinish(context.deadlineMs)
  while (Date.now() < deadline) {
    const evidence = await readEvidence(context, marker)
    const used = evidence.ok ? toolUse(evidence.value, questionTools) : undefined
    const answered = used !== undefined && used.calls.length > 0 && used.results.length >= used.calls.length
    if (finish.status === 'idle' && answered) break
    await Bun.sleep(1_000)
    finish = await agent.waitForFinish(Math.max(deadline - Date.now(), 1_000))
  }
  return { cardShown: true, label, reply: finish.lastMessage ?? '' }
}

const questionTools = ['request_user_input', 'ask_user_question']

async function readEvidence(context: CheckContext, marker: string): Promise<Result<OmoSessionEvidence, string>> {
  const sessions = join(context.home.omoHome, '.omo', 'agent', 'sessions')
  const names = await context.fs.readdir(sessions, { recursive: true }).catch((): string[] => [])
  for (const name of names.filter((candidate) => candidate.endsWith('.jsonl'))) {
    const text = await context.fs.readFile(join(sessions, name), 'utf8')
    if (!text.includes(marker)) continue
    const parsed = parseOmoSessionEvidence(text)
    return parsed.ok ? parsed : { ok: false, error: `the OmO session file is unreadable: ${parsed.error.reason}` }
  }
  return { ok: false, error: `no OmO session file contains ${marker}` }
}

function toolUse(evidence: OmoSessionEvidence, tools: string[]) {
  const calls = evidence.toolCalls.filter((call) => {
    const code = asJsonObject(call.arguments)?.code
    const fromEval = call.name === 'eval' && typeof code === 'string'
    return tools.some((tool) => call.name === tool || (fromEval && code.includes(`tool.${tool}(`)))
  })
  const results = evidence.toolResults.filter((result) => calls.some((call) => call.id === result.toolCallId))
  return { calls, results }
}

async function firstPluginEvent(
  daemon: DaemonClient,
  method: string,
  input: Record<string, string>,
): Promise<Result<unknown, string>> {
  const subscription = daemon.observePluginRpc('paseomo', method, input)
  const event = await new Promise<Result<unknown, string>>((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, error: `no ${method} event within 30 s` }), 30_000)
    subscription.subscribe({
      snapshot: () => undefined,
      update: (message) => {
        if (message.type !== 'plugin.rpc.event') return
        clearTimeout(timer)
        resolve({ ok: true, value: message.payload.event })
      },
      error: (error) => {
        clearTimeout(timer)
        resolve({ ok: false, error: describeError(error) })
      },
    })
  })
  await subscription.release().catch(() => undefined)
  return event
}

function failedTurn(
  scenario: Scenario,
  finish: { status: string; error: string | null; lastMessage: string | null },
): ScenarioResult {
  return {
    scenario,
    outcome: 'failed',
    detail: `the turn ended as ${finish.status}${finish.error ? `: ${finish.error}` : ''}`,
    reply: finish.lastMessage ?? '',
  }
}

async function withDeadline(scenario: Scenario, running: Promise<ScenarioResult>, ms: number): Promise<ScenarioResult> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<ScenarioResult>((resolve) => {
    timer = setTimeout(
      () => resolve({ scenario, outcome: 'failed', detail: `did not finish within ${ms / 1000} s` }),
      ms,
    )
  })
  const settled = running.catch(
    (error: unknown): ScenarioResult => ({ scenario, outcome: 'failed', detail: describeError(error) }),
  )
  const result = await Promise.race([settled, expired])
  clearTimeout(timer)
  return result
}

function parseCheckOptions(argv: string[]): Result<CheckOptions, SetupError> {
  const valueOf = (flag: string) => {
    const index = argv.indexOf(flag)
    return index >= 0 ? argv[index + 1] : undefined
  }
  const model = valueOf('--model')
  if (!model) return { ok: false, error: { kind: 'model_missing' } }
  const omoPath = valueOf('--omo') ?? Bun.which('omo')
  if (!omoPath) return { ok: false, error: { kind: 'command_missing', command: 'omo' } }
  const paseoPath = Bun.which('paseo')
  if (!paseoPath) return { ok: false, error: { kind: 'command_missing', command: 'paseo' } }
  return { ok: true, value: { model, omoPath, paseoPath, keepHome: argv.includes('--keep-home') } }
}

function reportSetupError(error: SetupError): number {
  const message = match(error)
    .with({ kind: 'command_missing' }, ({ command }) => `${command} is not on PATH`)
    .with({ kind: 'model_missing' }, () => 'pass the model to test with --model <provider/model>')
    .with(
      { kind: 'model_unavailable' },
      ({ model }) => `OmO does not list ${model}; use a model whose provider key is in ~/.omo/agent/models.json`,
    )
    .with({ kind: 'connect_failed' }, ({ message }) => `could not connect to the temporary daemon: ${message}`)
    .with({ kind: 'omo_config_missing' }, ({ path }) => `${path} is missing`)
    .with({ kind: 'write_failed' }, ({ path, message }) => `could not write ${path}: ${message}`)
    .with({ kind: 'daemon_failed' }, ({ message }) => `the temporary Paseo daemon did not start: ${message}`)
    .with({ kind: 'plugin_failed' }, ({ message }) => `paseomo did not load in the temporary daemon: ${message}`)
    .exhaustive()
  console.log(`setup failed: ${message}`)
  return 2
}

async function findFreePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

function newMarker(scenario: string): string {
  return `CHECK-${scenario}-${randomUUID().slice(0, 8)}`
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const runCommand: RunCommand = async (command, { timeoutMs }) => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => !entry[0].startsWith('PASEO_') && entry[1] !== undefined,
    ),
  )
  const child = Bun.spawn(command, { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const timer = setTimeout(() => child.kill(), timeoutMs)
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  clearTimeout(timer)
  return { exitCode, stdout, stderr }
}

const lengthOmoRefuses = 17_000_000

const stripesPng =
  'iVBORw0KGgoAAAANSUhEUgAAAFoAAAAeCAIAAAAjA54vAAAASElEQVR42u3QQQ0AIAwEsJOOAETMKai47NOkCpp3U5JpOZmS6NChQ4cOHTp06NChQ4cOHTp06NChQ4cOHTp06NChQ4cOHTsdHxtclFL5d3HSAAAAAElFTkSuQmCC'

process.exit(await main(process.argv.slice(2)))
