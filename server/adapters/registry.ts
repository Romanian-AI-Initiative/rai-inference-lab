import { validateProviderBaseUrl, type ProviderConfig } from '../config.ts'
import { OllamaAdapter } from './ollama.ts'
import { OpenAiCompatibleAdapter } from './openaiCompatible.ts'
import type { InferenceAdapter } from './types.ts'

/**
 * Builds adapters exclusively from the validated, explicit loopback allowlist.
 * No request data ever influences upstream addresses.
 */
export interface AdapterRegistryOptions {
 /** Exact LM Studio model IDs for which reasoning_effort: "none" is sent. */
  lmstudioReasoningOffModels?: readonly string[]
}

export function createAdapters(
  providers: ProviderConfig[],
  options: AdapterRegistryOptions = {},
): InferenceAdapter[] {
  const seen = new Set<string>()
  const reasoningOffModels = options.lmstudioReasoningOffModels ?? []
  return providers.map((provider) => {
    if (seen.has(provider.id)) {
      throw new Error(`Duplicate provider id: ${provider.id}`)
    }
    seen.add(provider.id)
    const baseUrl = validateProviderBaseUrl(provider.id, provider.baseUrl)
    return provider.id === 'ollama'
      ? new OllamaAdapter(baseUrl)
      : new OpenAiCompatibleAdapter(baseUrl, { reasoningOffModels })
  })
}
