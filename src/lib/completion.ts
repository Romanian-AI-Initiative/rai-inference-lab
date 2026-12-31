import { messages } from '../i18n/messages.ts'
import type { Language } from './uiPreferences.ts'
import { locales } from '../i18n/format.ts'
import {
  findCompletionEligibleModel,
  isCompletionEligibleModel,
  type GatewayLimits,
  type GatewayModel,
} from './gateway.ts'

export interface CompletionParams {
  temperature: number
  topP: number
  maxNewTokens: number
  /** Raw seed input; empty means omitted. Validated before sending. */
  seed: string
}

export const DEFAULT_COMPLETION_PARAMS: CompletionParams = {
  temperature: 0.7,
  topP: 0.9,
  maxNewTokens: 128,
  seed: '',
}

export const DEFAULT_COMPLETION_MODEL_REF = 'ollama:rai-150m-base:latest'
export const DEFAULT_COMPLETION_MODEL_LABEL = 'RAI 150M Base — Experimental'
export const COMPLETION_MAX_NEW_TOKENS_CEILING = 4096

export interface CompletionModelSelection {
  requestedModel: string
  selectedModel: GatewayModel | undefined
  defaultUnavailable: boolean
}

/**
 * Resolves the completion model strictly from server-discovered models.
 * When a server-authoritative default is present it is used even if missing,
 * so the UI shows an explicit unavailable state instead of silently switching.
 */
export function resolveCompletionSelection(
  models: GatewayModel[],
  selectedModel: string,
  defaultModel: string | null,
): CompletionModelSelection {
  if (selectedModel !== '') {
    return {
      requestedModel: selectedModel,
      selectedModel: findCompletionEligibleModel(models, selectedModel),
      defaultUnavailable: false,
    }
  }
  if (defaultModel !== null && defaultModel !== '') {
    const selected = findCompletionEligibleModel(models, defaultModel)
    return { requestedModel: defaultModel, selectedModel: selected, defaultUnavailable: selected === undefined }
  }
  const first = models.find(isCompletionEligibleModel)
  return { requestedModel: first?.id ?? '', selectedModel: first, defaultUnavailable: false }
}
export const COMPLETION_SEED_MAX = 2147483647

export interface CompletionParameterDefinition {
  key: 'temperature' | 'topP' | 'maxNewTokens'
  id: string
  label: string
  hint: string
  min: number
  max: number
  step: number
  format: (value: number) => string
}

export function completionParameters(language: Language): CompletionParameterDefinition[] {
  const { textCompletion } = messages[language]
  const decimal = new Intl.NumberFormat(locales[language], {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
  return [
    {
      key: 'temperature',
      id: 'completion-temperature',
      label: textCompletion.temperature,
      hint: textCompletion.temperatureHint,
      min: 0,
      max: 2,
      step: 0.05,
      format: (value) => decimal.format(value),
    },
    {
      key: 'topP',
      id: 'completion-top-p',
      label: textCompletion.topP,
      hint: textCompletion.topPHint,
      min: 0,
      max: 1,
      step: 0.05,
      format: (value) => decimal.format(value),
    },
    {
      key: 'maxNewTokens',
      id: 'completion-max-new-tokens',
      label: textCompletion.maxNewTokens,
      hint: textCompletion.maxNewTokensHint,
      min: 1,
      max: COMPLETION_MAX_NEW_TOKENS_CEILING,
      step: 1,
      format: (value) => value.toLocaleString(locales[language]),
    },
  ]
}

export function completionMaxNewTokensLimit(limits: GatewayLimits | null): number {
  if (limits === null || !Number.isFinite(limits.maxOutputTokens)) return COMPLETION_MAX_NEW_TOKENS_CEILING
  const max = Math.floor(limits.maxOutputTokens)
  if (max < 1) return COMPLETION_MAX_NEW_TOKENS_CEILING
  return Math.min(max, COMPLETION_MAX_NEW_TOKENS_CEILING)
}

/**
 * Parses an optional seed input. Returns undefined when blank, a valid
 * non-negative integer, or null when the input is malformed.
 */
export function parseCompletionSeed(raw: string): number | undefined | null {
  const value = raw.trim()
  if (value === '') return undefined
  if (!/^\d+$/.test(value)) return null
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed > COMPLETION_SEED_MAX) return null
  return parsed
}

/**
 * Builds the canonical /api/completion request body. The prompt is preserved
 * byte-for-byte (including trailing whitespace) and is never converted to
 * chat messages.
 */
export function buildCompletionRequest(
  model: string,
  prompt: string,
  params: CompletionParams,
): Record<string, unknown> {
  const seed = parseCompletionSeed(params.seed)
  const parameters: Record<string, unknown> = {
    max_new_tokens: params.maxNewTokens,
    temperature: params.temperature,
    top_p: params.topP,
  }
  if (typeof seed === 'number') parameters.seed = seed
  return { model, prompt, parameters }
}

export function completionParamsAreDefault(params: CompletionParams): boolean {
  return (
    params.temperature === DEFAULT_COMPLETION_PARAMS.temperature &&
    params.topP === DEFAULT_COMPLETION_PARAMS.topP &&
    params.maxNewTokens === DEFAULT_COMPLETION_PARAMS.maxNewTokens &&
    params.seed.trim() === ''
  )
}
