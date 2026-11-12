import { createHash, randomUUID } from 'node:crypto'
import type * as fsPromises from 'node:fs/promises'
import { join } from 'node:path'
import type { Result } from '../shared/result'

export async function writeOmoExtension(
  fs: Pick<typeof fsPromises, 'mkdir' | 'lstat' | 'writeFile' | 'rename'>,
  dir: string,
  source: string,
): Promise<Result<string, { message: string }>> {
  const path = join(dir, `omo-extension-${createHash('sha256').update(source).digest('hex').slice(0, 12)}.ts`)
  const partial = `${path}.${randomUUID()}.tmp`
  try {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const stat = await fs.lstat(dir)
    const uid = process.getuid?.()
    if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
      return { ok: false, error: { message: `${dir} is not a directory I own` } }
    }
    if (uid !== undefined && (stat.mode & 0o022) !== 0) {
      return { ok: false, error: { message: `${dir} has mode ${(stat.mode & 0o777).toString(8)}` } }
    }
    await fs.writeFile(partial, source, { flag: 'wx', mode: 0o600 })
    await fs.rename(partial, path)
    return { ok: true, value: path }
  } catch (error) {
    return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } }
  }
}
