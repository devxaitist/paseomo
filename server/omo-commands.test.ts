import { describe, expect, test } from 'bun:test'
import { parseOmoCommands } from './omo-commands'

describe('parseOmoCommands', () => {
  test('reads extension commands, prompt templates and skills, skips a row without a name and refuses an answer without commands', () => {
    expect(
      parseOmoCommands({
        commands: [
          { name: 'session-name', source: 'extension', syntax: 'slash' },
          { name: 'fix-tests', description: 'Fix failing tests', source: 'prompt', syntax: 'slash' },
          { name: 'skill:debugging', description: 'Debug a failure', source: 'skill', syntax: 'dollar' },
          { description: 'A row without a name', source: 'extension', syntax: 'slash' },
        ],
      }),
    ).toEqual({
      ok: true,
      value: [
        { name: 'session-name', description: '' },
        { name: 'fix-tests', description: 'Fix failing tests' },
        { name: 'skill:debugging', description: 'Debug a failure' },
      ],
    })
    expect(parseOmoCommands({}).ok).toBe(false)
  })
})
