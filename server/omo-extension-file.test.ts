import { afterAll, describe, expect, test } from 'bun:test'
import * as fsPromises from 'node:fs/promises'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeOmoExtension } from './omo-extension-file'

describe('writeOmoExtension', () => {
  test('writes each source once under a name taken from its content and leaves no partial files', async () => {
    const dir = join(scratch, 'extensions')
    const first = await writeOmoExtension(fsPromises, dir, 'export default function () {}\n')
    const again = await writeOmoExtension(fsPromises, dir, 'export default function () {}\n')
    const other = await writeOmoExtension(fsPromises, dir, 'export default function (pi) {}\n')
    if (!first.ok || !other.ok) throw new Error('write failed')
    expect(again).toEqual(first)
    expect(other.value).not.toBe(first.value)
    expect(first.value).toMatch(/omo-extension-[0-9a-f]{12}\.ts$/)
    expect(readFileSync(first.value, 'utf8')).toBe('export default function () {}\n')
    expect(readdirSync(dir).sort()).toEqual([first.value, other.value].map((path) => path.slice(dir.length + 1)).sort())
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(first.value).mode & 0o777).toBe(0o600)
  })

  test('refuses a folder other users can write and a folder reached through a link', async () => {
    const open = join(scratch, 'open')
    mkdirSync(open)
    chmodSync(open, 0o777)
    const target = join(scratch, 'target')
    mkdirSync(target, { mode: 0o700 })
    const link = join(scratch, 'link')
    symlinkSync(target, link)
    expect(await writeOmoExtension(fsPromises, open, 'x')).toEqual({
      ok: false,
      error: { message: `${open} has mode 777` },
    })
    expect(await writeOmoExtension(fsPromises, link, 'x')).toEqual({
      ok: false,
      error: { message: `${link} is not a directory I own` },
    })
    expect(readdirSync(open)).toEqual([])
    expect(readdirSync(target)).toEqual([])
  })

  test('reports a folder it cannot create', async () => {
    const blocked = join(scratch, 'file')
    writeFileSync(blocked, '')
    expect(await writeOmoExtension(fsPromises, join(blocked, 'extensions'), 'x')).toEqual({
      ok: false,
      error: { message: expect.any(String) },
    })
  })
})

const scratch = mkdtempSync(join(tmpdir(), 'paseomo-extension-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
