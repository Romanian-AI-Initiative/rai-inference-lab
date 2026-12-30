import assert from 'node:assert/strict'
import test from 'node:test'
import { OllamaAdapter, parseOllamaGenerateLine } from '../server/adapters/ollama.ts'
import {
  OpenAiCompatibleAdapter,
  createOpenAiStreamState,
  parseOpenAiCompletionSseBlock,
} from '../server/adapters/openaiCompatible.ts'
import type { AdapterCompletionRequest, AdapterStreamEvent, InferenceAdapter } from '../server/adapters/types.ts'
import { GatewayError } from '../server/errors.ts'
import { MODEL_CATALOGUE } from '../server/modelCatalogue.ts'
import { REQUEST_LIMITS, validateCompletionRequest } from '../server/validation.ts'
import {
  basicCompletionBody,
  makeConfig,
  postCompletion,
  readSse,
  sendJsonMock,
  sleep,
  startGateway,
  startOllamaMock,
  startOpenAiMock,
  type ChatOverride,
} from './helpers.ts'

function completionRequest(
  overrides: Partial<AdapterCompletionRequest> = {},
): AdapterCompletionRequest {
  return {
    model: 'mock-chat:latest',
    prompt: 'Prefix de pornire ',
    params: { temperature: 0.5, topP: 0.8, maxTokens: 16, seed: 7 },
    ...overrides,
  }
}

function context(): { signal: AbortSignal; runId: string } {
  return { signal: new AbortController().signal, runId: 'test-run' }
}

async function collect(iterable: AsyncIterable<AdapterStreamEvent>): Promise<AdapterStreamEvent[]> {
  const events: AdapterStreamEvent[] = []
  for await (const event of iterable) events.push(event)
  return events
}

function expectInvalid(input: unknown, pattern?: RegExp): void {
  assert.throws(
    () => validateCompletionRequest(input),
    (error: unknown) => {
      assert.ok(error instanceof GatewayError)
      assert.equal(error.code, 'invalid_request')
      if (pattern !== undefined) assert.match(error.message, pattern)
      return true
    },
  )
}

test('validateCompletionRequest validates the canonical schema, preserves prompt whitespace and applies bounded defaults', () => {
  const parsed = validateCompletionRequest({
    model: 'ollama:rai-llm/rai-150m-base',
    prompt: 'Inteligența artificială poate ajuta societatea prin ',
    parameters: { max_new_tokens: 64, temperature: 0.2, top_p: 0.95, seed: 42 },
  })
  assert.deepEqual(parsed, {
    model: 'ollama:rai-llm/rai-150m-base',
    prompt: 'Inteligența artificială poate ajuta societatea prin ',
    params: { temperature: 0.2, topP: 0.95, maxTokens: 64, seed: 42 },
  })
  assert.equal('messages' in parsed, false)
  assert.equal(parsed.prompt.endsWith(' '), true)

  const defaults = validateCompletionRequest({ model: 'ollama:base', prompt: 'Prefix' })
  assert.deepEqual(defaults.params, {
    temperature: 0.7,
    topP: 0.9,
    maxTokens: REQUEST_LIMITS.defaultCompletionMaxNewTokens,
  })

  const limited = validateCompletionRequest(
    { model: 'ollama:base', prompt: 'Prefix', parameters: { max_new_tokens: 256 } },
    { maxOutputTokens: 256, defaultMaxTokens: 1024 },
  )
  assert.equal(limited.params.maxTokens, 256)
  const boundedDefault = validateCompletionRequest(
    { model: 'ollama:base', prompt: 'Prefix' },
    { maxOutputTokens: 200, defaultMaxTokens: 1024 },
  )
  assert.equal(boundedDefault.params.maxTokens, 128)

  const boundaries = validateCompletionRequest({
    model: 'ollama:base',
    prompt: 'x',
    parameters: { max_new_tokens: 1, temperature: 0, top_p: 0, seed: 0 },
  })
  assert.deepEqual(boundaries.params, { temperature: 0, topP: 0, maxTokens: 1, seed: 0 })
})

test('validateCompletionRequest rejects unknown fields, invalid parameters and oversized prompts', () => {
  expectInvalid({ model: 'ollama:base', prompt: '\ud800' })
  for (const key of ['temperature', 'top_p', 'seed', 'max_new_tokens']) {
    expectInvalid({ model: 'ollama:base', prompt: 'x', parameters: { [key]: null } })
  }
  expectInvalid(null)
  expectInvalid([])
  expectInvalid({ model: 'ollama:base', prompt: 'x', messages: [] }, /Unknown field: messages/)
  expectInvalid({ model: 'ollama:base', prompt: 'x', params: { maxTokens: 10 } }, /Unknown field: params/)
  expectInvalid({ model: 'no-provider', prompt: 'x' }, /namespaced/)
  expectInvalid({ model: 'ollama:base', prompt: '' }, /prompt/)
  expectInvalid({ model: 'ollama:base', prompt: '   ' }, /prompt/)
  expectInvalid(
    { model: 'ollama:base', prompt: 'x'.repeat(REQUEST_LIMITS.maxMessageChars + 1) },
    /prompt/,
  )
  expectInvalid({ model: 'ollama:base', prompt: 'x', parameters: [] }, /parameters must be an object/)
  expectInvalid(
    { model: 'ollama:base', prompt: 'x', parameters: { maxTokens: 10 } },
    /Unknown parameters field: maxTokens/,
  )
  expectInvalid(
    { model: 'ollama:base', prompt: 'x', parameters: { max_new_tokens: 0 } },
    /max_new_tokens/,
  )
  expectInvalid(
    { model: 'ollama:base', prompt: 'x', parameters: { max_new_tokens: 4097 } },
    /max_new_tokens/,
  )
  expectInvalid(
    { model: 'ollama:base', prompt: 'x', parameters: { max_new_tokens: 2.5 } },
    /max_new_tokens/,
  )
  expectInvalid(
    { model: 'ollama:base', prompt: 'x', parameters: { max_new_tokens: '64' } },
    /max_new_tokens/,
  )
  expectInvalid(
    { model: 'ollama:base', prompt: 'x', parameters: { temperature: 2.01 } },
    /temperature/,
  )
  expectInvalid(
    { model: 'ollama:base', prompt: 'x', parameters: { temperature: -0.01 } },
    /temperature/,
  )
  expectInvalid(
    { model: 'ollama:base', prompt: 'x', parameters: { top_p: 1.01 } },
    /top_p/,
  )
  expectInvalid(
    { model: 'ollama:base', prompt: 'x', parameters: { top_p: -0.01 } },
    /top_p/,
  )
  expectInvalid(
    { model: 'ollama:base', prompt: 'x', parameters: { seed: -1 } },
    /seed/,
  )
  expectInvalid(
    { model: 'ollama:base', prompt: 'x', parameters: { seed: REQUEST_LIMITS.maxSeed + 1 } },
    /seed/,
  )
})

test('Ollama generate frame parser maps raw continuations, finish reasons and telemetry truthfully', () => {
  assert.deepEqual(parseOllamaGenerateLine('{"response":"abc","done":false}'), {
    content: 'abc',
    done: null,
  })
  assert.deepEqual(parseOllamaGenerateLine('{"done":true,"done_reason":"stop"}'), {
    content: '',
    done: {
      finishReason: 'stop',
      providerTelemetry: { outputTokens: null, tokensPerSecond: null, gpuMemoryMb: null },
    },
  })
  const done = parseOllamaGenerateLine(
    '{"response":"cut","done":true,"done_reason":"length","eval_count":10,"eval_duration":2000000000}',
  )
  assert.deepEqual(done.done, {
    finishReason: 'length',
    providerTelemetry: { outputTokens: 10, tokensPerSecond: 5, gpuMemoryMb: null },
  })
  assert.throws(
    () => parseOllamaGenerateLine('{"error":"provider failure"}'),
    (error: unknown) => error instanceof GatewayError && error.code === 'upstream_http_error',
  )
  assert.throws(
    () => parseOllamaGenerateLine('{invalid'),
    (error: unknown) => error instanceof GatewayError && error.code === 'malformed_stream',
  )
})

test('Ollama adapter streamCompletion calls /api/generate raw without chat messages', async (t) => {
  const mock = await startOllamaMock()
  t.after(() => mock.close())
  const adapter = new OllamaAdapter(mock.server.baseUrl)
  const events = await collect(adapter.streamCompletion(completionRequest(), context()))
  assert.deepEqual(events, [
    { type: 'delta', text: ' continue ' },
    { type: 'delta', text: 'from mock' },
    {
      type: 'done',
      finishReason: 'stop',
      providerTelemetry: { outputTokens: 9, tokensPerSecond: 6, gpuMemoryMb: null },
    },
  ])
  assert.deepEqual(mock.state.completionRequests, [
    {
      model: 'mock-chat:latest',
      prompt: 'Prefix de pornire ',
      raw: true,
      stream: true,
      options: { temperature: 0.5, top_p: 0.8, num_predict: 16, seed: 7 },
    },
  ])
  assert.equal(mock.state.chatRequests.length, 0)
})

test('OpenAI-compatible adapter streamCompletion maps /v1/completions SSE and never sends chat messages', async (t) => {
  const mock = await startOpenAiMock()
  t.after(() => mock.close())
  const adapter = new OpenAiCompatibleAdapter(mock.config.baseUrl)
  const events = await collect(
    adapter.streamCompletion(completionRequest({ model: 'mock-openai' }), context()),
  )
  assert.deepEqual(events, [
    { type: 'delta', text: ' continues ' },
    { type: 'delta', text: 'from mock' },
    {
      type: 'done',
      finishReason: 'stop',
      providerTelemetry: { outputTokens: 5, tokensPerSecond: null, gpuMemoryMb: null },
    },
  ])
  assert.deepEqual(mock.state.completionRequests, [
    {
      model: 'mock-openai',
      prompt: 'Prefix de pornire ',
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.5,
      top_p: 0.8,
      max_tokens: 16,
      seed: 7,
    },
  ])
  assert.equal(mock.state.chatRequests.length, 0)

  const state = createOpenAiStreamState()
  assert.throws(
    () => parseOpenAiCompletionSseBlock('data: {broken', state),
    (error: unknown) => error instanceof GatewayError && error.code === 'malformed_stream',
  )
})

test('POST /api/completion streams raw Ollama continuation with metadata and keeps prompts/responses out of logs', async (t) => {
  const logs: string[] = []
  const mock = await startOllamaMock()
  t.after(() => mock.close())
  const gateway = await startGateway(makeConfig([mock.config]), {
    logger: (line) => logs.push(line),
  })
  t.after(() => gateway.close())
  const prompt = 'Inteligența artificială poate ajuta societatea prin '
  const response = await postCompletion(
    gateway.baseUrl,
    basicCompletionBody('ollama:mock-chat:latest', { prompt }),
  )
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)
  const events = await readSse(response)
  const start = events.find((event) => event.event === 'start')
  assert.ok(start)
  assert.equal(start.data.kind, 'completion')
  assert.equal(start.data.provider, 'ollama')
  assert.equal(start.data.model, 'ollama:mock-chat:latest')
  assert.equal(start.data.revision, null)
  assert.deepEqual(start.data.params, { temperature: 0.5, topP: 0.8, maxTokens: 16 })
  assert.deepEqual(
    events.filter((event) => event.event === 'delta').map((event) => event.data.text),
    [' continue ', 'from mock'],
  )
  const telemetry = events.find((event) => event.event === 'telemetry')
  assert.ok(telemetry)
  const bundle = telemetry.data.telemetry as Record<string, any>
  assert.equal(bundle.outputTokens.value, 9)
  assert.equal(bundle.outputTokens.provenance, 'provider-reported')
  const done = events.find((event) => event.event === 'done')
  assert.deepEqual(done?.data, { finishReason: 'stop', truncated: false, outcome: 'final-answer' })

  assert.deepEqual(mock.state.completionRequests, [
    {
      model: 'mock-chat:latest',
      prompt,
      raw: true,
      stream: true,
      options: { temperature: 0.5, top_p: 0.8, num_predict: 16 },
    },
  ])
  assert.equal(mock.state.chatRequests.length, 0)

  const logText = logs.join('\n')
  assert.equal(logText.includes(prompt), false)
  assert.equal(logText.includes('from mock'), false)
  assert.match(logText, /POST \/api\/completion 200/)
})

test('POST /api/completion streams through the OpenAI-compatible adapter without chat conversion', async (t) => {
  const mock = await startOpenAiMock()
  t.after(() => mock.close())
  const gateway = await startGateway(makeConfig([mock.config]))
  t.after(() => gateway.close())
  const response = await postCompletion(
    gateway.baseUrl,
    basicCompletionBody('lmstudio:mock-openai'),
  )
  assert.equal(response.status, 200)
  const events = await readSse(response)
  assert.deepEqual(
    events.filter((event) => event.event === 'delta').map((event) => event.data.text),
    [' continues ', 'from mock'],
  )
  const start = events.find((event) => event.event === 'start')
  assert.equal(start?.data.kind, 'completion')
  assert.equal(start?.data.provider, 'lmstudio')
  assert.deepEqual(mock.state.completionRequests, [
    {
      model: 'mock-openai',
      prompt: 'Inteligența artificială poate ajuta societatea prin ',
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.5,
      top_p: 0.8,
      max_tokens: 16,
    },
  ])
  assert.equal(mock.state.chatRequests.length, 0)
})

test('POST /api/completion respects the inference-disabled gate and returns structured errors', async (t) => {
  const mock = await startOllamaMock()
  t.after(() => mock.close())
  const disabled = await startGateway(makeConfig([mock.config], { inferenceEnabled: false }))
  t.after(() => disabled.close())
  const blocked = await postCompletion(disabled.baseUrl, basicCompletionBody())
  assert.equal(blocked.status, 503)
  assert.equal(((await blocked.json()) as { error: { code: string } }).error.code, 'inference_disabled')
  assert.equal(mock.state.completionRequests.length, 0)
  assert.equal(mock.state.chatRequests.length, 0)

  const gateway = await startGateway(makeConfig([mock.config]))
  t.after(() => gateway.close())
  const missing = await postCompletion(gateway.baseUrl, basicCompletionBody('ollama:missing-model'))
  assert.equal(missing.status, 404)
  assert.equal(((await missing.json()) as { error: { code: string } }).error.code, 'model_not_found')
  const invalid = await postCompletion(gateway.baseUrl, {
    model: 'ollama:mock-chat:latest',
    prompt: 'x',
    parameters: { max_new_tokens: 0 },
  })
  assert.equal(invalid.status, 400)
  assert.equal(((await invalid.json()) as { error: { code: string } }).error.code, 'invalid_request')
})

test('completion rejects incompatible model/task combinations before invoking any provider', async (t) => {
  let chatCalled = false
  let completionCalled = false
  const adapter: InferenceAdapter = {
    id: 'ollama',
    label: 'Test capability provider',
    async health() {},
    async listModels() {
      return [
        {
          id: 'completion-only',
          capabilities: {
            chat: false,
            textCompletion: true,
            streaming: true,
            vision: null,
            tools: null,
            contextWindow: null,
          },
          availability: 'listed',
        },
        {
          id: 'chat-only',
          capabilities: {
            chat: true,
            textCompletion: false,
            streaming: true,
            vision: null,
            tools: null,
            contextWindow: null,
          },
          availability: 'listed',
        },
      ]
    },
    async *streamChat(): AsyncIterable<AdapterStreamEvent> {
      chatCalled = true
      yield {
        type: 'done',
        finishReason: 'other',
        providerTelemetry: { outputTokens: null, tokensPerSecond: null, gpuMemoryMb: null },
      }
    },
    async *streamCompletion(): AsyncIterable<AdapterStreamEvent> {
      completionCalled = true
      yield {
        type: 'done',
        finishReason: 'other',
        providerTelemetry: { outputTokens: null, tokensPerSecond: null, gpuMemoryMb: null },
      }
    },
  }
  const gateway = await startGateway(makeConfig([]), { adapters: [adapter] })
  t.after(() => gateway.close())
  const completionMismatch = await postCompletion(
    gateway.baseUrl,
    basicCompletionBody('ollama:chat-only'),
  )
  assert.equal(completionMismatch.status, 400)
  assert.equal(
    ((await completionMismatch.json()) as { error: { code: string } }).error.code,
    'capability_mismatch',
  )
  const chatResponse = await fetch(`${gateway.baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'ollama:completion-only',
      messages: [{ role: 'user', content: 'Hello' }],
    }),
  })
  assert.equal(chatResponse.status, 400)
  assert.equal(
    ((await chatResponse.json()) as { error: { code: string } }).error.code,
    'capability_mismatch',
  )
  assert.equal(chatCalled, false)
  assert.equal(completionCalled, false)
})

test('completion provider failure returns a structured error and mid-stream failure emits an SSE error', async (t) => {
  const unavailable = await startOllamaMock({
    completion: (_req, res) => sendJsonMock(res, 503, { error: 'down' }),
  })
  t.after(() => unavailable.close())
  const gateway = await startGateway(makeConfig([unavailable.config]))
  t.after(() => gateway.close())
  const failed = await postCompletion(gateway.baseUrl, basicCompletionBody())
  assert.equal(failed.status, 502)
  const failedBody = (await failed.json()) as { error: { code: string; retryable: boolean } }
  assert.equal(failedBody.error.code, 'upstream_http_error')
  assert.equal(failedBody.error.retryable, true)
  assert.equal(unavailable.state.completionRequests.length, 1)

  const midstream = await startOllamaMock({
    completion: (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      res.write('{"response":"partial ","done":false}\n')
      res.end('{broken json\n')
    },
  })
  t.after(() => midstream.close())
  const streamGateway = await startGateway(makeConfig([midstream.config]))
  t.after(() => streamGateway.close())
  const streamResponse = await postCompletion(streamGateway.baseUrl, basicCompletionBody())
  assert.equal(streamResponse.status, 200)
  const events = await readSse(streamResponse)
  assert.deepEqual(
    events.filter((event) => event.event === 'delta').map((event) => event.data.text),
    ['partial '],
  )
  const errorEvent = events.find((event) => event.event === 'error')
  assert.ok(errorEvent)
  assert.equal((errorEvent.data.error as { code: string }).code, 'malformed_stream')
})

test('cancelling a completion aborts the upstream request and releases the concurrency slot', async (t) => {
  let calls = 0
  const completion: ChatOverride = (_req, res) => {
    calls += 1
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    if (calls === 1) {
      res.write('{"response":"partial ","done":false}\n')
      return
    }
    res.end('{"response":"ok","done":true,"done_reason":"stop"}\n')
  }
  const mock = await startOllamaMock({ completion })
  t.after(() => mock.close())
  const gateway = await startGateway(makeConfig([mock.config]))
  t.after(() => gateway.close())

  const controller = new AbortController()
  const response = await fetch(`${gateway.baseUrl}/api/completion`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(basicCompletionBody()),
    signal: controller.signal,
  })
  assert.equal(response.status, 200)
  const reader = response.body?.getReader()
  assert.ok(reader)
  await reader.read()
  controller.abort()
  await reader.cancel().catch(() => {})
  await sleep(100)
  assert.ok(mock.state.abortedCount >= 1)

  const after = await postCompletion(gateway.baseUrl, basicCompletionBody())
  assert.equal(after.status, 200)
  const events = await readSse(after)
  assert.deepEqual(
    events.filter((event) => event.event === 'delta').map((event) => event.data.text),
    ['ok'],
  )
})

test('GET /api/models exposes a truthful catalogue entry and text-completion capability metadata', async (t) => {
  const mock = await startOllamaMock()
  t.after(() => mock.close())
  const gateway = await startGateway(makeConfig([mock.config]))
  t.after(() => gateway.close())
  const response = await fetch(`${gateway.baseUrl}/api/models`)
  const body = (await response.json()) as {
    models: Array<{ id: string; capabilities: Record<string, unknown>; revision: string | null }>
    catalogue: Array<Record<string, unknown>>
  }
  assert.equal(body.models[0].capabilities.textCompletion, true)
  assert.equal(body.models[0].revision, null)
  assert.equal(body.catalogue.length, 1)
  const entry = body.catalogue[0]
  assert.equal(entry.id, 'rai-llm/rai-150m-base')
  assert.equal(entry.modelType, 'base')
  assert.equal(entry.instructionTuned, false)
  assert.deepEqual(entry.capabilities, { chat: false, textCompletion: true })
  assert.equal(entry.availability, 'catalogue-only')
  assert.equal(entry.connected, false)
  assert.equal(entry.provider, null)
  assert.equal(entry.revision, '9f8cf0dc50568a07ee6d65f01e64c20fe9cd6a6a')
  assert.equal(entry.contextWindow, 4096)
  assert.equal(entry.licence, 'apache-2.0')
  assert.match(String(entry.notes), /not a chat/)
  assert.equal(body.models.some((model) => model.id === 'rai-llm/rai-150m-base'), false)
  assert.deepEqual(MODEL_CATALOGUE.map((model) => model.id), ['rai-llm/rai-150m-base'])
})

test('completion rejects ambiguous JSON and invalid UTF-8 before discovery', async (t) => {
  const gateway = await startGateway(makeConfig([]))
  t.after(() => gateway.close())
  for (const body of ['{"model":"ollama:a","prompt":"x","prompt":"y"}',
    Buffer.concat([Buffer.from('{"model":"ollama:a","prompt":"'), Buffer.from([255]), Buffer.from('"}')])]) {
    const response = await fetch(`${gateway.baseUrl}/api/completion`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    })
    assert.equal(response.status, 400)
  }
})

test('disconnect during discovery does not start completion', async (t) => {
  const mock = await startOllamaMock()
  t.after(() => mock.close())
  const adapter = new OllamaAdapter(mock.config.baseUrl)
  const list = adapter.listModels.bind(adapter)
  class Deferred {
    resolve!: () => void
    promise = new Promise<void>((resolve) => { this.resolve = resolve })
  }
  const started = new Deferred()
  const resume = new Deferred()
  adapter.listModels = async () => {
    const models = await list()
    started.resolve()
    await resume.promise
    return models
  }
  const gateway = await startGateway(makeConfig([mock.config]), { adapters: [adapter] })
  t.after(() => gateway.close())
  const controller = new AbortController()
  const pending = fetch(`${gateway.baseUrl}/api/completion`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(basicCompletionBody()), signal: controller.signal,
  })
  await started.promise
  controller.abort()
  await assert.rejects(pending)
  await sleep(80)
  resume.resolve()
  await sleep(100)
  assert.equal(mock.state.completionRequests.length, 0)
})
