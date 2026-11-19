import { describe, expect, test } from 'bun:test'
import { parseOmoOptions } from './omo-options'

describe('parseOmoOptions', () => {
  test('reads Ultrawork on and off, null as the default, leaves out a missing key, and refuses an unknown key or another value', () => {
    expect([parseOmoOptions({ ultrawork: true }), parseOmoOptions({ ultrawork: null }), parseOmoOptions({})]).toEqual([
      { ok: true, value: { ultrawork: true } },
      { ok: true, value: { ultrawork: false } },
      { ok: true, value: {} },
    ])
    expect([parseOmoOptions({ ultrawork: 'yes' }), parseOmoOptions({ ultraWork: true })]).toMatchObject([
      { ok: false },
      { ok: false },
    ])
  })
})
