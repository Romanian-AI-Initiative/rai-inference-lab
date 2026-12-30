import { GatewayError, isAbortError } from '../errors.ts'
import type { ProviderTelemetry } from '../telemetry.ts'
import {
  availabilityForResident,
  defaultCapabilities,
  emptyModelMetadata,
  fetchChecked,
  hasToolRequest,
  parseStreamFrame,
  fetchOptionalJson,
  fetchOptionalJsonResult,
  isRecord,
  readStrictProviderJson,
} from './shared.ts'
import { isPositiveContextInteger } from './strictJson.ts'
import type {
  AdapterChatRequest,
  AdapterCompletionRequest,
  AdapterContext,
  AdapterFinishReason,
  AdapterModelInfo,
  AdapterStreamEvent,
  InferenceAdapter,
} from './types.ts'

/**
 * Truthful allowlisted mapping of Ollama done_reason values: length and stop
 * are preserved; any other non-empty reason becomes 'other'; a missing reason
 * is not evidence of a clean stop.
 */
export function mapOllamaDoneReason(raw: unknown): AdapterFinishReason {
  if (raw === 'length') return 'length'
  if (raw === 'stop') return 'stop'
  return 'other'
}

const OLLAMA_DIGEST_PATTERN = /^[0-9a-f]{64}$/

function positiveInteger(value: unknown): number | null {
  return isPositiveContextInteger(value) ? value : null
}

function readDigestField(item: Record<string, unknown>): { valid: boolean; value: string | null } {
  if (!('digest' in item) || item.digest === undefined) return { valid: true, value: null }
  if (typeof item.digest === 'string' && OLLAMA_DIGEST_PATTERN.test(item.digest)) {
    return { valid: true, value: item.digest }
  }
  return { valid: false, value: null }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

interface OllamaPsEntry {
  names: string[]
  contextLength: number | null
  digest: string | null
}

/**
 * Validates the Ollama /api/ps envelope strictly. Canonical identity is the
 * exact model name: a row's `name` and optional `model` alias must agree when
 * both are present. Conflicting aliases, duplicate identity rows (regardless of
 * order or context), malformed members or invalid contexts make the whole
 * residency snapshot unknown (null), never loaded.
 */
interface OllamaTagEntry {
  name: string
  digest: string | null
  details: Record<string, unknown> | null
  capabilities: unknown
}

/**
 * Validates the Ollama /api/tags discovery envelope strictly. Canonical
 * identity is the exact model name: a row's optional `model` alias must agree
 * with `name` when both are present. Duplicate identities, conflicting
 * aliases, malformed members or invalid context fields reject discovery as
 * malformed (fail-closed) rather than being skipped.
 */
function parseOllamaTags(payload: unknown): OllamaTagEntry[] | null {
  const list = isRecord(payload) ? payload.models : undefined
  if (!Array.isArray(list)) return null
  const entries: OllamaTagEntry[] = []
  const seenIdentities = new Set<string>()
  for (const item of list) {
    if (!isRecord(item)) return null
    let name: string | null = null
    let alias: string | null = null
    if ('name' in item) {
      name = nonEmptyString(item.name)
      if (name === null) return null
    }
    if ('model' in item) {
      alias = nonEmptyString(item.model)
      if (alias === null) return null
    }
    if (name === null && alias === null) return null
    if (name !== null && alias !== null && name !== alias) return null
    const canonical = name ?? alias
    if (canonical === null) return null
    if (seenIdentities.has(canonical)) return null
    seenIdentities.add(canonical)
    let details: Record<string, unknown> | null = null
    if (item.details !== undefined) {
      if (!isRecord(item.details)) return null
      details = item.details
      if (details.context_length !== undefined && positiveInteger(details.context_length) === null) {
        return null
      }
    }
    if (item.capabilities !== undefined && !Array.isArray(item.capabilities)) return null
    const digestField = readDigestField(item)
    if (!digestField.valid) return null
    entries.push({
      name: canonical,
      digest: digestField.value,
      details,
      capabilities: item.capabilities,
    })
  }
  return entries
}

function parseOllamaPs(payload: unknown): OllamaPsEntry[] | null {
  const list = isRecord(payload) ? payload.models : undefined
  if (!Array.isArray(list)) return null
  const entries: OllamaPsEntry[] = []
  const seenIdentities = new Set<string>()
  for (const item of list) {
    if (!isRecord(item)) return null
    const identities: string[] = []
    for (const key of ['name', 'model']) {
      const raw = item[key]
      if (raw === undefined) continue
      const value = nonEmptyString(raw)
      if (value === null) return null
      if (!identities.includes(value)) identities.push(value)
    }
    if (identities.length === 0) return null
    if (identities.length > 1) return null // conflicting name/model aliases
    const identity = identities[0]
    if (seenIdentities.has(identity)) return null // duplicate identity row
    seenIdentities.add(identity)
    let contextLength: number | null = null
    if (item.context_length !== undefined) {
      contextLength = positiveInteger(item.context_length)
      if (contextLength === null) return null
    }
    const digestField = readDigestField(item)
    if (!digestField.valid) return null
    entries.push({ names: [identity], contextLength, digest: digestField.value })
  }
  return entries
}

export function mapOllamaTelemetry(chunk: Record<string, unknown>): ProviderTelemetry {
  const evalCount =
    typeof chunk.eval_count === 'number' && Number.isFinite(chunk.eval_count)
      ? chunk.eval_count
      : null
  const evalDurationNs =
    typeof chunk.eval_duration === 'number' && Number.isFinite(chunk.eval_duration)
      ? chunk.eval_duration
      : null
  const tokensPerSecond =
    evalCount !== null && evalDurationNs !== null && evalDurationNs > 0
      ? evalCount / (evalDurationNs / 1_000_000_000)
      : null
  return { outputTokens: evalCount, tokensPerSecond, gpuMemoryMb: null }
}

/**
 * One parsed NDJSON frame from Ollama's native /api/chat stream.
 * Reasoning text is reduced to a boolean immediately and never retained.
 */
export interface OllamaFrame {
  toolRequest?: true
  hasThinking: boolean
  content: string
  done: { finishReason: AdapterFinishReason; providerTelemetry: ProviderTelemetry } | null
}

/** Maps one NDJSON frame from Ollama's native /api/chat stream. */
export function parseOllamaLine(line: string): OllamaFrame {
  const parsed = parseStreamFrame(line)
  if (typeof parsed.error === 'string' && parsed.error !== '') {
    throw new GatewayError('upstream_http_error', 'Provider reported an error during generation.')
  }

  const message = parsed.message
  const hasThinking =
    isRecord(message) && typeof message.thinking === 'string' && message.thinking.length > 0
  const content =
    isRecord(message) && typeof message.content === 'string' ? message.content : ''

  let done: OllamaFrame['done'] = null
  if (parsed.done === true) {
    done = {
      finishReason: mapOllamaDoneReason(parsed.done_reason),
      providerTelemetry: mapOllamaTelemetry(parsed),
    }
  }
  return { hasThinking, content, done,
    ...(isRecord(message) && hasToolRequest(message) ? { toolRequest: true } : {}),
  }
}

/**
 * One parsed NDJSON frame from Ollama's native /api/generate stream.
 * Only the raw continuation field is retained; no chat role or template is
 * applied by the gateway.
 */
export interface OllamaGenerateFrame {
  content: string
  done: { finishReason: AdapterFinishReason; providerTelemetry: ProviderTelemetry } | null
}

export function parseOllamaGenerateLine(line: string): OllamaGenerateFrame {
  const parsed = parseStreamFrame(line)
  if (typeof parsed.error === 'string' && parsed.error !== '') {
    throw new GatewayError('upstream_http_error', 'Provider reported an error during generation.')
  }
  const content = typeof parsed.response === 'string' ? parsed.response : ''
  let done: OllamaGenerateFrame['done'] = null
  if (parsed.done === true) {
    done = {
      finishReason: mapOllamaDoneReason(parsed.done_reason),
      providerTelemetry: mapOllamaTelemetry(parsed),
    }
  }
  return { content, done }
}

interface ReasoningState {
  toolRequested?: boolean
  reasoningActive: boolean
  contentStarted: boolean
}

/**
 * Converts a parsed frame into normalised events:
 * - reasoning activity (boolean only, never the text) is signalled while thinking precedes content;
 * - only message.content produces visible delta events;
 * - reasoning is explicitly ended before the first delta or before done.
 */
function eventsForOllamaFrame(frame: OllamaFrame, state: ReasoningState): AdapterStreamEvent[] {
  const events: AdapterStreamEvent[] = []

  if (frame.toolRequest) state.toolRequested = true
  if (!state.contentStarted && frame.hasThinking) {
    state.reasoningActive = true
    events.push({ type: 'reasoning', active: true })
  }

  if (frame.content !== '') {
    if (!state.contentStarted) {
      if (state.reasoningActive) {
        events.push({ type: 'reasoning', active: false })
        state.reasoningActive = false
      }
      state.contentStarted = true
    }
    events.push({ type: 'delta', text: frame.content })
  }

  if (frame.done !== null) {
    if (state.reasoningActive) {
      events.push({ type: 'reasoning', active: false })
      state.reasoningActive = false
    }
    events.push({
      type: 'done',
      finishReason: state.toolRequested ? 'tool_calls' : frame.done.finishReason,
      providerTelemetry: frame.done.providerTelemetry,
    })
  }

  return events
}

export class OllamaAdapter implements InferenceAdapter {
  readonly id = 'ollama' as const
  readonly label = 'Ollama'
  private readonly baseUrl: string

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl
  }

  async health(signal?: AbortSignal): Promise<void> {
    const response = await fetchChecked(`${this.baseUrl}/api/version`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: signal ?? null,
    })
    await response.body?.cancel()
  }

  async listModels(signal?: AbortSignal): Promise<AdapterModelInfo[]> {
    const response = await fetchChecked(`${this.baseUrl}/api/tags`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: signal ?? null,
    })
    const payload = await readStrictProviderJson(response)
    const list = parseOllamaTags(payload)
    if (list === null) {
      throw new GatewayError('malformed_response', 'Provider model list is not in the expected format.')
    }

 // Optional read-only enrichment: /api/ps (resident state) and /api/version.
 // Both are GET only, never load models, and degrade to null when unavailable.
    const psResult = await fetchOptionalJsonResult(`${this.baseUrl}/api/ps`, signal)
    const psEntries = psResult.state === 'available' ? parseOllamaPs(psResult.value) : null
    const versionPayload = await fetchOptionalJson(`${this.baseUrl}/api/version`, signal)
    const providerVersion =
      isRecord(versionPayload) ? nonEmptyString(versionPayload.version) : null

    const models: AdapterModelInfo[] = []
    for (const item of list) {
      const name = item.name
      const metadata = emptyModelMetadata()
      metadata.providerVersion = providerVersion
      const capabilities = defaultCapabilities()
      const details = item.details
      if (details !== null) {
        metadata.quantisation = nonEmptyString(details.quantization_level)
        metadata.engine = nonEmptyString(details.runner)
        const contextLength = positiveInteger(details.context_length)
        metadata.maxContextLength = contextLength
        capabilities.contextWindow = contextLength
      }
      if (Array.isArray(item.capabilities)) {
        const names = item.capabilities.filter((value): value is string => typeof value === 'string')
        capabilities.tools = names.includes('tools')
        capabilities.vision = names.includes('vision')
      }
      if (psEntries !== null) {
        const loaded = psEntries.find((entry) => entry.names.includes(name))
        metadata.resident = loaded !== undefined
        if (loaded !== undefined) {
          const psContext = loaded.contextLength
          const maxContext = metadata.maxContextLength
 // Artifact identity: positive strict residency requires the loaded
 // /api/ps digest and the /api/tags digest to be present, valid and equal.
          const digestConsistent =
            item.digest !== null && loaded.digest !== null && item.digest === loaded.digest
          if (!digestConsistent) {
            metadata.resident = null
            metadata.loadedContextLength = null
          } else if (psContext !== null && maxContext !== null && psContext > maxContext) {
            metadata.resident = null
            metadata.loadedContextLength = null
          } else {
            metadata.loadedContextLength = psContext
          }
        }
      }
      models.push({
        id: name,
        capabilities,
        availability: availabilityForResident(metadata.resident),
        metadata,
      })
    }
    return models
  }

  async *streamChat(
    request: AdapterChatRequest,
    context: AdapterContext,
  ): AsyncIterable<AdapterStreamEvent> {
    const response = await fetchChecked(`${this.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
      body: JSON.stringify({
        model: request.model,
        messages: request.messages.map((message) => ({ role: message.role, content: message.content })),
        stream: true,
        options: {
          temperature: request.params.temperature,
          top_p: request.params.topP,
          num_predict: request.params.maxTokens,
          ...(request.params.seed !== undefined ? { seed: request.params.seed } : {}),
        },
      }),
      signal: context.signal,
    })
    const reader = response.body?.getReader()
    if (!reader) {
      throw new GatewayError('malformed_response', 'Provider returned no response body.')
    }

    const decoder = new TextDecoder('utf-8', { fatal: true })
    let buffer = ''
    let finished = false
    const state: ReasoningState = { reasoningActive: false, contentStarted: false }

    const handleLine = (line: string): AdapterStreamEvent[] =>
      eventsForOllamaFrame(parseOllamaLine(line), state)

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          buffer += decoder.decode()
          const trailing = buffer.trim()
          if (trailing !== '') {
            for (const event of handleLine(trailing)) {
              if (event.type === 'done') finished = true
              yield event
            }
          }
          break
        }
        buffer += decoder.decode(value, { stream: true })
        let newlineIndex = buffer.indexOf('\n')
        while (newlineIndex !== -1) {
          const line = buffer.slice(0, newlineIndex).trim()
          buffer = buffer.slice(newlineIndex + 1)
          if (line !== '') {
            for (const event of handleLine(line)) {
              if (event.type === 'done') finished = true
              yield event
            }
            if (finished) return
          }
          newlineIndex = buffer.indexOf('\n')
        }
      }
      if (!finished) {
        throw new GatewayError('upstream_disconnected', 'Provider stream ended before completion.')
      }
    } catch (error) {
      if (error instanceof GatewayError) throw error
      if (isAbortError(error)) throw error
      throw new GatewayError('upstream_disconnected', 'Provider stream was interrupted.', {
        retryable: true,
      })
    } finally {
      try {
        await reader.cancel()
      } catch {
 /* stream already closed */
      }
    }
  }

  async *streamCompletion(
    request: AdapterCompletionRequest,
    context: AdapterContext,
  ): AsyncIterable<AdapterStreamEvent> {
    const response = await fetchChecked(`${this.baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
      body: JSON.stringify({
        model: request.model,
        prompt: request.prompt,
        raw: true,
        stream: true,
        options: {
          temperature: request.params.temperature,
          top_p: request.params.topP,
          num_predict: request.params.maxTokens,
          ...(request.params.seed !== undefined ? { seed: request.params.seed } : {}),
        },
      }),
      signal: context.signal,
    })
    const reader = response.body?.getReader()
    if (!reader) {
      throw new GatewayError('malformed_response', 'Provider returned no response body.')
    }

    const decoder = new TextDecoder('utf-8', { fatal: true })
    let buffer = ''
    let finished = false

    const handleLine = (line: string): AdapterStreamEvent[] => {
      const frame = parseOllamaGenerateLine(line)
      const events: AdapterStreamEvent[] = []
      if (frame.content !== '') events.push({ type: 'delta', text: frame.content })
      if (frame.done !== null) {
        events.push({
          type: 'done',
          finishReason: frame.done.finishReason,
          providerTelemetry: frame.done.providerTelemetry,
        })
      }
      return events
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          buffer += decoder.decode()
          const trailing = buffer.trim()
          if (trailing !== '') {
            for (const event of handleLine(trailing)) {
              if (event.type === 'done') finished = true
              yield event
            }
          }
          break
        }
        buffer += decoder.decode(value, { stream: true })
        let newlineIndex = buffer.indexOf('\n')
        while (newlineIndex !== -1) {
          const line = buffer.slice(0, newlineIndex).trim()
          buffer = buffer.slice(newlineIndex + 1)
          if (line !== '') {
            for (const event of handleLine(line)) {
              if (event.type === 'done') finished = true
              yield event
            }
            if (finished) return
          }
          newlineIndex = buffer.indexOf('\n')
        }
      }
      if (!finished) {
        throw new GatewayError('upstream_disconnected', 'Provider stream ended before completion.')
      }
    } catch (error) {
      if (error instanceof GatewayError) throw error
      if (isAbortError(error)) throw error
      throw new GatewayError('upstream_disconnected', 'Provider stream was interrupted.', {
        retryable: true,
      })
    } finally {
      try {
        await reader.cancel()
      } catch {
 /* stream already closed */
      }
    }
  }
}
