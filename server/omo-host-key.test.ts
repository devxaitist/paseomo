import { afterAll, describe, expect, test } from 'bun:test'
import * as fsPromises from 'node:fs/promises'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readOmoHostKey } from './omo-host-key'

describe('readOmoHostKey', () => {
  test('reads the key of a record kept the way OmO publishes it', async () => {
    const agentDir = agentFolder()
    writeRecord(agentDir, launchId, { version: 1, launch_id: launchId, key })
    expect(await readOmoHostKey(fsPromises, agentDir, launchId)).toEqual({ ok: true, value: Buffer.from(key, 'hex') })
  })

  test('reports a missing record so the caller can connect without proving the key', async () => {
    expect(await readOmoHostKey(fsPromises, agentFolder(), launchId)).toEqual({ ok: false, error: { kind: 'missing' } })
  })

  test('refuses records OmO clients must refuse: open key folder, readable record, symlink, other launch', async () => {
    const openFolder = agentFolder()
    writeRecord(openFolder, launchId, { version: 1, launch_id: launchId, key })
    chmodSync(join(openFolder, 'rpc', 'keys'), 0o755)
    const readable = agentFolder()
    writeRecord(readable, launchId, { version: 1, launch_id: launchId, key })
    chmodSync(join(readable, 'rpc', 'keys', launchId), 0o644)
    const linked = agentFolder()
    writeRecord(linked, 'real', { version: 1, launch_id: launchId, key })
    symlinkSync(join(linked, 'rpc', 'keys', 'real'), join(linked, 'rpc', 'keys', launchId))
    const otherLaunch = agentFolder()
    writeRecord(otherLaunch, launchId, { version: 1, launch_id: '0a000000-0000-4000-8000-000000000002', key })
    const results = await Promise.all(
      [openFolder, readable, linked, otherLaunch].map((agentDir) => readOmoHostKey(fsPromises, agentDir, launchId)),
    )
    expect(results.map((result) => (result.ok ? 'ok' : result.error.kind))).toEqual([
      'unsafe',
      'unsafe',
      'unsafe',
      'unsafe',
    ])
  })
})

const scratch = mkdtempSync(join(tmpdir(), 'paseomo-host-key-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const launchId = '0a000000-0000-4000-8000-000000000001'
const key = 'ef'.repeat(32)

function agentFolder(): string {
  const agentDir = mkdtempSync(join(scratch, 'agent-'))
  mkdirSync(join(agentDir, 'rpc', 'keys'), { recursive: true })
  chmodSync(agentDir, 0o700)
  chmodSync(join(agentDir, 'rpc'), 0o755)
  chmodSync(join(agentDir, 'rpc', 'keys'), 0o700)
  return agentDir
}

function writeRecord(agentDir: string, name: string, record: object) {
  writeFileSync(join(agentDir, 'rpc', 'keys', name), JSON.stringify(record), { mode: 0o600 })
}
