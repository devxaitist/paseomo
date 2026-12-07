import { afterAll, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import * as fsPromises from 'node:fs/promises'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderEvent, ProviderInput, ProviderSessionConfig } from '@getpaseo/plugin/server/provider'
import type { SpawnProcess } from './omo-channel'
import { type OmoSession, openOmoSession } from './omo-session'
import type { ParentState } from './omo-task'

describe('openOmoSession', () => {
  test('resumes a session with the chosen model and thinking level for this session only and shows the earlier conversation', async () => {
    const omo = fakeOmo()
    const opened = await omo.open({
      persistence: { version: 1, data: { sessionPath: historyPath } },
      config: { ...config, model: 'openai/gpt-9', thinkingOption: 'high', title: 'Fix the parser' },
    })
    await opened.session.close()
    expect(omo.received().slice(0, 2)).toEqual([
      { type: 'set_model', provider: 'openai', modelId: 'gpt-9', scope: 'session' },
      { type: 'set_thinking_level', level: 'high', scope: 'turn' },
    ])
    expect(omo.args()).toContain(historyPath)
    expect(opened.events.map((event) => event.type)).toEqual([
      'session.opened',
      'timeline.item',
      'session.config',
      'session.usage',
      'session.commands',
      'session.ready',
    ])
    expect(opened.events[0]).toMatchObject({
      requestId: 'open-1',
      persistence: { version: 1, data: { sessionPath: historyPath } },
      title: 'Fix the parser',
      cwd: config.cwd,
    })
    expect(opened.events[1]).toMatchObject({ item: { type: 'user_message', text: 'earlier question' } })
    expect(opened.events[2]).toMatchObject({
      config: { model: 'openai/gpt-9', thinkingOption: 'high', thinkingOptions: [{ id: 'off', label: 'off' }] },
    })
  })

  test('shows a tool call of the earlier conversation that never got a result as failed', async () => {
    const opened = await fakeOmo().open({ persistence: { version: 1, data: { sessionPath: unfinishedHistoryPath } } })
    await opened.session.close()
    expect(
      opened.events.flatMap((event) =>
        event.type === 'timeline.item' && event.item.type === 'tool_call'
          ? [[event.item.status, event.item.error]]
          : [],
      ),
    ).toEqual([['failed', 'OmO closed before the tool finished']])
  })

  test('opens with warnings when OmO refuses the model, the history is missing or a tool server needs SSE', async () => {
    const omo = fakeOmo()
    const opened = await omo.open({
      persistence: { version: 1, data: { sessionPath: join(scratch, 'missing.jsonl') } },
      config: {
        ...config,
        model: 'openai/missing',
        mcpServers: {
          paseo: { type: 'http', url: 'http://127.0.0.1:6767/mcp', alwaysLoad: true },
          events: { type: 'sse', url: 'http://127.0.0.1:6767/sse' },
        },
      },
    })
    await opened.session.close()
    expect(opened.events.map((event) => event.type)).toEqual([
      'session.opened',
      'session.notice',
      'session.notice',
      'session.notice',
      'session.config',
      'session.usage',
      'session.commands',
      'session.ready',
    ])
    expect(JSON.parse(omo.env().PASEOMO_MCP_SERVERS ?? '')).toEqual({
      paseo: { type: 'http', url: 'http://127.0.0.1:6767/mcp' },
    })
    expect(opened.events[4]).toMatchObject({ config: { model: 'anthropic/claude-sonnet-9' } })
  })

  test('fails to open and stops OmO when OmO cannot report its state', async () => {
    const omo = fakeOmo({ FAKE_STATE_FAILS: '1' })
    const events: ProviderEvent[] = []
    const opened = await openOmoSession(omo.spawn, createConnection, fsPromises, new Map(), launch, open({}), (event) =>
      events.push(event),
    )
    expect(opened).toEqual({
      ok: false,
      error: { kind: 'request_failed', command: 'get_state', error: { kind: 'failed', reason: 'state unavailable' } },
    })
    expect(events).toEqual([])
    expect(omo.exitCode()).toBe(0)
  })

  test('refuses a persistence value it cannot read without starting OmO', async () => {
    const omo = fakeOmo()
    const opened = await openOmoSession(
      omo.spawn,
      createConnection,
      fsPromises,
      new Map(),
      launch,
      open({ persistence: { version: 9, data: {} } }),
      () => {},
    )
    expect(opened).toEqual({
      ok: false,
      error: { kind: 'persistence_unreadable', reason: 'unsupported persistence version 9' },
    })
    expect(omo.args()).toEqual([])
  })
})

describe('OmoSession', () => {
  test('runs a prompt as a turn, steers a prompt sent while it runs and ends the turn when OmO settles', async () => {
    const omo = fakeOmo()
    const opened = await omo.open({})
    opened.session.prompt(prompt('m1', 'start'))
    await until(() => opened.events.some((event) => event.type === 'session.turn'))
    opened.session.prompt(prompt('m2', 'finish'))
    await until(() => opened.events.some((event) => event.type === 'session.turn' && event.state === 'completed'))
    await opened.session.close()
    expect(omo.received().filter((command) => command.type === 'prompt')).toEqual([
      { type: 'prompt', message: 'start' },
      { type: 'prompt', message: 'finish', streamingBehavior: 'steer' },
    ])
    expect(opened.turnEvents()).toEqual([
      ['session.prompt_result', 'm1', 'turn'],
      ['session.turn', 'started'],
      ['session.prompt_result', 'm2', 'steer'],
      ['session.turn', 'completed'],
    ])
  })

  test('sends images with the prompt text and steers an image-only prompt while a turn runs', async () => {
    const omo = fakeOmo()
    const opened = await omo.open({})
    opened.session.prompt({
      clientMessageId: 'm1',
      delivery: 'auto',
      input: { type: 'message', content: [{ type: 'text', text: 'look' }, image] },
    })
    await until(() => opened.events.some((event) => event.type === 'session.turn'))
    opened.session.prompt({ clientMessageId: 'm2', delivery: 'auto', input: { type: 'message', content: [image] } })
    await until(() => opened.events.some((event) => event.type === 'session.turn' && event.state === 'completed'))
    await opened.session.close()
    expect(omo.received().filter((command) => command.type === 'prompt')).toEqual([
      { type: 'prompt', message: 'look', images: [image] },
      { type: 'prompt', message: '', images: [image], streamingBehavior: 'steer' },
    ])
    expect(opened.turnEvents()).toEqual([
      ['session.prompt_result', 'm1', 'turn'],
      ['session.turn', 'started'],
      ['session.prompt_result', 'm2', 'steer'],
      ['session.turn', 'completed'],
    ])
  })

  test('sends attachments to OmO as text after the typed text and shows only the typed text as the user message', async () => {
    const omo = fakeOmo()
    const opened = await omo.open({})
    opened.session.prompt({
      clientMessageId: 'm1',
      delivery: 'auto',
      input: {
        type: 'message',
        content: [
          { type: 'text', mimeType: 'text/plain', contextKind: 'chat_history', text: 'Earlier: the build failed.' },
          { type: 'text', text: 'review this' },
          image,
          {
            type: 'uploaded_file',
            id: 'f1',
            fileName: 'notes.txt',
            mimeType: 'text/plain',
            size: 12,
            path: '/uploads/notes.txt',
          },
          { type: 'text', mimeType: 'text/plain', title: 'Build log', text: 'disk full' },
        ],
      },
    })
    await until(() => opened.events.some((event) => event.type === 'session.turn'))
    await opened.session.close()
    expect(omo.received().filter((command) => command.type === 'prompt')).toEqual([
      {
        type: 'prompt',
        message:
          'Earlier: the build failed.\n\nreview this\n\nUploaded file: notes.txt\nPath: /uploads/notes.txt\nMIME: text/plain\nSize: 12 bytes\n\ndisk full',
        images: [image],
      },
    ])
    expect(opened.events.filter((event) => event.type === 'timeline.item')).toMatchObject([
      { item: { type: 'user_message', text: 'review this', clientMessageId: 'm1' } },
    ])
    expect(opened.turnEvents()).toEqual([
      ['session.prompt_result', 'm1', 'turn'],
      ['session.turn', 'started'],
    ])
  })

  test('stops a running turn as canceled when interrupted', async () => {
    const omo = fakeOmo()
    const opened = await omo.open({})
    opened.session.prompt(prompt('m1', 'start'))
    await until(() => opened.events.some((event) => event.type === 'session.turn'))
    expect(await opened.session.interrupt()).toEqual({ ok: true, value: undefined })
    await until(() => opened.events.some((event) => event.type === 'session.turn' && event.state !== 'started'))
    await opened.session.close()
    expect(opened.turnEvents().at(-1)).toEqual(['session.turn', 'canceled'])
  })

  test('shows a dialog, sends the answer back to OmO and closes a dialog OmO timed out', async () => {
    const omo = fakeOmo()
    const opened = await omo.open({})
    opened.session.prompt(prompt('m1', 'ask'))
    await until(() => opened.events.filter((event) => event.type === 'session.permission').length === 2)
    opened.session.answer('ui-1', { behavior: 'allow', updatedInput: { answers: { 'Pick one': 'B' } } })
    await until(() => opened.events.filter((event) => event.type === 'session.permission_resolved').length === 2)
    await opened.session.close()
    expect(omo.received().filter((command) => command.type === 'extension_ui_response')).toEqual([
      { type: 'extension_ui_response', id: 'ui-1', value: 'B' },
    ])
    expect(
      opened.events.flatMap((event) => (event.type === 'session.permission_resolved' ? [event.permissionId] : [])),
    ).toEqual(['ui-1', 'ui-2'])
  })

  test('reports what the session used when it opens and each time a turn ends', async () => {
    const omo = fakeOmo()
    const opened = await omo.open({})
    opened.session.prompt(prompt('m1', 'start'))
    await until(() => opened.events.some((event) => event.type === 'session.turn'))
    opened.session.prompt(prompt('m2', 'finish'))
    await until(() => opened.events.filter((event) => event.type === 'session.usage').length === 2)
    await opened.session.close()
    expect(
      opened.events.flatMap((event) =>
        event.type === 'session.usage' ? [[event.turnId, event.usage.contextWindowUsedTokens]] : [],
      ),
    ).toEqual([
      [undefined, 150],
      ['turn-s1-1', 150],
    ])
    expect(omo.received().filter((command) => command.type === 'get_session_stats')).toHaveLength(2)
  })

  test('lists the commands OmO knows and sends a command picked from that list as its slash text', async () => {
    const omo = fakeOmo()
    const opened = await omo.open({})
    opened.session.prompt(command('m1', 'fix-tests', 'now'))
    await until(() => opened.events.some((event) => event.type === 'session.turn'))
    opened.session.prompt(command('m2', 'skill:debugging', ''))
    await until(() => opened.events.some((event) => event.type === 'session.turn' && event.state === 'completed'))
    await opened.session.close()
    expect(opened.events.find((event) => event.type === 'session.commands')).toMatchObject({
      commands: [
        { name: 'fix-tests', description: 'Fix failing tests' },
        { name: 'skill:debugging', description: 'Debug a failure' },
      ],
    })
    expect(omo.received().filter((received) => received.type === 'prompt')).toEqual([
      { type: 'prompt', message: '/fix-tests now' },
      { type: 'prompt', message: '/skill:debugging', streamingBehavior: 'steer' },
    ])
    expect(
      opened.events.flatMap((event) =>
        event.type === 'timeline.item' && event.item.type === 'user_message' ? [event.item.text] : [],
      ),
    ).toEqual(['/fix-tests now', '/skill:debugging'])
  })

  test('opens without a command list when OmO cannot list its commands', async () => {
    const opened = await fakeOmo({ FAKE_COMMANDS_FAIL: '1' }).open({})
    await opened.session.close()
    expect(
      opened.events.flatMap((event) =>
        event.type === 'session.commands' || event.type === 'session.ready' ? [event.type] : [],
      ),
    ).toEqual(['session.ready'])
  })

  test('opens without usage when OmO cannot report it', async () => {
    const opened = await fakeOmo({ FAKE_STATS_FAIL: '1' }).open({})
    await opened.session.close()
    expect(opened.events.some((event) => event.type === 'session.usage')).toBe(false)
  })

  test('lets OmO stop only while no turn runs and no dialog waits for an answer', async () => {
    const opened = await fakeOmo().open({})
    const canceled = () =>
      opened.events.filter((event) => event.type === 'session.turn' && event.state === 'canceled').length
    opened.session.prompt(prompt('m1', 'start'))
    await until(() => opened.events.some((event) => event.type === 'session.turn'))
    const whileRunning = await opened.session.canStopRuntime()
    await opened.session.interrupt()
    await until(() => canceled() === 1)
    opened.session.prompt(prompt('m2', 'ask'))
    await until(() => opened.events.filter((event) => event.type === 'session.permission').length === 2)
    await opened.session.interrupt()
    await until(() => canceled() === 2)
    const whileAsking = await opened.session.canStopRuntime()
    opened.session.answer('ui-1', { behavior: 'allow', updatedInput: { answers: { 'Pick one': 'B' } } })
    await until(() => opened.events.filter((event) => event.type === 'session.permission_resolved').length === 2)
    const idle = await opened.session.canStopRuntime()
    await opened.session.close()
    expect([whileRunning, whileAsking, idle]).toEqual([false, false, true])
  })

  test('keeps OmO while OmO says it still holds background work', async () => {
    const busy = await fakeOmo({ FAKE_ACTIVITY: 'busy' }).open({})
    const idle = await fakeOmo({ FAKE_ACTIVITY: 'idle' }).open({})
    const answers = [await busy.session.canStopRuntime(), await idle.session.canStopRuntime()]
    await Promise.all([busy.session.close(), idle.session.close()])
    expect(answers).toEqual([false, true])
  })

  test('does not let OmO stop when a message starts a turn while it asks OmO about its work', async () => {
    const opened = await fakeOmo({ FAKE_ACTIVITY: 'idle', FAKE_SLOW_STATE: '1' }).open({})
    const asked = opened.session.canStopRuntime()
    opened.session.prompt(prompt('m1', 'go on'))
    const answer = await asked
    await opened.session.close()
    expect(answer).toBe(false)
  })

  test('opens OmO again on the same session file before the next message after a policy refusal', async () => {
    const omo = fakeOmo({ FAKE_ACTIVITY: 'idle' })
    const opened = await omo.open({})
    opened.session.prompt(prompt('m1', 'refuse'))
    await until(() => failedTurns(opened.events).length === 1)
    opened.session.prompt(prompt('m2', 'notify'))
    await until(() => opened.turnEvents().some(([, state]) => state === 'completed'))
    const firstExit = omo.exitCode(0)
    await opened.session.close()
    expect(failedTurns(opened.events)[0]).toMatch(
      /Send your message again; paseomo opens OmO again before sending it\.$/,
    )
    expect(omo.args(1)).toEqual(expect.arrayContaining(['--session', '/agent/sessions/new.jsonl']))
    expect([sentMessages(omo, 0), sentMessages(omo, 1)]).toEqual([['refuse'], ['notify']])
    expect(firstExit).toBe(0)
    expect(opened.events.some((event) => event.type === 'session.runtime_failed')).toBe(false)
  })

  test('sends the next message to the OmO that still holds work after a refusal and says why it failed there', async () => {
    const omo = fakeOmo({ FAKE_ACTIVITY: 'busy' })
    const opened = await omo.open({})
    opened.session.prompt(prompt('m1', 'refuse'))
    await until(() => failedTurns(opened.events).length === 1)
    opened.session.prompt(prompt('m2', 'go on'))
    await until(() => failedTurns(opened.events).length === 2)
    await opened.session.close()
    expect(omo.launches()).toBe(1)
    expect(failedTurns(opened.events)[1]).toMatch(
      /^undefined is not an object \(evaluating 'block\.thinking\.length'\)\n\npaseomo has to open OmO again/,
    )
  })

  test('fails the message when OmO cannot be opened again and tries again with the next message', async () => {
    const omo = fakeOmo({ FAKE_ACTIVITY: 'idle' }, [1])
    const opened = await omo.open({})
    opened.session.prompt(prompt('m1', 'refuse'))
    await until(() => failedTurns(opened.events).length === 1)
    opened.session.prompt(prompt('m2', 'one'))
    await until(() => failedTurns(opened.events).length === 2)
    opened.session.prompt(prompt('m3', 'two'))
    await until(() => omo.launches() === 3 && sentMessages(omo).includes('two'))
    await opened.session.close()
    expect(failedTurns(opened.events)[1]).toBe(
      'Could not open OmO again after the refused turn: OmO was not found: omo',
    )
    expect(sentMessages(omo)).toEqual(['two'])
    expect(opened.events.some((event) => event.type === 'session.runtime_failed')).toBe(false)
  })

  test('says a message sent while OmO was being opened again was not delivered when opening it fails', async () => {
    const omo = fakeOmo({ FAKE_ACTIVITY: 'idle' }, [1])
    const opened = await omo.open({})
    const notDelivered = () =>
      opened.events.flatMap((event) =>
        event.type === 'timeline.item' && event.item.type === 'error' ? [event.item.message] : [],
      )
    opened.session.prompt(prompt('m1', 'refuse'))
    await until(() => failedTurns(opened.events).length === 1)
    opened.session.prompt(prompt('m2', 'one'))
    opened.session.prompt(prompt('m3', 'more'))
    await until(() => failedTurns(opened.events).length === 2 && notDelivered().length === 1)
    await opened.session.close()
    expect(notDelivered()).toEqual([
      'Message was not delivered: Could not open OmO again after the refused turn: OmO was not found: omo',
    ])
  })

  test('stops the OmO it is opening again when the session closes meanwhile', async () => {
    const omo = fakeOmo({ FAKE_ACTIVITY: 'idle', FAKE_SLOW_RESUME: '1' })
    const opened = await omo.open({})
    opened.session.prompt(prompt('m1', 'refuse'))
    await until(() => failedTurns(opened.events).length === 1)
    opened.session.prompt(prompt('m2', 'go on'))
    await until(() => omo.launches() === 2)
    const configs = opened.events.filter((event) => event.type === 'session.config').length
    await opened.session.close()
    expect(omo.exitCode(1)).toBe(0)
    expect(sentMessages(omo, 1)).toEqual([])
    expect(opened.events.filter((event) => event.type === 'session.config').length).toBe(configs)
  })

  test('switches the model for this session only, publishes what OmO reports and refuses a mode change', async () => {
    const omo = fakeOmo()
    const opened = await omo.open({})
    expect(await opened.session.configure({ model: 'openai/gpt-9' })).toEqual({ ok: true, value: undefined })
    expect(await opened.session.configure({ mode: 'plan' })).toEqual({
      ok: false,
      error: { kind: 'unsupported', field: 'mode' },
    })
    await opened.session.close()
    expect(omo.received().at(-3)).toEqual({ type: 'set_model', provider: 'openai', modelId: 'gpt-9', scope: 'session' })
    expect(opened.events.at(-1)).toMatchObject({ type: 'session.config', config: { model: 'openai/gpt-9' } })
  })

  test('starts every message with ulw while Ultrawork is on, but not a command or a text that starts with / or $', async () => {
    const omo = fakeOmo()
    const opened = await omo.open({ config: { ...config, providerOptions: { ultrawork: true } } })
    opened.session.prompt(prompt('m1', 'fix the login bug'))
    await until(() => opened.events.some((event) => event.type === 'session.turn'))
    opened.session.prompt(prompt('m2', 'and add a test'))
    opened.session.prompt(command('m3', 'fix-tests', 'now'))
    opened.session.prompt(prompt('m4', '/unknown-command run'))
    opened.session.prompt(prompt('m5', '$debugging the crash'))
    await until(() => sentMessages(omo).length === 5)
    await opened.session.close()
    expect(sentMessages(omo)).toEqual([
      'ulw fix the login bug',
      'ulw and add a test',
      '/fix-tests now',
      '/unknown-command run',
      '$debugging the crash',
    ])
    expect(omo.received().find((received) => received.message === 'ulw and add a test')).toMatchObject({
      streamingBehavior: 'steer',
    })
    expect(
      opened.events.flatMap((event) =>
        event.type === 'timeline.item' && event.item.type === 'user_message' ? [event.item.text] : [],
      ),
    ).toEqual(['fix the login bug', 'and add a test', '/fix-tests now', '/unknown-command run', '$debugging the crash'])
  })

  test('turns Ultrawork on and off through configure, reports the toggle and its value, and refuses an unknown option without changing anything', async () => {
    const omo = fakeOmo()
    const opened = await omo.open({})
    const configs = () => opened.events.flatMap((event) => (event.type === 'session.config' ? [event.config] : []))
    const refused = await opened.session.configure({ providerOptions: { ultrawork: true, fast: true } })
    opened.session.prompt(prompt('m1', 'first'))
    await until(() => sentMessages(omo).length === 1)
    const switchedOn = await opened.session.configure({ providerOptions: { ultrawork: true } })
    opened.session.prompt(prompt('m2', 'second'))
    await until(() => sentMessages(omo).length === 2)
    const switchedOff = await opened.session.configure({ providerOptions: { ultrawork: null } })
    opened.session.prompt(prompt('m3', 'third'))
    await until(() => sentMessages(omo).length === 3)
    await opened.session.close()
    expect([refused, switchedOn, switchedOff]).toMatchObject([
      { ok: false, error: { kind: 'options_unreadable' } },
      { ok: true },
      { ok: true },
    ])
    expect(sentMessages(omo)).toEqual(['first', 'ulw second', 'third'])
    expect(configs().map((reported) => reported.controls?.map((control) => `${control.key}:${control.icon}`))).toEqual([
      ['ultrawork:ZapOff'],
      ['ultrawork:Zap'],
      ['ultrawork:ZapOff'],
    ])
    expect(configs().map((reported) => reported.providerOptions)).toEqual([
      { ultrawork: false },
      { ultrawork: true },
      { ultrawork: false },
    ])
  })

  test('opens with Ultrawork off and a warning when the options it was given cannot be read', async () => {
    const omo = fakeOmo()
    const opened = await omo.open({ config: { ...config, providerOptions: { ultrawork: 'yes' } } })
    opened.session.prompt(prompt('m1', 'hello'))
    await until(() => sentMessages(omo).length === 1)
    await opened.session.close()
    expect(sentMessages(omo)).toEqual(['hello'])
    expect(opened.events).toContainEqual(
      expect.objectContaining({
        type: 'session.notice',
        notice: expect.objectContaining({ severity: 'warning', title: expect.stringContaining('Ultrawork') }),
      }),
    )
  })

  test('follows the subtasks OmO reports for this session and ignores those of another session', async () => {
    const omo = fakeOmo()
    const opened = await omo.open({})
    opened.session.prompt(prompt('m1', 'delegate'))
    await until(() =>
      opened.events.some((event) => event.type === 'session.opened' && event.sessionId === 'task:s1:st_1'),
    )
    await Bun.sleep(30)
    await opened.session.close()
    expect(
      opened.events.flatMap((event) =>
        event.type === 'session.opened' && event.sessionId !== 's1' ? [[event.sessionId, event.parentSessionId]] : [],
      ),
    ).toEqual([['task:s1:st_1', 's1']])
  })

  test('records its OmO session as a live parent of its Paseo agent, and as closed once OmO exits', async () => {
    const opened = await fakeOmo().open({ config: { ...config, env: { PASEO_AGENT_ID: 'agent-7' } } })
    const live = opened.parents.get('omo-session-1')
    opened.session.prompt(prompt('m1', 'crash'))
    await until(() => opened.events.some((event) => event.type === 'session.runtime_failed'))
    expect(live).toEqual({ kind: 'live', since: expect.any(String), agentId: 'agent-7' })
    expect(opened.parents.get('omo-session-1')).toEqual({ kind: 'closed', agentId: 'agent-7' })
  })

  test('shows its subtasks disconnected and stops following them as soon as OmO exits on its own', async () => {
    let reads = 0
    const counted = new Proxy(fsPromises, {
      get: (target, key) => {
        if (key === 'readdir') reads += 1
        return Reflect.get(target, key)
      },
    })
    const opened = await fakeOmo().open({}, counted)
    opened.session.prompt(prompt('m1', 'delegate'))
    await until(() =>
      opened.events.some((event) => event.type === 'session.opened' && event.sessionId === 'task:s1:st_1'),
    )
    opened.session.prompt(prompt('m2', 'crash'))
    await until(() => opened.events.some((event) => event.type === 'session.runtime_failed'))
    await Bun.sleep(20)
    const shownAtExit = opened.events.some(
      (event) =>
        event.type === 'session.notice' && event.sessionId === 'task:s1:st_1' && event.notice.title === 'Disconnected',
    )
    const readsAtExit = reads
    await Bun.sleep(2500)
    expect(shownAtExit).toBe(true)
    expect(reads).toBe(readsAtExit)
  })

  test('keeps OmO while a background subtask may still run and lets it stop once OmO has exited', async () => {
    const opened = await fakeOmo().open({})
    opened.session.prompt(prompt('m1', 'delegate to a shard'))
    await until(() =>
      opened.events.some((event) => event.type === 'session.notice' && event.sessionId === 'task:s1:st_1'),
    )
    opened.session.prompt(prompt('m2', 'finish'))
    await until(() => opened.events.some((event) => event.type === 'session.turn' && event.state === 'completed'))
    const whileSubtaskMayRun = await opened.session.canStopRuntime()
    opened.session.prompt(prompt('m3', 'crash'))
    await until(() => opened.events.some((event) => event.type === 'session.runtime_failed'))
    expect([whileSubtaskMayRun, await opened.session.canStopRuntime()]).toEqual([false, true])
  })

  test('ends the turn of a command that OmO handled itself without running the agent', async () => {
    const opened = await fakeOmo().open({})
    opened.session.prompt(prompt('m1', '/websearch'))
    await until(() => opened.events.some((event) => event.type === 'session.turn' && event.state !== 'started'))
    expect(opened.events.filter((event) => event.type === 'session.turn')).toEqual([
      { type: 'session.turn', sessionId: 's1', turnId: 'turn-s1-1', state: 'started' },
      { type: 'session.turn', sessionId: 's1', turnId: 'turn-s1-1', state: 'completed' },
    ])
  })

  test('shows what OmO notifies after the first prompt, but not the notices it gives while starting', async () => {
    const opened = await fakeOmo({ FAKE_NOTIFY_AT_START: "Non-recommended model 'gemini-3.1-pro-preview'" }).open({})
    opened.session.prompt(prompt('m1', 'notify'))
    await until(() => opened.events.some((event) => event.type === 'session.turn' && event.state === 'completed'))
    expect(
      opened.events.flatMap((event) =>
        event.type === 'timeline.item' && event.item.type === 'notification' ? [event.item] : [],
      ),
    ).toEqual([{ type: 'notification', id: 'notify:n-1', level: 'warning', message: 'Command blocked by user' }])
  })

  test('says OmO was stopped by a signal, without the unrelated stderr it printed when it started', async () => {
    const omo = fakeOmo({ FAKE_STDERR_AT_START: 'model profile "daily" has no available model' })
    const opened = await omo.open({})
    opened.session.prompt(prompt('m1', 'ask'))
    await until(() => opened.events.some((event) => event.type === 'session.permission'))
    omo.kill('SIGKILL')
    await until(() => opened.events.some((event) => event.type === 'session.runtime_failed'))
    expect(
      opened.events.flatMap((event) =>
        event.type === 'session.runtime_failed' || (event.type === 'session.turn' && event.state === 'failed')
          ? [event.error?.message]
          : [],
      ),
    ).toEqual(['OmO was stopped by SIGKILL', 'OmO was stopped by SIGKILL'])
  })

  test('reports OmO exiting on its own as a runtime failure, but not a close it was asked for', async () => {
    const crashed = await fakeOmo().open({})
    crashed.session.prompt(prompt('m1', 'crash'))
    await until(() => crashed.events.some((event) => event.type === 'session.runtime_failed'))
    const closed = await fakeOmo().open({})
    await closed.session.close()
    await Bun.sleep(20)
    expect(crashed.events.at(-1)).toEqual({
      type: 'session.runtime_failed',
      sessionId: 's1',
      error: { message: 'OmO exited with code 3: boom' },
    })
    expect(closed.events.some((event) => event.type === 'session.runtime_failed')).toBe(false)
  })
})

const scratch = mkdtempSync(join(tmpdir(), 'paseomo-session-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const historyPath = join(scratch, 'history.jsonl')
writeFileSync(
  historyPath,
  [
    {
      type: 'session',
      version: 3,
      id: '0a000000-0000-4000-8000-000000000001',
      timestamp: '2026-11-11T00:00:00.000Z',
      cwd: '/work',
    },
    { type: 'message', id: 'e1', parentId: null, message: { role: 'user', content: 'earlier question', timestamp: 0 } },
  ]
    .map((line) => JSON.stringify(line))
    .join('\n'),
)

const unfinishedHistoryPath = join(scratch, 'unfinished.jsonl')
writeFileSync(
  unfinishedHistoryPath,
  [
    {
      type: 'session',
      version: 3,
      id: '0a000000-0000-4000-8000-000000000002',
      timestamp: '2026-11-11T00:00:00.000Z',
      cwd: '/work',
    },
    { type: 'message', id: 'e1', parentId: null, message: { role: 'user', content: 'list files', timestamp: 0 } },
    {
      type: 'message',
      id: 'e2',
      parentId: 'e1',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'ls' } }],
      },
    },
  ]
    .map((line) => JSON.stringify(line))
    .join('\n'),
)

const config: ProviderSessionConfig = { cwd: tmpdir(), env: {}, mcpServers: {}, settings: {}, persist: true }
const launch = { command: 'omo', args: [], env: {}, cwd: tmpdir(), extensionPath: '/plugin/omo-extension.ts' }

const fakeOmoScript = `
const fs = require('node:fs')
const args = JSON.parse(process.env.FAKE_ARGS)
if (process.env.FAKE_STDERR_AT_START) process.stderr.write(process.env.FAKE_STDERR_AT_START + '\\n')
const write = (record) => process.stdout.write(JSON.stringify(record) + '\\n')
if (process.env.FAKE_NOTIFY_AT_START) {
  write({ type: 'extension_ui_request', id: 'n-start', method: 'notify', message: process.env.FAKE_NOTIFY_AT_START, notifyType: 'warning' })
}
const respond = (command, success, data, error) =>
  write({ type: 'response', id: command.id, command: command.type, success, data, error })
const models = [
  { provider: 'anthropic', id: 'claude-sonnet-9', name: 'Claude Sonnet 9', supportedThinkingLevels: ['off', 'high'] },
  { provider: 'openai', id: 'gpt-9', name: 'GPT 9', supportedThinkingLevels: ['off'] },
]
let model = { provider: 'anthropic', id: 'claude-sonnet-9' }
let thinkingLevel = 'off'
let refused = false
const settle = (stopReason) => {
  write({ type: 'agent_end', messages: [{ role: 'assistant', content: [], stopReason }], willRetry: false })
  write({ type: 'agent_settled' })
}
const handlers = {
  set_model: (command) => {
    if (command.modelId === 'missing') return respond(command, false, null, 'Model not found: openai/missing')
    model = { provider: command.provider, id: command.modelId }
    respond(command, true, model)
  },
  set_thinking_level: (command) => {
    thinkingLevel = command.level
    respond(command, true)
  },
  get_available_models: (command) =>
    process.env.FAKE_SLOW_RESUME && args.includes('--session')
      ? setTimeout(() => respond(command, true, { models }), 300)
      : respond(command, true, { models }),
  get_commands: (command) =>
    process.env.FAKE_COMMANDS_FAIL
      ? respond(command, false, null, 'commands unavailable')
      : respond(command, true, {
          commands: [
            { name: 'fix-tests', description: 'Fix failing tests', source: 'prompt', syntax: 'slash' },
            { name: 'skill:debugging', description: 'Debug a failure', source: 'skill', syntax: 'dollar' },
          ],
        }),
  get_session_stats: (command) =>
    process.env.FAKE_STATS_FAIL
      ? respond(command, false, null, 'stats unavailable')
      : respond(command, true, {
          tokens: { input: 120, output: 30, cacheRead: 0, cacheWrite: 0, total: 150 },
          cost: 0.01,
          contextUsage: { tokens: 150, contextWindow: 200000, percent: 0.1 },
        }),
  get_protocol_info: (command) => respond(command, true, { agentDir: '/nonexistent-agent', protocolVersion: 1 }),
  get_state: (command) => {
    const answer = () =>
      process.env.FAKE_STATE_FAILS
        ? respond(command, false, null, 'state unavailable')
        : respond(command, true, {
            sessionId: 'omo-session-1',
            sessionFile: args.includes('--session') ? args[args.indexOf('--session') + 1] : '/agent/sessions/new.jsonl',
            model,
            thinkingLevel,
            ...(process.env.FAKE_ACTIVITY
              ? { activity: { busy: process.env.FAKE_ACTIVITY === 'busy', wakeSources: {} } }
              : {}),
          })
    return process.env.FAKE_SLOW_STATE ? setTimeout(answer, 200) : answer()
  },
  prompt: (command) => {
    if (refused) return respond(command, false, null, "undefined is not an object (evaluating 'block.thinking.length')")
    if (command.message === 'refuse') {
      refused = true
      respond(command, true)
      write({ type: 'agent_start' })
      write({
        type: 'agent_end',
        messages: [
          { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Claude refused this request (reasoning_extraction)' },
        ],
        willRetry: false,
        failure: { category: 'policy_refusal', reason: 'the model declined the request', action: 'rephrase the request' },
      })
      return write({ type: 'agent_settled' })
    }
    if (command.message === '/websearch') {
      write({ type: 'extension_ui_request', id: 'n-ws', method: 'notify', message: 'Web search active', notifyType: 'info' })
      return respond(command, true, { disposition: 'handled' })
    }
    if (command.message === 'delegate' || command.message === 'delegate to a shard') {
      const task = (taskId) => ({
        task_id: taskId,
        status: 'running',
        execution_mode: command.message === 'delegate' ? 'in-process' : 'process',
        task_summary: 'Count lines',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      respond(command, true)
      write({ type: 'extension_event', name: 'omo.task.updated', data: { parent_session_id: 'omo-session-1', tasks: [task('st_1')] } })
      write({ type: 'extension_event', name: 'omo.task.updated', data: { parent_session_id: 'other-session', tasks: [task('st_9')] } })
      return
    }
    if (command.message === 'crash') {
      process.stderr.write('boom\\n')
      process.exit(3)
    }
    respond(command, true)
    if (command.streamingBehavior) return settle('stop')
    write({ type: 'agent_start' })
    if (command.message === 'notify') {
      write({ type: 'extension_ui_request', id: 'n-1', method: 'notify', message: 'Command blocked by user', notifyType: 'warning' })
      return settle('stop')
    }
    if (command.message !== 'ask') return
    write({ type: 'extension_ui_request', id: 'ui-1', method: 'select', title: 'Pick one', options: ['A', 'B'] })
    write({ type: 'extension_ui_request', id: 'ui-2', method: 'confirm', title: 'Sure?', message: 'x', timeout: 30 })
  },
  abort: (command) => {
    respond(command, true)
    settle('aborted')
  },
}
let buffered = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  const lines = (buffered + chunk).split('\\n')
  buffered = lines.pop()
  for (const line of lines) {
    const command = JSON.parse(line)
    const { id, ...request } = command
    const recorded = command.type === 'extension_ui_response' ? command : request
    fs.appendFileSync(process.env.FAKE_RECEIVED, JSON.stringify(recorded) + '\\n')
    handlers[command.type]?.(command)
  }
})
process.stdin.on('end', () => process.exit(0))
`

function fakeOmo(extraEnv: Record<string, string> = {}, failedLaunches: number[] = []) {
  const launches: { args: string[]; received: string; child: ReturnType<SpawnProcess> }[] = []
  let launchedEnv: Record<string, string> = {}
  const fakeSpawn: SpawnProcess = (_command, args, options) => {
    const received = join(scratch, `received-${crypto.randomUUID()}.jsonl`)
    writeFileSync(received, '')
    launchedEnv = options.env
    const child = failedLaunches.includes(launches.length)
      ? spawn(join(scratch, 'missing-omo'), args, { cwd: options.cwd, env: options.env, stdio: 'pipe' })
      : spawn(process.execPath, ['-e', fakeOmoScript], {
          cwd: options.cwd,
          env: {
            ...process.env,
            ...options.env,
            ...extraEnv,
            FAKE_ARGS: JSON.stringify(args),
            FAKE_RECEIVED: received,
          },
          stdio: 'pipe',
        })
    launches.push({ args, received, child })
    return child
  }
  const last = () => launches.length - 1
  return {
    spawn: fakeSpawn,
    launches: () => launches.length,
    args: (index = last()) => launches[index]?.args ?? [],
    env: () => launchedEnv,
    exitCode: (index = last()) => launches[index]?.child.exitCode,
    kill: (signal: NodeJS.Signals) => launches.at(-1)?.child.kill(signal),
    received: (index = last()): Record<string, unknown>[] => {
      const launched = launches[index]
      if (!launched) return []
      return readFileSync(launched.received, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line))
    },
    open: async (overrides: Partial<Extract<ProviderInput, { type: 'session.open' }>>, fs = fsPromises) => {
      const events: ProviderEvent[] = []
      const parents = new Map<string, ParentState>()
      const opened = await openOmoSession(fakeSpawn, createConnection, fs, parents, launch, open(overrides), (event) =>
        events.push(event),
      )
      if (!opened.ok) throw new Error(opened.error.kind)
      const session: OmoSession = opened.value
      return {
        session,
        events,
        parents,
        turnEvents: () =>
          events.flatMap((event) => {
            if (event.type === 'session.prompt_result') return [[event.type, event.clientMessageId, event.result.type]]
            if (event.type === 'session.turn') return [[event.type, event.state]]
            return []
          }),
      }
    },
  }
}

function open(overrides: Partial<Extract<ProviderInput, { type: 'session.open' }>>) {
  return {
    type: 'session.open' as const,
    requestId: 'open-1',
    sessionId: 's1',
    config,
    history: 'replay' as const,
    ...overrides,
  }
}

function command(clientMessageId: string, name: string, args: string) {
  return {
    clientMessageId,
    delivery: 'auto' as const,
    input: { type: 'command' as const, name, arguments: args },
  }
}

const image = { type: 'image' as const, data: 'iVBORw0KGgo=', mimeType: 'image/png' }

function prompt(clientMessageId: string, text: string) {
  return {
    clientMessageId,
    delivery: 'auto' as const,
    input: { type: 'message' as const, content: [{ type: 'text' as const, text }] },
  }
}

function sentMessages(omo: ReturnType<typeof fakeOmo>, index?: number): unknown[] {
  return omo
    .received(index)
    .filter((received) => received.type === 'prompt')
    .map((received) => received.message)
}

function failedTurns(events: ProviderEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === 'session.turn' && event.state === 'failed' ? [event.error?.message ?? ''] : [],
  )
}

async function until(condition: () => boolean) {
  const deadline = Date.now() + 3000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await Bun.sleep(5)
  }
}
