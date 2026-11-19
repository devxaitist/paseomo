import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Result } from '../shared/result'
import { type WatchFolder, watchBoard, watchFolder } from './board-watch'

describe('watchBoard', () => {
  test('watches the folder before the first read and pushes again only when a change brings a new value', async () => {
    const folder = fakeFolder()
    let value = 'first'
    let watchersAtFirstRead: number | undefined
    const pushed: string[] = []
    const reads: string[] = []
    const subscriber = new AbortController()
    const watching = watchBoard(
      folder.watch,
      async () => ({ ok: true, value: '/runs' }),
      async () => {
        watchersAtFirstRead ??= folder.watchers.length
        reads.push(value)
        return value
      },
      async (next) => {
        pushed.push(next)
      },
      subscriber.signal,
      () => 'watch',
    )
    await until(() => pushed.length === 1)
    folder.watchers[0]?.onChange()
    await until(() => reads.length === 2)
    value = 'second'
    folder.watchers[0]?.onChange()
    await until(() => pushed.length === 2)
    subscriber.abort()
    await watching
    expect(watchersAtFirstRead).toBe(1)
    expect(pushed).toEqual(['first', 'second'])
    expect(folder.watchers.map((watcher) => [watcher.path, watcher.closed])).toEqual([['/runs', true]])
  })

  test('reads once more after a read that a change interrupted, so the newest value is pushed last', async () => {
    const folder = fakeFolder()
    let finishFirstRead: (() => void) | undefined
    let reads = 0
    const pushed: string[] = []
    const subscriber = new AbortController()
    const watching = watchBoard(
      folder.watch,
      async () => ({ ok: true, value: '/runs' }),
      async () => {
        reads += 1
        if (reads > 1) return 'new'
        await new Promise<void>((resolve) => {
          finishFirstRead = resolve
        })
        return 'old'
      },
      async (next) => {
        pushed.push(next)
      },
      subscriber.signal,
      () => 'watch',
    )
    await until(() => finishFirstRead !== undefined)
    folder.watchers[0]?.onChange()
    folder.watchers[0]?.onChange()
    finishFirstRead?.()
    await until(() => pushed.length === 2)
    subscriber.abort()
    await watching
    expect(pushed).toEqual(['old', 'new'])
    expect(reads).toBe(2)
  })

  test('tries again every two seconds while the folder is missing and watches it once it appears', async () => {
    const folder = fakeFolder()
    folder.setMissing(true)
    let value = 'no runs'
    const pushed: string[] = []
    const subscriber = new AbortController()
    const watching = watchBoard(
      folder.watch,
      async () => ({ ok: true, value: '/runs' }),
      async () => value,
      async (next) => {
        pushed.push(next)
      },
      subscriber.signal,
      () => 'watch',
    )
    await until(() => pushed.length === 1)
    folder.setMissing(false)
    value = 'one run'
    await until(() => pushed.length === 2, 3000)
    subscriber.abort()
    await watching
    expect(pushed).toEqual(['no runs', 'one run'])
    expect(folder.watchers).toHaveLength(1)
  })

  test('neither reads nor attaches a second watcher while the first folder lookup runs past the recheck interval', async () => {
    const folder = fakeFolder()
    let finishLookup: ((located: Result<string, string>) => void) | undefined
    const lookup = new Promise<Result<string, string>>((resolve) => {
      finishLookup = resolve
    })
    const watchersAtRead: number[] = []
    const subscriber = new AbortController()
    const watching = watchBoard(
      folder.watch,
      () => lookup,
      async () => {
        watchersAtRead.push(folder.watchers.length)
        return 'runs'
      },
      async () => {},
      subscriber.signal,
      () => 'watch',
    )
    await Bun.sleep(2200)
    finishLookup?.({ ok: true, value: '/runs' })
    await until(() => watchersAtRead.length === 1)
    subscriber.abort()
    await watching
    expect(watchersAtRead).toEqual([1])
    expect(folder.watchers).toHaveLength(1)
  })

  test('reads again every two seconds while it should recheck and ends when the value is done', async () => {
    const folder = fakeFolder()
    let value = 'running'
    const pushed: string[] = []
    const watching = watchBoard(
      folder.watch,
      async () => ({ ok: true, value: '/runs' }),
      async () => value,
      async (next) => {
        pushed.push(next)
      },
      new AbortController().signal,
      (next) => (next === 'finished' ? 'done' : 'recheck'),
    )
    await until(() => pushed.length === 1)
    value = 'finished'
    await watching
    expect(pushed).toEqual(['running', 'finished'])
    expect(folder.watchers[0]?.closed).toBe(true)
  })
})

describe('watchFolder', () => {
  test('reports a missing folder as an error and calls back when a file in a watched folder changes', async () => {
    const base = mkdtempSync(join(scratch, 'watched-'))
    let changes = 0
    const missing = watchFolder(
      join(base, 'missing'),
      () => {},
      () => {},
    )
    const watched = watchFolder(
      base,
      () => {
        changes += 1
      },
      () => {},
    )
    if (!watched.ok) throw new Error(String(watched.error))
    writeFileSync(join(base, 'run.json'), '{}')
    await until(() => changes > 0)
    watched.value.close()
    expect(missing.ok).toBe(false)
  })
})

const scratch = mkdtempSync(join(tmpdir(), 'paseomo-board-watch-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

function fakeFolder() {
  const watchers: { path: string; onChange: () => void; onError: () => void; closed: boolean }[] = []
  let missing = false
  const watch: WatchFolder = (path, onChange, onError) => {
    if (missing) return { ok: false, error: new Error(`ENOENT: ${path}`) }
    const watcher = { path, onChange, onError, closed: false }
    watchers.push(watcher)
    return {
      ok: true,
      value: {
        close: () => {
          watcher.closed = true
        },
      },
    }
  }
  return {
    watch,
    watchers,
    setMissing: (next: boolean) => {
      missing = next
    },
  }
}

async function until(condition: () => boolean, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await Bun.sleep(5)
  }
}
