import type { ProviderPersistence } from '@getpaseo/plugin/server/provider'
import type { ParseError, Result } from '../shared/result'

export type OmoSessionRef = { sessionPath: string }

export function parseOmoSessionRef(persistence: ProviderPersistence): Result<OmoSessionRef, ParseError> {
  if (persistence.version !== 1) {
    return { ok: false, error: { reason: `unsupported persistence version ${persistence.version}` } }
  }
  const data = persistence.data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { ok: false, error: { reason: 'persistence data is not an object' } }
  }
  const sessionPath = data.sessionPath
  if (typeof sessionPath !== 'string' || !sessionPath.startsWith('/')) {
    return { ok: false, error: { reason: 'persistence data has no absolute sessionPath' } }
  }
  return { ok: true, value: { sessionPath } }
}
