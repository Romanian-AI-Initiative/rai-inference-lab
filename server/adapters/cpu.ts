import { exchange } from './socket.ts'
import { GatewayError } from '../errors.ts'
import { emptyModelMetadata } from './shared.ts'
import type { AdapterCompletionRequest, AdapterContext, AdapterModelInfo, AdapterStreamEvent, InferenceAdapter } from './types.ts'

export const CPU_MODEL = 'rai-llm/rai-150m-base'
export const CPU_REVISION = '9f8cf0dc50568a07ee6d65f01e64c20fe9cd6a6a'

export class CpuAdapter implements InferenceAdapter {
  readonly id = 'cpu'
  readonly label = 'Transformers CPU'

  private readonly path: string

  constructor(path = '/ipc/rai.sock') {
    this.path = path
  }

  async health(signal?: AbortSignal): Promise<void> {
    for await (const frame of exchange(this.path, { health: true }, signal)) {
      if (frame.ready === true && frame.model === CPU_MODEL && frame.revision === CPU_REVISION) return
      throw new GatewayError('model_not_ready', 'Pinned CPU model is not ready.')
    }
  }

  async listModels(signal?: AbortSignal): Promise<AdapterModelInfo[]> {
    await this.health(signal)
    return [{
      id: CPU_MODEL, revision: CPU_REVISION, availability: 'ready',
      capabilities: { chat: false, textCompletion: true, streaming: true, tools: false, vision: false, contextWindow: 4096 },
      metadata: { ...emptyModelMetadata(), resident: true, maxContextLength: 4096, engine: this.label },
    }]
  }

  streamChat(): never {
    throw new GatewayError('capability_mismatch', 'Completion only.')
  }

  async *streamCompletion(request: AdapterCompletionRequest, context: AdapterContext): AsyncIterable<AdapterStreamEvent> {
    if (request.model !== CPU_MODEL) throw new GatewayError('model_not_found', 'Unknown CPU model.')
    for await (const frame of exchange(this.path, request, context.signal)) {
      if (frame.error === 'busy') throw new GatewayError('overloaded', 'CPU service busy.')
      if (frame.error === 'invalid') throw new GatewayError('invalid_request', 'Check prefix (1–512 tokens) and sampling parameters.')
      if (frame.error === 'timeout') throw new GatewayError('timeout', 'CPU generation timed out.')
      const keys = Object.keys(frame).length
      if (keys === 1 && typeof frame.delta === 'string' && frame.delta.length > 0) {
        yield { type: 'delta', text: frame.delta }
      } else if (keys === 2 && (frame.finish === 'stop' || frame.finish === 'length') &&
        typeof frame.tokens === 'number' && Number.isInteger(frame.tokens) && frame.tokens >= 1 &&
        frame.tokens <= request.params.maxTokens && (frame.finish !== 'length' || frame.tokens === request.params.maxTokens)) {
        yield { type: 'done', finishReason: frame.finish,
          providerTelemetry: { outputTokens: frame.tokens, tokensPerSecond: null, gpuMemoryMb: null } }
        return
      } else throw new GatewayError('malformed_stream', 'Invalid CPU response.')
    }
  }
}
