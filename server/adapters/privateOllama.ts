import { GatewayError } from '../errors.ts'
import {
  MAX_OUTPUT,
  PRIVATE_MODEL_POLICIES,
  SOCKET,
  parsePrivateModelDiscovery,
  validPrefix,
  type PrivateModelPolicy,
} from '../privateOllamaPolicy.ts'
import { emptyModelMetadata, isRecord } from './shared.ts'
import { mapOllamaDoneReason, mapOllamaTelemetry } from './ollama.ts'
import { exchange } from './socket.ts'
import type { AdapterCompletionRequest, AdapterContext, AdapterModelInfo, AdapterStreamEvent, InferenceAdapter } from './types.ts'

function policyModelInfo(policy: PrivateModelPolicy, digest: string): AdapterModelInfo {
  return {
    id: policy.model,
    label: policy.label,
    availability: 'listed',
    revision: digest,
    metadata: {
      ...emptyModelMetadata(),
      engine: 'Ollama',
      quantisation: policy.quantisation,
      maxContextLength: policy.contextWindow,
    },
    capabilities: {
      chat: policy.capabilities.chat,
      textCompletion: policy.capabilities.textCompletion,
      streaming: true,
      vision: false,
      tools: false,
      contextWindow: policy.contextWindow,
    },
  }
}

export class PrivateOllamaAdapter implements InferenceAdapter {
  readonly id = 'ollama'
  readonly label = 'Ollama'
  private readonly path: string

  constructor(path = SOCKET) {
    this.path = path
  }

  async discover(signal?: AbortSignal): Promise<{ enabled: boolean; models: AdapterModelInfo[] }> {
    for await (const frame of exchange(this.path, { discover: true }, signal)) {
      if (typeof frame.enabled !== 'boolean') break
      if (Array.isArray(frame.models)) {
        const models: AdapterModelInfo[] = []
        const seen = new Set<string>()
        for (const raw of frame.models) {
          const entry = parsePrivateModelDiscovery(raw)
          if (entry === null) break
          if (!entry.available) continue
          if (entry.digest === null || entry.quantisation === null || seen.has(entry.model)) break
          seen.add(entry.model)
          models.push({
            id: entry.model,
            label: entry.label,
            availability: 'listed',
            revision: entry.digest,
            metadata: {
              ...emptyModelMetadata(),
              engine: 'Ollama',
              quantisation: entry.quantisation,
              maxContextLength: entry.contextWindow,
            },
            capabilities: {
              chat: entry.capabilities.chat,
              textCompletion: entry.capabilities.textCompletion,
              streaming: true,
              vision: false,
              tools: false,
              contextWindow: entry.contextWindow,
            },
          })
        }
        return { enabled: frame.enabled, models }
      }
      // Backwards compatibility with the previous single-model relay response.
      const row = frame.installed
      if (row === null) return { enabled: frame.enabled, models: [] }
      if (!isRecord(row) || typeof row.model !== 'string' || typeof row.digest !== 'string' ||
          typeof row.family !== 'string' || typeof row.quantisation !== 'string') break
      const policy = PRIVATE_MODEL_POLICIES.find(candidate => candidate.model === row.model &&
        candidate.digest === row.digest && candidate.family === row.family &&
        candidate.quantisation === row.quantisation)
      if (policy === undefined) break
      return { enabled: frame.enabled, models: [policyModelInfo(policy, policy.digest)] }
    }
    throw new GatewayError('backend_unreachable', 'Private provider unavailable.')
  }

  async health(signal?: AbortSignal) {
    await this.discover(signal)
  }

  async listModels(signal?: AbortSignal) {
    return (await this.discover(signal)).models
  }

  streamChat(): never {
    throw new GatewayError('capability_mismatch', 'Completion only.')
  }

  async *streamCompletion(request: AdapterCompletionRequest, context: AdapterContext): AsyncIterable<AdapterStreamEvent> {
    if (typeof request.model !== 'string' || request.model.trim() === '' || request.model.length > 200 ||
        !validPrefix(request.prompt) || request.params.maxTokens > MAX_OUTPUT || request.params.maxTokens < 1) {
      throw new GatewayError('invalid_request', 'Invalid private completion request.')
    }
    for await (const frame of exchange(this.path, request, context.signal)) {
      if (frame.error === 'busy') throw new GatewayError('overloaded', 'Provider busy.')
      if (frame.error === 'missing') throw new GatewayError('model_not_found', 'Model unavailable.')
      if (frame.error === 'denied') throw new GatewayError('inference_disabled', 'Generation disabled.')
      if ('error' in frame) throw new GatewayError('backend_unreachable', 'Provider unavailable.')
      if (typeof frame.response !== 'string' || typeof frame.done !== 'boolean') break
      if (frame.response) yield { type: 'delta', text: frame.response }
      if (frame.done) {
        const finishReason = mapOllamaDoneReason(frame.done_reason)
        if (finishReason === 'other' || typeof frame.eval_count !== 'number' || !Number.isInteger(frame.eval_count) ||
          frame.eval_count < 0 || frame.eval_count > request.params.maxTokens) break
        yield { type: 'done', finishReason, providerTelemetry: mapOllamaTelemetry(frame) }
        return
      }
    }
    throw new GatewayError('malformed_stream', 'Invalid private stream.')
  }
}
