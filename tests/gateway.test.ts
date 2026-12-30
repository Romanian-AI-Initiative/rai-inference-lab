import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import {
  basicChatBody,
  makeConfig,
  mockOllamaDigest,
  postChat,
  readSse,
  sendJsonMock,
  sleep,
  startGateway,
  startMockServer,
  startOllamaMock,
  startOpenAiMock,
  type ChatOverride,
  type MockProvider,
  type SseEvent,
} from './helpers.ts'
import type { GatewayConfig } from '../server/config.ts'
import type { GatewayDependencies } from '../server/gateway.ts'
import type { GpuMemorySampler } from '../server/gpuMemory.ts'
import type { GpuAdapterMemorySample } from '../server/telemetry.ts'

interface ErrorBody {
  error: { code: string; message: string; retryable: boolean }
}

interface TelemetryValueBody {
  value: number | null
  unit: string
  provenance: string
  note?: string
}

interface GpuAdapterMemoryBody {
  baselineMb: number | null
  peakMb: number | null
  postMb: number | null
  provenance: string
  note: string
}

interface TelemetryBody {
  timeToFirstTokenMs: TelemetryValueBody
  totalLatencyMs: TelemetryValueBody
  outputTokens: TelemetryValueBody
  tokensPerSecond: TelemetryValueBody
  gpuMemoryMb: TelemetryValueBody
  gpuAdapterMemory: GpuAdapterMemoryBody
}

interface HealthBody {
  ok: boolean
  offline: boolean
  inferenceEnabled: boolean
  requireResidentModel?: boolean
  limits: { maxOutputTokens: number; defaultMaxTokens: number }
  providers: Array<{ id: string; reachable: boolean; error?: string }>
}

interface ModelsBody {
  models: Array<{
    id: string
    label: string
    provider: string
    capabilities: Record<string, unknown>
    availability: string
    resident?: boolean | null
    loadedContextLength?: number | null
    maxContextLength?: number | null
    quantisation?: string | null
    engine?: string | null
    reasoning?: { allowedOptions: string[]; default: string | null } | null
    providerVersion?: string | null
  }>
  providers: Array<{ id: string; status: string; error?: string }>
}

async function jsonOf<T>(response: Response): Promise<T> {
  return (await response.json()) as T
}

function telemetryOf(events: SseEvent[]): TelemetryBody {
  const telemetryEvent = events.find((event) => event.event === 'telemetry')
  assert.ok(telemetryEvent, 'expected a telemetry event')
  return telemetryEvent.data.telemetry as TelemetryBody
}

async function setupProviders(
  t: TestContext,
  overrides: Partial<GatewayConfig> = {},
): Promise<{ ollama: MockProvider; openai: MockProvider; gateway: Awaited<ReturnType<typeof startGateway>> }> {
  const ollama = await startOllamaMock()
  t.after(() => ollama.close())
  const openai = await startOpenAiMock()
  t.after(() => openai.close())
  const gateway = await startGateway(makeConfig([ollama.config, openai.config], overrides))
  t.after(() => gateway.close())
  return { ollama, openai, gateway }
}

async function setupOllama(
  t: TestContext,
  chat?: ChatOverride,
  overrides: Partial<GatewayConfig> = {},
  deps: GatewayDependencies = {},
): Promise<{ ollama: MockProvider; gateway: Awaited<ReturnType<typeof startGateway>> }> {
  const ollama = await startOllamaMock({ chat })
  t.after(() => ollama.close())
  const gateway = await startGateway(makeConfig([ollama.config], overrides), deps)
  t.after(() => gateway.close())
  return { ollama, gateway }
}

function createFakeSampler(
  sample: GpuAdapterMemorySample,
  options: { stopError?: boolean } = {},
): { state: { starts: number; stops: number }; sampler: GpuMemorySampler } {
  const state = { starts: 0, stops: 0 }
  const sampler: GpuMemorySampler = {
    start: async () => {
      state.starts += 1
    },
    stop: async () => {
      state.stops += 1
      if (options.stopError === true) throw new Error('sampler stop failed')
      return sample
    },
  }
  return { state, sampler }
}

function createBlockingSampler(sample: GpuAdapterMemorySample): {
  state: { starts: number; stops: number }
  sampler: GpuMemorySampler
  releaseStart: () => void
} {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const state = { starts: 0, stops: 0 }
  const sampler: GpuMemorySampler = {
    start: () => {
      state.starts += 1
      return gate
    },
    stop: async () => {
      state.stops += 1
      return sample
    },
  }
  return { state, sampler, releaseStart: () => release() }
}

test('health and models aggregate both providers via read-only discovery only', async (t) => {
  const { ollama, openai, gateway } = await setupProviders(t)

  const healthResponse = await fetch(`${gateway.baseUrl}/api/health`)
  assert.equal(healthResponse.status, 200)
  assert.equal(healthResponse.headers.get('cache-control'), 'no-store')
  assert.equal(healthResponse.headers.get('x-content-type-options'), 'nosniff')
  const health = await jsonOf<HealthBody>(healthResponse)
  assert.equal(health.ok, true)
  assert.equal(health.offline, false)
  assert.equal(health.inferenceEnabled, true)
  assert.deepEqual(health.limits, { maxOutputTokens: 4096, defaultMaxTokens: 1024 })
  assert.deepEqual(
    health.providers.map((provider) => [provider.id, provider.reachable]),
    [
      ['ollama', true],
      ['lmstudio', true],
    ],
  )

  const modelsResponse = await fetch(`${gateway.baseUrl}/api/models`)
  assert.equal(modelsResponse.status, 200)
  const modelsBody = await jsonOf<ModelsBody>(modelsResponse)
  assert.deepEqual(
    modelsBody.models.map((model) => model.id),
    ['ollama:mock-chat:latest', 'ollama:mock-small:1b', 'lmstudio:mock-openai'],
  )
  const first = modelsBody.models[0]
  assert.equal(first.label, 'mock-chat:latest')
  assert.equal(first.provider, 'ollama')
  assert.equal(first.availability, 'listed')
  assert.deepEqual(first.capabilities, {
    chat: true, textCompletion: true,
    streaming: true,
    vision: null,
    tools: null,
    contextWindow: null,
  })
  assert.deepEqual(modelsBody.providers, [
    { id: 'ollama', status: 'ok' },
    { id: 'lmstudio', status: 'ok' },
  ])

  await sleep(10)
  assert.equal(ollama.state.chatRequests.length, 0)
  assert.equal(openai.state.chatRequests.length, 0)
  const allRequests = [...ollama.state.requests, ...openai.state.requests]
  assert.ok(allRequests.every((entry) => entry.startsWith('GET ')))
})

test('provider failure is isolated and offline state reports no fabricated models', async (t) => {
  const dead = await startMockServer((_req, res) => sendJsonMock(res, 200, {}))
  const deadUrl = dead.baseUrl
  await dead.close()
  const openai = await startOpenAiMock()
  t.after(() => openai.close())

  const gateway = await startGateway(
    makeConfig([{ id: 'ollama', baseUrl: deadUrl }, openai.config]),
  )
  t.after(() => gateway.close())

  const health = await jsonOf<HealthBody>(await fetch(`${gateway.baseUrl}/api/health`))
  assert.equal(health.offline, false)
  assert.deepEqual(
    health.providers.map((provider) => [provider.id, provider.reachable, provider.error]),
    [
      ['ollama', false, 'backend_unreachable'],
      ['lmstudio', true, undefined],
    ],
  )

  const models = await jsonOf<ModelsBody>(await fetch(`${gateway.baseUrl}/api/models`))
  assert.deepEqual(models.models.map((model) => model.id), ['lmstudio:mock-openai'])
  assert.deepEqual(models.providers, [
    { id: 'ollama', status: 'unavailable', error: 'backend_unreachable' },
    { id: 'lmstudio', status: 'ok' },
  ])

  const offlineGateway = await startGateway(makeConfig([{ id: 'ollama', baseUrl: deadUrl }]))
  t.after(() => offlineGateway.close())
  const offlineHealth = await jsonOf<HealthBody>(await fetch(`${offlineGateway.baseUrl}/api/health`))
  assert.equal(offlineHealth.offline, true)
  const offlineModels = await jsonOf<ModelsBody>(await fetch(`${offlineGateway.baseUrl}/api/models`))
  assert.deepEqual(offlineModels.models, [])
  assert.equal(offlineModels.providers[0].status, 'unavailable')

  const emptyGateway = await startGateway(makeConfig([]))
  t.after(() => emptyGateway.close())
  const emptyHealth = await jsonOf<HealthBody>(await fetch(`${emptyGateway.baseUrl}/api/health`))
  assert.equal(emptyHealth.offline, true)
  assert.deepEqual(emptyHealth.providers, [])
  const emptyModels = await jsonOf<ModelsBody>(await fetch(`${emptyGateway.baseUrl}/api/models`))
  assert.deepEqual(emptyModels.models, [])
})

test('discovery timeout marks the provider unavailable with a timeout code', async (t) => {
  const hanging = await startMockServer(() => {
 /* never respond */
  })
  t.after(() => hanging.close())
  const gateway = await startGateway(
    makeConfig([{ id: 'ollama', baseUrl: hanging.baseUrl }], { discoveryTimeoutMs: 80 }),
  )
  t.after(() => gateway.close())

  const models = await jsonOf<ModelsBody>(await fetch(`${gateway.baseUrl}/api/models`))
  assert.deepEqual(models.models, [])
  assert.deepEqual(models.providers, [{ id: 'ollama', status: 'unavailable', error: 'timeout' }])

  const health = await jsonOf<HealthBody>(await fetch(`${gateway.baseUrl}/api/health`))
  assert.equal(health.offline, true)
  assert.deepEqual(health.providers, [{ id: 'ollama', reachable: false, error: 'timeout' }])
})

test('inference is disabled by default even when providers and models are available', async (t) => {
  const { ollama, gateway } = await setupOllama(t, undefined, { inferenceEnabled: false })
  const health = await jsonOf<HealthBody>(await fetch(`${gateway.baseUrl}/api/health`))
  assert.equal(health.inferenceEnabled, false)

  const response = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(response.status, 503)
  const body = await jsonOf<ErrorBody>(response)
  assert.equal(body.error.code, 'inference_disabled')
  assert.equal(body.error.retryable, false)
  assert.equal(ollama.state.chatRequests.length, 0)
})

test('POST /api/chat streams normalised SSE with Ollama mapping and provenance telemetry', async (t) => {
  const { ollama, gateway } = await setupOllama(t)
  const response = await postChat(gateway.baseUrl, {
    model: 'ollama:mock-chat:latest',
    messages: [{ role: 'user', content: 'Hello mock provider' }],
    params: { temperature: 0.2, topP: 0.5, maxTokens: 256 },
  })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)
  assert.equal(response.headers.get('cache-control'), 'no-store, no-cache, no-transform')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')

  const events = await readSse(response)
  assert.deepEqual(
    events.map((event) => event.event),
    ['start', 'delta', 'delta', 'telemetry', 'done'],
  )
  const start = events[0].data
  assert.equal(start.provider, 'ollama')
  assert.equal(start.model, 'ollama:mock-chat:latest')
  assert.equal(typeof start.runId, 'string')
  assert.equal(typeof start.startedAt, 'string')
  assert.deepEqual(
    events.slice(1, 3).map((event) => event.data.text),
    ['Hello ', 'from mock'],
  )

  const telemetry = telemetryOf(events)
  assert.equal(telemetry.timeToFirstTokenMs.provenance, 'measured')
  assert.equal(typeof telemetry.timeToFirstTokenMs.value, 'number')
  assert.ok((telemetry.timeToFirstTokenMs.value ?? -1) >= 0)
  assert.equal(telemetry.totalLatencyMs.provenance, 'measured')
  assert.equal(typeof telemetry.totalLatencyMs.value, 'number')
  assert.equal(telemetry.outputTokens.value, 12)
  assert.equal(telemetry.outputTokens.provenance, 'provider-reported')
  assert.equal(telemetry.outputTokens.unit, 'tokens')
  assert.equal(telemetry.tokensPerSecond.value, 6)
  assert.equal(telemetry.tokensPerSecond.provenance, 'provider-reported')
  assert.equal(telemetry.tokensPerSecond.unit, 'tok/s')
  assert.equal(telemetry.gpuMemoryMb.value, null)
  assert.equal(telemetry.gpuMemoryMb.provenance, 'unavailable')
  assert.deepEqual(events[4].data, { finishReason: 'stop', outcome: 'final-answer', truncated: false })

  assert.deepEqual(ollama.state.chatRequests[0], {
    model: 'mock-chat:latest',
    messages: [{ role: 'user', content: 'Hello mock provider' }],
    stream: true,
    options: { temperature: 0.2, top_p: 0.5, num_predict: 256 },
  })
})

test('POST /api/chat streams through the OpenAI-compatible adapter with defaults applied', async (t) => {
  const { ollama, openai, gateway } = await setupProviders(t)
  const response = await postChat(gateway.baseUrl, basicChatBody('lmstudio:mock-openai'))
  assert.equal(response.status, 200)
  const events = await readSse(response)
  assert.deepEqual(
    events.map((event) => event.event),
    ['start', 'delta', 'delta', 'telemetry', 'done'],
  )
  assert.equal(events[0].data.provider, 'lmstudio')
  assert.deepEqual(
    events.slice(1, 3).map((event) => event.data.text),
    ['Hi ', 'there'],
  )
  const telemetry = telemetryOf(events)
  assert.equal(telemetry.outputTokens.value, 7)
  assert.equal(telemetry.outputTokens.provenance, 'provider-reported')
  assert.equal(telemetry.tokensPerSecond.provenance, 'gateway-derived')
  assert.equal(telemetry.tokensPerSecond.unit, 'tok/s')
  assert.equal(typeof telemetry.tokensPerSecond.value, 'number')
  assert.ok((telemetry.tokensPerSecond.value ?? 0) > 0)
  assert.match(telemetry.tokensPerSecond.note ?? '', /Derived from provider-reported output tokens/)
  assert.equal(telemetry.gpuMemoryMb.provenance, 'unavailable')
  assert.equal(telemetry.gpuAdapterMemory.provenance, 'unavailable')
  assert.equal(telemetry.timeToFirstTokenMs.provenance, 'measured')
  assert.deepEqual(events[4].data, { finishReason: 'stop', outcome: 'final-answer', truncated: false })

  assert.deepEqual(openai.state.chatRequests[0], {
    model: 'mock-openai',
    messages: [{ role: 'user', content: 'Hello mock provider' }],
    stream: true,
    stream_options: { include_usage: true },
    temperature: 0.7,
    top_p: 0.9,
    max_tokens: 1024,
  })
  assert.equal(ollama.state.chatRequests.length, 0)
})

test('streaming without provider usage reports only measured values and unavailable placeholders', async (t) => {
  const { gateway } = await setupOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.end('{"message":{"content":"plain reply"},"done":true,"done_reason":"stop"}\n')
  })
  const response = await postChat(gateway.baseUrl, basicChatBody())
  const events = await readSse(response)
  const telemetry = telemetryOf(events)
  assert.equal(telemetry.timeToFirstTokenMs.provenance, 'measured')
  assert.equal(telemetry.totalLatencyMs.provenance, 'measured')
  assert.equal(telemetry.outputTokens.value, null)
  assert.equal(telemetry.outputTokens.provenance, 'unavailable')
  assert.equal(telemetry.tokensPerSecond.value, null)
  assert.equal(telemetry.tokensPerSecond.provenance, 'unavailable')
  assert.equal(telemetry.gpuMemoryMb.value, null)
  assert.equal(telemetry.gpuMemoryMb.provenance, 'unavailable')
})

test('malformed Ollama stream before the first delta returns a structured 502', async (t) => {
  const { gateway } = await setupOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.end('this is not json\n')
  })
  const response = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(response.status, 502)
  const body = await jsonOf<ErrorBody>(response)
  assert.equal(body.error.code, 'malformed_stream')
  assert.equal(body.error.retryable, false)
})

test('malformed stream mid-response emits an SSE error event and closes the stream', async (t) => {
  const { gateway } = await setupOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"content":"ok"},"done":false}\n')
    res.end('not-json\n')
  })
  const response = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(response.status, 200)
  const events = await readSse(response)
  assert.deepEqual(
    events.map((event) => event.event),
    ['start', 'delta', 'error'],
  )
  const error = events[2].data.error as ErrorBody['error']
  assert.equal(error.code, 'malformed_stream')
  assert.equal(events.some((event) => event.event === 'done'), false)
})

test('upstream disconnect mid-response emits an SSE error event', async (t) => {
  const { gateway } = await setupOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"content":"partial"},"done":false}\n')
    setTimeout(() => res.destroy(), 30)
  })
  const response = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(response.status, 200)
  const events = await readSse(response)
  assert.deepEqual(
    events.map((event) => event.event),
    ['start', 'delta', 'error'],
  )
  const error = events[2].data.error as ErrorBody['error']
  assert.equal(error.code, 'upstream_disconnected')
  assert.equal(error.retryable, true)
})

test('upstream HTTP failures map to structured gateway errors before streaming', async (t) => {
  const fiveHundred = await setupOllama(t, (_req, res) => sendJsonMock(res, 500, { error: 'boom' }))
  const response = await postChat(fiveHundred.gateway.baseUrl, basicChatBody())
  assert.equal(response.status, 502)
  const body = await jsonOf<ErrorBody>(response)
  assert.equal(body.error.code, 'upstream_http_error')
  assert.equal(body.error.retryable, true)

  const fourOhFour = await setupOllama(t, (_req, res) => sendJsonMock(res, 404, { error: 'missing' }))
  const missing = await postChat(fourOhFour.gateway.baseUrl, basicChatBody())
  assert.equal(missing.status, 404)
  const missingBody = await jsonOf<ErrorBody>(missing)
  assert.equal(missingBody.error.code, 'model_not_found')
})

test('upstream connection failure during chat maps to backend_unreachable', async (t) => {
  const { gateway } = await setupOllama(t, (_req, res) => {
    res.destroy()
  })
  const response = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(response.status, 503)
  const body = await jsonOf<ErrorBody>(response)
  assert.equal(body.error.code, 'backend_unreachable')
  assert.equal(body.error.retryable, true)
})

test('chat rejects unknown, undiscovered and cross-provider models without calling chat', async (t) => {
  const { ollama, openai, gateway } = await setupProviders(t)
  const cases: Array<[string, number, string]> = [
    ['ollama:does-not-exist', 404, 'model_not_found'],
    ['unknown:mock-chat:latest', 404, 'model_not_found'],
    ['lmstudio:mock-chat:latest', 404, 'model_not_found'],
    ['not-namespaced', 400, 'invalid_request'],
  ]
  for (const [model, status, code] of cases) {
    const response = await postChat(gateway.baseUrl, basicChatBody(model))
    assert.equal(response.status, status, model)
    const body = await jsonOf<ErrorBody>(response)
    assert.equal(body.error.code, code, model)
  }
  assert.equal(ollama.state.chatRequests.length, 0)
  assert.equal(openai.state.chatRequests.length, 0)
})

test('timeout: first token timeout returns 504 and aborts the upstream request', async (t) => {
  const { ollama, gateway } = await setupOllama(
    t,
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      res.flushHeaders()
    },
    { firstTokenTimeoutMs: 120, idleTimeoutMs: 1000, totalTimeoutMs: 5000 },
  )
  const response = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(response.status, 504)
  const body = await jsonOf<ErrorBody>(response)
  assert.equal(body.error.code, 'timeout')
  assert.match(body.error.message, /first token/)
  assert.equal(body.error.retryable, true)
  await sleep(80)
  assert.ok(ollama.state.abortedCount >= 1, 'expected the upstream provider request to be aborted')
})

test('timeout: total time limit mid-stream emits an SSE timeout error', async (t) => {
  const { gateway } = await setupOllama(
    t,
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      const timer = setInterval(() => {
        if (!res.writableEnded) res.write('{"message":{"content":"tick"},"done":false}\n')
      }, 25)
      res.on('close', () => clearInterval(timer))
    },
    { firstTokenTimeoutMs: 1000, idleTimeoutMs: 1000, totalTimeoutMs: 180 },
  )
  const response = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(response.status, 200)
  const events = await readSse(response)
  assert.equal(events[0].event, 'start')
  assert.ok(events.some((event) => event.event === 'delta'))
  const last = events[events.length - 1]
  assert.equal(last.event, 'error')
  const error = last.data.error as ErrorBody['error']
  assert.equal(error.code, 'timeout')
  assert.match(error.message, /total time limit/)
  assert.equal(events.some((event) => event.event === 'done'), false)
})

test('timeout: idle timeout mid-stream emits an SSE timeout error', async (t) => {
  const { gateway } = await setupOllama(
    t,
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      res.write('{"message":{"content":"once"},"done":false}\n')
    },
    { firstTokenTimeoutMs: 1000, idleTimeoutMs: 90, totalTimeoutMs: 5000 },
  )
  const response = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(response.status, 200)
  const events = await readSse(response)
  assert.deepEqual(
    events.map((event) => event.event),
    ['start', 'delta', 'error'],
  )
  const error = events[2].data.error as ErrorBody['error']
  assert.equal(error.code, 'timeout')
  assert.match(error.message, /idle timeout/)
})

test('cancellation: aborted client releases the upstream request and the concurrency slot', async (t) => {
  let calls = 0
  const { ollama, gateway } = await setupOllama(
    t,
    (_req, res) => {
      calls += 1
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      if (calls === 1) {
        res.write('{"message":{"content":"tick"},"done":false}\n')
        const timer = setInterval(() => {
          if (!res.writableEnded) res.write('{"message":{"content":"tick"},"done":false}\n')
        }, 40)
        res.on('close', () => clearInterval(timer))
      } else {
        res.write('{"message":{"content":"quick"},"done":false}\n')
        res.end('{"message":{"content":""},"done":true,"done_reason":"stop"}\n')
      }
    },
    { maxConcurrentRuns: 1 },
  )

  const firstResponse = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(firstResponse.status, 200)
  const reader = firstResponse.body?.getReader()
  assert.ok(reader)
  const firstChunk = await reader.read()
  assert.equal(firstChunk.done, false)

 // A second concurrent run must be rejected while the first is active.
  const second = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(second.status, 429)
  const secondBody = await jsonOf<ErrorBody>(second)
  assert.equal(secondBody.error.code, 'overloaded')
  assert.equal(secondBody.error.retryable, true)

 // Abort the client request; the gateway must abort upstream and free the slot.
  await reader.cancel()
  await sleep(250)
  assert.ok(ollama.state.abortedCount >= 1, 'expected upstream request to be aborted after client cancel')

  const third = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(third.status, 200)
  const events = await readSse(third)
  assert.deepEqual(
    events.map((event) => event.event),
    ['start', 'delta', 'telemetry', 'done'],
  )
  assert.equal(events[1].data.text, 'quick')
})

test('validation over HTTP rejects malformed bodies and bounds with structured errors', async (t) => {
  const { ollama, gateway } = await setupProviders(t)

  const invalid: Array<{ name: string; body: unknown; status: number; code: string }> = [
    {
      name: 'temperature above range',
      body: basicChatBody(undefined, { params: { temperature: 3 } }),
      status: 400,
      code: 'invalid_request',
    },
    {
      name: 'maxTokens below range',
      body: basicChatBody(undefined, { params: { maxTokens: 1 } }),
      status: 400,
      code: 'invalid_request',
    },
    {
      name: 'unknown top-level field',
      body: basicChatBody(undefined, { url: 'http://example.com:11434' }),
      status: 400,
      code: 'invalid_request',
    },
    {
      name: 'unknown params field',
      body: basicChatBody(undefined, { params: { repetitionPenalty: 1.1 } }),
      status: 400,
      code: 'invalid_request',
    },
    {
      name: 'final message not from user',
      body: { model: 'ollama:mock-chat:latest', messages: [{ role: 'assistant', content: 'hi' }] },
      status: 400,
      code: 'invalid_request',
    },
    {
      name: 'empty messages',
      body: { model: 'ollama:mock-chat:latest', messages: [] },
      status: 400,
      code: 'invalid_request',
    },
    {
      name: 'invalid JSON',
      body: '{not json',
      status: 400,
      code: 'invalid_request',
    },
    {
      name: 'empty body',
      body: '',
      status: 400,
      code: 'invalid_request',
    },
  ]

  for (const testCase of invalid) {
    const response = await postChat(gateway.baseUrl, testCase.body)
    assert.equal(response.status, testCase.status, testCase.name)
    const body = await jsonOf<ErrorBody>(response)
    assert.equal(body.error.code, testCase.code, testCase.name)
  }

  const wrongType = await fetch(`${gateway.baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify(basicChatBody()),
  })
  assert.equal(wrongType.status, 415)
  assert.equal((await jsonOf<ErrorBody>(wrongType)).error.code, 'unsupported_media_type')

  assert.equal(ollama.state.chatRequests.length, 0)
  assert.equal(ollama.state.requests.filter((entry) => entry === 'POST /api/chat').length, 0)

 // Body size limit is enforced against the configured cap.
  const smallGateway = await startGateway(
    makeConfig([ollama.config], { maxBodyBytes: 256 }),
  )
  t.after(() => smallGateway.close())
  const tooLarge = await postChat(smallGateway.baseUrl, basicChatBody(undefined, {
    messages: [{ role: 'user', content: 'x'.repeat(400) }],
  }))
  assert.equal(tooLarge.status, 413)
  assert.equal((await jsonOf<ErrorBody>(tooLarge)).error.code, 'payload_too_large')
  assert.equal(ollama.state.chatRequests.length, 0)
})

test('unknown routes and wrong methods return structured 404/405 errors', async (t) => {
  const { gateway } = await setupOllama(t)
  const missing = await fetch(`${gateway.baseUrl}/api/unknown`)
  assert.equal(missing.status, 404)
  assert.equal((await jsonOf<ErrorBody>(missing)).error.code, 'not_found')

  const wrongMethod = await fetch(`${gateway.baseUrl}/api/chat`)
  assert.equal(wrongMethod.status, 405)
  assert.equal((await jsonOf<ErrorBody>(wrongMethod)).error.code, 'method_not_allowed')

  const wrongHealth = await fetch(`${gateway.baseUrl}/api/health`, { method: 'DELETE' })
  assert.equal(wrongHealth.status, 405)
  assert.equal((await jsonOf<ErrorBody>(wrongHealth)).error.code, 'method_not_allowed')
})

test('logs never contain prompts or responses', async (t) => {
  const logs: string[] = []
  const ollama = await startOllamaMock({
    chat: (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      res.write('{"message":{"content":"SECRET_REPLY_VALUE"},"done":false}\n')
      res.end('{"message":{"content":""},"done":true,"done_reason":"stop"}\n')
    },
  })
  t.after(() => ollama.close())
  const gateway = await startGateway(makeConfig([ollama.config]), {
    logger: (line) => logs.push(line),
  })
  t.after(() => gateway.close())

  const response = await postChat(
    gateway.baseUrl,
    basicChatBody(undefined, {
      messages: [{ role: 'user', content: 'SECRET_PROMPT_VALUE' }],
    }),
  )
  assert.equal(response.status, 200)
  await readSse(response)
  await sleep(20)

  assert.ok(logs.length >= 1)
  assert.ok(logs.some((line) => line.includes('POST /api/chat 200')))
  for (const line of logs) {
    assert.equal(line.includes('SECRET_PROMPT_VALUE'), false, 'prompt leaked into logs')
    assert.equal(line.includes('SECRET_REPLY_VALUE'), false, 'response leaked into logs')
  }
})


function basicLabBody(
  model = 'ollama:mock-chat:latest',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    model,
    prompt: 'Explain temperature in one sentence.',
    params: { temperature: 0.4, topP: 0.8, maxTokens: 512 },
    ...extra,
  }
}

function postLab(
  baseUrl: string,
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${baseUrl}/api/lab/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  })
}

test('POST /api/lab/run streams normalised SSE and maps prompt plus params to the provider', async (t) => {
  const { ollama, gateway } = await setupOllama(t)
  const response = await postLab(gateway.baseUrl, basicLabBody())
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)
  const events = await readSse(response)
  assert.deepEqual(
    events.map((event) => event.event),
    ['start', 'delta', 'delta', 'telemetry', 'done'],
  )
  assert.equal(events[0].data.kind, 'lab')
  assert.equal(events[0].data.provider, 'ollama')
  assert.equal(events[0].data.model, 'ollama:mock-chat:latest')
  assert.deepEqual(
    events.slice(1, 3).map((event) => event.data.text),
    ['Hello ', 'from mock'],
  )
  const telemetry = telemetryOf(events)
  assert.equal(telemetry.timeToFirstTokenMs.provenance, 'measured')
  assert.equal(telemetry.totalLatencyMs.provenance, 'measured')
  assert.equal(telemetry.outputTokens.value, 12)
  assert.equal(telemetry.outputTokens.provenance, 'provider-reported')
  assert.equal(telemetry.tokensPerSecond.value, 6)
  assert.equal(telemetry.tokensPerSecond.provenance, 'provider-reported')
  assert.equal(telemetry.gpuMemoryMb.value, null)
  assert.equal(telemetry.gpuMemoryMb.provenance, 'unavailable')
  assert.deepEqual(events[4].data, { finishReason: 'stop', outcome: 'final-answer', truncated: false })

  assert.deepEqual(ollama.state.chatRequests[0], {
    model: 'mock-chat:latest',
    messages: [{ role: 'user', content: 'Explain temperature in one sentence.' }],
    stream: true,
    options: { temperature: 0.4, top_p: 0.8, num_predict: 512 },
  })
})

test('POST /api/lab/run accepts defaults and works through the OpenAI-compatible adapter', async (t) => {
  const openai = await startOpenAiMock()
  t.after(() => openai.close())
  const gateway = await startGateway(makeConfig([openai.config]))
  t.after(() => gateway.close())

  const response = await postLab(gateway.baseUrl, {
    model: 'lmstudio:mock-openai',
    prompt: 'Short prompt',
  })
  assert.equal(response.status, 200)
  const events = await readSse(response)
  assert.equal(events[0].data.kind, 'lab')
  assert.equal(events[0].data.provider, 'lmstudio')
  const telemetry = telemetryOf(events)
  assert.equal(telemetry.outputTokens.value, 7)
  assert.equal(telemetry.outputTokens.provenance, 'provider-reported')
  assert.equal(telemetry.tokensPerSecond.provenance, 'gateway-derived')
  assert.equal(typeof telemetry.tokensPerSecond.value, 'number')
  assert.ok((telemetry.tokensPerSecond.value ?? 0) > 0)
  assert.deepEqual(openai.state.chatRequests[0], {
    model: 'mock-openai',
    messages: [{ role: 'user', content: 'Short prompt' }],
    stream: true,
    stream_options: { include_usage: true },
    temperature: 0.7,
    top_p: 0.9,
    max_tokens: 1024,
  })
})

test('POST /api/lab/run is disabled by default when inference is not enabled', async (t) => {
  const { ollama, gateway } = await setupOllama(t, undefined, { inferenceEnabled: false })
  const response = await postLab(gateway.baseUrl, basicLabBody())
  assert.equal(response.status, 503)
  const body = await jsonOf<ErrorBody>(response)
  assert.equal(body.error.code, 'inference_disabled')
  assert.equal(ollama.state.chatRequests.length, 0)
})

test('POST /api/lab/run enforces server-side validation and parameter bounds', async (t) => {
  const { ollama, gateway } = await setupOllama(t)
  const invalid: Array<{ name: string; body: unknown; status: number; code: string }> = [
    { name: 'temperature too high', body: basicLabBody(undefined, { params: { temperature: 2.5 } }), status: 400, code: 'invalid_request' },
    { name: 'topP too high', body: basicLabBody(undefined, { params: { topP: 1.2 } }), status: 400, code: 'invalid_request' },
    { name: 'maxTokens too low', body: basicLabBody(undefined, { params: { maxTokens: 64 } }), status: 400, code: 'invalid_request' },
    { name: 'empty prompt', body: basicLabBody(undefined, { prompt: '   ' }), status: 400, code: 'invalid_request' },
    { name: 'oversized prompt', body: basicLabBody(undefined, { prompt: 'x'.repeat(8001) }), status: 400, code: 'invalid_request' },
    { name: 'chat messages field rejected', body: basicLabBody(undefined, { messages: [{ role: 'user', content: 'hi' }] }), status: 400, code: 'invalid_request' },
    { name: 'unknown url field rejected', body: basicLabBody(undefined, { url: 'http://example.com' }), status: 400, code: 'invalid_request' },
    { name: 'malformed JSON', body: '{bad', status: 400, code: 'invalid_request' },
    { name: 'undiscovered model', body: basicLabBody('ollama:missing'), status: 404, code: 'model_not_found' },
  ]
  for (const testCase of invalid) {
    const response = await postLab(gateway.baseUrl, testCase.body)
    assert.equal(response.status, testCase.status, testCase.name)
    const body = await jsonOf<ErrorBody>(response)
    assert.equal(body.error.code, testCase.code, testCase.name)
  }
  assert.equal(ollama.state.chatRequests.length, 0)

  const wrongMethod = await fetch(`${gateway.baseUrl}/api/lab/run`)
  assert.equal(wrongMethod.status, 405)
  assert.equal((await jsonOf<ErrorBody>(wrongMethod)).error.code, 'method_not_allowed')
})

test('POST /api/lab/run emits an SSE error event for a mid-stream malformed frame', async (t) => {
  const { gateway } = await setupOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"content":"partial"},"done":false}\n')
    res.end('not-json\n')
  })
  const response = await postLab(gateway.baseUrl, basicLabBody())
  assert.equal(response.status, 200)
  const events = await readSse(response)
  assert.deepEqual(
    events.map((event) => event.event),
    ['start', 'delta', 'error'],
  )
  assert.equal(events[0].data.kind, 'lab')
  assert.equal((events[2].data.error as ErrorBody['error']).code, 'malformed_stream')
})

test('Lab runs share the concurrency limit with Chat runs', async (t) => {
  let calls = 0
  const { gateway } = await setupOllama(
    t,
    (_req, res) => {
      calls += 1
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      if (calls === 1) {
        res.write('{"message":{"content":"tick"},"done":false}\n')
        const timer = setInterval(() => {
          if (!res.writableEnded) res.write('{"message":{"content":"tick"},"done":false}\n')
        }, 40)
        res.on('close', () => clearInterval(timer))
      } else {
        res.write('{"message":{"content":"quick"},"done":false}\n')
        res.end('{"message":{"content":""},"done":true,"done_reason":"stop"}\n')
      }
    },
    { maxConcurrentRuns: 1 },
  )

  const chat = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(chat.status, 200)
  const reader = chat.body?.getReader()
  assert.ok(reader)
  const firstChunk = await reader.read()
  assert.equal(firstChunk.done, false)

  const blocked = await postLab(gateway.baseUrl, basicLabBody())
  assert.equal(blocked.status, 429)
  assert.equal((await jsonOf<ErrorBody>(blocked)).error.code, 'overloaded')

  await reader.cancel()
  await sleep(250)

  const second = await postLab(gateway.baseUrl, basicLabBody())
  assert.equal(second.status, 200)
  const events = await readSse(second)
  assert.equal(events[0].data.kind, 'lab')
  assert.equal(events[events.length - 1].event, 'done')
})


test('allowedModels restricts discovery and rejects other models before any chat call', async (t) => {
  const ollama = await startOllamaMock({ models: ['allowed-model:latest', 'other-model:1b'] })
  t.after(() => ollama.close())
  const openai = await startOpenAiMock()
  t.after(() => openai.close())
  const gateway = await startGateway(
    makeConfig([ollama.config, openai.config], { allowedModels: ['ollama:allowed-model:latest'] }),
  )
  t.after(() => gateway.close())

  const models = await jsonOf<ModelsBody>(await fetch(`${gateway.baseUrl}/api/models`))
  assert.deepEqual(models.models.map((model) => model.id), ['ollama:allowed-model:latest'])
  assert.deepEqual(models.providers, [
    { id: 'ollama', status: 'ok' },
    { id: 'lmstudio', status: 'ok' },
  ])

  const blockedChat = await postChat(gateway.baseUrl, basicChatBody('ollama:other-model:1b'))
  assert.equal(blockedChat.status, 404)
  assert.equal((await jsonOf<ErrorBody>(blockedChat)).error.code, 'model_not_found')

  const blockedOpenAi = await postChat(gateway.baseUrl, basicChatBody('lmstudio:mock-openai'))
  assert.equal(blockedOpenAi.status, 404)

  const blockedLab = await postLab(gateway.baseUrl, basicLabBody('ollama:other-model:1b'))
  assert.equal(blockedLab.status, 404)

  assert.equal(ollama.state.chatRequests.length, 0)
  assert.equal(openai.state.chatRequests.length, 0)

  const allowed = await postChat(gateway.baseUrl, basicChatBody('ollama:allowed-model:latest'))
  assert.equal(allowed.status, 200)
  await readSse(allowed)
  assert.equal(ollama.state.chatRequests.length, 1)
})

test('maxOutputTokens cap and defaultMaxTokens are enforced server-side for Chat and Lab', async (t) => {
  const { ollama, gateway } = await setupOllama(t, undefined, {
    maxOutputTokens: 128,
    defaultMaxTokens: 64,
  })

  const chatDefault = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(chatDefault.status, 200)
  await readSse(chatDefault)
  assert.equal((ollama.state.chatRequests[0].options as Record<string, unknown>).num_predict, 64)

  const chatTooBig = await postChat(
    gateway.baseUrl,
    basicChatBody(undefined, { params: { maxTokens: 256 } }),
  )
  assert.equal(chatTooBig.status, 400)
  assert.equal((await jsonOf<ErrorBody>(chatTooBig)).error.code, 'invalid_request')
  assert.equal(ollama.state.chatRequests.length, 1)

  const labAtCap = await postLab(
    gateway.baseUrl,
    basicLabBody(undefined, { params: { temperature: 0.5, topP: 0.8, maxTokens: 128 } }),
  )
  assert.equal(labAtCap.status, 200)
  await readSse(labAtCap)
  assert.equal((ollama.state.chatRequests[1].options as Record<string, unknown>).num_predict, 128)

  const labTooBig = await postLab(
    gateway.baseUrl,
    basicLabBody(undefined, { params: { maxTokens: 256 } }),
  )
  assert.equal(labTooBig.status, 400)
  assert.equal(ollama.state.chatRequests.length, 2)
})


test('thinking-only Ollama stream yields reasoning activity, no deltas, unavailable TTFT and no-final-answer', async (t) => {
  const logs: string[] = []
  const ollama = await startOllamaMock({
    chat: (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      res.write('{"message":{"role":"assistant","content":"","thinking":"SECRET_GATEWAY_THOUGHT_1"},"done":false}\n')
      res.write('{"message":{"role":"assistant","content":"","thinking":"SECRET_GATEWAY_THOUGHT_2"},"done":false}\n')
      res.end('{"message":{"content":"","thinking":""},"done":true,"done_reason":"length","eval_count":64,"eval_duration":2900000000}\n')
    },
  })
  t.after(() => ollama.close())
  const gateway = await startGateway(makeConfig([ollama.config]), {
    logger: (line) => logs.push(line),
  })
  t.after(() => gateway.close())

  const response = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(response.status, 200)
  const events = await readSse(response)
  assert.deepEqual(
    events.map((event) => event.event),
    ['start', 'reasoning', 'reasoning', 'reasoning', 'telemetry', 'done'],
  )
  assert.deepEqual(
    events.filter((event) => event.event === 'reasoning').map((event) => event.data),
    [{ active: true }, { active: true }, { active: false }],
  )
  assert.equal(events.some((event) => event.event === 'delta'), false)

  const telemetry = telemetryOf(events)
  assert.equal(telemetry.timeToFirstTokenMs.value, null)
  assert.equal(telemetry.timeToFirstTokenMs.provenance, 'unavailable')
  assert.equal(telemetry.totalLatencyMs.provenance, 'measured')
  assert.equal(telemetry.outputTokens.value, 64)
  assert.equal(telemetry.outputTokens.provenance, 'provider-reported')
  assert.equal(telemetry.tokensPerSecond.provenance, 'provider-reported')
  assert.ok(Math.abs((telemetry.tokensPerSecond.value ?? 0) - 64 / 2.9) < 0.05)
  assert.equal(telemetry.gpuMemoryMb.provenance, 'unavailable')
  assert.deepEqual(events[events.length - 1].data, {
    finishReason: 'length',
    outcome: 'no-final-answer',
    truncated: true,
  })

  await sleep(20)
  assert.ok(logs.length >= 1)
  for (const line of logs) {
    assert.equal(line.includes('SECRET_GATEWAY_THOUGHT'), false, 'reasoning text leaked into logs')
  }
  assert.equal(JSON.stringify(events).includes('SECRET_GATEWAY_THOUGHT'), false)
})

test('thinking followed by content emits reasoning off, content deltas, measured TTFT and final-answer', async (t) => {
  const { gateway } = await setupOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"thinking":"SECRET_THOUGHT","content":""},"done":false}\n')
    res.write('{"message":{"thinking":"","content":"Visible "},"done":false}\n')
    res.write('{"message":{"thinking":"late thought","content":"answer"},"done":false}\n')
    res.end('{"message":{"content":""},"done":true,"done_reason":"stop","eval_count":3,"eval_duration":1000000000}\n')
  })

  const events = await readSse(await postChat(gateway.baseUrl, basicChatBody()))
  assert.deepEqual(
    events.map((event) => event.event),
    ['start', 'reasoning', 'reasoning', 'delta', 'delta', 'telemetry', 'done'],
  )
  assert.deepEqual(
    events.filter((event) => event.event === 'reasoning').map((event) => event.data),
    [{ active: true }, { active: false }],
  )
  assert.deepEqual(
    events.filter((event) => event.event === 'delta').map((event) => event.data.text),
    ['Visible ', 'answer'],
  )
  const telemetry = telemetryOf(events)
  assert.equal(telemetry.timeToFirstTokenMs.provenance, 'measured')
  assert.equal(typeof telemetry.timeToFirstTokenMs.value, 'number')
  assert.equal(telemetry.outputTokens.value, 3)
  assert.deepEqual(events[events.length - 1].data, {
    finishReason: 'stop',
    outcome: 'final-answer',
    truncated: false,
  })
  assert.equal(JSON.stringify(events).includes('SECRET_THOUGHT'), false)
  assert.equal(JSON.stringify(events).includes('late thought'), false)
})

test('thinking-only stream with normal completion is still reported as no-final-answer', async (t) => {
  const { gateway } = await setupOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"thinking":"only thought","content":""},"done":false}\n')
    res.end('{"message":{"content":""},"done":true,"done_reason":"stop"}\n')
  })

  const events = await readSse(await postChat(gateway.baseUrl, basicChatBody()))
  assert.deepEqual(
    events.map((event) => event.event),
    ['start', 'reasoning', 'reasoning', 'telemetry', 'done'],
  )
  assert.equal(events.some((event) => event.event === 'delta'), false)
  const telemetry = telemetryOf(events)
  assert.equal(telemetry.timeToFirstTokenMs.provenance, 'unavailable')
  assert.equal(telemetry.outputTokens.provenance, 'unavailable')
  assert.deepEqual(events[events.length - 1].data, {
    finishReason: 'stop',
    outcome: 'no-final-answer',
    truncated: false,
  })
})

test('reasoning activity keeps the stream alive beyond the first-token and idle timeouts', async (t) => {
  const { gateway } = await setupOllama(
    t,
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      let count = 0
      const timer = setInterval(() => {
        if (res.writableEnded) return
        count += 1
        if (count <= 6) {
          res.write(`{"message":{"thinking":"step ${count}","content":""},"done":false}\n`)
        } else {
          clearInterval(timer)
          res.write('{"message":{"content":"Final answer"},"done":false}\n')
          res.end('{"message":{"content":""},"done":true,"done_reason":"stop","eval_count":2,"eval_duration":500000000}\n')
        }
      }, 50)
      res.on('close', () => clearInterval(timer))
    },
    { firstTokenTimeoutMs: 120, idleTimeoutMs: 120, totalTimeoutMs: 5000 },
  )

  const response = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(response.status, 200)
  const events = await readSse(response)
  assert.equal(events[0].event, 'start')
  assert.ok(events.some((event) => event.event === 'reasoning' && event.data.active === true))
  assert.ok(events.some((event) => event.event === 'delta' && event.data.text === 'Final answer'))
  assert.deepEqual(events[events.length - 1].data, {
    finishReason: 'stop',
    outcome: 'final-answer',
    truncated: false,
  })
  assert.equal(events.some((event) => event.event === 'error'), false)
})

test('cancellation during thinking aborts upstream and leaks no deltas', async (t) => {
  let calls = 0
  const { ollama, gateway } = await setupOllama(
    t,
    (_req, res) => {
      calls += 1
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      if (calls === 1) {
        res.write('{"message":{"thinking":"SECRET_THINK","content":""},"done":false}\n')
        const timer = setInterval(() => {
          if (!res.writableEnded) res.write('{"message":{"thinking":"more thought","content":""},"done":false}\n')
        }, 40)
        res.on('close', () => clearInterval(timer))
      } else {
        res.write('{"message":{"content":"quick answer"},"done":false}\n')
        res.end('{"message":{"content":""},"done":true,"done_reason":"stop"}\n')
      }
    },
    { maxConcurrentRuns: 1 },
  )

  const firstResponse = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(firstResponse.status, 200)
  const reader = firstResponse.body?.getReader()
  assert.ok(reader)
  const firstChunk = await reader.read()
  const firstText = new TextDecoder().decode(firstChunk.value)
  assert.match(firstText, /event: reasoning/)
  assert.equal(firstText.includes('SECRET_THINK'), false)
  assert.equal(firstText.includes('event: delta'), false)

  await reader.cancel()
  await sleep(250)
  assert.ok(ollama.state.abortedCount >= 1, 'expected upstream request to be aborted')

  const second = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(second.status, 200)
  const events = await readSse(second)
  assert.ok(events.some((event) => event.event === 'delta' && event.data.text === 'quick answer'))
  assert.deepEqual(events[events.length - 1].data, {
    finishReason: 'stop',
    outcome: 'final-answer',
    truncated: false,
  })
})

test('POST /api/lab/run reports no-final-answer for a thinking-only length stream', async (t) => {
  const { gateway } = await setupOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"thinking":"lab secret thought","content":""},"done":false}\n')
    res.end('{"message":{"content":""},"done":true,"done_reason":"length","eval_count":128,"eval_duration":5900000000}\n')
  })

  const events = await readSse(await postLab(gateway.baseUrl, basicLabBody()))
  assert.deepEqual(
    events.map((event) => event.event),
    ['start', 'reasoning', 'reasoning', 'telemetry', 'done'],
  )
  assert.equal(events[0].data.kind, 'lab')
  assert.equal(events.some((event) => event.event === 'delta'), false)
  const telemetry = telemetryOf(events)
  assert.equal(telemetry.timeToFirstTokenMs.provenance, 'unavailable')
  assert.equal(telemetry.outputTokens.value, 128)
  assert.deepEqual(events[events.length - 1].data, {
    finishReason: 'length',
    outcome: 'no-final-answer',
    truncated: true,
  })
  assert.equal(JSON.stringify(events).includes('lab secret thought'), false)
})


test('health exposes configured inference limits for the frontend', async (t) => {
  const { gateway } = await setupOllama(t, undefined, { maxOutputTokens: 256, defaultMaxTokens: 128 })
  const health = await jsonOf<HealthBody>(await fetch(`${gateway.baseUrl}/api/health`))
  assert.deepEqual(health.limits, { maxOutputTokens: 256, defaultMaxTokens: 128 })
})

test('GPU adapter memory sampler is stopped once on completion and its sample is reported', async (t) => {
  const fake = createFakeSampler({ baselineMb: 5704, peakMb: 8245, postMb: 8100 })
  const { gateway } = await setupOllama(t, undefined, { gpuMemorySamplerEnabled: true }, {
    gpuMemorySamplerFactory: () => fake.sampler,
  })
  const events = await readSse(await postChat(gateway.baseUrl, basicChatBody()))
  const telemetry = telemetryOf(events)
  assert.deepEqual(telemetry.gpuAdapterMemory, {
    baselineMb: 5704,
    peakMb: 8245,
    postMb: 8100,
    provenance: 'gateway-observed',
    note: 'Whole-adapter dedicated GPU memory observed on Windows via system performance counters; includes all GPU consumers and is not model-specific VRAM.',
  })
  assert.ok(telemetry.gpuAdapterMemory.note.includes('not model-specific VRAM'))
  assert.equal(fake.state.starts, 1)
  assert.equal(fake.state.stops, 1)
})

test('GPU adapter memory is unavailable when the sampler is disabled by default', async (t) => {
  const fake = createFakeSampler({ baselineMb: 100, peakMb: 200, postMb: 150 })
 // No factory injection and gpuMemorySamplerEnabled false: no sampler is created.
  const { gateway } = await setupOllama(t)
  const events = await readSse(await postChat(gateway.baseUrl, basicChatBody()))
  const telemetry = telemetryOf(events)
  assert.equal(telemetry.gpuAdapterMemory.baselineMb, null)
  assert.equal(telemetry.gpuAdapterMemory.peakMb, null)
  assert.equal(telemetry.gpuAdapterMemory.postMb, null)
  assert.equal(telemetry.gpuAdapterMemory.provenance, 'unavailable')
  assert.equal(fake.state.starts, 0)
})

test('GPU adapter memory sampler is stopped on stream error and on client cancellation', async (t) => {
  const errorFake = createFakeSampler({ baselineMb: 100, peakMb: 200, postMb: 150 })
  const errored = await setupOllama(
    t,
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      res.write('{"message":{"content":"ok"},"done":false}\n')
      res.end('not-json\n')
    },
    { gpuMemorySamplerEnabled: true },
    { gpuMemorySamplerFactory: () => errorFake.sampler },
  )
  const events = await readSse(await postChat(errored.gateway.baseUrl, basicChatBody()))
  assert.equal(events[events.length - 1].event, 'error')
  await sleep(30)
  assert.equal(errorFake.state.stops, 1)

  let calls = 0
  const cancelFake = createFakeSampler({ baselineMb: 100, peakMb: 200, postMb: 150 })
  const cancelled = await setupOllama(
    t,
    (_req, res) => {
      calls += 1
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      if (calls === 1) {
        res.write('{"message":{"content":"tick"},"done":false}\n')
        const timer = setInterval(() => {
          if (!res.writableEnded) res.write('{"message":{"content":"tick"},"done":false}\n')
        }, 40)
        res.on('close', () => clearInterval(timer))
      } else {
        res.write('{"message":{"content":"done"},"done":false}\n')
        res.end('{"message":{"content":""},"done":true,"done_reason":"stop"}\n')
      }
    },
    { gpuMemorySamplerEnabled: true },
    { gpuMemorySamplerFactory: () => cancelFake.sampler },
  )
  const first = await postChat(cancelled.gateway.baseUrl, basicChatBody())
  const reader = first.body?.getReader()
  assert.ok(reader)
  await reader.read()
  await reader.cancel()
  await sleep(250)
  assert.equal(cancelFake.state.stops, 1)
  const second = await postChat(cancelled.gateway.baseUrl, basicChatBody())
  assert.equal(second.status, 200)
  await readSse(second)
})

test('GPU adapter memory sampler is stopped on first-token timeout', async (t) => {
  const fake = createFakeSampler({ baselineMb: 100, peakMb: 200, postMb: 150 })
  const { gateway } = await setupOllama(
    t,
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      res.flushHeaders()
    },
    { firstTokenTimeoutMs: 80, gpuMemorySamplerEnabled: true },
    { gpuMemorySamplerFactory: () => fake.sampler },
  )
  const response = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(response.status, 504)
  await response.json()
  await sleep(40)
  assert.equal(fake.state.stops, 1)
})

test('GPU sampler failures degrade to unavailable memory without breaking the run', async (t) => {
  const fake = createFakeSampler({ baselineMb: 100, peakMb: 200, postMb: 150 }, { stopError: true })
  const { gateway } = await setupOllama(t, undefined, { gpuMemorySamplerEnabled: true }, {
    gpuMemorySamplerFactory: () => fake.sampler,
  })
  const events = await readSse(await postChat(gateway.baseUrl, basicChatBody()))
  const telemetry = telemetryOf(events)
  assert.equal(events[events.length - 1].event, 'done')
  assert.equal(telemetry.gpuAdapterMemory.provenance, 'unavailable')
  assert.equal(telemetry.gpuAdapterMemory.peakMb, null)
  assert.equal(fake.state.stops, 1)
})

test('usage-only streams without content deltas do not produce derived throughput', async (t) => {
  const { gateway } = await setupOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"thinking":"SECRET_THINK","content":""},"done":false}\n')
    res.end('{"message":{"content":""},"done":true,"done_reason":"length","eval_count":40,"eval_duration":2000000000}\n')
  })
  const events = await readSse(await postChat(gateway.baseUrl, basicChatBody()))
  const telemetry = telemetryOf(events)
  assert.equal(telemetry.outputTokens.value, 40)
  assert.equal(telemetry.tokensPerSecond.provenance, 'provider-reported')
  assert.equal(telemetry.timeToFirstTokenMs.provenance, 'unavailable')
  assert.equal(telemetry.gpuAdapterMemory.provenance, 'unavailable')
})


test('client disconnect during GPU sampler startup prevents upstream inference and releases the slot', async (t) => {
  const blocking = createBlockingSampler({ baselineMb: 100, peakMb: 200, postMb: 150 })
  const { ollama, gateway } = await setupOllama(t, undefined, { gpuMemorySamplerEnabled: true }, {
    gpuMemorySamplerFactory: () => blocking.sampler,
  })

  const controller = new AbortController()
  const pending = fetch(`${gateway.baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(basicChatBody()),
    signal: controller.signal,
  }).catch(() => 'aborted')

  const waitStart = Date.now()
  while (blocking.state.starts === 0 && Date.now() - waitStart < 3000) await sleep(10)
  assert.equal(blocking.state.starts, 1, 'gateway should be awaiting the sampler baseline')

  controller.abort()
  await pending
  await sleep(60)
  blocking.releaseStart()
  await sleep(150)

  assert.equal(ollama.state.chatRequests.length, 0, 'upstream inference must not start after client disconnect')
  assert.equal(blocking.state.stops, 1, 'sampler must be stopped on the aborted startup path')

 // The concurrency slot must be free again for a subsequent request.
  const second = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(second.status, 200)
  const events = await readSse(second)
  assert.equal(events[events.length - 1].event, 'done')
  assert.equal(ollama.state.chatRequests.length, 1)
  assert.equal(blocking.state.stops, 2)
})


test('LM Studio reasoning-off option sends reasoning_effort none only for listed model ids', async (t) => {
  const openai = await startOpenAiMock({ models: ['mock-openai', 'other-model'] })
  t.after(() => openai.close())
  const gateway = await startGateway(
    makeConfig([openai.config], { lmstudioReasoningOffModels: ['mock-openai'] }),
  )
  t.after(() => gateway.close())

  await readSse(await postChat(gateway.baseUrl, basicChatBody('lmstudio:mock-openai')))
  await readSse(await postChat(gateway.baseUrl, basicChatBody('lmstudio:other-model')))
  assert.equal(openai.state.chatRequests[0].reasoning_effort, 'none')
  assert.equal(openai.state.chatRequests[0].model, 'mock-openai')
  assert.equal('reasoning_effort' in openai.state.chatRequests[1], false)
  assert.equal(openai.state.chatRequests[1].model, 'other-model')
})

test('reasoning-off option does not alter the Ollama adapter request', async (t) => {
  const { ollama, gateway } = await setupOllama(t, undefined, {
    lmstudioReasoningOffModels: ['mock-chat:latest'],
  })
  await readSse(await postChat(gateway.baseUrl, basicChatBody('ollama:mock-chat:latest')))
  assert.equal('reasoning_effort' in ollama.state.chatRequests[0], false)
  assert.deepEqual(ollama.state.chatRequests[0], {
    model: 'mock-chat:latest',
    messages: [{ role: 'user', content: 'Hello mock provider' }],
    stream: true,
    options: { temperature: 0.7, top_p: 0.9, num_predict: 1024 },
  })
})

test('OpenAI-compatible reasoning-only stream yields reasoning events, no deltas and no-final-answer', async (t) => {
  const openai = await startOpenAiMock({
    chat: (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"reasoning_content":"SECRET_GATEWAY_OPENAI_THOUGHT"},"finish_reason":null}]}\n\n')
      res.write('data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n')
      res.write('data: {"choices":[],"usage":{"completion_tokens":40}}\n\n')
      res.end('data: [DONE]\n\n')
    },
  })
  t.after(() => openai.close())
  const gateway = await startGateway(makeConfig([openai.config]))
  t.after(() => gateway.close())

  const events = await readSse(await postChat(gateway.baseUrl, basicChatBody('lmstudio:mock-openai')))
  assert.deepEqual(events.map((event) => event.event), ['start', 'reasoning', 'reasoning', 'telemetry', 'done'])
  assert.deepEqual(
    events.filter((event) => event.event === 'reasoning').map((event) => event.data),
    [{ active: true }, { active: false }],
  )
  assert.equal(events.some((event) => event.event === 'delta'), false)
  const telemetry = telemetryOf(events)
  assert.equal(telemetry.timeToFirstTokenMs.provenance, 'unavailable')
  assert.equal(telemetry.outputTokens.value, 40)
  assert.equal(telemetry.outputTokens.provenance, 'provider-reported')
  assert.equal(telemetry.tokensPerSecond.provenance, 'unavailable')
  assert.deepEqual(events[events.length - 1].data, { finishReason: 'length', outcome: 'no-final-answer', truncated: true })
  assert.equal(JSON.stringify(events).includes('SECRET_GATEWAY_OPENAI_THOUGHT'), false)
})

test('OpenAI-compatible reasoning then content closes reasoning before deltas and reports derived throughput', async (t) => {
  const openai = await startOpenAiMock({
    chat: (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"reasoning_content":"SECRET_GATEWAY_THOUGHT"},"finish_reason":null}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"Hi "},"finish_reason":null}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"there"},"finish_reason":"stop"}]}\n\n')
      res.write('data: {"choices":[],"usage":{"completion_tokens":7}}\n\n')
      res.end('data: [DONE]\n\n')
    },
  })
  t.after(() => openai.close())
  const gateway = await startGateway(makeConfig([openai.config]))
  t.after(() => gateway.close())

  const events = await readSse(await postChat(gateway.baseUrl, basicChatBody('lmstudio:mock-openai')))
  assert.deepEqual(
    events.map((event) => event.event),
    ['start', 'reasoning', 'reasoning', 'delta', 'delta', 'telemetry', 'done'],
  )
  assert.deepEqual(
    events.filter((event) => event.event === 'reasoning').map((event) => event.data),
    [{ active: true }, { active: false }],
  )
  assert.deepEqual(
    events.filter((event) => event.event === 'delta').map((event) => event.data.text),
    ['Hi ', 'there'],
  )
  const telemetry = telemetryOf(events)
  assert.equal(telemetry.timeToFirstTokenMs.provenance, 'measured')
  assert.equal(telemetry.outputTokens.value, 7)
  assert.equal(telemetry.outputTokens.provenance, 'provider-reported')
  assert.equal(telemetry.tokensPerSecond.provenance, 'gateway-derived')
  assert.deepEqual(events[events.length - 1].data, { finishReason: 'stop', outcome: 'final-answer', truncated: false })
  assert.equal(JSON.stringify(events).includes('SECRET_GATEWAY_THOUGHT'), false)
})

// ---------------------- metadata and residency gate ----------------------

test('requireResidentModel is disabled by default and reported by /api/health', async (t) => {
  const { gateway } = await setupProviders(t)
  const health = await jsonOf<HealthBody>(await fetch(`${gateway.baseUrl}/api/health`))
  assert.equal(health.requireResidentModel, false)
})

test('default-off residency gate preserves inference for models not confirmed resident', async (t) => {
  const { ollama, gateway } = await setupProviders(t)
 // The Ollama mock reports no loaded models (/api/ps empty), so residency is false.
  const response = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(response.status, 200)
  const events = await readSse(response)
  assert.equal(events[events.length - 1].event, 'done')
  assert.equal(ollama.state.chatRequests.length, 1)
})

test('requireResidentModel fails closed with 409 model_not_ready for unloaded and unknown models', async (t) => {
  const openai = await startOpenAiMock({
    models: ['loaded-model', 'unloaded-model', 'unknown-model'],
    v0Models: [
      {
        id: 'loaded-model',
        state: 'loaded',
        quantization: 'Q4_K_M',
        max_context_length: 8192,
        loaded_context_length: 4096,
      },
      { id: 'unloaded-model', state: 'not-loaded', max_context_length: 8192 },
    ],
    v1Models: [
      {
        key: 'loaded-model',
        loaded_instances: [{ id: 'loaded-model', engine: 'llama.cpp', config: { context_length: 4096 } }],
        max_context_length: 8192,
      },
      { key: 'unloaded-model', loaded_instances: [], max_context_length: 8192 },
    ],
  })
  t.after(() => openai.close())
  const gateway = await startGateway(makeConfig([openai.config], { requireResidentModel: true }))
  t.after(() => gateway.close())

  for (const model of ['unloaded-model', 'unknown-model']) {
    const response = await postChat(gateway.baseUrl, basicChatBody(`lmstudio:${model}`))
    assert.equal(response.status, 409, model)
    const body = (await response.json()) as ErrorBody
    assert.equal(body.error.code, 'model_not_ready', model)
    assert.equal(body.error.retryable, false, model)
  }
  assert.equal(openai.state.chatRequests.length, 0)

  const allowed = await postChat(gateway.baseUrl, basicChatBody('lmstudio:loaded-model'))
  assert.equal(allowed.status, 200)
  const events = await readSse(allowed)
  assert.equal(events[events.length - 1].event, 'done')
  assert.equal(openai.state.chatRequests.length, 1)

  const health = await jsonOf<HealthBody>(await fetch(`${gateway.baseUrl}/api/health`))
  assert.equal(health.requireResidentModel, true)
})

test('/api/models exposes verified metadata with explicit nulls and stays GET-only', async (t) => {
  const openai = await startOpenAiMock({
    models: ['m-loaded', 'm-unloaded', 'm-unknown'],
    v0Models: [
      {
        id: 'm-loaded',
        state: 'loaded',
        quantization: 'Q4_K_M',
        max_context_length: 32768,
        loaded_context_length: 4096,
        capabilities: ['tool_use'],
      },
      { id: 'm-unloaded', state: 'not-loaded', max_context_length: 8192 },
    ],
    v1Models: [
      {
        key: 'm-loaded',
        quantization: { name: 'Q4_K_M' },
        loaded_instances: [{ id: 'm-loaded', engine: 'llama.cpp', config: { context_length: 4096 } }],
        max_context_length: 32768,
        capabilities: {
          vision: false,
          trained_for_tool_use: true,
          reasoning: { allowed_options: ['off', 'on'], default: 'on' },
        },
      },
      {
        key: 'm-unloaded',
        quantization: { name: 'Q8_0' },
        loaded_instances: [],
        max_context_length: 8192,
        capabilities: { vision: true, trained_for_tool_use: false },
      },
    ],
  })
  t.after(() => openai.close())
  const gateway = await startGateway(makeConfig([openai.config]))
  t.after(() => gateway.close())

  const body = await jsonOf<ModelsBody>(await fetch(`${gateway.baseUrl}/api/models`))
  const byId = new Map(body.models.map((model) => [model.id, model]))
  const loaded = byId.get('lmstudio:m-loaded')
  assert.ok(loaded)
  assert.equal(loaded.availability, 'ready')
  assert.equal(loaded.resident, true)
  assert.equal(loaded.loadedContextLength, 4096)
  assert.equal(loaded.maxContextLength, 32768)
  assert.equal(loaded.quantisation, 'Q4_K_M')
  assert.equal(loaded.engine, 'llama.cpp')
  assert.deepEqual(loaded.reasoning, { allowedOptions: ['off', 'on'], default: 'on' })
  assert.equal(loaded.providerVersion, null)
  assert.deepEqual(loaded.capabilities, {
    chat: true, textCompletion: true,
    streaming: true,
    vision: false,
    tools: true,
    contextWindow: 32768,
  })

  const unloaded = byId.get('lmstudio:m-unloaded')
  assert.ok(unloaded)
  assert.equal(unloaded.availability, 'listed')
  assert.equal(unloaded.resident, false)
  assert.equal(unloaded.loadedContextLength, null)
  assert.equal(unloaded.quantisation, 'Q8_0')
  assert.equal(unloaded.reasoning, null)

  const unknown = byId.get('lmstudio:m-unknown')
  assert.ok(unknown)
  assert.equal(unknown.availability, 'unknown')
  assert.equal(unknown.resident, null)
  assert.equal(unknown.quantisation, null)
  assert.equal(unknown.reasoning, null)
  assert.equal(unknown.providerVersion, null)

  await sleep(10)
  assert.ok(openai.state.requests.every((entry) => entry.startsWith('GET ')))
  assert.equal(openai.state.chatRequests.length, 0)
})

// ---------------------- completion semantics ----------------------

test('done marks length-limited output truncated while outcome reports content presence', async (t) => {
  const { gateway } = await setupOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.end('{"message":{"content":"partial answer"},"done":true,"done_reason":"length"}\n')
  })
  const response = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(response.status, 200)
  const events = await readSse(response)
  assert.deepEqual(events[events.length - 1].data, {
    finishReason: 'length',
    outcome: 'final-answer',
    truncated: true,
  })
})

test('done collapses non-standard Ollama reasons to other, never stop', async (t) => {
  const cases: Array<[string, string]> = [
    ['content_filter', 'other'],
    ['weird_provider_reason', 'other'],
  ]
  for (const [reason, expected] of cases) {
    const { gateway } = await setupOllama(t, (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      res.end(`{"message":{"content":"partial"},"done":true,"done_reason":"${reason}"}\n`)
    })
    const response = await postChat(gateway.baseUrl, basicChatBody())
    const events = await readSse(response)
    assert.deepEqual(events[events.length - 1].data, {
      finishReason: expected,
      outcome: 'final-answer',
      truncated: false,
    }, reason)
  }
})

test('OpenAI-compatible finish_reason content_filter and tool_calls reach the done event truthfully', async (t) => {
  for (const [reason, expected] of [
    ['content_filter', 'content_filter'],
    ['tool_calls', 'tool_calls'],
    ['unexpected_reason', 'other'],
  ] as const) {
    const openai = await startOpenAiMock({
      chat: (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: {"choices":[{"delta":{"content":"x"},"finish_reason":"${reason}"}]}\n\n`)
        res.end('data: [DONE]\n\n')
      },
    })
    t.after(() => openai.close())
    const gateway = await startGateway(makeConfig([openai.config]))
    t.after(() => gateway.close())
    const response = await postChat(gateway.baseUrl, basicChatBody('lmstudio:mock-openai'))
    const events = await readSse(response)
    assert.deepEqual(events[events.length - 1].data, {
      finishReason: expected,
      outcome: 'final-answer',
      truncated: false,
    }, reason)
  }
})

// ---------------------- reliability and effective params ----------------------

test('start event captures effective request parameters and reasoning mode without prompts', async (t) => {
  const { gateway } = await setupProviders(t, { lmstudioReasoningOffModels: ['mock-openai'] })
  const response = await postChat(
    gateway.baseUrl,
    basicChatBody('lmstudio:mock-openai', {
      params: { temperature: 0.2, topP: 0.5, maxTokens: 128 },
    }),
  )
  assert.equal(response.status, 200)
  const events = await readSse(response)
  assert.deepEqual(events[0].data.params, { temperature: 0.2, topP: 0.5, maxTokens: 128 })
  assert.equal(events[0].data.reasoning, 'off')
  assert.equal(JSON.stringify(events[0].data).includes('Hello mock provider'), false)

  const ollamaResponse = await postChat(gateway.baseUrl, basicChatBody())
  const ollamaEvents = await readSse(ollamaResponse)
  assert.deepEqual(ollamaEvents[0].data.params, { temperature: 0.7, topP: 0.9, maxTokens: 1024 })
  assert.equal(ollamaEvents[0].data.reasoning, 'provider-default')
  assert.equal(JSON.stringify(ollamaEvents[0].data).includes('Hello mock provider'), false)
})

test('reasoning text never leaks into user-visible deltas when reasoning and content interleave', async (t) => {
  const openai = await startOpenAiMock({
    chat: (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"reasoning_content":"REASONING_SECRET_A"},"finish_reason":null}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"Visible "},"finish_reason":null}]}\n\n')
      res.write('data: {"choices":[{"delta":{"reasoning_content":"REASONING_SECRET_B"},"finish_reason":null}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"answer"},"finish_reason":"stop"}]}\n\n')
      res.end('data: [DONE]\n\n')
    },
  })
  t.after(() => openai.close())
  const gateway = await startGateway(makeConfig([openai.config]))
  t.after(() => gateway.close())

  const response = await postChat(gateway.baseUrl, basicChatBody('lmstudio:mock-openai'))
  const events = await readSse(response)
  const visible = events
    .filter((event) => event.event === 'delta')
    .map((event) => String(event.data.text))
    .join('')
  assert.equal(visible, 'Visible answer')
  const serialised = JSON.stringify(events)
  assert.equal(serialised.includes('REASONING_SECRET_A'), false)
  assert.equal(serialised.includes('REASONING_SECRET_B'), false)
})

test('unavailable models are rejected before any provider chat request', async (t) => {
  const { ollama, gateway } = await setupProviders(t)
  const response = await postChat(gateway.baseUrl, basicChatBody('ollama:not-a-real-model'))
  assert.equal(response.status, 404)
  assert.equal(((await response.json()) as ErrorBody).error.code, 'model_not_found')
  assert.equal(ollama.state.chatRequests.length, 0)
})

// ---------------------- deterministic seed ----------------------

test('optional seed flows through validation, start params and both provider adapters', async (t) => {
  const { ollama, openai, gateway } = await setupProviders(t)
  const ollamaResponse = await postChat(
    gateway.baseUrl,
    basicChatBody('ollama:mock-chat:latest', {
      params: { temperature: 0, topP: 1, maxTokens: 128, seed: 0 },
    }),
  )
  assert.equal(ollamaResponse.status, 200)
  const ollamaEvents = await readSse(ollamaResponse)
  assert.deepEqual(ollamaEvents[0].data.params, { temperature: 0, topP: 1, maxTokens: 128, seed: 0 })
  assert.equal((ollama.state.chatRequests[0].options as Record<string, unknown>).seed, 0)

  const openaiResponse = await postChat(
    gateway.baseUrl,
    basicChatBody('lmstudio:mock-openai', {
      params: { temperature: 0, topP: 1, maxTokens: 128, seed: 42 },
    }),
  )
  assert.equal(openaiResponse.status, 200)
  const openaiEvents = await readSse(openaiResponse)
  assert.deepEqual(openaiEvents[0].data.params, { temperature: 0, topP: 1, maxTokens: 128, seed: 42 })
  assert.equal(openai.state.chatRequests[0].seed, 42)

 // Without seed the request bodies stay exactly as before (no seed field).
  await readSse(await postChat(gateway.baseUrl, basicChatBody('ollama:mock-chat:latest')))
  await readSse(await postChat(gateway.baseUrl, basicChatBody('lmstudio:mock-openai')))
  assert.equal('seed' in (ollama.state.chatRequests[1].options as Record<string, unknown>), false)
  assert.equal('seed' in openai.state.chatRequests[1], false)
  const rejection = await postChat(
    gateway.baseUrl,
    basicChatBody('ollama:mock-chat:latest', { params: { seed: -1 } }),
  )
  assert.equal(rejection.status, 400)
  assert.equal(((await rejection.json()) as ErrorBody).error.code, 'invalid_request')
})

// ---------------------- strict residency structural validation ----------------------

test('Strict residency rejects malformed, non-matching and contradictory loaded-instance metadata before any provider chat call', async (t) => {
  const openai = await startOpenAiMock({
    models: ['malformed-null', 'malformed-id', 'ambiguous-multi', 'contradictory', 'genuine'],
    v0Models: [
      { id: 'malformed-null', state: 'loaded', max_context_length: 8192 },
      { id: 'contradictory', state: 'loaded', max_context_length: 8192 },
      {
        id: 'genuine',
        state: 'loaded',
        quantization: 'Q4_K_M',
        max_context_length: 8192,
        loaded_context_length: 4096,
      },
    ],
    v1Models: [
      { key: 'malformed-null', loaded_instances: [null], max_context_length: 8192 },
      {
        key: 'malformed-id',
        loaded_instances: [{ id: 'other-model', engine: 'llama.cpp', config: { context_length: 2048 } }],
        max_context_length: 8192,
      },
      {
        key: 'ambiguous-multi',
        loaded_instances: [{ id: 'ambiguous-multi' }, { id: 'ambiguous-multi' }],
        max_context_length: 8192,
      },
      { key: 'contradictory', loaded_instances: [], max_context_length: 8192 },
      {
        key: 'genuine',
        loaded_instances: [{ id: 'genuine', engine: 'llama.cpp', config: { context_length: 4096 } }],
        max_context_length: 8192,
      },
    ],
  })
  t.after(() => openai.close())
  const gateway = await startGateway(makeConfig([openai.config], { requireResidentModel: true }))
  t.after(() => gateway.close())

  for (const model of ['malformed-null', 'malformed-id', 'ambiguous-multi', 'contradictory']) {
    const response = await postChat(gateway.baseUrl, basicChatBody(`lmstudio:${model}`))
    assert.equal(response.status, 409, model)
    const body = (await response.json()) as ErrorBody
    assert.equal(body.error.code, 'model_not_ready', model)
    assert.equal(body.error.retryable, false, model)
  }
  assert.equal(openai.state.chatRequests.length, 0)

  const modelsBody = await jsonOf<ModelsBody>(await fetch(`${gateway.baseUrl}/api/models`))
  for (const model of ['malformed-null', 'malformed-id', 'ambiguous-multi', 'contradictory']) {
    const entry = modelsBody.models.find((candidate) => candidate.id === `lmstudio:${model}`)
    assert.equal(entry?.resident, null, model)
    assert.equal(entry?.availability, 'unknown', model)
  }

  const genuine = await postChat(gateway.baseUrl, basicChatBody('lmstudio:genuine'))
  assert.equal(genuine.status, 200)
  const events = await readSse(genuine)
  assert.equal(events[events.length - 1].event, 'done')
  assert.equal(openai.state.chatRequests.length, 1)
})

// ---------------------- / strict residency permutations ----------------------

test('Strict Chat and Lab reject contradictory or malformed LM Studio metadata in both orders with zero provider completion requests', async () => {
  const modelId = 'm-strict'
  const modelRef = `lmstudio:${modelId}`
  const v0Loaded = { id: modelId, state: 'loaded', max_context_length: 8192 }
  const v0Unloaded = { id: modelId, state: 'not-loaded', max_context_length: 8192 }
  const v1Loaded = {
    key: modelId,
    loaded_instances: [{ id: modelId, engine: 'llama.cpp', config: { context_length: 4096 } }],
    max_context_length: 8192,
  }
  const v1Unloaded = { key: modelId, loaded_instances: [], max_context_length: 8192 }
  const variants: Array<{ label: string; options: Parameters<typeof startOpenAiMock>[0] }> = [
    { label: 'v1 contradiction loaded-first', options: { models: [modelId], v1Models: [v1Loaded, v1Unloaded] } },
    { label: 'v1 contradiction unloaded-first', options: { models: [modelId], v1Models: [v1Unloaded, v1Loaded] } },
    { label: 'v0 contradiction loaded-first', options: { models: [modelId], v0Models: [v0Loaded, v0Unloaded] } },
    { label: 'v0 contradiction unloaded-first', options: { models: [modelId], v0Models: [v0Unloaded, v0Loaded] } },
    {
      label: 'v1 key/id mismatch',
      options: { models: [modelId], v1Models: [{ ...v1Loaded, id: 'other-model' }] },
    },
    {
      label: 'v0/v1 context conflict',
      options: {
        models: [modelId],
        v0Models: [{ ...v0Loaded, loaded_context_length: 2048 }],
        v1Models: [v1Loaded],
      },
    },
    {
      label: 'v1 malformed JSON',
      options: { models: [modelId], v0Models: [v0Loaded], invalidJsonPaths: ['/api/v1/models'] },
    },
    { label: 'v1 wrong envelope', options: { models: [modelId], v0Models: [v0Loaded], v1Raw: { models: {} } } },
    { label: 'v1 null member', options: { models: [modelId], v0Models: [v0Loaded], v1Raw: { models: [null] } } },
    { label: 'v1 duplicate identical', options: { models: [modelId], v1Models: [v1Loaded, v1Loaded] } },
    {
      label: 'v0 malformed member with valid v1',
      options: { models: [modelId], v0Raw: { data: [null] }, v1Models: [v1Loaded] },
    },
  ]
  for (const variant of variants) {
    const mock = await startOpenAiMock(variant.options)
    const gateway = await startGateway(makeConfig([mock.config], { requireResidentModel: true }))
    try {
      const chat = await postChat(gateway.baseUrl, basicChatBody(modelRef))
      assert.equal(chat.status, 409, `${variant.label} chat`)
      assert.equal(((await chat.json()) as ErrorBody).error.code, 'model_not_ready', `${variant.label} chat`)
      const lab = await fetch(`${gateway.baseUrl}/api/lab/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelRef, prompt: 'Synthetic residency probe' }),
      })
      assert.equal(lab.status, 409, `${variant.label} lab`)
      assert.equal(((await lab.json()) as ErrorBody).error.code, 'model_not_ready', `${variant.label} lab`)
      assert.equal(mock.state.chatRequests.length, 0, `${variant.label} provider completion calls`)
      const modelsBody = await jsonOf<ModelsBody>(await fetch(`${gateway.baseUrl}/api/models`))
      const entry = modelsBody.models.find((candidate) => candidate.id === modelRef)
      assert.equal(entry?.resident, null, `${variant.label} resident`)
      assert.equal(entry?.availability, 'unknown', `${variant.label} availability`)
    } finally {
      await gateway.close()
      await mock.close()
    }
  }
})

test('Strict Chat and Lab still succeed for valid unambiguous LM Studio residency evidence', async () => {
  const modelId = 'm-valid'
  const modelRef = `lmstudio:${modelId}`
  const loadedV0 = { id: modelId, state: 'loaded', max_context_length: 8192, loaded_context_length: 4096 }
  const loadedV1 = {
    key: modelId,
    loaded_instances: [{ id: modelId, engine: 'llama.cpp', config: { context_length: 4096 } }],
    max_context_length: 8192,
  }
  const variants: Array<{ label: string; options: Parameters<typeof startOpenAiMock>[0] }> = [
    { label: 'v0 only', options: { models: [modelId], v0Models: [loadedV0] } },
    { label: 'v1 only', options: { models: [modelId], v1Models: [loadedV1] } },
    { label: 'both consistent', options: { models: [modelId], v0Models: [loadedV0], v1Models: [loadedV1] } },
  ]
  for (const variant of variants) {
    const mock = await startOpenAiMock(variant.options)
    const gateway = await startGateway(makeConfig([mock.config], { requireResidentModel: true }))
    try {
      const chat = await postChat(gateway.baseUrl, basicChatBody(modelRef))
      assert.equal(chat.status, 200, `${variant.label} chat`)
      await readSse(chat)
      const lab = await fetch(`${gateway.baseUrl}/api/lab/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelRef, prompt: 'Synthetic residency probe' }),
      })
      assert.equal(lab.status, 200, `${variant.label} lab`)
      await readSse(lab)
      assert.equal(mock.state.chatRequests.length, 2, `${variant.label} provider completion calls`)
    } finally {
      await gateway.close()
      await mock.close()
    }
  }
})

test('Strict Chat and Lab reject conflicting or duplicate Ollama /api/ps identities with zero provider completion requests', async (t) => {
  const name = 'mock-chat:latest'
  const modelRef = `ollama:${name}`
  const valid = { name, model: name, digest: mockOllamaDigest(name), context_length: 4096 }
  const variants: Array<[string, unknown]> = [
    ['conflicting name/model', { models: [{ name, model: 'other:latest', context_length: 4096 }] }],
    ['conflicting reversed aliases', { models: [{ name: 'other:latest', model: name, context_length: 4096 }] }],
    ['duplicate identity same context', { models: [valid, { ...valid }] }],
    ['duplicate identity conflicting context', { models: [valid, { ...valid, context_length: 2048 }] }],
    ['duplicate reversed', { models: [{ ...valid, context_length: 2048 }, valid] }],
    ['valid plus null', { models: [valid, null] }],
    ['null entry', { models: [null] }],
    ['empty list', { models: [] }],
    ['zero context', { models: [{ ...valid, context_length: 0 }] }],
  ]
  for (const [label, psRaw] of variants) {
    const mock = await startOllamaMock({ psRaw })
    const gateway = await startGateway(makeConfig([mock.config], { requireResidentModel: true }))
    try {
      const chat = await postChat(gateway.baseUrl, basicChatBody(modelRef))
      assert.equal(chat.status, 409, `${label} chat`)
      assert.equal(((await chat.json()) as ErrorBody).error.code, 'model_not_ready', `${label} chat`)
      const lab = await fetch(`${gateway.baseUrl}/api/lab/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelRef, prompt: 'Synthetic residency probe' }),
      })
      assert.equal(lab.status, 409, `${label} lab`)
      assert.equal(((await lab.json()) as ErrorBody).error.code, 'model_not_ready', `${label} lab`)
      assert.equal(mock.state.chatRequests.length, 0, `${label} provider completion calls`)
    } finally {
      await gateway.close()
      await mock.close()
    }
  }
  const positive = await startOllamaMock({ psRaw: { models: [valid] } })
  t.after(() => positive.close())
  const positiveGateway = await startGateway(makeConfig([positive.config], { requireResidentModel: true }))
  t.after(() => positiveGateway.close())
  const chatOk = await postChat(positiveGateway.baseUrl, basicChatBody(modelRef))
  assert.equal(chatOk.status, 200)
  await readSse(chatOk)
  const labOk = await fetch(`${positiveGateway.baseUrl}/api/lab/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: modelRef, prompt: 'Synthetic residency probe' }),
  })
  assert.equal(labOk.status, 200)
  await readSse(labOk)
  assert.equal(positive.state.chatRequests.length, 2)
})

// ---------------------- semantic residency HTTP invariants ----------------------

test('Strict Chat and Lab reject invalid or contradictory context values and non-canonical identities with zero provider completion requests', async () => {
  const modelId = 'm-sem'
  const modelRef = `lmstudio:${modelId}`
  const v0Loaded = { id: modelId, state: 'loaded', max_context_length: 8192, loaded_context_length: 4096 }
  const v1Loaded = {
    key: modelId,
    loaded_instances: [{ id: modelId, engine: 'llama.cpp', config: { context_length: 4096 } }],
    max_context_length: 8192,
  }
  const variants: Array<{ label: string; options: Parameters<typeof startOpenAiMock>[0]; expectedStatus?: number }> = [
    {
      label: 'v0 negative loaded context',
      options: { models: [modelId], v0Models: [{ ...v0Loaded, loaded_context_length: -1 }], v1Models: [v1Loaded] },
    },
    {
      label: 'v0 string loaded context with v1 absent',
      options: { models: [modelId], v0Models: [{ ...v0Loaded, loaded_context_length: 'not-number' }] },
    },
    {
      label: 'v0 fractional loaded context',
      options: { models: [modelId], v0Models: [{ ...v0Loaded, loaded_context_length: 4096.5 }], v1Models: [v1Loaded] },
    },
    {
      label: 'v1 negative max context',
      options: { models: [modelId], v0Models: [v0Loaded], v1Models: [{ ...v1Loaded, max_context_length: -1 }] },
    },
    {
      label: 'v1 loaded context exceeds max',
      options: { models: [modelId], v0Models: [v0Loaded], v1Models: [{ ...v1Loaded, max_context_length: 2048 }] },
    },
    {
      label: 'v0/v1 max context disagree',
      options: { models: [modelId], v0Models: [v0Loaded], v1Models: [{ ...v1Loaded, max_context_length: 4096 }] },
    },
    {
      label: 'v0 not-loaded with loaded context',
      options: {
        models: [modelId],
        v0Models: [{ id: modelId, state: 'not-loaded', loaded_context_length: 4096 }],
        v1Models: [v1Loaded],
      },
    },
    {
      label: 'v1 id-only row',
      options: {
        models: [modelId],
        v1Models: [{ id: modelId, loaded_instances: [{ id: modelId }], max_context_length: 8192 }],
      },
    },
    {
      label: 'duplicate discovery identities',
      options: { models: [modelId, modelId], v0Models: [v0Loaded], v1Models: [v1Loaded] },
      expectedStatus: 502,
    },
  ]
  for (const variant of variants) {
    const mock = await startOpenAiMock(variant.options)
    const gateway = await startGateway(makeConfig([mock.config], { requireResidentModel: true }))
    try {
      const expected = variant.expectedStatus ?? 409
      const chat = await postChat(gateway.baseUrl, basicChatBody(modelRef))
      assert.equal(chat.status, expected, `${variant.label} chat`)
      const chatBody = (await chat.json()) as ErrorBody
      if (expected === 409) assert.equal(chatBody.error.code, 'model_not_ready', `${variant.label} chat`)
      const lab = await fetch(`${gateway.baseUrl}/api/lab/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelRef, prompt: 'Synthetic residency probe' }),
      })
      assert.equal(lab.status, expected, `${variant.label} lab`)
      const labBody = (await lab.json()) as ErrorBody
      if (expected === 409) assert.equal(labBody.error.code, 'model_not_ready', `${variant.label} lab`)
      assert.equal(mock.state.chatRequests.length, 0, `${variant.label} provider completion calls`)
    } finally {
      await gateway.close()
      await mock.close()
    }
  }
})

test('Strict Chat and Lab reject Ollama tag alias/duplicate/context contradictions with zero provider completion requests', async () => {
  const name = 'mock-chat:latest'
  const modelRef = `ollama:${name}`
  const variants: Array<{ label: string; options: Parameters<typeof startOllamaMock>[0]; expectedStatus: number }> = [
    {
      label: 'tag name/model alias conflict',
      options: {
        models: [name],
        tagsRaw: { models: [{ name, model: 'other:latest', details: { context_length: 1024 } }] },
        psRaw: { models: [{ name, model: name, context_length: 4096 }] },
      },
      expectedStatus: 502,
    },
    {
      label: 'duplicate tag identity',
      options: { models: [name], tagsRaw: { models: [{ name }, { name }] } },
      expectedStatus: 502,
    },
    {
      label: 'invalid tag context',
      options: { models: [name], tagsRaw: { models: [{ name, details: { context_length: -1 } }] } },
      expectedStatus: 502,
    },
    {
      label: 'ps context exceeds tag maximum',
      options: {
        models: [name],
        tagsRaw: {
          models: [{ name, digest: mockOllamaDigest(name), details: { context_length: 1024 } }],
        },
        psRaw: {
          models: [{ name, model: name, digest: mockOllamaDigest(name), context_length: 4096 }],
        },
      },
      expectedStatus: 409,
    },
  ]
  for (const variant of variants) {
    const mock = await startOllamaMock(variant.options)
    const gateway = await startGateway(makeConfig([mock.config], { requireResidentModel: true }))
    try {
      const chat = await postChat(gateway.baseUrl, basicChatBody(modelRef))
      assert.equal(chat.status, variant.expectedStatus, `${variant.label} chat`)
      const lab = await fetch(`${gateway.baseUrl}/api/lab/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelRef, prompt: 'Synthetic residency probe' }),
      })
      assert.equal(lab.status, variant.expectedStatus, `${variant.label} lab`)
      assert.equal(mock.state.chatRequests.length, 0, `${variant.label} provider completion calls`)
    } finally {
      await gateway.close()
      await mock.close()
    }
  }
 // Positive control: valid unambiguous Ollama evidence with max context >= loaded context.
  const positive = await startOllamaMock({
    models: [name],
    tagsRaw: {
      models: [
        { name, model: name, digest: mockOllamaDigest(name), details: { context_length: 8192 } },
      ],
    },
    psRaw: {
      models: [{ name, model: name, digest: mockOllamaDigest(name), context_length: 4096 }],
    },
  })
  const positiveGateway = await startGateway(makeConfig([positive.config], { requireResidentModel: true }))
  try {
    const chat = await postChat(positiveGateway.baseUrl, basicChatBody(modelRef))
    assert.equal(chat.status, 200)
    await readSse(chat)
    const lab = await fetch(`${positiveGateway.baseUrl}/api/lab/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelRef, prompt: 'Synthetic residency probe' }),
    })
    assert.equal(lab.status, 200)
    await readSse(lab)
    assert.equal(positive.state.chatRequests.length, 2)
  } finally {
    await positiveGateway.close()
    await positive.close()
  }
})
