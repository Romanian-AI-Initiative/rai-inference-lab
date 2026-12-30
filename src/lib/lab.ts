import { messages } from '../i18n/messages.ts'
import type { Language } from './uiPreferences.ts'
import { locales } from '../i18n/format.ts'

export interface LabParams {
  temperature: number
  topP: number
  maxTokens: number
}

export const DEFAULT_LAB_PARAMS: LabParams = {
  temperature: 0.7,
  topP: 0.9,
  maxTokens: 1024,
}

export interface LabParameterDefinition {
  key: keyof LabParams
  id: string
  label: string
  hint: string
  min: number
  max: number
  step: number
  format: (value: number) => string
}

export function labParameters(language: Language): LabParameterDefinition[] {
  const { lab } = messages[language]
  const decimal = new Intl.NumberFormat(locales[language], { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return [
    {
      key: 'temperature',
      id: 'param-temperature',
      label: lab.temperature,
      hint: lab.temperatureHint,
      min: 0,
      max: 2,
      step: 0.05,
      format: (value) => decimal.format(value),
    },
    {
      key: 'topP',
      id: 'param-top-p',
      label: 'Top-p',
      hint: lab.topPHint,
      min: 0,
      max: 1,
      step: 0.05,
      format: (value) => decimal.format(value),
    },
    {
      key: 'maxTokens',
      id: 'param-max-tokens',
      label: lab.maxTokens,
      hint: lab.maxTokensHint,
      min: 128,
      max: 4096,
      step: 128,
      format: (value) => value.toLocaleString(locales[language]),
    },
  ]
}
