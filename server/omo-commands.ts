import type { ProviderCommand } from '@getpaseo/plugin/server/provider'
import type { JsonValue } from '@getpaseo/protocol/agent-types'
import type { ParseError, Result } from '../shared/result'
import { asJsonObject } from './json'

export function parseOmoCommands(data: JsonValue): Result<ProviderCommand[], ParseError> {
  const commands = asJsonObject(data)?.commands
  if (!Array.isArray(commands)) return { ok: false, error: { reason: 'get_commands answer has no commands' } }
  return {
    ok: true,
    value: commands.flatMap((value): ProviderCommand[] => {
      const command = asJsonObject(value)
      if (typeof command?.name !== 'string') return []
      return [{ name: command.name, description: typeof command.description === 'string' ? command.description : '' }]
    }),
  }
}
