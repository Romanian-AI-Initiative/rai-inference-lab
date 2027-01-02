/**
 * Strict provider JSON parser.
 *
 * JavaScript JSON.parse silently keeps the last value for duplicate object
 * keys and rounds numeric literals to IEEE doubles. For residency-relevant
 * provider metadata this can hide contradictory fields (e.g. duplicate "state"
 * or "loaded_instances" members) or accept imprecise/out-of-range context
 * values. This parser:
 * - rejects ANY duplicate object member (decoded key) at any nesting level,
 * regardless of order;
 * - validates residency-relevant context numbers lexically as positive safe
 * integer literals within MAX_CONTEXT_TOKENS (rejecting exponents, fractions,
 * negative/zero and out-of-range values before lossy conversion);
 * - rejects invalid/non-finite numbers, deep nesting and oversized payloads;
 * - never includes payload content in error reasons.
 */

export const MAX_CONTEXT_TOKENS = 100_000_000
const MAX_JSON_DEPTH = 100
const MAX_JSON_CHARS = 16 * 1024 * 1024

const CONTEXT_NUMBER_KEYS = new Set([
  'context_length',
  'loaded_context_length',
  'max_context_length',
])

/** True only for positive safe integers within the residency context bound. */
export function isPositiveContextInteger(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_CONTEXT_TOKENS
  )
}

export type StrictJsonResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: string }

class StrictJsonError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'StrictJsonError'
  }
}

interface ParserState {
  text: string
  index: number
}

function fail(reason: string): never {
  throw new StrictJsonError(reason)
}

function skipWhitespace(state: ParserState): void {
  const text = state.text
  while (state.index < text.length) {
    const code = text.charCodeAt(state.index)
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) state.index += 1
    else break
  }
}

function parseJsonString(state: ParserState): string {
  const text = state.text
  const start = state.index
  state.index += 1 // opening quote
  while (state.index < text.length) {
    const char = text[state.index]
    const code = text.charCodeAt(state.index)
    if (char === '"') {
      state.index += 1
      const raw = text.slice(start, state.index)
      try {
        return JSON.parse(raw) as string
      } catch {
        fail('invalid JSON string')
      }
    }
    if (code < 0x20) fail('invalid JSON string control character')
    if (char === '\\') {
      state.index += 1
      if (state.index >= text.length) fail('invalid JSON escape')
      const escape = text[state.index]
      if (escape === 'u') {
        if (!/^[0-9a-fA-F]{4}$/.test(text.slice(state.index + 1, state.index + 5))) {
          fail('invalid JSON unicode escape')
        }
        state.index += 5
      } else if ('"\\/bfnrt'.includes(escape)) {
        state.index += 1
      } else {
        fail('invalid JSON escape')
      }
    } else {
      state.index += 1
    }
  }
  return fail('unterminated JSON string')
}

function parseJsonNumber(state: ParserState, contextKey: string | null): number {
  const text = state.text
  const start = state.index
  if (text[state.index] === '-') state.index += 1
  if (text[state.index] === '0') {
    state.index += 1
  } else if (text[state.index] >= '1' && text[state.index] <= '9') {
    while (state.index < text.length && text[state.index] >= '0' && text[state.index] <= '9') {
      state.index += 1
    }
  } else {
    fail('invalid JSON number')
  }
  const hasFraction = text[state.index] === '.'
  if (hasFraction) {
    state.index += 1
    if (!(text[state.index] >= '0' && text[state.index] <= '9')) fail('invalid JSON number')
    while (state.index < text.length && text[state.index] >= '0' && text[state.index] <= '9') {
      state.index += 1
    }
  }
  const hasExponent = text[state.index] === 'e' || text[state.index] === 'E'
  if (hasExponent) {
    state.index += 1
    if (text[state.index] === '+' || text[state.index] === '-') state.index += 1
    if (!(text[state.index] >= '0' && text[state.index] <= '9')) fail('invalid JSON number')
    while (state.index < text.length && text[state.index] >= '0' && text[state.index] <= '9') {
      state.index += 1
    }
  }
  const token = text.slice(start, state.index)
  if (contextKey !== null && CONTEXT_NUMBER_KEYS.has(contextKey)) {
 // Context numbers must be canonical positive integer literals without
 // fraction/exponent lexical forms, safe and bounded.
    if (hasFraction || hasExponent || !/^[1-9]\d*$/.test(token)) {
      fail('invalid context numeric literal')
    }
    const value = Number(token)
    if (!isPositiveContextInteger(value)) fail('out-of-range context numeric value')
    return value
  }
  // Non-context numeric literals are converted to IEEE-754 doubles here, so
  // integer literals above 2^53 - 1 lose their exact value. Callers that need
  // exact integers (e.g. the tool-call validator) enforce their own 2^53 - 1
  // cap downstream; a rounded value can never fall back below that cap.
  const value = Number(token)
  if (!Number.isFinite(value)) fail('non-finite JSON number')
  return value
}

function parseJsonValue(state: ParserState, depth: number, contextKey: string | null): unknown {
  if (depth > MAX_JSON_DEPTH) fail('JSON nesting too deep')
  skipWhitespace(state)
  const text = state.text
  const char = text[state.index]
  if (char === undefined) return fail('unexpected end of JSON')
  if (char === '{') return parseJsonObject(state, depth + 1)
  if (char === '[') return parseJsonArray(state, depth + 1)
  if (char === '"') return parseJsonString(state)
  if (char === '-' || (char >= '0' && char <= '9')) return parseJsonNumber(state, contextKey)
  if (text.startsWith('true', state.index)) {
    state.index += 4
    return true
  }
  if (text.startsWith('false', state.index)) {
    state.index += 5
    return false
  }
  if (text.startsWith('null', state.index)) {
    state.index += 4
    return null
  }
  return fail('invalid JSON value')
}

function parseJsonObject(state: ParserState, depth: number): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  const seenKeys = new Set<string>()
  state.index += 1 // {
  skipWhitespace(state)
  if (state.text[state.index] === '}') {
    state.index += 1
    return result
  }
  while (true) {
    skipWhitespace(state)
    if (state.text[state.index] !== '"') fail('invalid JSON object key')
    const key = parseJsonString(state)
    if (seenKeys.has(key)) fail('duplicate JSON member')
    seenKeys.add(key)
    skipWhitespace(state)
    if (state.text[state.index] !== ':') fail('invalid JSON object')
    state.index += 1
    const value = parseJsonValue(state, depth, key)
    Object.defineProperty(result, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
    skipWhitespace(state)
    const next = state.text[state.index]
    if (next === ',') {
      state.index += 1
      continue
    }
    if (next === '}') {
      state.index += 1
      return result
    }
    return fail('invalid JSON object')
  }
}

function parseJsonArray(state: ParserState, depth: number): unknown[] {
  const result: unknown[] = []
  state.index += 1 // [
  skipWhitespace(state)
  if (state.text[state.index] === ']') {
    state.index += 1
    return result
  }
  while (true) {
    const value = parseJsonValue(state, depth, null)
    result.push(value)
    skipWhitespace(state)
    const next = state.text[state.index]
    if (next === ',') {
      state.index += 1
      continue
    }
    if (next === ']') {
      state.index += 1
      return result
    }
    return fail('invalid JSON array')
  }
}

/**
 * Parses provider JSON while rejecting duplicate object members and invalid
 * residency-context numeric literals before lossy JavaScript conversion.
 */
export function parseStrictProviderJson(text: string): StrictJsonResult {
  if (typeof text !== 'string') return { ok: false, reason: 'invalid JSON input' }
  if (text.length === 0) return { ok: false, reason: 'empty JSON input' }
  if (text.length > MAX_JSON_CHARS) return { ok: false, reason: 'JSON payload too large' }
  const state: ParserState = { text, index: 0 }
  try {
    const value = parseJsonValue(state, 0, null)
    skipWhitespace(state)
    if (state.index !== text.length) return { ok: false, reason: 'trailing JSON content' }
    return { ok: true, value }
  } catch (error) {
    if (error instanceof StrictJsonError) return { ok: false, reason: error.message }
    return { ok: false, reason: 'invalid JSON' }
  }
}
