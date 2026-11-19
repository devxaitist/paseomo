import { watch } from 'node:fs'
import type { Result } from '../shared/result'

export type WatchFolder = (
  path: string,
  onChange: () => void,
  onError: () => void,
) => Result<{ close(): void }, unknown>

export const watchFolder: WatchFolder = (path, onChange, onError) => {
  try {
    const watcher = watch(path, { persistent: false }, () => onChange())
    watcher.on('error', () => onError())
    return { ok: true, value: watcher }
  } catch (error) {
    return { ok: false, error }
  }
}

export function watchBoard<T>(
  watch: WatchFolder,
  folder: () => Promise<Result<string, string>>,
  read: () => Promise<T>,
  push: (value: T) => Promise<void>,
  signal: AbortSignal,
  next: (value: T) => 'watch' | 'recheck' | 'done',
): Promise<void> {
  return new Promise((resolve, reject) => {
    let watcher: { close(): void } | undefined
    let attaching = false
    let reading = false
    let again = false
    let ended = false
    let pushed: string | undefined
    let last: { value: T } | undefined
    const end = (error?: unknown) => {
      if (ended) return
      ended = true
      clearInterval(timer)
      signal.removeEventListener('abort', onAbort)
      watcher?.close()
      watcher = undefined
      if (error === undefined) resolve()
      else reject(error)
    }
    const onAbort = () => end()
    const refresh = async () => {
      if (reading) {
        again = true
        return
      }
      reading = true
      try {
        do {
          again = false
          const value = await read()
          if (ended) return
          last = { value }
          const text = JSON.stringify(value)
          if (text !== pushed) {
            pushed = text
            await push(value)
          }
          if (next(value) === 'done') return end()
        } while (again && !ended)
      } catch (error) {
        end(error)
      } finally {
        reading = false
      }
    }
    const attach = async (): Promise<boolean> => {
      if (watcher !== undefined) return false
      attaching = true
      try {
        const located = await folder()
        if (!located.ok || ended) return false
        const attached = watch(
          located.value,
          () => void refresh(),
          () => {
            watcher?.close()
            watcher = undefined
          },
        )
        if (!attached.ok) return false
        watcher = attached.value
        return true
      } finally {
        attaching = false
      }
    }
    const timer = setInterval(async () => {
      if (attaching) return
      const attached = await attach()
      if (attached || watcher === undefined || (last !== undefined && next(last.value) === 'recheck')) await refresh()
    }, recheckMs)
    signal.addEventListener('abort', onAbort)
    void attach().then(refresh)
  })
}

const recheckMs = 2000
