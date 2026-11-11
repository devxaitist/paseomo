import type { ProviderModel } from '@getpaseo/plugin/server/provider'
import type { JsonValue } from '@getpaseo/protocol/agent-types'
import type { ParseError, Result } from '../shared/result'
import { asJsonObject } from './json'

export type OmoModelRef = { provider: string; id: string }
export type OmoModel = OmoModelRef & { name: string; contextWindow?: number; thinkingLevels: string[] }

export function parseOmoModels(data: JsonValue): Result<OmoModel[], ParseError> {
  const models = asJsonObject(data)?.models
  if (!Array.isArray(models)) return { ok: false, error: { reason: 'get_available_models answer has no models' } }
  return {
    ok: true,
    value: models.flatMap((value): OmoModel[] => {
      const model = asJsonObject(value)
      if (typeof model?.provider !== 'string' || typeof model.id !== 'string') return []
      const levels = Array.isArray(model.supportedThinkingLevels) ? model.supportedThinkingLevels : []
      return [
        {
          provider: model.provider,
          id: model.id,
          name: typeof model.name === 'string' ? model.name : model.id,
          ...(typeof model.contextWindow === 'number' ? { contextWindow: model.contextWindow } : {}),
          thinkingLevels: levels.filter((level): level is string => typeof level === 'string'),
        },
      ]
    }),
  }
}

export function toProviderModels(models: OmoModel[]): ProviderModel[] {
  return models.map((model) => ({
    id: `${model.provider}/${model.id}`,
    label: model.name,
    description: model.provider,
    ...(model.contextWindow === undefined ? {} : { contextWindowMaxTokens: model.contextWindow }),
    thinkingOptions: model.thinkingLevels.map((level) => ({ id: level, label: level })),
  }))
}

export function parseProviderModelId(modelId: string): Result<OmoModelRef, ParseError> {
  const slash = modelId.indexOf('/')
  if (slash <= 0 || slash === modelId.length - 1) {
    return { ok: false, error: { reason: `model id ${modelId} is not <provider>/<id>` } }
  }
  return { ok: true, value: { provider: modelId.slice(0, slash), id: modelId.slice(slash + 1) } }
}
