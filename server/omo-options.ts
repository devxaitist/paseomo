import type { ProviderOptionControl } from '@getpaseo/plugin/server/provider'
import type { ParseError, Result } from '../shared/result'

export type OmoOptions = { ultrawork: boolean }

export const defaultOmoOptions: OmoOptions = { ultrawork: false }

export function toOmoOptionControls(options: OmoOptions): readonly ProviderOptionControl[] {
  return [
    {
      type: 'toggle',
      key: 'ultrawork',
      label: 'Ultrawork',
      description: 'Start every message with ulw so OmO works on it in ultrawork mode',
      icon: options.ultrawork ? 'Zap' : 'ZapOff',
      defaultValue: false,
    },
  ]
}

export function parseOmoOptions(options: Readonly<Record<string, unknown>>): Result<Partial<OmoOptions>, ParseError> {
  const parsed: Partial<OmoOptions> = {}
  for (const [key, value] of Object.entries(options)) {
    if (key !== 'ultrawork') return { ok: false, error: { reason: `OmO has no option ${key}` } }
    if (value !== null && typeof value !== 'boolean') {
      return { ok: false, error: { reason: `ultrawork must be on or off, not ${JSON.stringify(value)}` } }
    }
    parsed.ultrawork = value ?? defaultOmoOptions.ultrawork
  }
  return { ok: true, value: parsed }
}
