import { describe, expect, test } from 'bun:test'
import { parseOmoSessionRef } from './omo-session-ref'

describe('parseOmoSessionRef', () => {
  test('reads the session file path saved by version 1', () => {
    expect(parseOmoSessionRef({ version: 1, data: { sessionPath: '/agent/sessions/a.jsonl' } })).toEqual({
      ok: true,
      value: { sessionPath: '/agent/sessions/a.jsonl' },
    })
  })

  test('refuses a persistence version it does not know', () => {
    expect(parseOmoSessionRef({ version: 2, data: { sessionPath: '/agent/sessions/a.jsonl' } }).ok).toBe(false)
  })

  test('refuses a relative session path', () => {
    expect(parseOmoSessionRef({ version: 1, data: { sessionPath: 'sessions/a.jsonl' } }).ok).toBe(false)
  })
})
