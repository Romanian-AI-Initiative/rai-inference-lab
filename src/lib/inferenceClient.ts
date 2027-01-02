import { getCsrfHeaders } from './authClient.ts'
import { knownGatewayError } from './gatewayErrors.ts'
import { directFetch } from './directTransport.ts'
import {
  isRedirectResponse,
  LOCAL_FETCH_REDIRECT,
  REDIRECT_BLOCKED_MESSAGE,
  validateGatewayRequestTarget,
} from './networkBoundary.ts'

export type TelemetryProvenance =
  | 'measured'
  | 'provider-reported'
  | 'gateway-derived'
  | 'gateway-observed'
  | 'unavailable'

export interface TelemetryValue {
  value: number | null
  unit: string
  provenance: TelemetryProvenance
  note?: string
}

export interface GpuAdapterMemoryTelemetry {
  baselineMb: number | null
  peakMb: number | null
  postMb: number | null
  provenance: 'gateway-observed' | 'unavailable'
  note: string
}

export interface TelemetryBundle {
  timeToFirstTokenMs: TelemetryValue
  totalLatencyMs: TelemetryValue
  outputTokens: TelemetryValue
  tokensPerSecond: TelemetryValue
  gpuMemoryMb: TelemetryValue
  gpuAdapterMemory: GpuAdapterMemoryTelemetry
}

export interface InferenceErrorInfo {
  code: string
  message: string
  retryable: boolean
}

export interface StreamStartParams {
  temperature: number
  topP: number
  maxTokens: number
  seed?: number
}

export interface StreamStartInfo {
  runId: string
  kind?: string
  provider: string
  model: string
  revision?: string | null
  startedAt?: string
 /** Effective server-validated request parameters (newer gateways only). */
  params?: StreamStartParams
  reasoning?: 'off' | 'provider-default'
}

export type StreamOutcomeKind = 'final-answer' | 'no-final-answer'

export const FINISH_REASONS = ['stop', 'length', 'content_filter', 'tool_calls', 'other'] as const

/**
 * Normalises a provider stop reason to the documented allowlist. Unknown
 * non-empty reasons become 'other' (never silently 'stop'); a missing reason
 * is also unknown, not evidence of a clean stop.
 */
export function normaliseFinishReason(raw: unknown): string {
  if (typeof raw !== 'string') return 'other'
  if ((FINISH_REASONS as readonly string[]).includes(raw)) return raw
  return 'other'
}

export interface StreamDoneInfo {
  finishReason: string
  outcome: StreamOutcomeKind
 /** true when generation hit the configured token/length limit. */
  truncated: boolean
}

export interface StreamHandlers {
  onStart?: (start: StreamStartInfo) => void
 /** Called for a start frame without the required fields; such frames are otherwise ignored. */
  onMalformedStart?: () => void
 /** Non-sensitive reasoning activity signal; no reasoning text is ever transported. */
  onReasoning?: (active: boolean) => void
  onDelta?: (text: string) => void
  onTelemetry?: (telemetry: TelemetryBundle) => void
  onDone?: (done: StreamDoneInfo) => void
  onError?: (error: InferenceErrorInfo) => void
}

export type StreamOutcome = 'completed' | 'aborted' | 'failed'

export interface RawSseEvent {
  event: string
  data: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Splits a text buffer into complete SSE events, returning any incomplete remainder. */
export function parseSseBuffer(buffer: string): { events: RawSseEvent[]; rest: string } {
  const normalised = buffer.replace(/\r\n/g, '\n')
  const blocks = normalised.split('\n\n')
  const rest = blocks.pop() ?? ''
  const events: RawSseEvent[] = []
  for (const block of blocks) {
    let event = 'message'
    const dataLines: string[] = []
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
    }
    if (dataLines.length === 0) continue
    events.push({ event, data: dataLines.join('\n') })
  }
  return { events, rest }
}

function parseErrorPayload(
  payload: unknown,
  fallbackCode: string,
  fallbackMessage: string,
  fallbackRetryable: boolean,
): InferenceErrorInfo {
  if (isRecord(payload) && isRecord(payload.error)) {
    const error = payload.error
    return {
      ...(knownGatewayError(error.code) ?? { code: fallbackCode, message: fallbackMessage }),
      retryable: typeof error.retryable === 'boolean' ? error.retryable : fallbackRetryable,
    }
  }
  return { code: fallbackCode, message: fallbackMessage, retryable: fallbackRetryable }
}

const PROVENANCE_VALUES: readonly TelemetryProvenance[] = [
  'measured',
  'provider-reported',
  'gateway-derived',
  'gateway-observed',
  'unavailable',
]

const GPU_ADAPTER_MEMORY_UNAVAILABLE: GpuAdapterMemoryTelemetry = {
  baselineMb: null,
  peakMb: null,
  postMb: null,
  provenance: 'unavailable',
  note: 'GPU adapter memory sampling is disabled or unavailable.',
}

function parseGpuAdapterMemoryValue(value: unknown): GpuAdapterMemoryTelemetry | null {
 // Backwards compatible with telemetry frames from gateways predating .
  if (value === undefined) return { ...GPU_ADAPTER_MEMORY_UNAVAILABLE }
  if (!isRecord(value)) return null
  if (value.provenance !== 'gateway-observed' && value.provenance !== 'unavailable') return null
  const readMb = (raw: unknown): { ok: boolean; value: number | null } => {
    if (raw === null || raw === undefined) return { ok: true, value: null }
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return { ok: true, value: raw }
    return { ok: false, value: null }
  }
  const baseline = readMb(value.baselineMb)
  const peak = readMb(value.peakMb)
  const post = readMb(value.postMb)
  if (!baseline.ok || !peak.ok || !post.ok) return null
  return {
    baselineMb: baseline.value,
    peakMb: peak.value,
    postMb: post.value,
    provenance: value.provenance,
    note: typeof value.note === 'string' ? value.note : '',
  }
}

function parseTelemetryValue(value: unknown, fallbackUnit: string): TelemetryValue | null {
  if (!isRecord(value)) return null
  const rawValue = value.value
  const provenance = value.provenance
  if (rawValue !== null && (typeof rawValue !== 'number' || !Number.isFinite(rawValue))) return null
  if (typeof provenance !== 'string' || !PROVENANCE_VALUES.includes(provenance as TelemetryProvenance)) {
    return null
  }
  const parsed: TelemetryValue = {
    value: rawValue as number | null,
    unit: typeof value.unit === 'string' ? value.unit : fallbackUnit,
    provenance: provenance as TelemetryProvenance,
  }
  if (typeof value.note === 'string') parsed.note = value.note
  return parsed
}

function parseTelemetryPayload(payload: unknown): TelemetryBundle | null {
  if (!isRecord(payload) || !isRecord(payload.telemetry)) return null
  const telemetry = payload.telemetry
  const timeToFirstTokenMs = parseTelemetryValue(telemetry.timeToFirstTokenMs, 'ms')
  const totalLatencyMs = parseTelemetryValue(telemetry.totalLatencyMs, 'ms')
  const outputTokens = parseTelemetryValue(telemetry.outputTokens, 'tokens')
  const tokensPerSecond = parseTelemetryValue(telemetry.tokensPerSecond, 'tok/s')
  const gpuMemoryMb = parseTelemetryValue(telemetry.gpuMemoryMb, 'MB')
  const gpuAdapterMemory = parseGpuAdapterMemoryValue(telemetry.gpuAdapterMemory)
  if (
    timeToFirstTokenMs === null ||
    totalLatencyMs === null ||
    outputTokens === null ||
    tokensPerSecond === null ||
    gpuMemoryMb === null ||
    gpuAdapterMemory === null
  ) {
    return null
  }
  return {
    timeToFirstTokenMs,
    totalLatencyMs,
    outputTokens,
    tokensPerSecond,
    gpuMemoryMb,
    gpuAdapterMemory,
  }
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
 /* body already closed */
  }
}

// Bound both bytes and time; a server may send a partial error and never
// close. Cancel even when the parser fails or the limit is exceeded.
async function readErrorBody(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) return null
  const timer = setTimeout(() => { void reader.cancel().catch(() => {}) }, 250)
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let bytes = 0
    let text = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(text + decoder.decode()) as unknown
      bytes += value.byteLength
      if (bytes > 8192) return null
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    clearTimeout(timer)
    await reader.cancel().catch(() => {})
  }
}

/**
 * Streams a normalised SSE response from the local gateway.
 * Returns 'aborted' without calling onError when the supplied signal is aborted.
 * All failures are reported through onError with structured codes.
 */
export async function streamInferenceRun(
  path: string,
  payload: unknown,
  handlers: StreamHandlers,
  signal: AbortSignal,
): Promise<StreamOutcome> {
 // Independent ceiling above the maximum one-hour gateway run limit.
  const deadline = AbortSignal.timeout(3_660_000)
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let finished = false
  const target = validateGatewayRequestTarget(path)
  if (!target.ok) {
    handlers.onError?.({
      code: 'blocked_destination',
      message: `Blocked gateway request: ${target.reason}`,
      retryable: false,
    })
    return 'failed'
  }
  try {
    const response = await directFetch(target.target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...getCsrfHeaders() },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([signal, deadline]),
      cache: 'no-store',
      redirect: LOCAL_FETCH_REDIRECT,
    })

    if (isRedirectResponse(response)) {
      await cancelResponseBody(response)
      handlers.onError?.({
        code: 'redirect_blocked',
        message: REDIRECT_BLOCKED_MESSAGE,
        retryable: false,
      })
      return 'failed'
    }

    if (!response.ok) {
      let errorInfo: InferenceErrorInfo = {
        code: 'http_error',
        message: `The gateway returned HTTP ${response.status}.`,
        retryable: response.status >= 500,
      }
      try {
        errorInfo = parseErrorPayload(
          await readErrorBody(response),
          errorInfo.code,
          errorInfo.message,
          errorInfo.retryable,
        )
      } catch {
 /* non-JSON error body: keep the HTTP fallback */
      }
      if (signal.aborted) return 'aborted'
      handlers.onError?.(errorInfo)
      return 'failed'
    }

    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.toLowerCase().includes('text/event-stream') || response.body === null) {
      await cancelResponseBody(response)
      handlers.onError?.({
        code: 'malformed_response',
        message: 'The gateway returned an unexpected response format.',
        retryable: false,
      })
      return 'failed'
    }

    reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let doneReceived = false
    let errorReceived = false

    const dispatch = (raw: RawSseEvent): boolean => {
      let parsedPayload: unknown
      try {
        parsedPayload = JSON.parse(raw.data) as unknown
      } catch {
        handlers.onError?.({
          code: 'malformed_response',
          message: 'The gateway sent an unreadable stream frame.',
          retryable: false,
        })
        errorReceived = true
        return false
      }

      switch (raw.event) {
        case 'start': {
          if (
            isRecord(parsedPayload) &&
            typeof parsedPayload.runId === 'string' &&
            typeof parsedPayload.provider === 'string' &&
            typeof parsedPayload.model === 'string'
          ) {
            const start: StreamStartInfo = {
              runId: parsedPayload.runId,
              kind: typeof parsedPayload.kind === 'string' ? parsedPayload.kind : undefined,
              provider: parsedPayload.provider,
              model: parsedPayload.model,
              startedAt:
                typeof parsedPayload.startedAt === 'string' ? parsedPayload.startedAt : undefined,
            }
            if (typeof parsedPayload.revision === 'string' && parsedPayload.revision !== '') {
              start.revision = parsedPayload.revision
            }
            if (
              isRecord(parsedPayload.params) &&
              typeof parsedPayload.params.temperature === 'number' &&
              Number.isFinite(parsedPayload.params.temperature) &&
              typeof parsedPayload.params.topP === 'number' &&
              Number.isFinite(parsedPayload.params.topP) &&
              typeof parsedPayload.params.maxTokens === 'number' &&
              Number.isInteger(parsedPayload.params.maxTokens)
            ) {
              start.params = {
                temperature: parsedPayload.params.temperature,
                topP: parsedPayload.params.topP,
                maxTokens: parsedPayload.params.maxTokens,
              }
              if (
                typeof parsedPayload.params.seed === 'number' &&
                Number.isInteger(parsedPayload.params.seed)
              ) {
                start.params.seed = parsedPayload.params.seed
              }
            }
            if (
              parsedPayload.reasoning === 'off' ||
              parsedPayload.reasoning === 'provider-default'
            ) {
              start.reasoning = parsedPayload.reasoning
            }
            handlers.onStart?.(start)
          } else {
            handlers.onMalformedStart?.()
          }
          return true
        }
        case 'reasoning': {
          if (!isRecord(parsedPayload) || typeof parsedPayload.active !== 'boolean') {
            handlers.onError?.({
              code: 'malformed_response',
              message: 'The gateway sent an unreadable reasoning frame.',
              retryable: false,
            })
            errorReceived = true
            return false
          }
          handlers.onReasoning?.(parsedPayload.active)
          return true
        }
        case 'delta': {
          if (isRecord(parsedPayload) && typeof parsedPayload.text === 'string' && parsedPayload.text !== '') {
            handlers.onDelta?.(parsedPayload.text)
          }
          return true
        }
        case 'telemetry': {
          const telemetry = parseTelemetryPayload(parsedPayload)
          if (telemetry === null) {
            handlers.onError?.({
              code: 'malformed_response',
              message: 'The gateway sent an unreadable telemetry frame.',
              retryable: false,
            })
            errorReceived = true
            return false
          }
          handlers.onTelemetry?.(telemetry)
          return true
        }
        case 'done': {
          const finishReason = isRecord(parsedPayload)
            ? normaliseFinishReason(parsedPayload.finishReason)
            : 'other'
          const outcome: StreamOutcomeKind =
            isRecord(parsedPayload) && parsedPayload.outcome === 'no-final-answer'
              ? 'no-final-answer'
              : 'final-answer'
 // Legacy gateways omit truncated; length-limited legacy frames are
 // still treated as truncated for truthful labelling.
          const truncated =
            isRecord(parsedPayload) && typeof parsedPayload.truncated === 'boolean'
              ? parsedPayload.truncated
              : finishReason === 'length'
          doneReceived = true
          handlers.onDone?.({ finishReason, outcome, truncated })
          return false // terminal even if the peer never sends EOF
        }
        case 'error': {
          handlers.onError?.(
            parseErrorPayload(parsedPayload, 'upstream_error', 'The gateway reported an error.', false),
          )
          errorReceived = true
          return false
        }
        default:
          return true
      }
    }

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      if (buffer.length > 4 * 1024 * 1024) {
        handlers.onError?.({ code: 'malformed_response', message: 'Stream frame too large.', retryable: false })
        return 'failed'
      }
      const parsed = parseSseBuffer(buffer)
      buffer = parsed.rest
      for (const rawEvent of parsed.events) {
        if (!dispatch(rawEvent)) {
          finished = true
          break
        }
      }
      if (finished) break
    }

    if (!finished && !errorReceived) {
      buffer += decoder.decode()
      const parsed = parseSseBuffer(`${buffer}\n\n`)
      for (const rawEvent of parsed.events) {
        if (!dispatch(rawEvent)) break
      }
    }

    if (errorReceived) return 'failed'
    if (doneReceived) return 'completed'
    handlers.onError?.({
      code: 'upstream_disconnected',
      message: 'The response stream ended before completion.',
      retryable: true,
    })
    return 'failed'
  } catch (error) {
    if (signal.aborted) return 'aborted'
    if (deadline.aborted) {
      handlers.onError?.({ code: 'timeout', message: 'The gateway response timed out.', retryable: true })
      return 'failed'
    }
    if (error instanceof Error && error.name === 'AbortError') return 'aborted'
    handlers.onError?.({
      code: 'backend_unreachable',
      message: 'Could not reach the local gateway.',
      retryable: true,
    })
    return 'failed'
  } finally {
    if (reader !== null) {
      try {
        await reader.cancel()
      } catch {
 /* stream already closed */
      }
    }
  }
}
