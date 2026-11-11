import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { JsonObject } from './json'
import { mcpServersEnvName, type OmoMcpServer } from './omo-channel'
import paseomoExtension, { installPaseoTools, type OmoExtensionApi, parseMcpServersEnv } from './omo-extension'
import { omoExtensionSource } from './omo-extension-source'
import { toolsUnavailableEventName } from './omo-line'

describe('parseMcpServersEnv', () => {
  test('reads stdio and http servers with their arguments, environment and headers', () => {
    expect(parseMcpServersEnv(JSON.stringify(servers))).toEqual({ ok: true, value: servers })
  })

  test('refuses a value that is unset, not JSON or holds a server OmO cannot run', () => {
    expect(parseMcpServersEnv(undefined).ok).toBe(false)
    expect(parseMcpServersEnv('{').ok).toBe(false)
    expect(parseMcpServersEnv(JSON.stringify({ events: { type: 'sse', url: 'http://127.0.0.1/sse' } })).ok).toBe(false)
  })
})

describe('installPaseoTools', () => {
  test('registers each server, removes the variable so OmO tools do not inherit it, and reports nothing', () => {
    const pi = fakePi(() => {})
    const env: Record<string, string | undefined> = { [mcpServersEnvName]: JSON.stringify(servers), HOME: '/home/me' }
    installPaseoTools(pi, env)
    pi.startSession()
    expect(pi.registered).toEqual(Object.entries(servers))
    expect(env).toEqual({ HOME: '/home/me' })
    expect(pi.emitted).toEqual([])
  })

  test('reports at session start why the Paseo tools are missing', () => {
    const unreadable = fakePi(() => {})
    installPaseoTools(unreadable, { [mcpServersEnvName]: '{' })
    const refused = fakePi((name) => {
      if (name === 'paseo') throw new Error('unknown field "alwaysLoad"')
    })
    installPaseoTools(refused, { [mcpServersEnvName]: JSON.stringify(servers) })
    expect([unreadable.emitted, refused.emitted]).toEqual([[], []])
    unreadable.startSession()
    refused.startSession()
    expect(unreadable.emitted).toEqual([[toolsUnavailableEventName, { reason: expect.stringContaining('not JSON') }]])
    expect(refused.emitted).toEqual([[toolsUnavailableEventName, { reason: 'paseo: unknown field "alwaysLoad"' }]])
    expect(refused.registered).toEqual([['local', servers.local]])
  })
})

describe('paseomoExtension', () => {
  test('reads the Paseo tools from the OmO process environment', () => {
    process.env[mcpServersEnvName] = JSON.stringify(servers)
    const pi = fakePi(() => {})
    paseomoExtension(pi)
    expect(pi.registered).toEqual(Object.entries(servers))
    expect(process.env[mcpServersEnvName]).toBeUndefined()
  })
})

describe('omoExtensionSource', () => {
  test('is the current server/omo-extension.ts, so run bun run generate after changing the extension', () => {
    expect(omoExtensionSource).toBe(readFileSync(join(import.meta.dir, 'omo-extension.ts'), 'utf8'))
  })
})

const servers: Record<string, OmoMcpServer> = {
  paseo: { type: 'http', url: 'http://127.0.0.1:6767/mcp', headers: { Authorization: 'Bearer t' } },
  local: { type: 'stdio', command: 'node', args: ['tools.js'], env: { MODE: 'readonly' } },
}

function fakePi(register: (name: string) => void) {
  const registered: [string, OmoMcpServer][] = []
  const emitted: [string, JsonObject][] = []
  const sessionStart: (() => void)[] = []
  const pi: OmoExtensionApi = {
    registerMcpServer: (name, config) => {
      register(name)
      registered.push([name, config])
    },
    on: (_event, handler) => {
      sessionStart.push(handler)
    },
    rpc: { emit: (name, data) => emitted.push([name, data]) },
  }
  return { ...pi, registered, emitted, startSession: () => sessionStart.forEach((handler) => handler()) }
}
