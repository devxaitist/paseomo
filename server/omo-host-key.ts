import { constants } from 'node:fs'
import type * as fsPromises from 'node:fs/promises'
import { join } from 'node:path'
import type { Result } from '../shared/result'
import { asJsonObject, parseJsonText } from './json'

export type HostKeyError = { kind: 'missing' } | { kind: 'unsafe'; reason: string }

export async function readOmoHostKey(
  fs: Pick<typeof fsPromises, 'lstat' | 'open'>,
  agentDir: string,
  launchId: string,
): Promise<Result<Buffer, HostKeyError>> {
  const uid = process.getuid?.()
  if (uid === undefined) return { ok: false, error: { kind: 'unsafe', reason: 'cannot check file owners here' } }
  const rpcDir = join(agentDir, 'rpc')
  const keysDir = join(rpcDir, 'keys')
  try {
    for (const [dir, exactMode] of [
      [agentDir, undefined],
      [rpcDir, undefined],
      [keysDir, 0o700],
    ] as const) {
      const stat = await fs.lstat(dir)
      if (!stat.isDirectory() || stat.uid !== uid) return unsafe(`${dir} is not a directory I own`)
      if (exactMode === undefined ? (stat.mode & 0o022) !== 0 : (stat.mode & 0o777) !== exactMode) {
        return unsafe(`${dir} has mode ${(stat.mode & 0o777).toString(8)}`)
      }
    }
    const handle = await fs.open(join(keysDir, launchId), constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o777) !== 0o600) {
        return unsafe(`key record ${launchId} is not a 0600 file I own`)
      }
      const record = parseJsonText(await handle.readFile('utf8'))
      const fields = record.ok ? asJsonObject(record.value) : undefined
      if (fields?.version !== 1 || fields.launch_id !== launchId) return unsafe(`key record ${launchId} does not match`)
      if (typeof fields.key !== 'string' || !/^[0-9a-f]{64}$/.test(fields.key)) {
        return unsafe(`key record ${launchId} has no 32-byte key`)
      }
      return { ok: true, value: Buffer.from(fields.key, 'hex') }
    } finally {
      await handle.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, error: { kind: 'missing' } }
    return unsafe(error instanceof Error ? error.message : String(error))
  }
}

function unsafe(reason: string): Result<Buffer, HostKeyError> {
  return { ok: false, error: { kind: 'unsafe', reason } }
}
