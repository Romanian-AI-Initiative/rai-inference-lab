import type { IncomingMessage, ServerResponse } from 'node:http'
import { OLLAMA_PROBE, TOOL_GUARD_DECISIONS } from '../src/lib/toolGuard.ts'
import { DEFAULT_TOOL_GUARD_PDP_URL, type GatewayConfig, type ProviderConfig } from './config.ts'
import { GatewayError, type GatewayErrorCode } from './errors.ts'
import { readJsonBody, sendJson } from './http.ts'

const BODY_LIMITS = {
  toolGuardRequestBytes: 256 * 1024,
  promptCharacters: 8_000,
} as const

const TIMEOUTS_MS = {
  pdp: 2_500,
  ollamaTags: 10_000,
  ollamaChat: 180_000,
} as const

const JSON_HEADERS = {
  accept: 'application/json',
  contentType: 'application/json',
} as const

const ERROR_CODES = {
  invalidRequest: 'invalid_request',
  payloadTooLarge: 'payload_too_large',
  backendUnreachable: 'backend_unreachable',
  upstreamHttpError: 'upstream_http_error',
  malformedResponse: 'malformed_response',
  modelNotFound: 'model_not_found',
  capabilityMismatch: 'capability_mismatch',
  inferenceDisabled: 'inference_disabled',
  internalError: 'internal_error',
} as const satisfies Record<string, GatewayErrorCode>

const REQUEST_FIELDS = {
  tool: 'tool',
  arguments: 'arguments',
  model: 'model',
  prompt: 'prompt',
} as const

const PDP_PATHS = {
  health: '/health',
  policy: '/policy',
  validate: '/validate',
  validateBatch: '/validate_tool_calls',
} as const

const PDP_FIELDS = {
  result: 'result',
  policy: 'policy',
  results: 'results',
  decision: 'decision',
  toolCalls: 'tool_calls',
} as const

const OLLAMA_FIELDS = {
  message: 'message',
  content: 'content',
  toolCalls: 'tool_calls',
  function: 'function',
  name: 'name',
  arguments: 'arguments',
  id: 'id',
  models: 'models',
  capabilities: 'capabilities',
  toolCapability: 'tools',
  messages: 'messages',
  role: 'role',
  user: 'user',
  stream: 'stream',
} as const

const TOOL_SCHEMA_FIELDS = {
  type: 'type',
  name: 'name',
  properties: 'properties',
  required: 'required',
  items: 'items',
  enum: 'enum',
  pattern: 'pattern',
  minimum: 'minimum',
  maximum: 'maximum',
  minLengthSnake: 'min_length',
  maxLengthSnake: 'max_length',
  minItemsSnake: 'min_items',
  maxItemsSnake: 'max_items',
  minLengthCamel: 'minLength',
  maxLengthCamel: 'maxLength',
  minItemsCamel: 'minItems',
  maxItemsCamel: 'maxItems',
  function: 'function',
  parameters: 'parameters',
  description: 'description',
} as const

const TOOL_DESCRIPTIONS: Record<string, string> = {
  get_weather: 'Get the current weather for a city.',
  search_docs: 'Search the RAI inference lab documentation.',
  send_email: 'Send an email through the approved mail tool.',
}

const PROPERTY_DESCRIPTIONS: Record<string, string> = {
  city: 'City name, for example Bucharest.',
  units: 'Temperature unit.',
  query: 'Documentation search query.',
  limit: 'Maximum number of results.',
  to: 'Recipient email address.',
  subject: 'Email subject.',
  body: 'Plain-text email body.',
}

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pdpBaseUrl(config: GatewayConfig): string | null {
  if (config.toolGuardPdpUrl === undefined) return DEFAULT_TOOL_GUARD_PDP_URL
  return config.toolGuardPdpUrl
}

async function pdpFetch(
  config: GatewayConfig,
  path: string,
  init: RequestInit = {},
  timeoutMs: number = TIMEOUTS_MS.pdp,
): Promise<unknown> {
  const baseUrl = pdpBaseUrl(config)
  if (baseUrl === null) {
    throw new GatewayError(ERROR_CODES.backendUnreachable, 'Tool Guard policy service is disabled.')
  }

  let url: URL
  try {
    url = new URL(path, baseUrl)
  } catch {
    throw new GatewayError(ERROR_CODES.internalError, 'Invalid Tool Guard policy service URL.')
  }

  let response: Response
  try {
    response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    })
  } catch {
    throw new GatewayError(ERROR_CODES.backendUnreachable, 'Tool Guard policy service is unavailable.')
  }

  if (!response.ok) {
    throw new GatewayError(ERROR_CODES.upstreamHttpError, 'Tool Guard policy service returned an error.')
  }

  try {
    return await response.json()
  } catch {
    throw new GatewayError(ERROR_CODES.malformedResponse, 'Tool Guard policy service returned invalid JSON.')
  }
}

function pdpGet(config: GatewayConfig, path: string): Promise<unknown> {
  return pdpFetch(config, path, { method: 'GET', headers: { Accept: JSON_HEADERS.accept } })
}

function pdpPost(config: GatewayConfig, path: string, body: unknown): Promise<unknown> {
  return pdpFetch(config, path, {
    method: 'POST',
    headers: {
      Accept: JSON_HEADERS.accept,
      'Content-Type': JSON_HEADERS.contentType,
    },
    body: JSON.stringify(body),
  })
}

function requireExactKeys(body: unknown, keys: readonly string[], context: string): JsonRecord {
  if (!isRecord(body)) {
    throw new GatewayError(ERROR_CODES.invalidRequest, `${context} must be a JSON object.`)
  }
  const actual = Object.keys(body).sort()
  const expected = [...keys].sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new GatewayError(ERROR_CODES.invalidRequest, `${context} contains unsupported or missing fields.`)
  }
  return body
}

function requireString(body: JsonRecord, key: string, context: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GatewayError(ERROR_CODES.invalidRequest, `${context}.${key} must be a non-empty string.`)
  }
  return value
}

function descriptionForProperty(name: string): string | undefined {
  return PROPERTY_DESCRIPTIONS[name]
}

function mapPropertySchema(name: string, raw: unknown): JsonRecord {
  if (!isRecord(raw) || typeof raw[TOOL_SCHEMA_FIELDS.type] !== 'string') {
    throw new GatewayError(ERROR_CODES.malformedResponse, 'Tool policy contains an invalid property schema.')
  }

  const mapped: JsonRecord = { type: raw[TOOL_SCHEMA_FIELDS.type] }
  const description = descriptionForProperty(name)
  if (description !== undefined) mapped[TOOL_SCHEMA_FIELDS.description] = description

  const optionalPassThrough = [
    TOOL_SCHEMA_FIELDS.enum,
    TOOL_SCHEMA_FIELDS.pattern,
    TOOL_SCHEMA_FIELDS.minimum,
    TOOL_SCHEMA_FIELDS.maximum,
  ] as const
  for (const field of optionalPassThrough) {
    if (typeof raw[field] !== 'undefined') mapped[field] = raw[field]
  }
  if (typeof raw[TOOL_SCHEMA_FIELDS.minLengthSnake] === 'number') {
    mapped[TOOL_SCHEMA_FIELDS.minLengthCamel] = raw[TOOL_SCHEMA_FIELDS.minLengthSnake]
  }
  if (typeof raw[TOOL_SCHEMA_FIELDS.maxLengthSnake] === 'number') {
    mapped[TOOL_SCHEMA_FIELDS.maxLengthCamel] = raw[TOOL_SCHEMA_FIELDS.maxLengthSnake]
  }
  if (typeof raw[TOOL_SCHEMA_FIELDS.minItemsSnake] === 'number') {
    mapped[TOOL_SCHEMA_FIELDS.minItemsCamel] = raw[TOOL_SCHEMA_FIELDS.minItemsSnake]
  }
  if (typeof raw[TOOL_SCHEMA_FIELDS.maxItemsSnake] === 'number') {
    mapped[TOOL_SCHEMA_FIELDS.maxItemsCamel] = raw[TOOL_SCHEMA_FIELDS.maxItemsSnake]
  }

  if (raw[TOOL_SCHEMA_FIELDS.type] === 'array') {
    if (!isRecord(raw[TOOL_SCHEMA_FIELDS.items])) {
      throw new GatewayError(ERROR_CODES.malformedResponse, 'Array policy property is missing items.')
    }
    mapped[TOOL_SCHEMA_FIELDS.items] = mapPropertySchema(
      name,
      raw[TOOL_SCHEMA_FIELDS.items],
    )
  }

  if (raw[TOOL_SCHEMA_FIELDS.type] === 'object') {
    if (!isRecord(raw[TOOL_SCHEMA_FIELDS.properties])) {
      throw new GatewayError(ERROR_CODES.malformedResponse, 'Object policy property is missing properties.')
    }
    const properties: JsonRecord = {}
    for (const [propertyName, propertySchema] of Object.entries(
      raw[TOOL_SCHEMA_FIELDS.properties] as JsonRecord,
    )) {
      properties[propertyName] = mapPropertySchema(propertyName, propertySchema)
    }
    mapped[TOOL_SCHEMA_FIELDS.properties] = properties
    if (Array.isArray(raw[TOOL_SCHEMA_FIELDS.required])) {
      mapped[TOOL_SCHEMA_FIELDS.required] = raw[TOOL_SCHEMA_FIELDS.required]
    }
  }

  return mapped
}

export function buildOllamaTools(policy: unknown): Array<Record<string, unknown>> {
  if (!isRecord(policy)) {
    throw new GatewayError(ERROR_CODES.malformedResponse, 'Tool Guard policy is not an object.')
  }

  return Object.entries(policy).map(([name, rawTool]) => {
    if (!isRecord(rawTool) || !isRecord(rawTool[TOOL_SCHEMA_FIELDS.properties])) {
      throw new GatewayError(ERROR_CODES.malformedResponse, `Tool policy ${name} is invalid.`)
    }
    const sourceProperties = rawTool[TOOL_SCHEMA_FIELDS.properties] as JsonRecord
    const properties: JsonRecord = {}
    for (const [propertyName, propertySchema] of Object.entries(sourceProperties)) {
      properties[propertyName] = mapPropertySchema(propertyName, propertySchema)
    }
    const required = Array.isArray(rawTool[TOOL_SCHEMA_FIELDS.required])
      ? (rawTool[TOOL_SCHEMA_FIELDS.required] as unknown[]).filter(
          (entry): entry is string => typeof entry === 'string',
        )
      : []

    return {
      [TOOL_SCHEMA_FIELDS.type]: 'function',
      [TOOL_SCHEMA_FIELDS.function]: {
        [TOOL_SCHEMA_FIELDS.name]: name,
        [TOOL_SCHEMA_FIELDS.description]: TOOL_DESCRIPTIONS[name] ?? `Approved tool: ${name}`,
        [TOOL_SCHEMA_FIELDS.parameters]: {
          [TOOL_SCHEMA_FIELDS.type]: 'object',
          [TOOL_SCHEMA_FIELDS.properties]: properties,
          [TOOL_SCHEMA_FIELDS.required]: required,
        },
      },
    }
  })
}

function ollamaProvider(config: GatewayConfig): ProviderConfig {
  const provider = config.providers.find(
    (candidate) => candidate.id === OLLAMA_PROBE.providerId,
  )
  if (!provider) {
    throw new GatewayError(
      ERROR_CODES.backendUnreachable,
      'The live probe requires direct HTTP Ollama; private-socket deployments do not expose this diagnostic route.',
    )
  }
  return provider
}

async function assertOllamaToolModel(provider: ProviderConfig, model: string): Promise<void> {
  let payload: unknown
  try {
    const response = await fetch(new URL(OLLAMA_PROBE.tagsPath, provider.baseUrl), {
      method: 'GET',
      signal: AbortSignal.timeout(TIMEOUTS_MS.ollamaTags),
      redirect: 'error',
    })
    if (!response.ok) throw new Error(`tags HTTP ${response.status}`)
    payload = await response.json()
  } catch {
    throw new GatewayError(ERROR_CODES.backendUnreachable, 'Ollama model discovery is unavailable.')
  }

  if (!isRecord(payload) || !Array.isArray(payload[OLLAMA_FIELDS.models])) {
    throw new GatewayError(ERROR_CODES.malformedResponse, 'Ollama returned an invalid model list.')
  }
  const models = payload[OLLAMA_FIELDS.models] as unknown[]
  const modelRecord = models.find(
    (entry): entry is JsonRecord => isRecord(entry) && entry[OLLAMA_FIELDS.name] === model,
  )
  if (modelRecord === undefined) {
    throw new GatewayError(ERROR_CODES.modelNotFound, `Model ${model} is not available in Ollama.`)
  }
  const capabilities = modelRecord[OLLAMA_FIELDS.capabilities]
  if (Array.isArray(capabilities) && !capabilities.includes(OLLAMA_FIELDS.toolCapability)) {
    throw new GatewayError(
      ERROR_CODES.capabilityMismatch,
      `Model ${model} does not advertise tool support.`,
    )
  }
}

async function callOllamaForToolCall(
  provider: ProviderConfig,
  model: string,
  prompt: string,
  tools: Array<Record<string, unknown>>,
): Promise<{ toolCalls: unknown[]; content: string; latencyMs: number }> {
  const startedAt = Date.now()
  let response: Response
  try {
    response = await fetch(new URL(OLLAMA_PROBE.chatPath, provider.baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': JSON_HEADERS.contentType,
        Accept: JSON_HEADERS.accept,
      },
      body: JSON.stringify({
        model,
        [OLLAMA_FIELDS.messages]: [
          { [OLLAMA_FIELDS.role]: OLLAMA_FIELDS.user, [OLLAMA_FIELDS.content]: prompt },
        ],
        tools,
        [OLLAMA_FIELDS.stream]: false,
      }),
      signal: AbortSignal.timeout(TIMEOUTS_MS.ollamaChat),
      redirect: 'error',
    })
  } catch {
    throw new GatewayError(ERROR_CODES.backendUnreachable, 'Ollama chat request failed.')
  }

  if (!response.ok) {
    throw new GatewayError(ERROR_CODES.upstreamHttpError, 'Ollama rejected the tool-call probe request.')
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new GatewayError(ERROR_CODES.malformedResponse, 'Ollama returned invalid JSON for the tool probe.')
  }

  if (!isRecord(payload) || !isRecord(payload[OLLAMA_FIELDS.message])) {
    throw new GatewayError(ERROR_CODES.malformedResponse, 'Ollama tool probe response is missing a message.')
  }

  const message = payload[OLLAMA_FIELDS.message] as JsonRecord
  const rawCalls = Array.isArray(message[OLLAMA_FIELDS.toolCalls])
    ? (message[OLLAMA_FIELDS.toolCalls] as unknown[])
    : []
  const content = typeof message[OLLAMA_FIELDS.content] === 'string'
    ? (message[OLLAMA_FIELDS.content] as string)
    : ''
  return { toolCalls: rawCalls, content, latencyMs: Date.now() - startedAt }
}

function normaliseToolCalls(rawCalls: unknown[]): Array<Record<string, unknown>> {
  return rawCalls.map((call, index) => {
    if (!isRecord(call)) {
      return {
        [OLLAMA_FIELDS.id]: `call_${index}`,
        [OLLAMA_FIELDS.name]: null,
        [OLLAMA_FIELDS.arguments]: null,
      }
    }
    const functionRecord = isRecord(call[OLLAMA_FIELDS.function])
      ? (call[OLLAMA_FIELDS.function] as JsonRecord)
      : call
    return {
      [OLLAMA_FIELDS.id]:
        typeof call[OLLAMA_FIELDS.id] === 'string'
          ? call[OLLAMA_FIELDS.id]
          : `call_${index}`,
      [OLLAMA_FIELDS.name]:
        typeof functionRecord[OLLAMA_FIELDS.name] === 'string'
          ? functionRecord[OLLAMA_FIELDS.name]
          : null,
      [OLLAMA_FIELDS.arguments]: OLLAMA_FIELDS.arguments in functionRecord
        ? functionRecord[OLLAMA_FIELDS.arguments]
        : null,
    }
  })
}

export async function handleToolGuardValidate(
  req: IncomingMessage,
  res: ServerResponse,
  cors: Record<string, string>,
  config: GatewayConfig,
): Promise<void> {
  const body = requireExactKeys(
    await readJsonBody(req, BODY_LIMITS.toolGuardRequestBytes, true),
    [REQUEST_FIELDS.tool, REQUEST_FIELDS.arguments],
    'Validation request',
  )
  // readJsonBody(strict=true) parsed the body with parseStrictProviderJson,
  // which converts integer literals above Number.MAX_SAFE_INTEGER to IEEE-754
  // doubles. The validator's default max_integer_abs (2^53 - 1) still denies
  // every such value, because post-rounding values stay >= 2^53. Opting out of
  // that cap (None) is only safe for Python-only call paths.
  const payload = await pdpPost(config, PDP_PATHS.validate, {
    [REQUEST_FIELDS.tool]: body[REQUEST_FIELDS.tool],
    [REQUEST_FIELDS.arguments]: body[REQUEST_FIELDS.arguments],
  })
  if (!isRecord(payload) || !isRecord(payload[PDP_FIELDS.result])) {
    throw new GatewayError(ERROR_CODES.malformedResponse, 'Policy service returned an invalid result.')
  }
  sendJson(res, 200, { [PDP_FIELDS.result]: payload[PDP_FIELDS.result] }, cors)
}

export async function handleToolGuardProbe(
  req: IncomingMessage,
  res: ServerResponse,
  cors: Record<string, string>,
  config: GatewayConfig,
): Promise<void> {
  if (!config.inferenceEnabled) {
    throw new GatewayError(
      ERROR_CODES.inferenceDisabled,
      'Enable gateway inference before running a model probe.',
    )
  }

  const body = requireExactKeys(
    await readJsonBody(req, BODY_LIMITS.toolGuardRequestBytes, true),
    [REQUEST_FIELDS.model, REQUEST_FIELDS.prompt],
    'Tool probe request',
  )
  const modelRef = requireString(body, REQUEST_FIELDS.model, 'Tool probe request')
  const prompt = requireString(body, REQUEST_FIELDS.prompt, 'Tool probe request')
  if (prompt.length > BODY_LIMITS.promptCharacters) {
    throw new GatewayError(
      ERROR_CODES.invalidRequest,
      `Prompt must not exceed ${BODY_LIMITS.promptCharacters} characters.`,
    )
  }
  if (!modelRef.startsWith(OLLAMA_PROBE.modelPrefix)) {
    throw new GatewayError(
      ERROR_CODES.invalidRequest,
      `The live probe currently supports ${OLLAMA_PROBE.modelPrefix}<model> refs only.`,
    )
  }
  const model = modelRef.slice(OLLAMA_PROBE.modelPrefix.length)
  if (model === '') {
    throw new GatewayError(ERROR_CODES.invalidRequest, 'Model reference is missing the Ollama tag.')
  }
  if (config.allowedModels !== null && !config.allowedModels.includes(modelRef)) {
    throw new GatewayError(ERROR_CODES.modelNotFound, 'The requested model is not available.')
  }

  const provider = ollamaProvider(config)
  const policyPayload = await pdpGet(config, PDP_PATHS.policy)
  const policy = isRecord(policyPayload) ? policyPayload[PDP_FIELDS.policy] : null
  const tools = buildOllamaTools(policy)

  await assertOllamaToolModel(provider, model)
  const ollama = await callOllamaForToolCall(provider, model, prompt, tools)

  if (ollama.toolCalls.length === 0) {
    sendJson(res, 200, {
      model: modelRef,
      toolCalls: [],
      decision: null,
      results: [],
      content: ollama.content,
      ollamaLatencyMs: ollama.latencyMs,
      pdpLatencyMs: 0,
    }, cors)
    return
  }

  const pdpStartedAt = Date.now()
  const validationPayload = await pdpPost(config, PDP_PATHS.validateBatch, {
    [PDP_FIELDS.toolCalls]: ollama.toolCalls,
  })
  const pdpLatencyMs = Date.now() - pdpStartedAt
  if (!isRecord(validationPayload) || !Array.isArray(validationPayload[PDP_FIELDS.results])) {
    throw new GatewayError(ERROR_CODES.malformedResponse, 'Policy service returned invalid batch results.')
  }

  sendJson(res, 200, {
    model: modelRef,
    toolCalls: normaliseToolCalls(ollama.toolCalls),
    decision:
      typeof validationPayload[PDP_FIELDS.decision] === 'string'
        ? validationPayload[PDP_FIELDS.decision]
        : TOOL_GUARD_DECISIONS.deny,
    results: validationPayload[PDP_FIELDS.results],
    content: ollama.content,
    ollamaLatencyMs: ollama.latencyMs,
    pdpLatencyMs,
  }, cors)
}
