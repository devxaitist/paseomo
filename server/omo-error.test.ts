import { describe, expect, test } from 'bun:test'
import { extractOmoErrorMessage } from './omo-error'

describe('extractOmoErrorMessage', () => {
  test('takes the innermost message out of a provider error wrapped in JSON and leaves plain text as it is', () => {
    const inner = `${JSON.stringify({ error: { code: 403, message: 'Request rejected for this model.', status: 'DENIED' } }, null, 2)}\n`
    const wrapped = JSON.stringify({ error: { message: inner, code: 403, status: 'Forbidden' } })
    expect([extractOmoErrorMessage(wrapped), extractOmoErrorMessage('429 rate limited')]).toEqual([
      '403 Request rejected for this model.',
      '429 rate limited',
    ])
  })
})
