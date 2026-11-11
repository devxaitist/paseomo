import { describe, expect, test } from 'bun:test'
import { asJsonObject, parseJsonText } from './json'

describe('asJsonObject', () => {
  test('accepts a plain object and refuses arrays and null', () => {
    expect(asJsonObject({ a: 1 })).toEqual({ a: 1 })
    expect(asJsonObject([1])).toBeUndefined()
    expect(asJsonObject(null)).toBeUndefined()
  })
})

describe('parseJsonText', () => {
  test('returns an error instead of throwing on a half-written line', () => {
    expect(parseJsonText('{"type":"mess').ok).toBe(false)
    expect(parseJsonText('{"type":"message"}')).toEqual({ ok: true, value: { type: 'message' } })
  })
})
