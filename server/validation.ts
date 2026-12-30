import { GatewayError } from './errors.ts'

export const REQUEST_LIMITS = {
  maxMessages: 50,
  maxMessageChars: 8000,
  maxTotalChars: 32000,
  maxModelRefChars: 200,
  minTemperature: 0,
  maxTemperature: 2,
  minTopP: 0,
  maxTopP: 1,
  minMaxTokens: 128,
  maxMaxTokens: 4096,
  defaultTemperature: 0.7,
  defaultTopP: 0.9,
  defaultMaxTokens: 1024,
  defaultCompletionMaxNewTokens: 128,
  maxSeed: 2147483647,
} as const

export type ChatRole = 'user' | 'assistant' | 'system'

export interface ChatMessage {
  role: ChatRole
  content: string
}

export interface GenerationParams {
  temperature: number
  topP: number
  maxTokens: number
 /** Optional deterministic sampling seed (integer 0..2147483647); omitted by default. */
  seed?: number
}

export interface NormalisedChatRequest {
  model: string
  messages: ChatMessage[]
  params: GenerationParams
}

export interface NormalisedCompletionRequest {
  model: string
  prompt: string
  params: GenerationParams
}

export interface ValidationLimits {
 /** Hard ceiling for params.maxTokens (server-side cap). */
  maxOutputTokens?: number
 /** Value applied when params.maxTokens is omitted. */
  defaultMaxTokens?: number
}

function fail(message: string): never {
  throw new GatewayError('invalid_request', message)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isChatRole(value: unknown): value is ChatRole {
  return value === 'user' || value === 'assistant' || value === 'system'
}

const TOP_LEVEL_KEYS = new Set(['model', 'messages', 'params'])
const LAB_KEYS = new Set(['model', 'prompt', 'params'])
const PARAM_KEYS = new Set(['temperature', 'topP', 'maxTokens', 'seed'])

function validateModelRef(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.length > REQUEST_LIMITS.maxModelRefChars
  ) {
    fail(`model must be a non-empty string of at most ${REQUEST_LIMITS.maxModelRefChars} characters.`)
  }
  if (!/^[a-z0-9-]+:.+$/.test(value)) {
    fail('model must use the namespaced form provider:model.')
  }
  return value
}

function validateParams(rawParams: unknown, limits: ValidationLimits): GenerationParams {
  let paramsInput: Record<string, unknown> = {}
  if (rawParams !== undefined) {
    if (!isPlainObject(rawParams)) fail('params must be an object.')
    for (const key of Object.keys(rawParams)) {
      if (!PARAM_KEYS.has(key)) fail(`Unknown params field: ${key}.`)
    }
    paramsInput = rawParams
  }

  const temperature = paramsInput.temperature ?? REQUEST_LIMITS.defaultTemperature
  if (
    typeof temperature !== 'number' ||
    !Number.isFinite(temperature) ||
    temperature < REQUEST_LIMITS.minTemperature ||
    temperature > REQUEST_LIMITS.maxTemperature
  ) {
    fail(
      `params.temperature must be a finite number between ${REQUEST_LIMITS.minTemperature} and ${REQUEST_LIMITS.maxTemperature}.`,
    )
  }

  const topP = paramsInput.topP ?? REQUEST_LIMITS.defaultTopP
  if (
    typeof topP !== 'number' ||
    !Number.isFinite(topP) ||
    topP < REQUEST_LIMITS.minTopP ||
    topP > REQUEST_LIMITS.maxTopP
  ) {
    fail(
      `params.topP must be a finite number between ${REQUEST_LIMITS.minTopP} and ${REQUEST_LIMITS.maxTopP}.`,
    )
  }

  const maxAllowedTokens = Math.min(
    REQUEST_LIMITS.maxMaxTokens,
    limits.maxOutputTokens ?? REQUEST_LIMITS.maxMaxTokens,
  )
  let maxTokens: number
  if (paramsInput.maxTokens === undefined) {
    maxTokens = Math.min(limits.defaultMaxTokens ?? REQUEST_LIMITS.defaultMaxTokens, maxAllowedTokens)
  } else {
    const candidate = paramsInput.maxTokens
    if (
      typeof candidate !== 'number' ||
      !Number.isInteger(candidate) ||
      candidate < REQUEST_LIMITS.minMaxTokens ||
      candidate > maxAllowedTokens
    ) {
      fail(
        `params.maxTokens must be an integer between ${REQUEST_LIMITS.minMaxTokens} and ${maxAllowedTokens}.`,
      )
    }
    maxTokens = candidate
  }

  let seed: number | undefined
  if (paramsInput.seed !== undefined) {
    const candidate = paramsInput.seed
    if (
      typeof candidate !== 'number' ||
      !Number.isInteger(candidate) ||
      candidate < 0 ||
      candidate > REQUEST_LIMITS.maxSeed
    ) {
      fail(`params.seed must be an integer between 0 and ${REQUEST_LIMITS.maxSeed}.`)
    }
    seed = candidate
  }

  return seed === undefined
    ? { temperature, topP, maxTokens }
    : { temperature, topP, maxTokens, seed }
}

export function validateChatRequest(input: unknown, limits: ValidationLimits = {}): NormalisedChatRequest {
  if (!isPlainObject(input)) fail('Request body must be a JSON object.')
  for (const key of Object.keys(input)) {
    if (!TOP_LEVEL_KEYS.has(key)) fail(`Unknown field: ${key}.`)
  }

  const model = validateModelRef(input.model)

  const rawMessages = input.messages
  if (
    !Array.isArray(rawMessages) ||
    rawMessages.length === 0 ||
    rawMessages.length > REQUEST_LIMITS.maxMessages
  ) {
    fail(`messages must contain between 1 and ${REQUEST_LIMITS.maxMessages} items.`)
  }
  let totalChars = 0
  const messages: ChatMessage[] = []
  for (const rawMessage of rawMessages) {
    if (!isPlainObject(rawMessage)) fail('Each message must be an object.')
    for (const key of Object.keys(rawMessage)) {
      if (key !== 'role' && key !== 'content') fail('Messages only accept role and content.')
    }
    if (!isChatRole(rawMessage.role)) fail('Message role must be user, assistant or system.')
    const content = rawMessage.content
    if (
      typeof content !== 'string' ||
      content.trim() === '' ||
      content.length > REQUEST_LIMITS.maxMessageChars
    ) {
      fail(`Message content must be 1..${REQUEST_LIMITS.maxMessageChars} characters.`)
    }
    totalChars += content.length
    messages.push({ role: rawMessage.role, content })
  }
  if (totalChars > REQUEST_LIMITS.maxTotalChars) {
    fail(`Total message content must not exceed ${REQUEST_LIMITS.maxTotalChars} characters.`)
  }
  if (messages[messages.length - 1].role !== 'user') {
    fail('The final message must have role "user".')
  }

  return { model, messages, params: validateParams(input.params, limits) }
}

/**
 * Advanced Lab requests carry a single prompt plus bounded generation
 * parameters. They are normalised into the same request shape as AI Chat so
 * the same validated streaming pipeline, limits and telemetry apply.
 */
export function validateLabRequest(input: unknown, limits: ValidationLimits = {}): NormalisedChatRequest {
  if (!isPlainObject(input)) fail('Request body must be a JSON object.')
  for (const key of Object.keys(input)) {
    if (!LAB_KEYS.has(key)) fail(`Unknown field: ${key}.`)
  }

  const model = validateModelRef(input.model)
  const prompt = input.prompt
  if (
    typeof prompt !== 'string' ||
    prompt.trim() === '' ||
    prompt.length > REQUEST_LIMITS.maxMessageChars
  ) {
    fail(`prompt must be a non-empty string of at most ${REQUEST_LIMITS.maxMessageChars} characters.`)
  }
  const params = validateParams(input.params, limits)

  return { model, messages: [{ role: 'user', content: prompt }], params }
}


const COMPLETION_KEYS = new Set(['model', 'prompt', 'parameters'])
const COMPLETION_PARAMETER_KEYS = new Set(['max_new_tokens', 'temperature', 'top_p', 'seed'])

/**
 * Validates a raw base-model text-completion request.
 *
 * Canonical schema:
 *   { model, prompt, parameters?: { max_new_tokens, temperature, top_p, seed } }
 *
 * The prompt is preserved byte-for-byte (including leading/trailing
 * whitespace) because whitespace is part of a completion prefix; it is only
 * required to be non-empty after trim. The prompt is never converted into
 * chat messages and no system instruction is injected.
 */
export function validateCompletionRequest(
  input: unknown,
  limits: ValidationLimits = {},
): NormalisedCompletionRequest {
  if (!isPlainObject(input)) fail('Request body must be a JSON object.')
  for (const key of Object.keys(input)) {
    if (!COMPLETION_KEYS.has(key)) fail(`Unknown field: ${key}.`)
  }

  const model = validateModelRef(input.model)
  const prompt = input.prompt
  if (
    typeof prompt !== 'string' ||
    prompt.trim() === '' ||
    prompt.length > REQUEST_LIMITS.maxMessageChars
  ) {
    fail(`prompt must be a non-empty string of at most ${REQUEST_LIMITS.maxMessageChars} characters.`)
  }

  if (/[\uD800-\uDFFF]/u.test(prompt)) fail('prompt must contain valid Unicode.')
  let parametersInput: Record<string, unknown> = {}
  if (input.parameters !== undefined) {
    if (!isPlainObject(input.parameters)) fail('parameters must be an object.')
    for (const key of Object.keys(input.parameters)) {
      if (!COMPLETION_PARAMETER_KEYS.has(key)) fail(`Unknown parameters field: ${key}.`)
    }
    parametersInput = input.parameters
  }

  const temperature = parametersInput.temperature !== undefined ? parametersInput.temperature : REQUEST_LIMITS.defaultTemperature
  if (
    typeof temperature !== 'number' ||
    !Number.isFinite(temperature) ||
    temperature < REQUEST_LIMITS.minTemperature ||
    temperature > REQUEST_LIMITS.maxTemperature
  ) {
    fail(
      `parameters.temperature must be a finite number between ${REQUEST_LIMITS.minTemperature} and ${REQUEST_LIMITS.maxTemperature}.`,
    )
  }

  const topP = parametersInput.top_p !== undefined ? parametersInput.top_p : REQUEST_LIMITS.defaultTopP
  if (
    typeof topP !== 'number' ||
    !Number.isFinite(topP) ||
    topP < REQUEST_LIMITS.minTopP ||
    topP > REQUEST_LIMITS.maxTopP
  ) {
    fail(
      `parameters.top_p must be a finite number between ${REQUEST_LIMITS.minTopP} and ${REQUEST_LIMITS.maxTopP}.`,
    )
  }

  const maxAllowedTokens = Math.min(
    REQUEST_LIMITS.maxMaxTokens,
    limits.maxOutputTokens ?? REQUEST_LIMITS.maxMaxTokens,
  )
  let maxNewTokens: number
  if (parametersInput.max_new_tokens === undefined) {
    maxNewTokens = Math.min(
      REQUEST_LIMITS.defaultCompletionMaxNewTokens,
      maxAllowedTokens,
    )
  } else {
    const candidate = parametersInput.max_new_tokens
    if (
      typeof candidate !== 'number' ||
      !Number.isInteger(candidate) ||
      candidate < 1 ||
      candidate > maxAllowedTokens
    ) {
      fail(`parameters.max_new_tokens must be an integer between 1 and ${maxAllowedTokens}.`)
    }
    maxNewTokens = candidate
  }

  let seed: number | undefined
  if (parametersInput.seed !== undefined) {
    const candidate = parametersInput.seed
    if (
      typeof candidate !== 'number' ||
      !Number.isInteger(candidate) ||
      candidate < 0 ||
      candidate > REQUEST_LIMITS.maxSeed
    ) {
      fail(`parameters.seed must be an integer between 0 and ${REQUEST_LIMITS.maxSeed}.`)
    }
    seed = candidate
  }

  const params: GenerationParams =
    seed === undefined
      ? { temperature, topP, maxTokens: maxNewTokens }
      : { temperature, topP, maxTokens: maxNewTokens, seed }
  return { model, prompt, params }
}
