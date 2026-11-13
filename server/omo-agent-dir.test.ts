import { describe, expect, test } from 'bun:test'
import { parseOmoAgentDir } from './omo-agent-dir'

describe('parseOmoAgentDir', () => {
  test('reads the folder OmO picked', () => {
    expect(parseOmoAgentDir({ stdout: `${JSON.stringify(picked)}\n`, stderr: '', exitCode: 0 })).toEqual({
      ok: true,
      value: '/home/me/.omo/agent',
    })
  })

  test("passes on OmO's own reason when it could not pick a folder", () => {
    const refused = { version: 1, ok: false, code: 'selection_failed', message: 'OMO_CODING_AGENT_DIR is empty' }
    expect(parseOmoAgentDir({ stdout: JSON.stringify(refused), stderr: '', exitCode: 1 })).toEqual({
      ok: false,
      error: { reason: 'OmO could not choose its agent folder: OMO_CODING_AGENT_DIR is empty' },
    })
  })

  test('refuses an answer from an older OmO, a failed exit and a relative folder, showing what OmO printed on stderr', () => {
    expect(
      parseOmoAgentDir({
        stdout: '',
        stderr: 'Loading profile\nError: Unknown options: --profile, --json\n',
        exitCode: 1,
      }),
    ).toEqual({
      ok: false,
      error: {
        reason:
          'OmO config agent-dir gave no version 1 answer (exit code 1): Error: Unknown options: --profile, --json',
      },
    })
    expect(parseOmoAgentDir({ stdout: JSON.stringify(picked), stderr: '', exitCode: 1 }).ok).toBe(false)
    expect(parseOmoAgentDir({ stdout: JSON.stringify({ ...picked, dir: 'agent' }), stderr: '', exitCode: 0 }).ok).toBe(
      false,
    )
  })
})

const picked = {
  version: 1,
  ok: true,
  dir: '/home/me/.omo/agent',
  source: 'default',
  rule: 'home-default',
  brandedPrefix: 'OMO',
}
