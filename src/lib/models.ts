import { probeError } from '../i18n/errors.ts'
import { messages } from '../i18n/messages.ts'
import type { Language } from './uiPreferences.ts'
import { tokens } from '../i18n/format.ts'
import type { GatewayModel, GatewayModelProviderStatus } from './gateway.ts'

export type ModelLoadState = 'loaded' | 'not-loaded' | 'unknown'

export interface ModelStateDescription {
  state: ModelLoadState
  label: string
  detail: string
}

export function providerLabel(providerId: string): string {
  switch (providerId) {
    case 'cpu':
      return 'Transformers CPU'
    case 'ollama':
      return 'Ollama'
    case 'lmstudio':
      return 'LM Studio'
    default:
      return providerId
  }
}

/**
 * Describes observed model state strictly from provider-reported metadata.
 * Never assumes residency: only resident === true (or availability 'ready')
 * is labelled loaded; unknown metadata stays explicitly unknown.
 */
export function describeModelState(model: GatewayModel, language: Language = 'en'): ModelStateDescription {
  if (model.resident === true || model.availability === 'ready') {
    return {
      state: 'loaded',
      label: messages[language].models.loadedState,
      detail: messages[language].models.loadedHint,
    }
  }
  if (model.resident === false) {
    return {
      state: 'not-loaded',
      label: messages[language].models.notLoaded,
      detail: messages[language].models.unloadedHint,
    }
  }
  return {
    state: 'unknown',
    label: messages[language].models.unknown,
    detail: messages[language].models.unknownHint,
  }
}

export function availabilityLabel(availability: string, language: Language = 'en'): string {
  switch (availability) {
    case 'ready':
      return messages[language].models.resident
    case 'listed':
      return messages[language].models.listed
    case 'unknown':
      return messages[language].models.unknownStatus
    default:
      return messages[language].common.unknown
  }
}

export function yesNoUnknown(value: boolean | null | undefined, language: Language = 'en'): string {
  if (value === true) return messages[language].common.yes
  if (value === false) return messages[language].common.no
  return messages[language].common.unknown
}

export function metadataNumber(value: number | null | undefined, language: Language = 'en'): string {
  return typeof value === 'number' && Number.isFinite(value)
    ? tokens(value, language)
    : messages[language].models.notReported
}

export function metadataText(value: string | null | undefined, language: Language = 'en'): string {
  return typeof value === 'string' && value !== '' ? value : messages[language].models.notReported
}

export interface ProviderGroup {
  provider: string
  label: string
  status: GatewayModelProviderStatus | null
  models: GatewayModel[]
}

export function providerStatusLabel(provider: GatewayModelProviderStatus | null, language: Language = 'en'): string {
  const { models } = messages[language]
  if (provider === null) return models.noProvider
  if (provider.status === 'ok') return models.discoveryOk
  return provider.error ? `${models.noDiscovery} (${probeError(provider.error, language)})` : models.noDiscovery
}

/** Groups models by provider in stable alphabetical order; never invents providers. */
export function groupModelsByProvider(
  models: readonly GatewayModel[],
  providers: readonly GatewayModelProviderStatus[] = [],
): ProviderGroup[] {
  const groups = new Map<string, GatewayModel[]>()
  for (const model of models) {
    const list = groups.get(model.provider) ?? []
    list.push(model)
    groups.set(model.provider, list)
  }
  const providerIds = new Set<string>([
    ...groups.keys(),
    ...providers.map((provider) => provider.id),
  ])
  return [...providerIds]
    .sort((a, b) => providerLabel(a).localeCompare(providerLabel(b)))
    .map((provider) => ({
      provider,
      label: providerLabel(provider),
      status: providers.find((entry) => entry.id === provider) ?? null,
      models: (groups.get(provider) ?? []).slice().sort((a, b) => a.label.localeCompare(b.label)),
    }))
}

export interface ModelFilter {
  provider: string
  state: 'all' | ModelLoadState
  eligibleOnly: boolean
  query: string
}

export function filterModels(
  models: readonly GatewayModel[],
  filter: ModelFilter,
  isEligible: (model: GatewayModel) => boolean,
): GatewayModel[] {
  const query = filter.query.trim().toLowerCase()
  return models.filter((model) => {
    if (filter.provider !== 'all' && model.provider !== filter.provider) return false
    if (filter.state !== 'all' && describeModelState(model).state !== filter.state) return false
    if (filter.eligibleOnly && !isEligible(model)) return false
    if (query !== '') {
      const haystack = [
        model.id,
        model.label,
        model.provider,
        providerLabel(model.provider),
        model.quantisation ?? '',
        model.engine ?? '',
      ]
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(query)) return false
    }
    return true
  })
}
