import { createHash } from 'node:crypto'
import { basename, join } from 'node:path'

export function omoProjectDir(agentDir: string, cwdRealPath: string): string {
  return join(agentDir, 'projects', `${basename(cwdRealPath)}-${sha256Hex(cwdRealPath).slice(0, 12)}`)
}

export function shardSocketPath(agentDir: string, parentSessionId: string): string {
  return join(agentDir, 'rpc', 'shards', `p-${sha256Hex(`p:${parentSessionId}`).slice(0, 16)}.sock`)
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}
