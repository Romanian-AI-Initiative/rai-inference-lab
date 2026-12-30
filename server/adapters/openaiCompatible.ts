import { GatewayError, isAbortError } from '../errors.ts'
import type { ProviderTelemetry } from '../telemetry.ts'
import {
  availabilityForResident,
  defaultCapabilities,
  emptyModelMetadata,
  fetchChecked,
  hasToolRequest,
  parseStreamFrame,
  fetchOptionalJsonResult,
  isRecord,
  readStrictProviderJson,
  type OptionalJsonResult,
} from './shared.ts'
import { isPositiveContextInteger } from './strictJson.ts'
import type {
  AdapterChatRequest,
  AdapterCompletionRequest,
  AdapterContext,
  AdapterFinishReason,
  AdapterModelInfo,
  AdapterModelMetadata,
  AdapterModelReasoning,
  AdapterStreamEvent,
  InferenceAdapter,
} from './types.ts'

/**
 * Truthful allowlisted mapping of provider finish reasons. Unknown non-empty
 * reasons become 'other' and are never silently collapsed to 'stop'.
 */
export function mapOpenAiFinishReason(raw: string): AdapterFinishReason {
  switch (raw) {
    case 'stop':
      return 'stop'
    case 'length':
      return 'length'
    case 'content_filter':
      return 'content_filter'
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls'
    default:
      return 'other'
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

export type MetadataEnvelopeState = 'available' | 'unavailable' | 'malformed'

export type ParsedMetadataEnvelope =
  | { state: 'available'; rows: Map<string, Record<string, unknown>> }
  | { state: 'unavailable' }
  | { state: 'malformed' }

interface ContextFieldResult {
  present: boolean
  valid: boolean
  value: number | null
}

/** Distinguishes an absent context field from a supplied invalid value. */
function readPositiveIntegerField(row: Record<string, unknown>, key: string): ContextFieldResult {
  if (!(key in row) || row[key] === undefined) return { present: false, valid: true, value: null }
  const raw = row[key]
  if (isPositiveContextInteger(raw)) {
    return { present: true, valid: true, value: raw }
  }
  return { present: true, valid: false, value: null }
}

function evaluateV0Evidence(v0: Record<string, unknown> | undefined): {
  state: 'loaded' | 'not-loaded' | 'malformed' | 'absent'
  loadedContext: number | null
  maxContext: number | null
} {
  if (v0 === undefined) return { state: 'absent', loadedContext: null, maxContext: null }
  let state: 'loaded' | 'not-loaded' | 'malformed' | 'absent' = 'absent'
  if ('state' in v0 && v0.state !== undefined) {
    if (v0.state === 'loaded') state = 'loaded'
    else if (v0.state === 'not-loaded') state = 'not-loaded'
    else state = 'malformed'
  }
  const loaded = readPositiveIntegerField(v0, 'loaded_context_length')
  const max = readPositiveIntegerField(v0, 'max_context_length')
  if (state === 'malformed' || !loaded.valid || !max.valid) {
    return { state: 'malformed', loadedContext: null, maxContext: null }
  }
  if (loaded.value !== null && state !== 'loaded') {
    return { state: 'malformed', loadedContext: null, maxContext: null }
  }
  if (loaded.value !== null && max.value !== null && loaded.value > max.value) {
    return { state: 'malformed', loadedContext: null, maxContext: null }
  }
  return { state, loadedContext: loaded.value, maxContext: max.value }
}

/**
 * Validates the LM Studio v0 model-list envelope structure: malformed members,
 * missing/invalid identities, duplicate identities, duplicate JSON members or
 * wrong envelope shape mark the whole source malformed. Context semantics
 * (positive bounded integers, loaded<=max) are validated per model in
 * mergeLmStudioMetadata so one unrelated malformed sibling does not poison a
 * valid selected model.
 */
export function parseV0MetadataEnvelope(result: OptionalJsonResult): ParsedMetadataEnvelope {
  if (result.state === 'unavailable') return { state: 'unavailable' }
  if (result.state === 'malformed') return { state: 'malformed' }
  const payload = result.value
  if (!isRecord(payload) || !Array.isArray(payload.data)) return { state: 'malformed' }
  const rows = new Map<string, Record<string, unknown>>()
  for (const item of payload.data) {
    if (!isRecord(item)) return { state: 'malformed' }
    const id = nonEmptyString(item.id)
    if (id === null) return { state: 'malformed' }
    if (rows.has(id)) return { state: 'malformed' }
    rows.set(id, item)
  }
  return { state: 'available', rows }
}

/**
 * Validates the LM Studio v1 model-list envelope structure. Canonical model
 * identity MUST be the row `key` (required non-empty string); an optional row
 * `id` is a strict alias that must equal `key` when present. Duplicate
 * identities, id-only rows, malformed members or wrong envelope shapes mark
 * the whole source malformed. Context semantics are validated per model in
 * mergeLmStudioMetadata.
 */
export function parseV1MetadataEnvelope(result: OptionalJsonResult): ParsedMetadataEnvelope {
  if (result.state === 'unavailable') return { state: 'unavailable' }
  if (result.state === 'malformed') return { state: 'malformed' }
  const payload = result.value
  if (!isRecord(payload) || !Array.isArray(payload.models)) return { state: 'malformed' }
  const rows = new Map<string, Record<string, unknown>>()
  for (const item of payload.models) {
    if (!isRecord(item)) return { state: 'malformed' }
    if (!('key' in item)) return { state: 'malformed' }
    const keyIdentity = nonEmptyString(item.key)
    if (keyIdentity === null) return { state: 'malformed' }
    if ('id' in item) {
      const aliasIdentity = nonEmptyString(item.id)
      if (aliasIdentity === null || aliasIdentity !== keyIdentity) return { state: 'malformed' }
    }
    if (rows.has(keyIdentity)) return { state: 'malformed' }
    rows.set(keyIdentity, item)
  }
  return { state: 'available', rows }
}

export interface LmStudioMetadataMerge {
  metadata: AdapterModelMetadata
  vision: boolean | null
  tools: boolean | null
}

type ResidencyEvidenceState = 'loaded' | 'not-loaded' | 'malformed' | 'ambiguous'

interface V1ResidencyEvidence {
  state: ResidencyEvidenceState
  engine: string | null
  contextLength: number | null
}

/**
 * Validates v1 loaded_instances structurally and semantically. Returns null
 * when the field is absent (no v1 residency evidence). Malformed, non-matching,
 * ambiguous or multiple entries never produce positive residency. Positive
 * residency requires exactly one well-formed entry whose id exactly matches the
 * model id, with valid context/engine fields.
 */
function evaluateV1LoadedInstances(rawInstances: unknown, modelId: string): V1ResidencyEvidence | null {
  if (rawInstances === undefined) return null
  if (!Array.isArray(rawInstances)) {
    return { state: 'malformed', engine: null, contextLength: null }
  }
  if (rawInstances.length === 0) {
    return { state: 'not-loaded', engine: null, contextLength: null }
  }
  if (rawInstances.length > 1) {
    return { state: 'ambiguous', engine: null, contextLength: null }
  }
  const entry = rawInstances[0]
  if (!isRecord(entry)) return { state: 'malformed', engine: null, contextLength: null }
  const id = nonEmptyString(entry.id)
  if (id === null) return { state: 'malformed', engine: null, contextLength: null }
  if (id !== modelId) return { state: 'ambiguous', engine: null, contextLength: null }
  let engine: string | null = null
  if (entry.engine !== undefined) {
    engine = nonEmptyString(entry.engine)
    if (engine === null) return { state: 'malformed', engine: null, contextLength: null }
  }
  let contextLength: number | null = null
  if (entry.config !== undefined) {
    if (!isRecord(entry.config)) return { state: 'malformed', engine: null, contextLength: null }
    if (entry.config.context_length !== undefined) {
      const rawContext = entry.config.context_length
      if (!isPositiveContextInteger(rawContext)) {
        return { state: 'malformed', engine: null, contextLength: null }
      }
      contextLength = rawContext
    }
  }
  return { state: 'loaded', engine, contextLength }
}

/**
 * Merges read-only LM Studio REST metadata (v0 model list + v1 model list) by
 * exact model ID. Residency requires structurally valid, mutually
 * consistent evidence with valid context values: absent context fields are
 * allowed, but supplied negative/fractional/non-numeric context fields,
 * loaded>max, disagreeing loaded contexts/maxima across sources or v0/v1 state
 * contradictions resolve residency and derived context metadata to unknown.
 */
export interface LmStudioEnvelopeStates {
  v0?: MetadataEnvelopeState
  v1?: MetadataEnvelopeState
}

export function mergeLmStudioMetadata(
  v0: Record<string, unknown> | undefined,
  v1: Record<string, unknown> | undefined,
  modelId: string,
  envelopeStates: LmStudioEnvelopeStates = {},
): LmStudioMetadataMerge {
  const metadata = emptyModelMetadata()
  let vision: boolean | null = null
  let tools: boolean | null = null
  let reasoning: AdapterModelReasoning | null = null

  const v0EnvelopeState = envelopeStates.v0 ?? (v0 !== undefined ? 'available' : 'unavailable')
  const v1EnvelopeState = envelopeStates.v1 ?? (v1 !== undefined ? 'available' : 'unavailable')
  const malformedEnvelope = v0EnvelopeState === 'malformed' || v1EnvelopeState === 'malformed'
  const v0Usable = v0EnvelopeState === 'available' ? v0 : undefined
  const v1Usable = v1EnvelopeState === 'available' ? v1 : undefined

  if (v1Usable !== undefined) {
    const caps = isRecord(v1Usable.capabilities) ? v1Usable.capabilities : null
    if (caps !== null) {
      if (typeof caps.vision === 'boolean') vision = caps.vision
      if (typeof caps.trained_for_tool_use === 'boolean') tools = caps.trained_for_tool_use
      if (isRecord(caps.reasoning) && Array.isArray(caps.reasoning.allowed_options)) {
        const rawOptions = caps.reasoning.allowed_options
        const allowedOptions: string[] = []
        let valid = rawOptions.length > 0
        for (const option of rawOptions) {
          if (typeof option !== 'string' || option.trim() === '') {
            valid = false
            break
          }
          if (!allowedOptions.includes(option)) allowedOptions.push(option)
        }
        if (valid) {
          reasoning = { allowedOptions, default: nonEmptyString(caps.reasoning.default) }
        }
      }
    }
    if (isRecord(v1Usable.quantization)) {
      metadata.quantisation = nonEmptyString(v1Usable.quantization.name)
    } else if (typeof v1Usable.quantization === 'string') {
      metadata.quantisation = nonEmptyString(v1Usable.quantization)
    }
  }

  if (v0Usable !== undefined) {
    if (metadata.quantisation === null) {
      metadata.quantisation = nonEmptyString(v0Usable.quantization)
    }
    if (Array.isArray(v0Usable.capabilities)) {
      if (tools === null && v0Usable.capabilities.includes('tool_use')) tools = true
      if (vision === null && v0Usable.capabilities.includes('vision')) vision = true
    }
  }

  let contextInvalid = malformedEnvelope
  const v0Evidence = evaluateV0Evidence(v0Usable)
  const v1MaxField =
    v1Usable !== undefined
      ? readPositiveIntegerField(v1Usable, 'max_context_length')
      : { present: false, valid: true, value: null }
  const v1Evidence = v1Usable !== undefined ? evaluateV1LoadedInstances(v1Usable.loaded_instances, modelId) : null
  const v0Malformed = v0Evidence.state === 'malformed'
  const v1Untrusted =
    !v1MaxField.valid ||
    (v1Evidence !== null && (v1Evidence.state === 'malformed' || v1Evidence.state === 'ambiguous'))
  if (v0Malformed || v1Untrusted) contextInvalid = true

  const maxValues = [v0Evidence.maxContext, v1MaxField.value].filter((value): value is number => value !== null)
  if (new Set(maxValues).size > 1) contextInvalid = true

  let resident: boolean | null = null
  if (!contextInvalid) {
    const v0Resident = v0Evidence.state === 'loaded' ? true : v0Evidence.state === 'not-loaded' ? false : null
    const v1Resident =
      v1Evidence === null
        ? null
        : v1Evidence.state === 'loaded'
          ? true
          : v1Evidence.state === 'not-loaded'
            ? false
            : null
    if (v0Resident !== null && v1Resident !== null && v0Resident !== v1Resident) {
      resident = null
    } else {
      resident = v0Resident ?? v1Resident ?? null
    }
    if (resident === true) {
      const v0Context = v0Evidence.loadedContext
      const v1Context =
        v1Evidence !== null && v1Evidence.state === 'loaded' ? v1Evidence.contextLength : null
      const loadedValues = [v0Context, v1Context].filter((value): value is number => value !== null)
      const effectiveMax = maxValues.length > 0 ? maxValues[0] : null
      if (new Set(loadedValues).size > 1) contextInvalid = true
      const loaded = loadedValues.length > 0 ? loadedValues[0] : null
      if (loaded !== null && effectiveMax !== null && loaded > effectiveMax) contextInvalid = true
      if (contextInvalid) {
        resident = null
      } else {
        metadata.engine = v1Evidence !== null && v1Evidence.state === 'loaded' ? v1Evidence.engine : null
        metadata.loadedContextLength = loaded
        metadata.maxContextLength = effectiveMax
      }
    } else if (!contextInvalid) {
      metadata.maxContextLength = maxValues.length > 0 ? maxValues[0] : null
    }
  }

  if (contextInvalid) {
    resident = null
    metadata.loadedContextLength = null
    metadata.engine = null
    metadata.maxContextLength = null
  } else if (resident !== true) {
    metadata.loadedContextLength = null
    metadata.engine = null
  }
  metadata.resident = resident

  return { metadata: { ...metadata, reasoning }, vision, tools }
}

export interface OpenAiStreamState {
  finishReason: AdapterFinishReason | null
  sawDone: boolean
  usageOutputTokens: number | null
  timingOutputTokens: number | null
  timingTokensPerSecond: number | null
 /** True while the provider is emitting reasoning deltas before visible content. */
  reasoningActive: boolean
 /** True once any non-empty visible content delta has been observed. */
  contentStarted: boolean
}

export function createOpenAiStreamState(): OpenAiStreamState {
  return {
    finishReason: null,
    sawDone: false,
    usageOutputTokens: null,
    timingOutputTokens: null,
    timingTokensPerSecond: null,
    reasoningActive: false,
    contentStarted: false,
  }
}

export function openAiProviderTelemetry(state: OpenAiStreamState): ProviderTelemetry {
  return {
    outputTokens: state.usageOutputTokens ?? state.timingOutputTokens,
    tokensPerSecond: state.timingTokensPerSecond,
    gpuMemoryMb: null,
  }
}

/**
 * Maps one SSE block from an OpenAI-compatible /v1/chat/completions stream.
 * Only fields actually present in the provider payload are recorded.
 */
export function parseOpenAiSseBlock(block: string, state: OpenAiStreamState): AdapterStreamEvent[] {
  const events: AdapterStreamEvent[] = []
  const dataLines: string[] = []
  for (const rawLine of block.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
  }
  if (dataLines.length === 0) return events
  const payload = dataLines.join('\n').trim()
  if (payload === '') return events

  if (payload === '[DONE]') {
    state.sawDone = true
    if (state.reasoningActive) {
      state.reasoningActive = false
      events.push({ type: 'reasoning', active: false })
    }
    events.push({
      type: 'done',
      finishReason: state.finishReason ?? 'other',
      providerTelemetry: openAiProviderTelemetry(state),
    })
    return events
  }

  const parsed = parseStreamFrame(payload)
  if (parsed.error !== undefined && parsed.error !== null) {
    throw new GatewayError('upstream_http_error', 'Provider reported an error during generation.')
  }

  const choices = parsed.choices
  if (Array.isArray(choices) && choices.length > 0 && isRecord(choices[0])) {
    const choice = choices[0]
    const delta = choice.delta
    if (isRecord(delta)) {
      if (hasToolRequest(delta)) state.finishReason = 'tool_calls'
 // LM Studio / OpenAI-compatible reasoning fields are reduced to a boolean
 // activity signal immediately; the reasoning text is never retained.
      const hasReasoning =
        (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) ||
        (typeof delta.reasoning === 'string' && delta.reasoning.length > 0)
      if (!state.contentStarted && hasReasoning) {
        state.reasoningActive = true
        events.push({ type: 'reasoning', active: true })
      }
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        if (!state.contentStarted) {
          if (state.reasoningActive) {
            state.reasoningActive = false
            events.push({ type: 'reasoning', active: false })
          }
          state.contentStarted = true
        }
        events.push({ type: 'delta', text: delta.content })
      }
    }
    if (state.finishReason !== 'tool_calls' && typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
      const reason = mapOpenAiFinishReason(choice.finish_reason)
      state.finishReason = state.finishReason && state.finishReason !== reason ? 'other' : reason
    }
  }

  if (isRecord(parsed.usage)) {
    const completionTokens = parsed.usage.completion_tokens
    if (typeof completionTokens === 'number' && Number.isFinite(completionTokens)) {
      state.usageOutputTokens = completionTokens
    }
  }

 // Optional llama.cpp-style timings block; recorded only when actually present.
  if (isRecord(parsed.timings)) {
    const predictedPerSecond = parsed.timings.predicted_per_second
    const predictedN = parsed.timings.predicted_n
    if (typeof predictedPerSecond === 'number' && Number.isFinite(predictedPerSecond)) {
      state.timingTokensPerSecond = predictedPerSecond
    }
    if (typeof predictedN === 'number' && Number.isFinite(predictedN)) {
      state.timingOutputTokens = predictedN
    }
  }

  return events
}

/**
 * Maps one SSE block from an OpenAI-compatible /v1/completions stream.
 * Only fields actually present in the provider payload are recorded; raw text
 * continuations are carried in choices[0].text and never as chat messages.
 */
export function parseOpenAiCompletionSseBlock(
  block: string,
  state: OpenAiStreamState,
): AdapterStreamEvent[] {
  const events: AdapterStreamEvent[] = []
  const dataLines: string[] = []
  for (const rawLine of block.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
  }
  if (dataLines.length === 0) return events
  const payload = dataLines.join('\n').trim()
  if (payload === '') return events

  if (payload === '[DONE]') {
    state.sawDone = true
    events.push({
      type: 'done',
      finishReason: state.finishReason ?? 'other',
      providerTelemetry: openAiProviderTelemetry(state),
    })
    return events
  }

  const parsed = parseStreamFrame(payload)
  if (parsed.error !== undefined && parsed.error !== null) {
    throw new GatewayError('upstream_http_error', 'Provider reported an error during generation.')
  }

  const choices = parsed.choices
  if (Array.isArray(choices) && choices.length > 0 && isRecord(choices[0])) {
    const choice = choices[0]
    if (typeof choice.text === 'string' && choice.text.length > 0) {
      state.contentStarted = true
      events.push({ type: 'delta', text: choice.text })
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
      const reason = mapOpenAiFinishReason(choice.finish_reason)
      state.finishReason = state.finishReason && state.finishReason !== reason ? 'other' : reason
    }
  }

  if (isRecord(parsed.usage)) {
    const completionTokens = parsed.usage.completion_tokens
    if (typeof completionTokens === 'number' && Number.isFinite(completionTokens)) {
      state.usageOutputTokens = completionTokens
    }
  }

  if (isRecord(parsed.timings)) {
    const predictedPerSecond = parsed.timings.predicted_per_second
    const predictedN = parsed.timings.predicted_n
    if (typeof predictedPerSecond === 'number' && Number.isFinite(predictedPerSecond)) {
      state.timingTokensPerSecond = predictedPerSecond
    }
    if (typeof predictedN === 'number' && Number.isFinite(predictedN)) {
      state.timingOutputTokens = predictedN
    }
  }

  return events
}

export class OpenAiCompatibleAdapter implements InferenceAdapter {
  readonly id = 'lmstudio' as const
  readonly label = 'LM Studio (OpenAI-compatible)'
  private readonly baseUrl: string
  private readonly reasoningOffModels: ReadonlySet<string>

  constructor(baseUrl: string, options: { reasoningOffModels?: readonly string[] } = {}) {
    this.baseUrl = baseUrl
    this.reasoningOffModels = new Set(options.reasoningOffModels ?? [])
  }

  async health(signal?: AbortSignal): Promise<void> {
    const response = await fetchChecked(`${this.baseUrl}/models`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: signal ?? null,
    })
    await response.body?.cancel()
  }

  async listModels(signal?: AbortSignal): Promise<AdapterModelInfo[]> {
    const response = await fetchChecked(`${this.baseUrl}/models`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: signal ?? null,
    })
    const payload = await readStrictProviderJson(response)
    const list = isRecord(payload) ? payload.data : undefined
    if (!Array.isArray(list)) {
      throw new GatewayError('malformed_response', 'Provider model list is not in the expected format.')
    }
    const modelIds: string[] = []
    const seenModelIds = new Set<string>()
    for (const item of list) {
      if (!isRecord(item) || typeof item.id !== 'string' || item.id.trim() === '') {
        throw new GatewayError('malformed_response', 'Provider model list contains malformed model identities.')
      }
      if (seenModelIds.has(item.id)) {
        throw new GatewayError('malformed_response', 'Provider model list contains duplicate model identities.')
      }
      seenModelIds.add(item.id)
      modelIds.push(item.id)
    }

 // Optional read-only metadata enrichment derived strictly from the validated
 // loopback base URL (strip the fixed /v1 suffix). GET only; failures never
 // fail discovery and never trigger model loading.
    const metadataRoot = this.baseUrl.endsWith('/v1') ? this.baseUrl.slice(0, -3) : this.baseUrl
    const v0Result = await fetchOptionalJsonResult(`${metadataRoot}/api/v0/models`, signal)
    const v1Result = await fetchOptionalJsonResult(`${metadataRoot}/api/v1/models`, signal)
    const v0Envelope = parseV0MetadataEnvelope(v0Result)
    const v1Envelope = parseV1MetadataEnvelope(v1Result)

 // A sibling claiming the requested instance is not independent evidence.
 // Index the entire envelope (including rows absent from /v1/models) before
 // merging so a v0 fallback cannot override conflicting ownership.
    const disputed = new Set<string>()
    if (v1Envelope.state === 'available') {
      for (const [owner, row] of v1Envelope.rows) {
        if (!Array.isArray(row.loaded_instances)) continue
        for (const instance of row.loaded_instances) {
          if (!isRecord(instance)) continue
          const id = nonEmptyString(instance.id)
          if (id !== null && id !== owner) disputed.add(id)
        }
      }
    }
    const models: AdapterModelInfo[] = []
    for (const id of modelIds) {
      const v0Row = v0Envelope.state === 'available' ? v0Envelope.rows.get(id) : undefined
      const v1Row = v1Envelope.state === 'available' ? v1Envelope.rows.get(id) : undefined
      const merged = mergeLmStudioMetadata(v0Row, v1Row, id, {
        v0: v0Envelope.state,
        v1: disputed.has(id) ? 'malformed' : v1Envelope.state,
      })
      const capabilities = defaultCapabilities()
      capabilities.vision = merged.vision
      capabilities.tools = merged.tools
      capabilities.contextWindow = merged.metadata.maxContextLength
      models.push({
        id,
        capabilities,
        availability: availabilityForResident(merged.metadata.resident),
        metadata: merged.metadata,
      })
    }
    return models
  }

  async *streamChat(
    request: AdapterChatRequest,
    context: AdapterContext,
  ): AsyncIterable<AdapterStreamEvent> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages.map((message) => ({ role: message.role, content: message.content })),
      stream: true,
      stream_options: { include_usage: true },
      temperature: request.params.temperature,
      top_p: request.params.topP,
      max_tokens: request.params.maxTokens,
    }
    if (request.params.seed !== undefined) {
      body.seed = request.params.seed
    }
    if (this.reasoningOffModels.has(request.model)) {
 // Verified against the installed LM Studio 0.4.32 OpenAI-compatible
 // handler: top-level `reasoning_effort: "none"` is accepted
 // (REASONING_EFFORT_VALUES) and mapped to the internal "off" reasoning
 // setting (thinking disabled). Server-configured per exact model ID only.
      body.reasoning_effort = 'none'
    }
    const response = await fetchChecked(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal: context.signal,
    })
    const reader = response.body?.getReader()
    if (!reader) {
      throw new GatewayError('malformed_response', 'Provider returned no response body.')
    }

    const state = createOpenAiStreamState()
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let buffer = ''
    let doneEmitted = false

    const consume = (block: string): AdapterStreamEvent[] => {
      const events = parseOpenAiSseBlock(block, state)
      if (events.some((event) => event.type === 'done')) doneEmitted = true
      return events
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
        let separator = buffer.indexOf('\n\n')
        while (separator !== -1) {
          const block = buffer.slice(0, separator)
          buffer = buffer.slice(separator + 2)
          for (const event of consume(block)) yield event
          if (state.sawDone) return
          separator = buffer.indexOf('\n\n')
        }
      }
      buffer += decoder.decode().replace(/\r\n/g, '\n')
      if (buffer.trim() !== '') {
        for (const event of consume(buffer)) yield event
      }
      if (!doneEmitted) {
        if (state.finishReason !== null) {
          if (state.reasoningActive) {
            state.reasoningActive = false
            yield { type: 'reasoning', active: false }
          }
          yield {
            type: 'done',
            finishReason: state.finishReason,
            providerTelemetry: openAiProviderTelemetry(state),
          }
        } else {
          throw new GatewayError('upstream_disconnected', 'Provider stream ended before completion.', {
            retryable: true,
          })
        }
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
    const body: Record<string, unknown> = {
      model: request.model,
      prompt: request.prompt,
      stream: true,
      stream_options: { include_usage: true },
      temperature: request.params.temperature,
      top_p: request.params.topP,
      max_tokens: request.params.maxTokens,
    }
    if (request.params.seed !== undefined) {
      body.seed = request.params.seed
    }
    const response = await fetchChecked(`${this.baseUrl}/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal: context.signal,
    })
    const reader = response.body?.getReader()
    if (!reader) {
      throw new GatewayError('malformed_response', 'Provider returned no response body.')
    }

    const state = createOpenAiStreamState()
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let buffer = ''
    let doneEmitted = false

    const consume = (block: string): AdapterStreamEvent[] => {
      const events = parseOpenAiCompletionSseBlock(block, state)
      if (events.some((event) => event.type === 'done')) doneEmitted = true
      return events
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
        let separator = buffer.indexOf('\n\n')
        while (separator !== -1) {
          const block = buffer.slice(0, separator)
          buffer = buffer.slice(separator + 2)
          for (const event of consume(block)) yield event
          if (state.sawDone) return
          separator = buffer.indexOf('\n\n')
        }
      }
      buffer += decoder.decode().replace(/\r\n/g, '\n')
      if (buffer.trim() !== '') {
        for (const event of consume(buffer)) yield event
      }
      if (!doneEmitted) {
        if (state.finishReason !== null) {
          yield {
            type: 'done',
            finishReason: state.finishReason,
            providerTelemetry: openAiProviderTelemetry(state),
          }
        } else {
          throw new GatewayError('upstream_disconnected', 'Provider stream ended before completion.', {
            retryable: true,
          })
        }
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
