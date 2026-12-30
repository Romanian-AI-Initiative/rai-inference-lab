/**
 * Repository model catalogue. Entries describe model identity, intended task
 * and capabilities without claiming that a local inference backend is
 * attached. A catalogue entry is never treated as a discovered or resident
 * model by the gateway's inference routes.
 */
export interface CatalogueModelCapabilities {
  chat: boolean
  textCompletion: boolean
}

export interface ModelCatalogueEntry {
  id: string
  label: string
  publisher: string
  modelType: 'base'
  instructionTuned: false
  capabilities: CatalogueModelCapabilities
  availability: 'catalogue-only'
  connected: false
  provider: null
  revision: string
  contextWindow: 4096
  licence: 'apache-2.0'
  notes: string
}

export const MODEL_CATALOGUE: readonly ModelCatalogueEntry[] = [
  {
    id: 'rai-llm/rai-150m-base',
    label: 'Rai-150M-Base',
    publisher: 'rai-llm',
    modelType: 'base',
    instructionTuned: false,
    capabilities: { chat: false, textCompletion: true },
    availability: 'catalogue-only',
    connected: false,
    provider: null,
    revision: '9f8cf0dc50568a07ee6d65f01e64c20fe9cd6a6a',
    contextWindow: 4096,
    licence: 'apache-2.0',
    notes:
      'Pretrained base language model for raw text completion only (not a chat or instruction-tuned assistant). Catalogue entry only: no local inference backend is connected or verified, so inference stays disabled until an operator attaches and verifies one.',
  },
]
