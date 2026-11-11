import type { ParseError, Result } from '../shared/result'
import type { JsonObject } from './json'
import type { OmoMcpServer } from './omo-channel'

export type OmoExtensionApi = {
  registerMcpServer(name: string, config: OmoMcpServer): void
  on(event: 'session_start', handler: () => void): void
  rpc: { emit(name: string, data: JsonObject): void }
}

export default function paseomoExtension(pi: OmoExtensionApi): void {
  installPaseoTools(pi, process.env)
}

export function installPaseoTools(pi: OmoExtensionApi, env: Record<string, string | undefined>): void {
  const servers = parseMcpServersEnv(env.PASEOMO_MCP_SERVERS)
  delete env.PASEOMO_MCP_SERVERS
  const failures = servers.ok ? [] : [servers.error.reason]
  for (const [name, server] of Object.entries(servers.ok ? servers.value : {})) {
    try {
      pi.registerMcpServer(name, server)
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (failures.length === 0) return
  pi.on('session_start', () => pi.rpc.emit('paseomo.tools_unavailable', { reason: failures.join('; ') }))
}

export function parseMcpServersEnv(value: string | undefined): Result<Record<string, OmoMcpServer>, ParseError> {
  if (value === undefined) return { ok: false, error: { reason: 'PASEOMO_MCP_SERVERS is not set' } }
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch (error) {
    return { ok: false, error: { reason: `PASEOMO_MCP_SERVERS is not JSON: ${String(error)}` } }
  }
  if (!isRecord(parsed)) return { ok: false, error: { reason: 'PASEOMO_MCP_SERVERS is not an object' } }
  const servers: Record<string, OmoMcpServer> = {}
  for (const [name, server] of Object.entries(parsed)) {
    if (!isRecord(server)) return { ok: false, error: { reason: `MCP server ${name} is not an object` } }
    if (server.type === 'stdio' && typeof server.command === 'string') {
      servers[name] = {
        type: 'stdio',
        command: server.command,
        ...(isStringArray(server.args) ? { args: server.args } : {}),
        ...(isStringRecord(server.env) ? { env: server.env } : {}),
      }
    } else if (server.type === 'http' && typeof server.url === 'string') {
      servers[name] = {
        type: 'http',
        url: server.url,
        ...(isStringRecord(server.headers) ? { headers: server.headers } : {}),
      }
    } else {
      return { ok: false, error: { reason: `MCP server ${name} is neither stdio with a command nor http with a url` } }
    }
  }
  return { ok: true, value: servers }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === 'string')
}
