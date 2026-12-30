import assert from 'node:assert/strict'
import test from 'node:test'
import {
  defaultAllowedOrigins,
  loadConfigFromEnv,
  validateProviderBaseUrl,
} from '../server/config.ts'
import { GatewayError } from '../server/errors.ts'
import { REQUEST_LIMITS, validateChatRequest, validateLabRequest } from '../server/validation.ts'

function validInput(): Record<string, unknown> {
  return {
    model: 'ollama:llama3:8b',
    messages: [{ role: 'user', content: 'Hello' }],
  }
}

function expectInvalid(input: unknown, pattern?: RegExp): void {
  assert.throws(
    () => validateChatRequest(input),
    (error: unknown) => {
      assert.ok(error instanceof GatewayError)
      assert.equal(error.code, 'invalid_request')
      if (pattern !== undefined) assert.match(error.message, pattern)
      return true
    },
  )
}

test('validateChatRequest applies documented defaults when params are omitted', () => {
  const result = validateChatRequest(validInput())
  assert.equal(result.model, 'ollama:llama3:8b')
  assert.deepEqual(result.params, { temperature: 0.7, topP: 0.9, maxTokens: 1024 })
})

test('validateChatRequest accepts boundary parameter values', () => {
  const low = validateChatRequest({
    ...validInput(),
    params: { temperature: 0, topP: 0, maxTokens: 128 },
  })
  assert.deepEqual(low.params, { temperature: 0, topP: 0, maxTokens: 128 })

  const high = validateChatRequest({
    ...validInput(),
    params: { temperature: 2, topP: 1, maxTokens: 4096 },
  })
  assert.deepEqual(high.params, { temperature: 2, topP: 1, maxTokens: 4096 })
})

test('validateChatRequest accepts multi-turn conversation ending in a user message', () => {
  const result = validateChatRequest({
    model: 'ollama:llama3:8b',
    messages: [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello' },
      { role: 'user', content: 'Again' },
    ],
  })
  assert.equal(result.messages.length, 4)
})

test('validateChatRequest rejects non-object bodies and unknown top-level fields', () => {
  expectInvalid(null)
  expectInvalid([])
  expectInvalid('text')
  expectInvalid({ ...validInput(), url: 'http://example.com' }, /Unknown field: url/)
  expectInvalid({ ...validInput(), baseUrl: 'http://127.0.0.1:9999' }, /Unknown field: baseUrl/)
  expectInvalid({ ...validInput(), provider: 'ollama' }, /Unknown field: provider/)
})

test('validateChatRequest rejects malformed or overly long model identifiers', () => {
  expectInvalid({ ...validInput(), model: '' }, /model/)
  expectInvalid({ ...validInput(), model: 'no-provider-prefix' }, /namespaced/)
  expectInvalid({ ...validInput(), model: `ollama:${'x'.repeat(REQUEST_LIMITS.maxModelRefChars)}` }, /at most/)
})

test('validateChatRequest rejects malformed message arrays', () => {
  expectInvalid({ ...validInput(), messages: [] }, /between 1 and/)
  expectInvalid({ ...validInput(), messages: 'hello' }, /between 1 and/)
  expectInvalid({ ...validInput(), messages: [{ role: 'user', content: 'x' }, { role: 'user', content: 'y' }], extra: 1 }, /Unknown field/)
  expectInvalid({
    ...validInput(),
    messages: Array.from({ length: REQUEST_LIMITS.maxMessages + 1 }, () => ({ role: 'user', content: 'x' })),
  }, /between 1 and/)
  expectInvalid({ ...validInput(), messages: [{ role: 'tool', content: 'x' }] }, /role/)
  expectInvalid({ ...validInput(), messages: [{ role: 'user', content: '   ' }] }, /Message content/)
  expectInvalid({ ...validInput(), messages: [{ role: 'user', content: 'x'.repeat(REQUEST_LIMITS.maxMessageChars + 1) }] }, /Message content/)
  expectInvalid({ ...validInput(), messages: [{ role: 'user', content: 'x', name: 'injected' }] }, /role and content/)
  expectInvalid({ ...validInput(), messages: [{ role: 'assistant', content: 'Done' }] }, /final message must have role "user"/)
  expectInvalid(
    {
      model: 'ollama:llama3:8b',
      messages: [
        { role: 'user', content: 'x'.repeat(8000) },
        { role: 'assistant', content: 'y'.repeat(8000) },
        { role: 'user', content: 'z'.repeat(8000) },
        { role: 'assistant', content: 'w'.repeat(8000) },
        { role: 'user', content: 'v'.repeat(8000) },
      ],
    },
    /Total message content/,
  )
})

test('validateChatRequest rejects invalid parameters', () => {
  expectInvalid({ ...validInput(), params: 'x' }, /params must be an object/)
  expectInvalid({ ...validInput(), params: { repetitionPenalty: 1.1 } }, /Unknown params field: repetitionPenalty/)
  expectInvalid({ ...validInput(), params: { temperature: 2.01 } }, /temperature/)
  expectInvalid({ ...validInput(), params: { temperature: -0.01 } }, /temperature/)
  expectInvalid({ ...validInput(), params: { temperature: Number.NaN } }, /temperature/)
  expectInvalid({ ...validInput(), params: { temperature: Number.POSITIVE_INFINITY } }, /temperature/)
  expectInvalid({ ...validInput(), params: { temperature: '0.7' } }, /temperature/)
  expectInvalid({ ...validInput(), params: { topP: 1.01 } }, /topP/)
  expectInvalid({ ...validInput(), params: { topP: -0.1 } }, /topP/)
  expectInvalid({ ...validInput(), params: { maxTokens: 127 } }, /maxTokens/)
  expectInvalid({ ...validInput(), params: { maxTokens: 4097 } }, /maxTokens/)
  expectInvalid({ ...validInput(), params: { maxTokens: 256.5 } }, /maxTokens/)
  expectInvalid({ ...validInput(), params: { maxTokens: '1024' } }, /maxTokens/)
})

test('validateProviderBaseUrl accepts only the explicit loopback allowlist', () => {
  assert.equal(validateProviderBaseUrl('ollama', 'http://127.0.0.1:11434'), 'http://127.0.0.1:11434')
  assert.equal(validateProviderBaseUrl('ollama', 'http://127.0.0.1:11434/'), 'http://127.0.0.1:11434')
  assert.equal(validateProviderBaseUrl('lmstudio', 'http://127.0.0.1:1234/v1'), 'http://127.0.0.1:1234/v1')
  assert.equal(validateProviderBaseUrl('lmstudio', 'http://127.0.0.1:1234/v1/'), 'http://127.0.0.1:1234/v1')
})

test('validateProviderBaseUrl rejects external hosts, non-loopback schemes and path tricks', () => {
  const rejected: Array<[('ollama' | 'lmstudio'), string]> = [
    ['ollama', 'http://example.com:11434'],
    ['ollama', 'https://127.0.0.1:11434'],
    ['ollama', 'http://127.0.0.1.evil.example:11434'],
    ['ollama', 'http://localhost:11434'],
    ['ollama', 'http://[::1]:11434'],
    ['ollama', 'http://192.168.1.10:11434'],
    ['ollama', 'http://user:pass@127.0.0.1:11434'],
    ['ollama', 'http://127.0.0.1:11434?x=1'],
    ['ollama', 'http://127.0.0.1:11434#frag'],
    ['ollama', 'http://127.0.0.1'],
    ['ollama', 'http://127.0.0.1:11434/v1'],
    ['ollama', 'file:///etc/passwd'],
    ['ollama', 'not a url'],
    ['lmstudio', 'http://127.0.0.1:1234'],
    ['lmstudio', 'http://127.0.0.1:1234/v2'],
    ['lmstudio', 'http://127.0.0.1:1234/v1/../../admin'],
  ]
  for (const [id, url] of rejected) {
    assert.throws(() => validateProviderBaseUrl(id, url), `expected rejection for ${url}`)
  }
})

test('loadConfigFromEnv defaults are safe: loopback port, inference disabled, fixed providers', () => {
  const config = loadConfigFromEnv({})
  assert.equal(config.port, 8787)
  assert.equal(config.inferenceEnabled, false)
  assert.deepEqual(config.providers, [
    { id: 'ollama', baseUrl: 'http://127.0.0.1:11434' },
    { id: 'lmstudio', baseUrl: 'http://127.0.0.1:1234/v1' },
  ])
  assert.deepEqual(config.allowedOrigins, defaultAllowedOrigins(8787))
  assert.ok(config.allowedOrigins.includes('http://localhost:5173'))
  assert.ok(config.allowedOrigins.includes('http://127.0.0.1:4173'))
  assert.ok(config.allowedOrigins.every((origin) => !origin.includes('*')))
})

test('loadConfigFromEnv honours validated overrides and the off switch', () => {
  const config = loadConfigFromEnv({
    RAI_GATEWAY_PORT: '9001',
    RAI_GATEWAY_ENABLE_INFERENCE: 'true',
    RAI_GATEWAY_OLLAMA_URL: 'http://127.0.0.1:22434',
    RAI_GATEWAY_LMSTUDIO_URL: 'off',
  })
  assert.equal(config.port, 9001)
  assert.equal(config.inferenceEnabled, true)
  assert.deepEqual(config.providers, [{ id: 'ollama', baseUrl: 'http://127.0.0.1:22434' }])
  assert.ok(config.allowedOrigins.includes('http://localhost:9001'))
})

test('loadConfigFromEnv rejects unsafe or malformed values', () => {
  assert.throws(() => loadConfigFromEnv({ RAI_GATEWAY_PORT: '80' }), /between 1024 and 65535/)
  assert.throws(() => loadConfigFromEnv({ RAI_GATEWAY_PORT: 'abc' }), /RAI_GATEWAY_PORT/)
  assert.throws(() => loadConfigFromEnv({ RAI_GATEWAY_ENABLE_INFERENCE: 'maybe' }), /RAI_GATEWAY_ENABLE_INFERENCE/)
  assert.throws(
    () => loadConfigFromEnv({ RAI_GATEWAY_OLLAMA_URL: 'http://example.com:11434' }),
    /RAI_GATEWAY_OLLAMA_URL/,
  )
  assert.throws(
    () => loadConfigFromEnv({ RAI_GATEWAY_LMSTUDIO_URL: 'http://127.0.0.1:1234/admin' }),
    /RAI_GATEWAY_LMSTUDIO_URL/,
  )
})


function labInput(): Record<string, unknown> {
  return {
    model: 'lmstudio:qwen/qwen3-14b',
    prompt: 'Explain top-p in one sentence.',
  }
}

function expectLabInvalid(input: unknown, pattern?: RegExp): void {
  assert.throws(
    () => validateLabRequest(input),
    (error: unknown) => {
      assert.ok(error instanceof GatewayError)
      assert.equal(error.code, 'invalid_request')
      if (pattern !== undefined) assert.match(error.message, pattern)
      return true
    },
  )
}

test('validateLabRequest normalises prompt and defaults into the shared request shape', () => {
  const result = validateLabRequest(labInput())
  assert.equal(result.model, 'lmstudio:qwen/qwen3-14b')
  assert.deepEqual(result.messages, [{ role: 'user', content: 'Explain top-p in one sentence.' }])
  assert.deepEqual(result.params, { temperature: 0.7, topP: 0.9, maxTokens: 1024 })
})

test('validateLabRequest accepts explicit boundary parameters', () => {
  const low = validateLabRequest({
    ...labInput(),
    params: { temperature: 0, topP: 0, maxTokens: 128 },
  })
  assert.deepEqual(low.params, { temperature: 0, topP: 0, maxTokens: 128 })
  const high = validateLabRequest({
    ...labInput(),
    params: { temperature: 2, topP: 1, maxTokens: 4096 },
  })
  assert.deepEqual(high.params, { temperature: 2, topP: 1, maxTokens: 4096 })
})

test('validateLabRequest rejects unknown fields and malformed prompts', () => {
  expectLabInvalid(null, /JSON object/)
  expectLabInvalid([], /JSON object/)
  expectLabInvalid({ ...labInput(), messages: [{ role: 'user', content: 'hi' }] }, /Unknown field: messages/)
  expectLabInvalid({ ...labInput(), url: 'http://example.com' }, /Unknown field: url/)
  expectLabInvalid({ ...labInput(), prompt: undefined }, /prompt/)
  expectLabInvalid({ ...labInput(), prompt: '' }, /prompt/)
  expectLabInvalid({ ...labInput(), prompt: '   ' }, /prompt/)
  expectLabInvalid({ ...labInput(), prompt: 42 }, /prompt/)
  expectLabInvalid(
    { ...labInput(), prompt: 'x'.repeat(REQUEST_LIMITS.maxMessageChars + 1) },
    /prompt/,
  )
  expectLabInvalid({ ...labInput(), model: 'not-namespaced' }, /namespaced/)
  expectLabInvalid({ ...labInput(), model: '' }, /model/)
})

test('validateLabRequest enforces the same server-side parameter bounds as chat', () => {
  expectLabInvalid({ ...labInput(), params: { temperature: 2.05 } }, /temperature/)
  expectLabInvalid({ ...labInput(), params: { temperature: -0.1 } }, /temperature/)
  expectLabInvalid({ ...labInput(), params: { temperature: Number.NaN } }, /temperature/)
  expectLabInvalid({ ...labInput(), params: { topP: 1.1 } }, /topP/)
  expectLabInvalid({ ...labInput(), params: { topP: '0.5' } }, /topP/)
  expectLabInvalid({ ...labInput(), params: { maxTokens: 64 } }, /maxTokens/)
  expectLabInvalid({ ...labInput(), params: { maxTokens: 8192 } }, /maxTokens/)
  expectLabInvalid({ ...labInput(), params: { maxTokens: 512.5 } }, /maxTokens/)
  expectLabInvalid({ ...labInput(), params: { repetitionPenalty: 1.1 } }, /Unknown params field: repetitionPenalty/)
  expectLabInvalid({ ...labInput(), params: 'x' }, /params must be an object/)
})


test('validateChatRequest honours configured default and rejects values above the server cap', () => {
  const limits = { maxOutputTokens: 128, defaultMaxTokens: 64 }
  const defaulted = validateChatRequest(validInput(), limits)
  assert.equal(defaulted.params.maxTokens, 64)

  const atCap = validateChatRequest({ ...validInput(), params: { maxTokens: 128 } }, limits)
  assert.equal(atCap.params.maxTokens, 128)

  assert.throws(
    () => validateChatRequest({ ...validInput(), params: { maxTokens: 256 } }, limits),
    (error: unknown) =>
      error instanceof GatewayError &&
      error.code === 'invalid_request' &&
      /between 128 and 128/.test(error.message),
  )
  assert.throws(
    () => validateChatRequest({ ...validInput(), params: { maxTokens: 64 } }, limits),
    /maxTokens/,
  )
})

test('validateLabRequest enforces the configured output cap and default', () => {
  const limits = { maxOutputTokens: 128, defaultMaxTokens: 64 }
  assert.equal(validateLabRequest(labInput(), limits).params.maxTokens, 64)
  assert.equal(
    validateLabRequest({ ...labInput(), params: { maxTokens: 128 } }, limits).params.maxTokens,
    128,
  )
  assert.throws(
    () => validateLabRequest({ ...labInput(), params: { maxTokens: 256 } }, limits),
    /maxTokens/,
  )
})

test('loadConfigFromEnv defaults include unrestricted models and standard token limits', () => {
  const config = loadConfigFromEnv({})
  assert.equal(config.allowedModels, null)
  assert.equal(config.maxOutputTokens, 4096)
  assert.equal(config.defaultMaxTokens, 1024)
})

test('loadConfigFromEnv parses allowlist and output token caps', () => {
  const config = loadConfigFromEnv({
    RAI_GATEWAY_ALLOWED_MODELS:
      'ollama:nanbeige-bf16-local:latest, lmstudio:mock-openai , ollama:nanbeige-bf16-local:latest',
    RAI_GATEWAY_MAX_OUTPUT_TOKENS: '128',
    RAI_GATEWAY_DEFAULT_MAX_TOKENS: '64',
  })
  assert.deepEqual(config.allowedModels, [
    'ollama:nanbeige-bf16-local:latest',
    'lmstudio:mock-openai',
  ])
  assert.equal(config.maxOutputTokens, 128)
  assert.equal(config.defaultMaxTokens, 64)

  const capped = loadConfigFromEnv({ RAI_GATEWAY_MAX_OUTPUT_TOKENS: '128' })
  assert.equal(capped.defaultMaxTokens, 128)
})

test('loadConfigFromEnv rejects invalid allowlists and token caps', () => {
  assert.throws(
    () => loadConfigFromEnv({ RAI_GATEWAY_ALLOWED_MODELS: 'not-namespaced' }),
    /RAI_GATEWAY_ALLOWED_MODELS/,
  )
  assert.throws(
    () => loadConfigFromEnv({ RAI_GATEWAY_ALLOWED_MODELS: ' , ' }),
    /RAI_GATEWAY_ALLOWED_MODELS/,
  )
  assert.throws(
    () => loadConfigFromEnv({ RAI_GATEWAY_MAX_OUTPUT_TOKENS: '0' }),
    /RAI_GATEWAY_MAX_OUTPUT_TOKENS/,
  )
  assert.throws(
    () => loadConfigFromEnv({ RAI_GATEWAY_MAX_OUTPUT_TOKENS: '5000' }),
    /RAI_GATEWAY_MAX_OUTPUT_TOKENS/,
  )
  assert.throws(
    () =>
      loadConfigFromEnv({
        RAI_GATEWAY_MAX_OUTPUT_TOKENS: '128',
        RAI_GATEWAY_DEFAULT_MAX_TOKENS: '256',
      }),
    /RAI_GATEWAY_DEFAULT_MAX_TOKENS/,
  )
})


test('loadConfigFromEnv accepts a validated loopback-only origin override', () => {
  const config = loadConfigFromEnv({
    RAI_GATEWAY_ALLOWED_ORIGINS:
      'http://localhost:4180/, http://127.0.0.1:4180 , http://localhost:4180',
  })
  assert.deepEqual(config.allowedOrigins, ['http://localhost:4180', 'http://127.0.0.1:4180'])
})

test('loadConfigFromEnv rejects non-loopback, pathful or wildcard origins', () => {
  for (const value of [
    'http://evil.example:4180',
    'https://localhost:4180',
    'http://localhost',
    'http://localhost:4180/path',
    'http://localhost:4180?x=1',
    'http://user:pass@localhost:4180',
    'http://*:4180',
    ' , ',
  ]) {
    assert.throws(
      () => loadConfigFromEnv({ RAI_GATEWAY_ALLOWED_ORIGINS: value }),
      /RAI_GATEWAY_ALLOWED_ORIGINS/,
      value,
    )
  }
})


test('GPU adapter memory sampler is disabled by default and opt-in via environment', () => {
  assert.equal(loadConfigFromEnv({}).gpuMemorySamplerEnabled, false)
  assert.equal(loadConfigFromEnv({ RAI_GATEWAY_GPU_MEMORY_SAMPLER: 'true' }).gpuMemorySamplerEnabled, true)
  assert.equal(loadConfigFromEnv({ RAI_GATEWAY_GPU_MEMORY_SAMPLER: 'false' }).gpuMemorySamplerEnabled, false)
  assert.throws(
    () => loadConfigFromEnv({ RAI_GATEWAY_GPU_MEMORY_SAMPLER: 'maybe' }),
    /RAI_GATEWAY_GPU_MEMORY_SAMPLER/,
  )
})


test('RAI_GATEWAY_MAX_OUTPUT_TOKENS rejects ceilings below the explicit 128-token minimum', () => {
  assert.throws(
    () => loadConfigFromEnv({ RAI_GATEWAY_MAX_OUTPUT_TOKENS: '64' }),
    /RAI_GATEWAY_MAX_OUTPUT_TOKENS/,
  )
  assert.throws(
    () => loadConfigFromEnv({ RAI_GATEWAY_MAX_OUTPUT_TOKENS: '127' }),
    /RAI_GATEWAY_MAX_OUTPUT_TOKENS/,
  )
  const config = loadConfigFromEnv({
    RAI_GATEWAY_MAX_OUTPUT_TOKENS: '128',
    RAI_GATEWAY_DEFAULT_MAX_TOKENS: '64',
  })
  assert.equal(config.maxOutputTokens, 128)
  assert.equal(config.defaultMaxTokens, 64)
})


test('LM Studio reasoning-off option is disabled by default and accepts only explicit model ids', () => {
  assert.deepEqual(loadConfigFromEnv({}).lmstudioReasoningOffModels, [])
  assert.deepEqual(
    loadConfigFromEnv({
      RAI_GATEWAY_LMSTUDIO_REASONING_OFF_MODELS: 'qwen/qwen3-14b, other/model, qwen/qwen3-14b',
    }).lmstudioReasoningOffModels,
    ['qwen/qwen3-14b', 'other/model'],
  )
  assert.throws(
    () =>
      loadConfigFromEnv({
        RAI_GATEWAY_LMSTUDIO_REASONING_OFF_MODELS: 'qwen/qwen3-14b, bad model',
      }),
    /RAI_GATEWAY_LMSTUDIO_REASONING_OFF_MODELS/,
  )
  assert.throws(
    () => loadConfigFromEnv({ RAI_GATEWAY_LMSTUDIO_REASONING_OFF_MODELS: ' , ' }),
    /RAI_GATEWAY_LMSTUDIO_REASONING_OFF_MODELS/,
  )
})

test('chat requests cannot supply reasoning settings from the browser', () => {
  expectInvalid({ ...validInput(), reasoning_effort: 'none' }, /Unknown field: reasoning_effort/)
  expectInvalid({ ...validInput(), params: { reasoning_effort: 'none' } }, /Unknown params field: reasoning_effort/)
  expectInvalid({ ...validInput(), reasoning: { effort: 'none' } }, /Unknown field: reasoning/)
})

test('resident-model requirement is default-off and parsed strictly', () => {
  assert.equal(loadConfigFromEnv({}).requireResidentModel, false)
  assert.equal(loadConfigFromEnv({ RAI_GATEWAY_REQUIRE_RESIDENT_MODEL: 'true' }).requireResidentModel, true)
  assert.equal(loadConfigFromEnv({ RAI_GATEWAY_REQUIRE_RESIDENT_MODEL: 'yes' }).requireResidentModel, true)
  assert.equal(loadConfigFromEnv({ RAI_GATEWAY_REQUIRE_RESIDENT_MODEL: '0' }).requireResidentModel, false)
  assert.equal(loadConfigFromEnv({ RAI_GATEWAY_REQUIRE_RESIDENT_MODEL: 'false' }).requireResidentModel, false)
  assert.throws(
    () => loadConfigFromEnv({ RAI_GATEWAY_REQUIRE_RESIDENT_MODEL: 'on' }),
    /RAI_GATEWAY_REQUIRE_RESIDENT_MODEL/,
  )
})

test('validateChatRequest rejects non-finite, fractional and out-of-range parameter values', () => {
  const invalidParams: Array<Record<string, unknown>> = [
    { temperature: Number.NaN },
    { temperature: Number.POSITIVE_INFINITY },
    { temperature: -0.01 },
    { temperature: 2.01 },
    { topP: Number.NaN },
    { topP: -0.01 },
    { topP: 1.01 },
    { maxTokens: 127 },
    { maxTokens: 128.5 },
    { maxTokens: Number.NaN },
    { maxTokens: Number.POSITIVE_INFINITY },
    { maxTokens: 4097 },
    { maxTokens: '128' },
    { maxTokens: null },
  ]
  for (const params of invalidParams) {
    expectInvalid({ ...validInput(), params })
  }
})

test('timeout and concurrency bounds are configurable within safe ranges with unchanged defaults', () => {
  const defaults = loadConfigFromEnv({})
  assert.equal(defaults.maxConcurrentRuns, 1)
  assert.equal(defaults.discoveryTimeoutMs, 5000)
  assert.equal(defaults.firstTokenTimeoutMs, 90000)
  assert.equal(defaults.idleTimeoutMs, 30000)
  assert.equal(defaults.totalTimeoutMs, 180000)

  const configured = loadConfigFromEnv({
    RAI_GATEWAY_MAX_CONCURRENT_RUNS: '2',
    RAI_GATEWAY_DISCOVERY_TIMEOUT_MS: '1000',
    RAI_GATEWAY_FIRST_TOKEN_TIMEOUT_MS: '120000',
    RAI_GATEWAY_IDLE_TIMEOUT_MS: '45000',
    RAI_GATEWAY_TOTAL_TIMEOUT_MS: '300000',
  })
  assert.equal(configured.maxConcurrentRuns, 2)
  assert.equal(configured.discoveryTimeoutMs, 1000)
  assert.equal(configured.firstTokenTimeoutMs, 120000)
  assert.equal(configured.idleTimeoutMs, 45000)
  assert.equal(configured.totalTimeoutMs, 300000)

  for (const [key, value, pattern] of [
    ['RAI_GATEWAY_MAX_CONCURRENT_RUNS', '0', /RAI_GATEWAY_MAX_CONCURRENT_RUNS/],
    ['RAI_GATEWAY_MAX_CONCURRENT_RUNS', '9', /RAI_GATEWAY_MAX_CONCURRENT_RUNS/],
    ['RAI_GATEWAY_MAX_CONCURRENT_RUNS', '1.5', /RAI_GATEWAY_MAX_CONCURRENT_RUNS/],
    ['RAI_GATEWAY_DISCOVERY_TIMEOUT_MS', '100', /RAI_GATEWAY_DISCOVERY_TIMEOUT_MS/],
    ['RAI_GATEWAY_DISCOVERY_TIMEOUT_MS', '60000', /RAI_GATEWAY_DISCOVERY_TIMEOUT_MS/],
    ['RAI_GATEWAY_FIRST_TOKEN_TIMEOUT_MS', '500', /RAI_GATEWAY_FIRST_TOKEN_TIMEOUT_MS/],
    ['RAI_GATEWAY_IDLE_TIMEOUT_MS', '9999999', /RAI_GATEWAY_IDLE_TIMEOUT_MS/],
    ['RAI_GATEWAY_TOTAL_TIMEOUT_MS', 'abc', /RAI_GATEWAY_TOTAL_TIMEOUT_MS/],
  ] as const) {
    assert.throws(() => loadConfigFromEnv({ [key]: value }), pattern, `${key}=${value}`)
  }
})

test('optional seed is validated, bounded and omitted by default', () => {
  assert.equal('seed' in validateChatRequest(validInput()).params, false)
  const zero = validateChatRequest({ ...validInput(), params: { seed: 0 } })
  assert.equal(zero.params.seed, 0)
  const max = validateChatRequest({ ...validInput(), params: { seed: 2147483647 } })
  assert.equal(max.params.seed, 2147483647)
  for (const seed of [-1, 1.5, 2147483648, '42', null, true, Number.NaN]) {
    expectInvalid({ ...validInput(), params: { seed } }, /seed must be an integer/)
  }
})
