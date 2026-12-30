import { GatewayError, isAbortError } from '../errors.ts'
import { isPositiveContextInteger, parseStrictProviderJson } from './strictJson.ts'
import {
  isRedirectResponse,
  LOCAL_FETCH_REDIRECT,
  REDIRECT_BLOCKED_MESSAGE,
  validateLocalEndpointUrl,
} from '../../src/lib/networkBoundary.ts'
import { directFetch } from '../../src/lib/directTransport.ts'
import type {
  AdapterModelCapabilities,
  AdapterModelMetadata,
  AdapterModelReasoning,
} from './types.ts'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Keep only the signal that a tool was requested, never the arguments. */
export function hasToolRequest(message: Record<string, unknown>): boolean {
  return message.function_call != null || (message.tool_calls != null &&
    (!Array.isArray(message.tool_calls) || message.tool_calls.length > 0))
}

export function parseStreamFrame(text: string): Record<string, unknown> {
  const parsed = parseStrictProviderJson(text)
  if (!parsed.ok || !isRecord(parsed.value)) {
    throw new GatewayError('malformed_stream', 'Provider stream contained an invalid frame.')
  }
  return parsed.value
}

export function defaultCapabilities(): AdapterModelCapabilities {
  // Both built-in adapter classes implement streamChat and raw streamCompletion.
  return { chat: true, textCompletion: true, streaming: true, vision: null, tools: null, contextWindow: null }
}

export function emptyModelMetadata(): AdapterModelMetadata {
  return {
    resident: null,
    loadedContextLength: null,
    maxContextLength: null,
    quantisation: null,
    engine: null,
    reasoning: null,
    providerVersion: null,
  }
}

function positiveInteger(value: unknown): number | null {
  return isPositiveContextInteger(value) ? value : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function normaliseReasoning(value: unknown): AdapterModelReasoning | null {
  if (!isRecord(value) || !Array.isArray(value.allowedOptions)) return null
  const allowedOptions: string[] = []
  for (const option of value.allowedOptions) {
    if (typeof option !== 'string' || option.trim() === '') return null
    if (!allowedOptions.includes(option)) allowedOptions.push(option)
  }
  return {
    allowedOptions,
    default: nonEmptyString(value.default),
  }
}

/** Defensive normalisation for adapter-provided metadata (unknown fields stay null). */
export function normaliseModelMetadata(
  value: Partial<AdapterModelMetadata> | undefined | null,
): AdapterModelMetadata {
  const base = emptyModelMetadata()
  if (!isRecord(value)) return base
  return {
    resident: typeof value.resident === 'boolean' ? value.resident : null,
    loadedContextLength: positiveInteger(value.loadedContextLength),
    maxContextLength: positiveInteger(value.maxContextLength),
    quantisation: nonEmptyString(value.quantisation),
    engine: nonEmptyString(value.engine),
    reasoning: normaliseReasoning(value.reasoning),
    providerVersion: nonEmptyString(value.providerVersion),
  }
}

/** Availability is derived strictly from verified residency state. */
export function availabilityForResident(
  resident: boolean | null,
): 'listed' | 'ready' | 'unknown' {
  if (resident === true) return 'ready'
  if (resident === false) return 'listed'
  return 'unknown'
}

// Bound bytes before decoding, including chunked bodies. Never let replacement
// characters turn a corrupt identity or engine into apparently valid evidence.
async function readMetadataText(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Missing metadata body.')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const chunks: string[] = []
  let bytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 16 * 1024 * 1024) throw new Error('Metadata too large.')
      chunks.push(decoder.decode(value, { stream: true }))
    }
    return chunks.join('') + decoder.decode()
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export type OptionalJsonResult =
  | { state: 'available'; value: unknown }
  | { state: 'unavailable' }
  | { state: 'malformed' }

/**
 * Optional read-only JSON GET used for provider metadata enrichment.
 * Distinguishes a genuinely unavailable endpoint (blocked/redirect/non-2xx/
 * network error) from a successful response with unreadable JSON (malformed),
 * so adapters never silently fall back on malformed successful responses.
 * Abort errors propagate so discovery timeouts remain effective.
 */
export async function fetchOptionalJsonResult(
  url: string,
  signal: AbortSignal | undefined,
): Promise<OptionalJsonResult> {
  if (!validateLocalEndpointUrl(url).ok) return { state: 'unavailable' }
  let response: Response
  try {
    response = await directFetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: signal ?? null,
      redirect: LOCAL_FETCH_REDIRECT,
    })
  } catch (error) {
    if (isAbortError(error)) throw error
    return { state: 'unavailable' }
  }
  if (isRedirectResponse(response)) {
    try {
      await response.body?.cancel()
    } catch {
 /* body already closed */
    }
    return { state: 'unavailable' }
  }
  if (!response.ok) {
    try {
      await response.body?.cancel()
    } catch {
 /* body already closed */
    }
    return { state: 'unavailable' }
  }
  try {
    const parsed = parseStrictProviderJson(await readMetadataText(response))
    return parsed.ok ? { state: 'available', value: parsed.value } : { state: 'malformed' }
  } catch {
    return { state: 'malformed' }
  }
}

/** Reads and strictly parses a mandatory provider JSON response. */
export async function readStrictProviderJson(response: Response): Promise<unknown> {
  let text: string
  try {
    text = await readMetadataText(response)
  } catch {
    throw new GatewayError('malformed_response', 'Provider returned an unreadable JSON response.')
  }
  const parsed = parseStrictProviderJson(text)
  if (!parsed.ok) {
    throw new GatewayError('malformed_response', 'Provider returned an unreadable JSON response.')
  }
  return parsed.value
}

/** Backwards-compatible wrapper returning the value or null. */
export async function fetchOptionalJson(
  url: string,
  signal: AbortSignal | undefined,
): Promise<unknown | null> {
  const result = await fetchOptionalJsonResult(url, signal)
  return result.state === 'available' ? result.value : null
}

export async function fetchChecked(url: string, init: RequestInit): Promise<Response> {
  if (!validateLocalEndpointUrl(url).ok) {
    throw new GatewayError('blocked_destination', 'Only loopback HTTP provider URLs are allowed.', {
      retryable: false,
    })
  }
  let response: Response
  try {
    response = await directFetch(url, { ...init, redirect: LOCAL_FETCH_REDIRECT })
  } catch (error) {
    if (isAbortError(error)) throw error
    throw new GatewayError('backend_unreachable', 'The configured provider is unreachable.', {
      retryable: true,
    })
  }
  if (isRedirectResponse(response)) {
    try {
      await response.body?.cancel()
    } catch {
 /* body already closed */
    }
    throw new GatewayError('redirect_blocked', REDIRECT_BLOCKED_MESSAGE, { retryable: false })
  }
  if (!response.ok) {
    try {
      await response.body?.cancel()
    } catch {
 /* body already closed */
    }
    if (response.status === 404) {
      throw new GatewayError('model_not_found', 'The requested model is not available.')
    }
    throw new GatewayError('upstream_http_error', `Provider returned HTTP ${response.status}.`, {
      retryable: response.status >= 500 || response.status === 429,
    })
  }
  return response
}
