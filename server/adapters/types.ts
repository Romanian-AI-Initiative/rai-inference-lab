import type { ProviderTelemetry } from '../telemetry.ts'
import type { ChatMessage, GenerationParams } from '../validation.ts'

export type AdapterProviderId = 'ollama' | 'lmstudio' | 'cpu'

export interface AdapterModelCapabilities {
  chat: boolean
  textCompletion: boolean
  streaming: boolean
 /** null means unknown — capabilities must not be invented. */
  vision: boolean | null
  tools: boolean | null
  contextWindow: number | null
}

/**
 * Verified provider metadata. Every field is null when the provider did not
 * report it — values are never guessed.
 */
export interface AdapterModelReasoning {
  allowedOptions: string[]
  default: string | null
}

export interface AdapterModelMetadata {
 /** true = provider confirms loaded/resident; false = provider confirms not loaded; null = unknown. */
  resident: boolean | null
  loadedContextLength: number | null
  maxContextLength: number | null
  quantisation: string | null
  engine: string | null
  reasoning: AdapterModelReasoning | null
  providerVersion: string | null
}

export interface AdapterModelInfo {
 /** Provider-native model identifier. The gateway namespaces it for the frontend. */
  id: string
 /** Optional provider-approved human-readable label; defaults to the model id. */
  label?: string
  capabilities: AdapterModelCapabilities
 /**
 * ready — residency positively confirmed by the provider;
 * listed — discovered but not confirmed loaded;
 * unknown — the provider could not answer the residency question.
 */
  availability: 'listed' | 'ready' | 'unknown'
 /** Optional provider-reported model revision; null/absent when unknown. */
  revision?: string | null
 /** Optional verified metadata; missing fields normalise to null (never guessed). */
  metadata?: AdapterModelMetadata
}

export interface AdapterChatRequest {
  model: string
  messages: ChatMessage[]
  params: GenerationParams
}

/** Raw base-model text completion request: the prompt is never converted into chat messages. */
export interface AdapterCompletionRequest {
  model: string
  prompt: string
  params: GenerationParams
}

export type AdapterFinishReason = 'stop' | 'length' | 'content_filter' | 'tool_calls' | 'other'

export type AdapterStreamEvent =
 /** Non-sensitive activity signal: true while reasoning is active, false when it ends. Never carries reasoning text. */
  | { type: 'reasoning'; active: boolean }
  | { type: 'delta'; text: string }
  | { type: 'done'; finishReason: AdapterFinishReason; providerTelemetry: ProviderTelemetry }

export interface AdapterContext {
  signal: AbortSignal
  runId: string
}

export interface InferenceAdapter {
  readonly id: AdapterProviderId
  readonly label: string
 /** Read-only reachability probe. Must never load, unload or pull a model. */
  health(signal?: AbortSignal): Promise<void>
 /** Read-only model discovery. Must never trigger model loading. */
  listModels(signal?: AbortSignal): Promise<AdapterModelInfo[]>
 /** Streams normalised events. Must not send load/unload/pull requests. */
  streamChat(request: AdapterChatRequest, context: AdapterContext): AsyncIterable<AdapterStreamEvent>
 /**
  * Optional raw text-completion streaming capability for base models. A future
  * CPU/Transformers adapter can implement this contract without adding chat
  * templating or coupling the gateway to any specific provider. Adapters that
  * omit this method are reported as text-completion incompatible.
  */
  streamCompletion?(request: AdapterCompletionRequest, context: AdapterContext): AsyncIterable<AdapterStreamEvent>
}
