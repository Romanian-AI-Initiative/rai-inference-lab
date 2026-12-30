import { GatewayError } from '../errors.ts'
import { MAX_OUTPUT, MODEL, SOCKET, validDigest, validPrefix } from '../privateOllamaPolicy.ts'
import { emptyModelMetadata, isRecord } from './shared.ts'
import { mapOllamaDoneReason, mapOllamaTelemetry } from './ollama.ts'
import { exchange } from './socket.ts'
import type { AdapterCompletionRequest, AdapterContext, AdapterModelInfo, AdapterStreamEvent, InferenceAdapter } from './types.ts'

export class PrivateOllamaAdapter implements InferenceAdapter {
  readonly id = 'ollama'
  readonly label = 'Ollama'
  private readonly path: string

  constructor(path = SOCKET) {
    this.path = path
  }

  async discover(signal?: AbortSignal): Promise<{ enabled: boolean; models: AdapterModelInfo[] }> {
    for await (const frame of exchange(this.path, { discover: true }, signal)) {
      const row = frame.installed
      if (typeof frame.enabled !== 'boolean') break
      if (row === null) return { enabled: frame.enabled, models: [] }
      if (!isRecord(row) || row.model !== MODEL || !validDigest(row.digest) ||
          row.family !== 'llama' || row.quantisation !== 'Q5_K_M') break
      return { enabled: frame.enabled, models: [{
        id: MODEL, availability: 'listed', revision: row.digest,
        metadata: { ...emptyModelMetadata(), engine: 'Ollama', quantisation: row.quantisation },
        capabilities: { chat: false, textCompletion: true, streaming: true, vision: false, tools: false, contextWindow: null },
      }] }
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
    if (request.model !== MODEL || !validPrefix(request.prompt) || request.params.maxTokens > MAX_OUTPUT) {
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
