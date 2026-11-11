import { createHash, randomUUID } from 'node:crypto'
import type * as fsPromises from 'node:fs/promises'
import { join } from 'node:path'
import type { Result } from '../shared/result'

export async function writeOmoExtension(
  fs: Pick<typeof fsPromises, 'mkdir' | 'writeFile' | 'rename'>,
  dir: string,
  source: string,
): Promise<Result<string, { message: string }>> {
  const path = join(dir, `omo-extension-${createHash('sha256').update(source).digest('hex').slice(0, 12)}.ts`)
  const partial = `${path}.${randomUUID()}.tmp`
  try {
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(partial, source)
    await fs.rename(partial, path)
    return { ok: true, value: path }
  } catch (error) {
    return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } }
  }
}
