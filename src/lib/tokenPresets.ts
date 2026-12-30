import { messages } from '../i18n/messages.ts'
import type { Language } from './uiPreferences.ts'
import { tokens } from '../i18n/format.ts'
import type { GatewayLimits, GatewayModel } from './gateway.ts'

/** Safe, explicit output-token presets (never applied automatically). */
export const TOKEN_PRESETS = [128, 256, 512, 1024] as const

export type TokenPresetValue = (typeof TOKEN_PRESETS)[number]

export interface TokenPresetOption {
  value: TokenPresetValue
  enabled: boolean
 /** Human-readable explanation when a preset is unavailable. */
  reason: string | null
}

export interface TokenPresetAvailability {
 /** Effective server ceiling used for availability (client default 4,096 when limits are unknown). */
  ceiling: number
 /** Verified model context limit when known (loaded context, else max context / capability window). */
  contextLimit: number | null
  options: TokenPresetOption[]
}

const CLIENT_PRESET_CEILING = 4096
const MIN_TOKENS = 128

/** Verified context limit for a model, preferring the loaded context when reported. */
export function modelContextLimit(model: GatewayModel | null | undefined): number | null {
  if (model === null || model === undefined) return null
  const candidates = [
    model.loadedContextLength,
    model.maxContextLength,
    model.capabilities.contextWindow,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return Math.floor(candidate)
    }
  }
  return null
}

/**
 * A preset is enabled only when it is within the configured gateway ceiling and
 * (when the provider reported one) within the model's context limit. This never
 * changes the active server ceiling or silently raises a limit.
 */
export function resolveTokenPresets(
  limits: GatewayLimits | null,
  model?: GatewayModel | null,
  language: Language = 'en',
): TokenPresetAvailability {
  const ceiling =
    limits !== null &&
    Number.isInteger(limits.maxOutputTokens) &&
    limits.maxOutputTokens >= MIN_TOKENS
      ? Math.min(limits.maxOutputTokens, CLIENT_PRESET_CEILING)
      : CLIENT_PRESET_CEILING
  const contextLimit = modelContextLimit(model)
  const options: TokenPresetOption[] = TOKEN_PRESETS.map((value) => {
    let reason: string | null = null
    if (value > ceiling) {
      reason = messages[language].lab.aboveServer(tokens(ceiling, language))
    } else if (contextLimit !== null && value > contextLimit) {
      reason = messages[language].lab.aboveContext(tokens(contextLimit, language))
    }
    return { value, enabled: reason === null, reason }
  })
  return { ceiling, contextLimit, options }
}
