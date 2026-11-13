import type { ParseError, Result } from '../shared/result'
import { asJsonObject, parseJsonText } from './json'

export function parseOmoAgentDir(answer: {
  stdout: string
  stderr: string
  exitCode: number
}): Result<string, ParseError> {
  const parsed = parseJsonText(answer.stdout.trim())
  const record = parsed.ok ? asJsonObject(parsed.value) : undefined
  if (record?.version !== 1) {
    const lastStderrLine = answer.stderr.trim().split('\n').at(-1)
    return {
      ok: false,
      error: {
        reason: `OmO config agent-dir gave no version 1 answer (exit code ${answer.exitCode})${lastStderrLine ? `: ${lastStderrLine}` : ''}`,
      },
    }
  }
  if (record.ok === false) {
    const message = typeof record.message === 'string' ? record.message : String(record.code)
    return { ok: false, error: { reason: `OmO could not choose its agent folder: ${message}` } }
  }
  if (answer.exitCode !== 0) {
    return { ok: false, error: { reason: `OmO config agent-dir exited with code ${answer.exitCode}` } }
  }
  if (record.ok !== true || typeof record.dir !== 'string' || !record.dir.startsWith('/')) {
    return { ok: false, error: { reason: 'OmO config agent-dir gave no absolute folder' } }
  }
  return { ok: true, value: record.dir }
}
