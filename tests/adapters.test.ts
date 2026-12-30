import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { OllamaAdapter, mapOllamaTelemetry, parseOllamaLine } from '../server/adapters/ollama.ts'
import {
  OpenAiCompatibleAdapter,
  createOpenAiStreamState,
  mergeLmStudioMetadata,
  openAiProviderTelemetry,
  parseOpenAiSseBlock,
} from '../server/adapters/openaiCompatible.ts'
import { fetchChecked, fetchOptionalJson } from '../server/adapters/shared.ts'
import type { AdapterChatRequest, AdapterStreamEvent } from '../server/adapters/types.ts'
import { GatewayError } from '../server/errors.ts'
import {
  mockOllamaDigest,
  sendJsonMock,
  sleep,
  startMockServer,
  startOllamaMock,
  startOpenAiMock,
  type ChatOverride,
} from './helpers.ts'

function chatRequest(model = 'mock-chat:latest'): AdapterChatRequest {
  return {
    model,
    messages: [{ role: 'user', content: 'Hello' }],
    params: { temperature: 0.5, topP: 0.8, maxTokens: 256 },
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

async function expectError(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof GatewayError)
    assert.equal(error.code, code)
    return true
  })
}

async function withOllama(
  t: TestContext,
  chat: ChatOverride | undefined,
): Promise<{ adapter: OllamaAdapter; mock: Awaited<ReturnType<typeof startOllamaMock>> }> {
  const mock = await startOllamaMock({ chat })
  t.after(() => mock.close())
  return { adapter: new OllamaAdapter(mock.server.baseUrl), mock }
}

async function withOpenAi(
  t: TestContext,
  chat: ChatOverride | undefined,
): Promise<{ adapter: OpenAiCompatibleAdapter; mock: Awaited<ReturnType<typeof startOpenAiMock>> }> {
  const mock = await startOpenAiMock({ chat })
  t.after(() => mock.close())
  return { adapter: new OpenAiCompatibleAdapter(mock.config.baseUrl), mock }
}

// ------------------------------- Ollama -------------------------------

test('Ollama: listModels maps names and keeps unknown capabilities null', async (t) => {
  const mock = await startOllamaMock({ models: ['alpha:latest', 'beta:7b'] })
  t.after(() => mock.close())
  const adapter = new OllamaAdapter(mock.server.baseUrl)
  const models = await adapter.listModels()
  assert.deepEqual(models.map((model) => model.id), ['alpha:latest', 'beta:7b'])
  assert.deepEqual(models[0].capabilities, {
    chat: true, textCompletion: true,
    streaming: true,
    vision: null,
    tools: null,
    contextWindow: null,
  })
  assert.equal(models[0].availability, 'listed')
  assert.deepEqual(models[0].metadata, {
    resident: false,
    loadedContextLength: null,
    maxContextLength: null,
    quantisation: null,
    engine: null,
    reasoning: null,
    providerVersion: 'mock-ollama',
  })
  assert.deepEqual(mock.state.requests, ['GET /api/tags', 'GET /api/ps', 'GET /api/version'])
  assert.equal(mock.state.chatRequests.length, 0)
})

test('Ollama: health uses only the read-only version endpoint', async (t) => {
  const mock = await startOllamaMock()
  t.after(() => mock.close())
  const adapter = new OllamaAdapter(mock.server.baseUrl)
  await adapter.health()
  assert.deepEqual(mock.state.requests, ['GET /api/version'])
  assert.equal(mock.state.chatRequests.length, 0)
})

test('Ollama: streamChat maps NDJSON deltas, finish reason and provider telemetry', async (t) => {
  const mock = await startOllamaMock()
  t.after(() => mock.close())
  const adapter = new OllamaAdapter(mock.server.baseUrl)
  const events = await collect(adapter.streamChat(chatRequest(), context()))
  assert.deepEqual(events, [
    { type: 'delta', text: 'Hello ' },
    { type: 'delta', text: 'from mock' },
    {
      type: 'done',
      finishReason: 'stop',
      providerTelemetry: { outputTokens: 12, tokensPerSecond: 6, gpuMemoryMb: null },
    },
  ])
  assert.deepEqual(mock.state.chatRequests[0], {
    model: 'mock-chat:latest',
    messages: [{ role: 'user', content: 'Hello' }],
    stream: true,
    options: { temperature: 0.5, top_p: 0.8, num_predict: 256 },
  })
})

test('Ollama: mapOllamaTelemetry handles missing, zero and valid timing fields', () => {
  assert.deepEqual(mapOllamaTelemetry({}), { outputTokens: null, tokensPerSecond: null, gpuMemoryMb: null })
  assert.deepEqual(mapOllamaTelemetry({ eval_count: 10, eval_duration: 0 }), {
    outputTokens: 10,
    tokensPerSecond: null,
    gpuMemoryMb: null,
  })
  assert.deepEqual(mapOllamaTelemetry({ eval_count: 10, eval_duration: 2_000_000_000 }), {
    outputTokens: 10,
    tokensPerSecond: 5,
    gpuMemoryMb: null,
  })
  assert.deepEqual(mapOllamaTelemetry({ eval_count: '10', eval_duration: 2_000_000_000 }), {
    outputTokens: null,
    tokensPerSecond: null,
    gpuMemoryMb: null,
  })
})

test('Ollama: done_reason length maps to length and missing telemetry stays null', async (t) => {
  const { adapter } = await withOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.end('{"message":{"content":"cut"},"done":true,"done_reason":"length"}\n')
  })
  const events = await collect(adapter.streamChat(chatRequest(), context()))
  assert.deepEqual(events, [
    { type: 'delta', text: 'cut' },
    { type: 'done', finishReason: 'length', providerTelemetry: { outputTokens: null, tokensPerSecond: null, gpuMemoryMb: null } },
  ])
})

test('Ollama: malformed NDJSON frame on the first line rejects malformed_stream', async (t) => {
  const { adapter } = await withOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.end('this is not json\n')
  })
  await expectError(collect(adapter.streamChat(chatRequest(), context())), 'malformed_stream')
})

test('Ollama: malformed NDJSON after a delta yields the delta then rejects malformed_stream', async (t) => {
  const { adapter } = await withOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"content":"ok"},"done":false}\n')
    res.end('{broken json\n')
  })
  const events: AdapterStreamEvent[] = []
  await assert.rejects(
    async () => {
      for await (const event of adapter.streamChat(chatRequest(), context())) events.push(event)
    },
    (error: unknown) => error instanceof GatewayError && error.code === 'malformed_stream',
  )
  assert.deepEqual(events, [{ type: 'delta', text: 'ok' }])
})

test('Ollama: stream ending without a done frame rejects upstream_disconnected', async (t) => {
  const { adapter } = await withOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.end('{"message":{"content":"partial"},"done":false}\n')
  })
  await expectError(collect(adapter.streamChat(chatRequest(), context())), 'upstream_disconnected')
})

test('Ollama: error frame inside the stream maps to upstream_http_error', async (t) => {
  const { adapter } = await withOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.end('{"error":"model crashed"}\n')
  })
  await expectError(collect(adapter.streamChat(chatRequest(), context())), 'upstream_http_error')
})

test('Ollama: upstream HTTP 500 maps to upstream_http_error and 404 to model_not_found', async (t) => {
  const fiveHundred = await startOllamaMock({ chat: (_req, res) => sendJsonMock(res, 500, { error: 'boom' }) })
  t.after(() => fiveHundred.close())
  await expectError(
    collect(new OllamaAdapter(fiveHundred.server.baseUrl).streamChat(chatRequest(), context())),
    'upstream_http_error',
  )

  const fourOhFour = await startOllamaMock({ chat: (_req, res) => sendJsonMock(res, 404, { error: 'missing' }) })
  t.after(() => fourOhFour.close())
  await expectError(
    collect(new OllamaAdapter(fourOhFour.server.baseUrl).streamChat(chatRequest(), context())),
    'model_not_found',
  )
})

test('Ollama: unreachable provider maps to backend_unreachable', async () => {
  const dead = await startMockServer((_req, res) => sendJsonMock(res, 200, {}))
  const baseUrl = dead.baseUrl
  await dead.close()
  const adapter = new OllamaAdapter(baseUrl)
  await expectError(collect(adapter.streamChat(chatRequest(), context())), 'backend_unreachable')
  await expectError(adapter.listModels(), 'backend_unreachable')
})

test('Ollama: malformed tags payload maps to malformed_response', async (t) => {
  const badShape = await startMockServer((_req, res) => sendJsonMock(res, 200, { models: 'nope' }))
  t.after(() => badShape.close())
  await expectError(new OllamaAdapter(badShape.baseUrl).listModels(), 'malformed_response')

  const badJson = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{not json')
  })
  t.after(() => badJson.close())
  await expectError(new OllamaAdapter(badJson.baseUrl).listModels(), 'malformed_response')
})

// --------------------------- OpenAI-compatible ---------------------------

test('OpenAI-compatible: listModels maps data ids and health uses GET only', async (t) => {
  const mock = await startOpenAiMock({ models: ['vendor/model-a', 'vendor/model-b'] })
  t.after(() => mock.close())
  const adapter = new OpenAiCompatibleAdapter(mock.config.baseUrl)
  await adapter.health()
  const models = await adapter.listModels()
  assert.deepEqual(models.map((model) => model.id), ['vendor/model-a', 'vendor/model-b'])
  assert.deepEqual(models[0].capabilities, {
    chat: true, textCompletion: true,
    streaming: true,
    vision: null,
    tools: null,
    contextWindow: null,
  })
  assert.equal(models[0].availability, 'unknown')
  assert.deepEqual(models[0].metadata, {
    resident: null,
    loadedContextLength: null,
    maxContextLength: null,
    quantisation: null,
    engine: null,
    reasoning: null,
    providerVersion: null,
  })
  assert.deepEqual(mock.state.requests, [
    'GET /v1/models',
    'GET /v1/models',
    'GET /api/v0/models',
    'GET /api/v1/models',
  ])
  assert.equal(mock.state.chatRequests.length, 0)
})

test('OpenAI-compatible: streamChat maps SSE deltas, usage and [DONE]', async (t) => {
  const mock = await startOpenAiMock()
  t.after(() => mock.close())
  const adapter = new OpenAiCompatibleAdapter(mock.config.baseUrl)
  const events = await collect(adapter.streamChat(chatRequest('mock-openai'), context()))
  assert.deepEqual(events, [
    { type: 'delta', text: 'Hi ' },
    { type: 'delta', text: 'there' },
    {
      type: 'done',
      finishReason: 'stop',
      providerTelemetry: { outputTokens: 7, tokensPerSecond: null, gpuMemoryMb: null },
    },
  ])
  assert.deepEqual(mock.state.chatRequests[0], {
    model: 'mock-openai',
    messages: [{ role: 'user', content: 'Hello' }],
    stream: true,
    stream_options: { include_usage: true },
    temperature: 0.5,
    top_p: 0.8,
    max_tokens: 256,
  })
})

test('OpenAI-compatible: CRLF separators, finish_reason length and missing usage stay honest', async (t) => {
  const { adapter } = await withOpenAi(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"content":"A"},"finish_reason":null}]}\r\n\r\n')
    res.write('data: {"choices":[{"delta":{},"finish_reason":"length"}]}\r\n\r\n')
    res.end('data: [DONE]\r\n\r\n')
  })
  const events = await collect(adapter.streamChat(chatRequest('mock-openai'), context()))
  assert.deepEqual(events, [
    { type: 'delta', text: 'A' },
    {
      type: 'done',
      finishReason: 'length',
      providerTelemetry: { outputTokens: null, tokensPerSecond: null, gpuMemoryMb: null },
    },
  ])
})

test('OpenAI-compatible: optional timings fall back for tokens and tokens/s; usage takes precedence', async (t) => {
  const { adapter } = await withOpenAi(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"content":"X"},"finish_reason":"stop"}],"timings":{"predicted_n":12,"predicted_per_second":24.5}}\n\n')
    res.end('data: [DONE]\n\n')
  })
  const events = await collect(adapter.streamChat(chatRequest('mock-openai'), context()))
  const done = events[events.length - 1]
  assert.equal(done.type, 'done')
  if (done.type === 'done') {
    assert.deepEqual(done.providerTelemetry, { outputTokens: 12, tokensPerSecond: 24.5, gpuMemoryMb: null })
  }

  const state = createOpenAiStreamState()
  parseOpenAiSseBlock('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"completion_tokens":5},"timings":{"predicted_n":12,"predicted_per_second":24.5}}', state)
  assert.deepEqual(openAiProviderTelemetry(state), { outputTokens: 5, tokensPerSecond: 24.5, gpuMemoryMb: null })
})

test('OpenAI-compatible: stream ending after finish_reason without [DONE] still completes', async (t) => {
  const { adapter } = await withOpenAi(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: {"choices":[{"delta":{"content":"last"},"finish_reason":"stop"}]}\n\n')
  })
  const events = await collect(adapter.streamChat(chatRequest('mock-openai'), context()))
  assert.deepEqual(events.map((event) => event.type), ['delta', 'done'])
})

test('OpenAI-compatible: stream ending without finish_reason or [DONE] rejects upstream_disconnected', async (t) => {
  const { adapter } = await withOpenAi(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n')
  })
  const events: AdapterStreamEvent[] = []
  await assert.rejects(
    async () => {
      for await (const event of adapter.streamChat(chatRequest('mock-openai'), context())) events.push(event)
    },
    (error: unknown) => error instanceof GatewayError && error.code === 'upstream_disconnected',
  )
  assert.deepEqual(events, [{ type: 'delta', text: 'partial' }])
})

test('OpenAI-compatible: malformed SSE JSON maps to malformed_stream', async (t) => {
  const { adapter } = await withOpenAi(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: {not json}\n\n')
  })
  await expectError(collect(adapter.streamChat(chatRequest('mock-openai'), context())), 'malformed_stream')
})

test('OpenAI-compatible: error payload in a frame maps to upstream_http_error', async (t) => {
  const { adapter } = await withOpenAi(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: {"error":{"message":"boom"}}\n\n')
  })
  await expectError(collect(adapter.streamChat(chatRequest('mock-openai'), context())), 'upstream_http_error')
})

test('OpenAI-compatible: upstream HTTP 500 maps to upstream_http_error; malformed model list to malformed_response', async (t) => {
  const failing = await startOpenAiMock({ chat: (_req, res) => sendJsonMock(res, 500, { error: 'boom' }) })
  t.after(() => failing.close())
  await expectError(
    collect(new OpenAiCompatibleAdapter(failing.config.baseUrl).streamChat(chatRequest('mock-openai'), context())),
    'upstream_http_error',
  )

  const badModels = await startMockServer((_req, res) => sendJsonMock(res, 200, { data: 'nope' }))
  t.after(() => badModels.close())
  await expectError(new OpenAiCompatibleAdapter(`${badModels.baseUrl}/v1`).listModels(), 'malformed_response')
})

test('Discovery never calls chat endpoints and never requests model loading', async (t) => {
  const ollama = await startOllamaMock()
  t.after(() => ollama.close())
  const openai = await startOpenAiMock()
  t.after(() => openai.close())

  await new OllamaAdapter(ollama.server.baseUrl).health()
  await new OllamaAdapter(ollama.server.baseUrl).listModels()
  await new OpenAiCompatibleAdapter(openai.config.baseUrl).health()
  await new OpenAiCompatibleAdapter(openai.config.baseUrl).listModels()
  await sleep(10)

  const all = [...ollama.state.requests, ...openai.state.requests]
  assert.ok(all.length > 0)
  assert.ok(all.every((entry) => entry.startsWith('GET ')), `unexpected non-GET request: ${all.join(', ')}`)
  assert.equal(ollama.state.chatRequests.length, 0)
  assert.equal(openai.state.chatRequests.length, 0)
  assert.ok(all.every((entry) => !/pull|load|unload|delete/i.test(entry)))
})


// ---------------------- Ollama thinking support ----------------------

test('Ollama: parseOllamaLine reduces thinking to a boolean and never retains its text', () => {
  const thinkingFrame = parseOllamaLine(
    JSON.stringify({
      message: { role: 'assistant', content: '', thinking: 'PRIVATE_THOUGHT_VALUE' },
      done: false,
    }),
  )
  assert.deepEqual(thinkingFrame, { hasThinking: true, content: '', done: null })
  assert.equal(JSON.stringify(thinkingFrame).includes('PRIVATE_THOUGHT_VALUE'), false)

  assert.deepEqual(
    parseOllamaLine(JSON.stringify({ message: { content: 'Hello' }, done: false })),
    { hasThinking: false, content: 'Hello', done: null },
  )
  assert.deepEqual(
    parseOllamaLine(JSON.stringify({ message: { content: '', thinking: '' }, done: false })),
    { hasThinking: false, content: '', done: null },
  )
})

test('Ollama: thinking-only stream ending in length yields reasoning activity, no deltas and telemetry', async (t) => {
  const { adapter } = await withOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"role":"assistant","content":"","thinking":"SECRET_REASONING_A"},"done":false}\n')
    res.write('{"message":{"role":"assistant","content":"","thinking":"SECRET_REASONING_B"},"done":false}\n')
    res.end('{"message":{"content":"","thinking":""},"done":true,"done_reason":"length","eval_count":64,"eval_duration":2900000000}\n')
  })

  const events = await collect(adapter.streamChat(chatRequest(), context()))
  assert.deepEqual(
    events.map((event) => event.type),
    ['reasoning', 'reasoning', 'reasoning', 'done'],
  )
  assert.deepEqual(
    events.filter((event) => event.type === 'reasoning'),
    [
      { type: 'reasoning', active: true },
      { type: 'reasoning', active: true },
      { type: 'reasoning', active: false },
    ],
  )
  assert.equal(events.some((event) => event.type === 'delta'), false)
  const done = events[events.length - 1]
  assert.equal(done.type, 'done')
  if (done.type === 'done') {
    assert.equal(done.finishReason, 'length')
    assert.equal(done.providerTelemetry.outputTokens, 64)
    assert.ok(Math.abs((done.providerTelemetry.tokensPerSecond ?? 0) - 64 / 2.9) < 0.01)
    assert.equal(done.providerTelemetry.gpuMemoryMb, null)
  }
  assert.equal(JSON.stringify(events).includes('SECRET_REASONING'), false)
})

test('Ollama: thinking followed by content emits reasoning off before the first delta', async (t) => {
  const { adapter } = await withOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"thinking":"SECRET_R1","content":""},"done":false}\n')
    res.write('{"message":{"thinking":"SECRET_R2","content":""},"done":false}\n')
    res.write('{"message":{"thinking":"","content":"Hello"},"done":false}\n')
    res.write('{"message":{"thinking":"","content":" world"},"done":false}\n')
    res.end('{"message":{"content":"","thinking":""},"done":true,"done_reason":"stop"}\n')
  })

  const events = await collect(adapter.streamChat(chatRequest(), context()))
  assert.deepEqual(events, [
    { type: 'reasoning', active: true },
    { type: 'reasoning', active: true },
    { type: 'reasoning', active: false },
    { type: 'delta', text: 'Hello' },
    { type: 'delta', text: ' world' },
    {
      type: 'done',
      finishReason: 'stop',
      providerTelemetry: { outputTokens: null, tokensPerSecond: null, gpuMemoryMb: null },
    },
  ])
  assert.equal(JSON.stringify(events).includes('SECRET_R'), false)
})

test('Ollama: mixed and interleaved thinking/content frames keep content as the only delta source', async (t) => {
  const { adapter } = await withOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"thinking":"MIXED_SECRET_1","content":""},"done":false}\n')
    res.write('{"message":{"thinking":"MIXED_SECRET_2","content":"Hel"},"done":false}\n')
    res.write('{"message":{"content":"lo"},"done":false}\n')
    res.write('{"message":{"thinking":"MIXED_SECRET_LATE","content":""},"done":false}\n')
    res.write('{"message":{"thinking":"MIXED_SECRET_MORE","content":"!"},"done":false}\n')
    res.end('{"message":{"content":""},"done":true,"done_reason":"stop"}\n')
  })

  const events = await collect(adapter.streamChat(chatRequest(), context()))
  assert.deepEqual(events.map((event) => event.type), [
    'reasoning',
    'reasoning',
    'reasoning',
    'delta',
    'delta',
    'delta',
    'done',
  ])
  assert.deepEqual(
    events.filter((event) => event.type === 'reasoning'),
    [
      { type: 'reasoning', active: true },
      { type: 'reasoning', active: true },
      { type: 'reasoning', active: false },
    ],
  )
  assert.deepEqual(
    events.filter((event) => event.type === 'delta'),
    [
      { type: 'delta', text: 'Hel' },
      { type: 'delta', text: 'lo' },
      { type: 'delta', text: '!' },
    ],
  )
  assert.equal(JSON.stringify(events).includes('MIXED_SECRET'), false)
})

test('Ollama: empty fields produce no events; terminal thinking frame ends reasoning before done', async (t) => {
  const { adapter } = await withOllama(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"content":"","thinking":""},"done":false}\n')
    res.write('{"message":{"role":"assistant","content":""},"done":false}\n')
    res.end('{"message":{"thinking":"FINAL_SECRET_THOUGHT","content":""},"done":true,"done_reason":"stop"}\n')
  })

  const events = await collect(adapter.streamChat(chatRequest(), context()))
  assert.deepEqual(events, [
    { type: 'reasoning', active: true },
    { type: 'reasoning', active: false },
    {
      type: 'done',
      finishReason: 'stop',
      providerTelemetry: { outputTokens: null, tokensPerSecond: null, gpuMemoryMb: null },
    },
  ])
  assert.equal(events.some((event) => event.type === 'delta'), false)
  assert.equal(JSON.stringify(events).includes('FINAL_SECRET_THOUGHT'), false)
})

test('Ollama: fragmented NDJSON thinking frames split across chunks are parsed correctly', async (t) => {
  const { adapter } = await withOllama(t, async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    const full =
      '{"message":{"thinking":"FRAG_SECRET_1","content":""},"done":false}\n' +
      '{"message":{"thinking":"FRAG_SECRET_2","content":""},"done":false}\n' +
      '{"message":{"thinking":"","content":"Answer"},"done":false}\n' +
      '{"message":{"content":""},"done":true,"done_reason":"stop","eval_count":3,"eval_duration":1000000000}\n'
    for (let index = 0; index < full.length; index += 5) {
      res.write(full.slice(index, index + 5))
      await sleep(1)
    }
    res.end()
  })

  const events = await collect(adapter.streamChat(chatRequest(), context()))
  assert.deepEqual(events, [
    { type: 'reasoning', active: true },
    { type: 'reasoning', active: true },
    { type: 'reasoning', active: false },
    { type: 'delta', text: 'Answer' },
    {
      type: 'done',
      finishReason: 'stop',
      providerTelemetry: { outputTokens: 3, tokensPerSecond: 3, gpuMemoryMb: null },
    },
  ])
  assert.equal(JSON.stringify(events).includes('FRAG_SECRET'), false)
})


// -------------------- OpenAI-compatible reasoning compatibility --------------------

test('OpenAI-compatible: reasoning_effort "none" is sent only for configured model ids', async (t) => {
  const mock = await startOpenAiMock({ models: ['mock-openai', 'other-model'] })
  t.after(() => mock.close())
  const enabled = new OpenAiCompatibleAdapter(mock.config.baseUrl, {
    reasoningOffModels: ['mock-openai'],
  })
  await collect(enabled.streamChat(chatRequest('mock-openai'), context()))
  await collect(enabled.streamChat(chatRequest('other-model'), context()))

  const offBody = mock.state.chatRequests[0]
  const otherBody = mock.state.chatRequests[1]
  assert.equal(offBody.reasoning_effort, 'none')
  assert.equal(offBody.model, 'mock-openai')
  assert.equal(offBody.max_tokens, 256)
  assert.deepEqual(offBody.messages, [{ role: 'user', content: 'Hello' }])
  assert.equal('reasoning_effort' in otherBody, false)
  assert.equal(otherBody.model, 'other-model')

 // Default constructor (option disabled): the request body is unchanged.
  const defaultAdapter = new OpenAiCompatibleAdapter(mock.config.baseUrl)
  await collect(defaultAdapter.streamChat(chatRequest('mock-openai'), context()))
  assert.equal('reasoning_effort' in mock.state.chatRequests[2], false)
  assert.equal(mock.state.chatRequests[2].model, 'mock-openai')
})

test('OpenAI-compatible: reasoning_content/reasoning are reduced to boolean activity; content is the only delta', async (t) => {
  const { adapter } = await withOpenAi(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const block = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`
    res.write(block({ choices: [{ delta: { reasoning_content: 'SECRET_REASONING_A' }, finish_reason: null }] }))
    res.write(block({ choices: [{ delta: { reasoning: 'SECRET_REASONING_B' }, finish_reason: null }] }))
    res.write(block({ choices: [{ delta: { content: 'Hello' }, finish_reason: null }] }))
    res.write(block({ choices: [{ delta: { reasoning_content: 'LATE_SECRET', content: '' }, finish_reason: null }] }))
    res.write(block({ choices: [{ delta: { content: ' world' }, finish_reason: 'stop' }] }))
    res.write(block({ choices: [], usage: { completion_tokens: 3 } }))
    res.end('data: [DONE]\n\n')
  })

  const events = await collect(adapter.streamChat(chatRequest('mock-openai'), context()))
  assert.deepEqual(events, [
    { type: 'reasoning', active: true },
    { type: 'reasoning', active: true },
    { type: 'reasoning', active: false },
    { type: 'delta', text: 'Hello' },
    { type: 'delta', text: ' world' },
    {
      type: 'done',
      finishReason: 'stop',
      providerTelemetry: { outputTokens: 3, tokensPerSecond: null, gpuMemoryMb: null },
    },
  ])
  assert.equal(JSON.stringify(events).includes('SECRET'), false)
  assert.equal(JSON.stringify(events).includes('LATE_SECRET'), false)
})

test('OpenAI-compatible: a mixed reasoning/content frame closes reasoning before the delta', async (t) => {
  const { adapter } = await withOpenAi(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(
      'data: {"choices":[{"delta":{"reasoning_content":"SECRET_MIX","content":"Hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    )
  })
  const events = await collect(adapter.streamChat(chatRequest('mock-openai'), context()))
  assert.deepEqual(events.map((event) => event.type), ['reasoning', 'reasoning', 'delta', 'done'])
  assert.deepEqual(events[0], { type: 'reasoning', active: true })
  assert.deepEqual(events[1], { type: 'reasoning', active: false })
  assert.deepEqual(events[2], { type: 'delta', text: 'Hi' })
  assert.equal(events.some((event) => event.type === 'delta' && event.text.includes('SECRET')), false)
  assert.equal(JSON.stringify(events).includes('SECRET_MIX'), false)
})

test('OpenAI-compatible: reasoning-only stream yields no deltas and done carries provider telemetry', async (t) => {
  const { adapter } = await withOpenAi(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"reasoning_content":"SECRET_ONLY_THOUGHT"},"finish_reason":null}]}\n\n')
    res.write('data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n')
    res.write('data: {"choices":[],"usage":{"completion_tokens":40}}\n\n')
    res.end('data: [DONE]\n\n')
  })
  const events = await collect(adapter.streamChat(chatRequest('mock-openai'), context()))
  assert.deepEqual(events, [
    { type: 'reasoning', active: true },
    { type: 'reasoning', active: false },
    {
      type: 'done',
      finishReason: 'length',
      providerTelemetry: { outputTokens: 40, tokensPerSecond: null, gpuMemoryMb: null },
    },
  ])
  assert.equal(events.some((event) => event.type === 'delta'), false)
  assert.equal(JSON.stringify(events).includes('SECRET_ONLY_THOUGHT'), false)
})

test('OpenAI-compatible: EOF after finish_reason flushes reasoning off before done', async (t) => {
  const { adapter } = await withOpenAi(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(
      'data: {"choices":[{"delta":{"reasoning_content":"SECRET_EOF"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    )
  })
  const events = await collect(adapter.streamChat(chatRequest('mock-openai'), context()))
  assert.deepEqual(events.map((event) => event.type), ['reasoning', 'reasoning', 'done'])
  assert.deepEqual(events[1], { type: 'reasoning', active: false })
  assert.equal(JSON.stringify(events).includes('SECRET_EOF'), false)
})

test('OpenAI-compatible: malformed frame after reasoning rejects malformed_stream', async (t) => {
  const { adapter } = await withOpenAi(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: {"choices":[{"delta":{"reasoning_content":"SECRET"},"finish_reason":null}]}\n\n')
    res.end('data: {not json}\n\n')
  })
  const events: AdapterStreamEvent[] = []
  await assert.rejects(
    async () => {
      for await (const event of adapter.streamChat(chatRequest('mock-openai'), context())) events.push(event)
    },
    (error: unknown) => error instanceof GatewayError && error.code === 'malformed_stream',
  )
  assert.deepEqual(events, [{ type: 'reasoning', active: true }])
})

// ---------------------- metadata and residency ----------------------

test('OpenAI-compatible: read-only LM Studio metadata maps loaded, unloaded and unknown models honestly', async (t) => {
  const mock = await startOpenAiMock({
    models: ['qwen/qwen3-14b', 'vendor/model-b', 'vendor/model-c'],
    v0Models: [
      {
        id: 'qwen/qwen3-14b',
        state: 'loaded',
        quantization: 'Q4_K_M',
        max_context_length: 32768,
        loaded_context_length: 4096,
        capabilities: ['tool_use'],
      },
      { id: 'vendor/model-b', state: 'not-loaded', max_context_length: 8192 },
    ],
    v1Models: [
      {
        key: 'qwen/qwen3-14b',
        quantization: { name: 'Q4_K_M', bits_per_weight: 4 },
        loaded_instances: [
          { id: 'qwen/qwen3-14b', engine: 'llama.cpp', config: { context_length: 4096 } },
        ],
        max_context_length: 32768,
        capabilities: {
          vision: false,
          trained_for_tool_use: true,
          reasoning: { allowed_options: ['off', 'on'], default: 'on' },
        },
      },
      {
        key: 'vendor/model-b',
        quantization: { name: 'Q8_0', bits_per_weight: 8 },
        loaded_instances: [],
        max_context_length: 8192,
        capabilities: { vision: true, trained_for_tool_use: false },
      },
    ],
  })
  t.after(() => mock.close())
  const adapter = new OpenAiCompatibleAdapter(mock.config.baseUrl)
  const models = await adapter.listModels()

  const loaded = models.find((model) => model.id === 'qwen/qwen3-14b')
  assert.ok(loaded)
  assert.deepEqual(loaded.metadata, {
    resident: true,
    loadedContextLength: 4096,
    maxContextLength: 32768,
    quantisation: 'Q4_K_M',
    engine: 'llama.cpp',
    reasoning: { allowedOptions: ['off', 'on'], default: 'on' },
    providerVersion: null,
  })
  assert.equal(loaded.availability, 'ready')
  assert.deepEqual(loaded.capabilities, {
    chat: true, textCompletion: true,
    streaming: true,
    vision: false,
    tools: true,
    contextWindow: 32768,
  })

  const unloaded = models.find((model) => model.id === 'vendor/model-b')
  assert.ok(unloaded)
  assert.deepEqual(unloaded.metadata, {
    resident: false,
    loadedContextLength: null,
    maxContextLength: 8192,
    quantisation: 'Q8_0',
    engine: null,
    reasoning: null,
    providerVersion: null,
  })
  assert.equal(unloaded.availability, 'listed')
  assert.deepEqual(unloaded.capabilities, {
    chat: true, textCompletion: true,
    streaming: true,
    vision: true,
    tools: false,
    contextWindow: 8192,
  })

  const unknown = models.find((model) => model.id === 'vendor/model-c')
  assert.ok(unknown)
  assert.deepEqual(unknown.metadata, {
    resident: null,
    loadedContextLength: null,
    maxContextLength: null,
    quantisation: null,
    engine: null,
    reasoning: null,
    providerVersion: null,
  })
  assert.equal(unknown.availability, 'unknown')
  assert.deepEqual(unknown.capabilities, {
    chat: true, textCompletion: true,
    streaming: true,
    vision: null,
    tools: null,
    contextWindow: null,
  })

  assert.ok(mock.state.requests.every((entry) => entry.startsWith('GET ')))
  assert.ok(mock.state.requests.includes('GET /api/v0/models'))
  assert.ok(mock.state.requests.includes('GET /api/v1/models'))
  assert.ok(mock.state.requests.every((entry) => !/chat|load|unload|pull|delete/i.test(entry)))
  assert.equal(mock.state.chatRequests.length, 0)
})

test('OpenAI-compatible: malformed or failing metadata endpoints never break discovery', async (t) => {
  const mock = await startMockServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]
    if (req.method === 'GET' && path === '/v1/models') {
      sendJsonMock(res, 200, { object: 'list', data: [{ id: 'vendor/model-a' }] })
      return
    }
    if (req.method === 'GET' && path === '/api/v0/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{not json')
      return
    }
    if (req.method === 'GET' && path === '/api/v1/models') {
      sendJsonMock(res, 500, { error: 'boom' })
      return
    }
    sendJsonMock(res, 404, { error: 'not found' })
  })
  t.after(() => mock.close())
  const adapter = new OpenAiCompatibleAdapter(`${mock.baseUrl}/v1`)
  const models = await adapter.listModels()
  assert.equal(models.length, 1)
  assert.equal(models[0].id, 'vendor/model-a')
  assert.equal(models[0].availability, 'unknown')
  assert.equal(models[0].metadata?.resident, null)
  assert.equal(models[0].metadata?.quantisation, null)
})

test('Ollama: metadata maps tag details, capabilities, version and /api/ps residency', async (t) => {
  const mock = await startOllamaMock({
    models: ['alpha:latest', 'beta:7b'],
    tags: {
      'alpha:latest': {
        details: { quantization_level: 'Q4_K_M', context_length: 8192, runner: 'llamacpp' },
        capabilities: ['completion', 'tools', 'thinking'],
      },
      'beta:7b': {
        details: { quantization_level: 'BF16', context_length: 524288, runner: 'llamacpp' },
        capabilities: ['completion', 'vision'],
      },
    },
    psModels: [{ name: 'alpha:latest', context_length: 4096 }],
    version: '0.40.26',
  })
  t.after(() => mock.close())
  const adapter = new OllamaAdapter(mock.server.baseUrl)
  const models = await adapter.listModels()

  const alpha = models.find((model) => model.id === 'alpha:latest')
  assert.ok(alpha)
  assert.deepEqual(alpha.metadata, {
    resident: true,
    loadedContextLength: 4096,
    maxContextLength: 8192,
    quantisation: 'Q4_K_M',
    engine: 'llamacpp',
    reasoning: null,
    providerVersion: '0.40.26',
  })
  assert.equal(alpha.availability, 'ready')
  assert.deepEqual(alpha.capabilities, {
    chat: true, textCompletion: true,
    streaming: true,
    vision: false,
    tools: true,
    contextWindow: 8192,
  })

  const beta = models.find((model) => model.id === 'beta:7b')
  assert.ok(beta)
  assert.deepEqual(beta.metadata, {
    resident: false,
    loadedContextLength: null,
    maxContextLength: 524288,
    quantisation: 'BF16',
    engine: 'llamacpp',
    reasoning: null,
    providerVersion: '0.40.26',
  })
  assert.equal(beta.availability, 'listed')
  assert.deepEqual(beta.capabilities, {
    chat: true, textCompletion: true,
    streaming: true,
    vision: true,
    tools: false,
    contextWindow: 524288,
  })

  assert.deepEqual(mock.state.requests, ['GET /api/tags', 'GET /api/ps', 'GET /api/version'])
  assert.equal(mock.state.chatRequests.length, 0)
})

test('Ollama: /api/ps and version failures leave residency and version unknown without failing discovery', async (t) => {
  const mock = await startOllamaMock({
    models: ['alpha:latest'],
    psStatus: 404,
    version: null,
    tags: {
      'alpha:latest': {
        details: { quantization_level: 'Q4_K_M', context_length: 8192, runner: 'llamacpp' },
      },
    },
  })
  t.after(() => mock.close())
  const adapter = new OllamaAdapter(mock.server.baseUrl)
  const models = await adapter.listModels()
  assert.equal(models.length, 1)
  assert.equal(models[0].availability, 'unknown')
  assert.equal(models[0].metadata?.resident, null)
  assert.equal(models[0].metadata?.providerVersion, null)
  assert.equal(models[0].metadata?.quantisation, 'Q4_K_M')
})

// ---------------------- completion semantics ----------------------

test('OpenAI-compatible: finish_reason is mapped truthfully through the allowlist', () => {
  const cases: Array<[string, string]> = [
    ['stop', 'stop'],
    ['length', 'length'],
    ['content_filter', 'content_filter'],
    ['tool_calls', 'tool_calls'],
    ['function_call', 'tool_calls'],
    ['vendor_specific_reason', 'other'],
  ]
  for (const [raw, expected] of cases) {
    const state = createOpenAiStreamState()
    parseOpenAiSseBlock(`data: {"choices":[{"delta":{},"finish_reason":"${raw}"}]}`, state)
    assert.equal(state.finishReason, expected, raw)
  }
})

test('OpenAI-compatible: unknown finish_reason reaches done as other and [DONE] keeps explicit reason', async (t) => {
  const mock = await startOpenAiMock({
    chat: (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"x"},"finish_reason":"content_filter"}]}\n\n')
      res.end('data: [DONE]\n\n')
    },
  })
  t.after(() => mock.close())
  const adapter = new OpenAiCompatibleAdapter(mock.config.baseUrl)
  const events = await collect(adapter.streamChat(chatRequest('mock-openai'), context()))
  const done = events[events.length - 1]
  assert.equal(done.type, 'done')
  if (done.type === 'done') assert.equal(done.finishReason, 'content_filter')
})

test('Ollama: done_reason maps stop, length, other non-empty and missing values truthfully', () => {
  const reasonFor = (payload: Record<string, unknown>): string | undefined | null =>
    parseOllamaLine(JSON.stringify({ message: { content: '' }, done: true, ...payload })).done
      ?.finishReason
  assert.equal(reasonFor({ done_reason: 'stop' }), 'stop')
  assert.equal(reasonFor({ done_reason: 'length' }), 'length')
  assert.equal(reasonFor({ done_reason: 'content_filter' }), 'other')
  assert.equal(reasonFor({ done_reason: 'vendor_reason' }), 'other')
  assert.equal(reasonFor({}), 'other')
  assert.equal(reasonFor({ done_reason: '' }), 'other')
})

// ---------------------- deterministic seed ----------------------

test('adapters forward an explicit seed only when provided', async (t) => {
  const ollama = await startOllamaMock()
  t.after(() => ollama.close())
  const ollamaAdapter = new OllamaAdapter(ollama.server.baseUrl)
  await collect(ollamaAdapter.streamChat({ ...chatRequest(), params: { temperature: 0, topP: 1, maxTokens: 128, seed: 7 } }, context()))
  await collect(ollamaAdapter.streamChat(chatRequest(), context()))
  assert.equal((ollama.state.chatRequests[0].options as Record<string, unknown>).seed, 7)
  assert.equal('seed' in (ollama.state.chatRequests[1].options as Record<string, unknown>), false)

  const openai = await startOpenAiMock()
  t.after(() => openai.close())
  const openaiAdapter = new OpenAiCompatibleAdapter(openai.config.baseUrl)
  await collect(openaiAdapter.streamChat({ ...chatRequest('mock-openai'), params: { temperature: 0, topP: 1, maxTokens: 128, seed: 7 } }, context()))
  await collect(openaiAdapter.streamChat(chatRequest('mock-openai'), context()))
  assert.equal(openai.state.chatRequests[0].seed, 7)
  assert.equal('seed' in openai.state.chatRequests[1], false)
})

// ---------------------- residency structural validation ----------------------

test('Malformed, non-matching, ambiguous and contradictory loaded-instance evidence never sets resident=true', () => {
  const modelId = 'vendor/model'
  const expectUnknown = (
    v0: Record<string, unknown> | undefined,
    v1: Record<string, unknown> | undefined,
    label: string,
  ): void => {
    const { metadata } = mergeLmStudioMetadata(v0, v1, modelId)
    assert.equal(metadata.resident, null, label)
    assert.equal(metadata.loadedContextLength, null, label)
    assert.equal(metadata.engine, null, label)
  }
  expectUnknown(undefined, { key: modelId, loaded_instances: [null] }, 'null instance')
  expectUnknown(undefined, { key: modelId, loaded_instances: [{}] }, 'missing id')
  expectUnknown(undefined, { key: modelId, loaded_instances: [{ id: '' }] }, 'empty id')
  expectUnknown(
    undefined,
    { key: modelId, loaded_instances: [{ id: 'other/model', engine: 'llama.cpp', config: { context_length: 4096 } }] },
    'non-matching id',
  )
  expectUnknown(undefined, { key: modelId, loaded_instances: [{ id: modelId }, { id: modelId }] }, 'multiple instances')
  expectUnknown(undefined, { key: modelId, loaded_instances: 'loaded' }, 'non-array loaded_instances')
  expectUnknown(undefined, { key: modelId, loaded_instances: [{ id: modelId, engine: 7 }] }, 'malformed engine')
  expectUnknown(undefined, { key: modelId, loaded_instances: [{ id: modelId, engine: '' }] }, 'empty engine')
  expectUnknown(undefined, { key: modelId, loaded_instances: [{ id: modelId, config: 'bad' }] }, 'malformed config')
  expectUnknown(
    undefined,
    { key: modelId, loaded_instances: [{ id: modelId, config: { context_length: -1 } }] },
    'invalid context length',
  )
  expectUnknown(
    undefined,
    { key: modelId, loaded_instances: [{ id: modelId, config: { context_length: 4096.5 } }] },
    'fractional context length',
  )
  expectUnknown({ id: modelId, state: 'loaded' }, { key: modelId, loaded_instances: [] }, 'contradiction v0 loaded v1 none')
  expectUnknown(
    { id: modelId, state: 'not-loaded' },
    { key: modelId, loaded_instances: [{ id: modelId, engine: 'llama.cpp' }] },
    'contradiction v0 not-loaded v1 loaded',
  )
  expectUnknown({ id: modelId, state: 'loaded' }, { key: modelId, loaded_instances: [null] }, 'malformed v1 poisons v0 loaded')
  expectUnknown({ id: modelId, state: 'loading' }, undefined, 'unrecognised state')
  expectUnknown({ id: modelId, state: null }, undefined, 'null state')
  expectUnknown(undefined, { key: modelId }, 'absent evidence')
})

test('Positive residency requires a structurally valid matching loaded instance or valid v0 loaded state', () => {
  const modelId = 'vendor/model'
  const instance = mergeLmStudioMetadata(
    { id: modelId, state: 'loaded', quantization: 'Q4_K_M', max_context_length: 32768 },
    {
      key: modelId,
      loaded_instances: [{ id: modelId, engine: 'llama.cpp', config: { context_length: 4096 } }],
      quantization: { name: 'Q4_K_M' },
      max_context_length: 32768,
    },
    modelId,
  )
  assert.deepEqual(instance.metadata, {
    resident: true,
    loadedContextLength: 4096,
    maxContextLength: 32768,
    quantisation: 'Q4_K_M',
    engine: 'llama.cpp',
    reasoning: null,
    providerVersion: null,
  })

  const fromV1Only = mergeLmStudioMetadata(undefined, { key: modelId, loaded_instances: [{ id: modelId }] }, modelId)
  assert.equal(fromV1Only.metadata.resident, true)
  assert.equal(fromV1Only.metadata.engine, null)
  assert.equal(fromV1Only.metadata.loadedContextLength, null)

  const fromV0Only = mergeLmStudioMetadata(
    { id: modelId, state: 'loaded', loaded_context_length: 8192 },
    { key: modelId },
    modelId,
  )
  assert.equal(fromV0Only.metadata.resident, true)
  assert.equal(fromV0Only.metadata.loadedContextLength, 8192)
  assert.equal(fromV0Only.metadata.engine, null)

  const notLoaded = mergeLmStudioMetadata(
    { id: modelId, state: 'not-loaded' },
    { key: modelId, loaded_instances: [] },
    modelId,
  )
  assert.equal(notLoaded.metadata.resident, false)
})

test('LM Studio adapter exposes unknown availability for malformed loaded_instances metadata', async (t) => {
  const mock = await startOpenAiMock({
    models: ['malformed-model'],
    v0Models: [{ id: 'malformed-model', state: 'loaded', max_context_length: 8192 }],
    v1Models: [{ key: 'malformed-model', loaded_instances: [null], max_context_length: 8192 }],
  })
  t.after(() => mock.close())
  const models = await new OpenAiCompatibleAdapter(mock.config.baseUrl).listModels()
  assert.equal(models.length, 1)
  assert.equal(models[0].metadata?.resident, null)
  assert.equal(models[0].availability, 'unknown')
})

test('Malformed Ollama /api/ps payloads leave residency unknown instead of claiming not loaded', async (t) => {
  for (const psRaw of [
    { models: [null] },
    { models: [{}] },
    { models: [{ name: 'alpha:latest', context_length: '4096' }] },
    { models: [{ name: 7 }] },
    { models: 'nope' },
  ]) {
    const mock = await startOllamaMock({ models: ['alpha:latest'], psRaw })
    t.after(() => mock.close())
    const models = await new OllamaAdapter(mock.server.baseUrl).listModels()
    assert.equal(models[0].metadata?.resident, null, JSON.stringify(psRaw))
    assert.equal(models[0].availability, 'unknown', JSON.stringify(psRaw))
  }
  const valid = await startOllamaMock({
    models: ['alpha:latest'],
    psRaw: {
      models: [
        { name: 'alpha:latest', digest: mockOllamaDigest('alpha:latest'), context_length: 2048 },
      ],
    },
  })
  t.after(() => valid.close())
  const validModels = await new OllamaAdapter(valid.server.baseUrl).listModels()
  assert.equal(validModels[0].metadata?.resident, true)
  assert.equal(validModels[0].metadata?.loadedContextLength, 2048)
  assert.equal(validModels[0].availability, 'ready')
})

// ---------------------- local boundary + redirects ----------------------

test('Provider fetches reject redirects as failures and never contact the redirect target', async (t) => {
  const targetRequests: string[] = []
  const target = await startMockServer((req, res) => {
    targetRequests.push(`${req.method} ${req.url}`)
    sendJsonMock(res, 200, { data: [] })
  })
  t.after(() => target.close())
  const redirector = await startMockServer((req, res) => {
    res.writeHead(302, { Location: `${target.baseUrl}${req.url ?? '/'}` })
    res.end()
  })
  t.after(() => redirector.close())

  const ollama = new OllamaAdapter(redirector.baseUrl)
  await expectError(ollama.health(), 'redirect_blocked')
  await expectError(ollama.listModels(), 'redirect_blocked')
  await expectError(collect(ollama.streamChat(chatRequest(), context())), 'redirect_blocked')

  const openai = new OpenAiCompatibleAdapter(`${redirector.baseUrl}/v1`)
  await expectError(openai.health(), 'redirect_blocked')
  await expectError(openai.listModels(), 'redirect_blocked')
  await expectError(collect(openai.streamChat(chatRequest('mock-openai'), context())), 'redirect_blocked')

  assert.deepEqual(targetRequests, [])
})

test('Optional metadata probes ignore redirects without following them', async (t) => {
  const targetRequests: string[] = []
  const target = await startMockServer((req, res) => {
    targetRequests.push(`${req.method} ${req.url}`)
    sendJsonMock(res, 200, { data: [], models: [] })
  })
  t.after(() => target.close())
  const requests: string[] = []
  const provider = await startMockServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]
    requests.push(`${req.method} ${path}`)
    if (path === '/v1/models') {
      sendJsonMock(res, 200, { object: 'list', data: [{ id: 'm' }] })
      return
    }
    if (path === '/api/v0/models' || path === '/api/v1/models') {
      res.writeHead(302, { Location: `${target.baseUrl}${path}` })
      res.end()
      return
    }
    sendJsonMock(res, 404, {})
  })
  t.after(() => provider.close())
  const models = await new OpenAiCompatibleAdapter(`${provider.baseUrl}/v1`).listModels()
  assert.equal(models.length, 1)
  assert.equal(models[0].metadata?.resident, null)
  assert.equal(models[0].availability, 'unknown')
  assert.deepEqual(targetRequests, [])
  assert.ok(requests.every((entry) => entry.startsWith('GET ')))
})

test('Low-level provider fetchers block non-loopback URLs before any network call', async () => {
  await expectError(fetchChecked('http://example.com:80/v1/models', { method: 'GET' }), 'blocked_destination')
  await expectError(fetchChecked('http://user:pass@127.0.0.1:1234/v1/models', { method: 'GET' }), 'blocked_destination')
  assert.equal(await fetchOptionalJson('http://example.com:80/api/v0/models', undefined), null)
  await expectError(new OpenAiCompatibleAdapter('http://example.com/v1').listModels(), 'blocked_destination')
  await expectError(new OllamaAdapter('https://127.0.0.1:11434').listModels(), 'blocked_destination')
})

// ---------------------- / envelope and order independence ----------------------

test('Duplicate, conflicting or malformed LM Studio metadata is unknown regardless of order', async () => {
  const modelId = 'm-contra'
  const loadedV0 = { id: modelId, state: 'loaded', max_context_length: 8192 }
  const unloadedV0 = { id: modelId, state: 'not-loaded', max_context_length: 8192 }
  const loadedV1 = {
    key: modelId,
    loaded_instances: [{ id: modelId, engine: 'llama.cpp', config: { context_length: 4096 } }],
    max_context_length: 8192,
  }
  const unloadedV1 = { key: modelId, loaded_instances: [], max_context_length: 8192 }
  const cases: Array<{
    label: string
    v0Models?: unknown[]
    v1Models?: unknown[]
    v0Raw?: unknown
    v1Raw?: unknown
    invalidJsonPaths?: string[]
  }> = [
    { label: 'v1 duplicate loaded-first', v1Models: [loadedV1, unloadedV1] },
    { label: 'v1 duplicate unloaded-first', v1Models: [unloadedV1, loadedV1] },
    { label: 'v0 duplicate loaded-first', v0Models: [loadedV0, unloadedV0] },
    { label: 'v0 duplicate unloaded-first', v0Models: [unloadedV0, loadedV0] },
    { label: 'v1 row key/id mismatch', v1Models: [{ ...loadedV1, id: 'different-model' }] },
    {
      label: 'v0/v1 context conflict',
      v0Models: [{ ...loadedV0, loaded_context_length: 2048 }],
      v1Models: [loadedV1],
    },
    { label: 'v1 malformed JSON with v0 loaded', v0Models: [loadedV0], invalidJsonPaths: ['/api/v1/models'] },
    { label: 'v1 wrong envelope with v0 loaded', v0Models: [loadedV0], v1Raw: { models: {} } },
    { label: 'v1 null member with v0 loaded', v0Models: [loadedV0], v1Raw: { models: [null] } },
    { label: 'v1 duplicate identical rows', v1Models: [loadedV1, loadedV1] },
    { label: 'v0 malformed member with valid v1', v0Raw: { data: [null] }, v1Models: [loadedV1] },
  ]
  for (const testCase of cases) {
    const mock = await startOpenAiMock({
      models: [modelId],
      v0Models: testCase.v0Models,
      v1Models: testCase.v1Models,
      v0Raw: testCase.v0Raw,
      v1Raw: testCase.v1Raw,
      invalidJsonPaths: testCase.invalidJsonPaths,
    })
    try {
      const models = await new OpenAiCompatibleAdapter(mock.config.baseUrl).listModels()
      assert.equal(models.length, 1, testCase.label)
      assert.equal(models[0].metadata?.resident, null, testCase.label)
      assert.equal(models[0].availability, 'unknown', testCase.label)
      assert.equal(models[0].metadata?.loadedContextLength, null, testCase.label)
      assert.equal(models[0].metadata?.engine, null, testCase.label)
    } finally {
      await mock.close()
    }
  }
})

test('V0-only residency evidence is allowed only when v1 metadata is genuinely unavailable', async (t) => {
  const modelId = 'm-v0-only'
  const mock = await startOpenAiMock({
    models: [modelId],
    v0Models: [{ id: modelId, state: 'loaded', max_context_length: 8192, loaded_context_length: 4096 }],
  })
  t.after(() => mock.close())
  const models = await new OpenAiCompatibleAdapter(mock.config.baseUrl).listModels()
  assert.equal(models[0].metadata?.resident, true)
  assert.equal(models[0].metadata?.loadedContextLength, 4096)
  assert.equal(models[0].availability, 'ready')
})

test('Ollama conflicting aliases and duplicate identities are unknown regardless of order', async (t) => {
  const name = 'alpha:latest'
  const valid = { name, model: name, digest: mockOllamaDigest(name), context_length: 4096 }
  const variants: Array<[string, unknown]> = [
    ['conflicting name/model', { models: [{ name, model: 'other:latest', context_length: 4096 }] }],
    ['conflicting reversed aliases', { models: [{ name: 'other:latest', model: name, context_length: 4096 }] }],
    ['duplicate same context', { models: [valid, { ...valid }] }],
    ['duplicate conflicting context', { models: [valid, { ...valid, context_length: 2048 }] }],
    ['duplicate reversed', { models: [{ ...valid, context_length: 2048 }, valid] }],
    ['valid plus null', { models: [valid, null] }],
    ['duplicate name only', { models: [{ name }, { name }] }],
  ]
  for (const [label, psRaw] of variants) {
    const mock = await startOllamaMock({ models: [name], psRaw })
    try {
      const models = await new OllamaAdapter(mock.server.baseUrl).listModels()
      assert.equal(models[0].metadata?.resident, null, label)
      assert.equal(models[0].availability, 'unknown', label)
    } finally {
      await mock.close()
    }
  }
  const positive = await startOllamaMock({
    models: [name],
    psRaw: {
      models: [{ name, model: name, digest: mockOllamaDigest(name), context_length: 4096 }],
    },
  })
  t.after(() => positive.close())
  const positiveModels = await new OllamaAdapter(positive.server.baseUrl).listModels()
  assert.equal(positiveModels[0].metadata?.resident, true)
  assert.equal(positiveModels[0].availability, 'ready')
})

// ---------------------- semantic residency validation ----------------------

test('Invalid, non-positive, fractional, exceeding-max and contradictory context values resolve to unknown', () => {
  const modelId = 'm-semantic'
  const loaded = { key: modelId, loaded_instances: [{ id: modelId, engine: 'llama.cpp', config: { context_length: 4096 } }], max_context_length: 8192 }
  const v0Loaded = { id: modelId, state: 'loaded', max_context_length: 8192, loaded_context_length: 4096 }
  const cases: Array<{ label: string; v0?: Record<string, unknown>; v1?: Record<string, unknown> }> = [
    { label: 'v0 negative loaded context + valid v1', v0: { ...v0Loaded, loaded_context_length: -1 }, v1: loaded },
    { label: 'v0 string loaded context + v1 absent', v0: { ...v0Loaded, loaded_context_length: 'not-number' } },
    { label: 'v0 null loaded context + valid v1', v0: { ...v0Loaded, loaded_context_length: null }, v1: loaded },
    { label: 'v0 fractional loaded context + valid v1', v0: { ...v0Loaded, loaded_context_length: 4096.5 }, v1: loaded },
    { label: 'v0 negative max context + valid v1', v0: { ...v0Loaded, max_context_length: -1 }, v1: loaded },
    { label: 'v0 fractional max context + valid v1', v0: { ...v0Loaded, max_context_length: 8192.5 }, v1: loaded },
    { label: 'v1 negative max context + v0 loaded', v0: v0Loaded, v1: { ...loaded, max_context_length: -1 } },
    { label: 'v1 string max context + v0 loaded', v0: v0Loaded, v1: { ...loaded, max_context_length: 'big' } },
    { label: 'v1 loaded context exceeds max', v0: v0Loaded, v1: { ...loaded, max_context_length: 2048 } },
    { label: 'v0 loaded context exceeds v1 max', v0: { ...v0Loaded, max_context_length: undefined }, v1: { ...loaded, max_context_length: 2048 } },
    { label: 'v0/v1 max contexts disagree', v0: v0Loaded, v1: { ...loaded, max_context_length: 4096 } },
    { label: 'v0 not-loaded with loaded context', v0: { id: modelId, state: 'not-loaded', loaded_context_length: 4096 } },
    { label: 'v0 loaded context exceeds own max', v0: { id: modelId, state: 'loaded', loaded_context_length: 4096, max_context_length: 2048 } },
    { label: 'v1 instance context exceeds row max', v0: undefined, v1: { ...loaded, max_context_length: 2048 } },
  ]
  for (const testCase of cases) {
    const { metadata } = mergeLmStudioMetadata(testCase.v0, testCase.v1, modelId)
    assert.equal(metadata.resident, null, testCase.label)
    assert.equal(metadata.loadedContextLength, null, testCase.label)
    assert.equal(metadata.engine, null, testCase.label)
    assert.equal(metadata.maxContextLength, null, testCase.label)
  }
})

test('Valid context semantics (loaded <= max, consistent maxima, absent maxima) remain positive', () => {
  const modelId = 'm-valid-sem'
  const withMax = mergeLmStudioMetadata(
    { id: modelId, state: 'loaded', loaded_context_length: 4096, max_context_length: 8192 },
    { key: modelId, loaded_instances: [{ id: modelId, engine: 'llama.cpp', config: { context_length: 4096 } }], max_context_length: 8192 },
    modelId,
  )
  assert.equal(withMax.metadata.resident, true)
  assert.equal(withMax.metadata.loadedContextLength, 4096)
  assert.equal(withMax.metadata.maxContextLength, 8192)
  const withoutMax = mergeLmStudioMetadata(
    { id: modelId, state: 'loaded', loaded_context_length: 2048 },
    undefined,
    modelId,
  )
  assert.equal(withoutMax.metadata.resident, true)
  assert.equal(withoutMax.metadata.loadedContextLength, 2048)
  assert.equal(withoutMax.metadata.maxContextLength, null)
})

test('V1 rows require canonical key and strict id alias; id-only rows are malformed', async (t) => {
  const modelId = 'm-id-only'
  const mock = await startOpenAiMock({
    models: [modelId],
    v1Models: [{ id: modelId, loaded_instances: [{ id: modelId }], max_context_length: 8192 }],
  })
  t.after(() => mock.close())
  const models = await new OpenAiCompatibleAdapter(mock.config.baseUrl).listModels()
  assert.equal(models[0].metadata?.resident, null)
  assert.equal(models[0].availability, 'unknown')
 // Valid key + matching id alias remains positive.
  const validMock = await startOpenAiMock({
    models: [modelId],
    v1Models: [{ key: modelId, id: modelId, loaded_instances: [{ id: modelId }], max_context_length: 8192 }],
  })
  t.after(() => validMock.close())
  const validModels = await new OpenAiCompatibleAdapter(validMock.config.baseUrl).listModels()
  assert.equal(validModels[0].metadata?.resident, true)
  assert.equal(validModels[0].availability, 'ready')
})

test('Duplicate primary /v1/models discovery identities are rejected as malformed', async (t) => {
  const mock = await startOpenAiMock({ models: ['m-dup', 'm-dup'] })
  t.after(() => mock.close())
  await expectError(new OpenAiCompatibleAdapter(mock.config.baseUrl).listModels(), 'malformed_response')
  const malformed = await startMockServer((req, res) => {
    if (req.url === '/v1/models') {
      sendJsonMock(res, 200, { data: [{ id: 'ok' }, null] })
      return
    }
    sendJsonMock(res, 404, {})
  })
  t.after(() => malformed.close())
  await expectError(new OpenAiCompatibleAdapter(`${malformed.baseUrl}/v1`).listModels(), 'malformed_response')
})

test('Ollama tag discovery rejects conflicting aliases, duplicates and invalid contexts; ps context must not exceed tag max', async (t) => {
  const name = 'alpha:latest'
  const invalidTags: Array<[string, unknown]> = [
    ['conflicting name/model alias', { models: [{ name, model: 'other:latest', details: { context_length: 1024 } }] }],
    ['duplicate tag identity', { models: [{ name }, { name }] }],
    ['malformed tag member', { models: [null] }],
    ['invalid tag context', { models: [{ name, details: { context_length: -1 } }] }],
    ['fractional tag context', { models: [{ name, details: { context_length: 1024.5 } }] }],
  ]
  for (const [label, tagsRaw] of invalidTags) {
    const mock = await startOllamaMock({ models: [name], tagsRaw })
    t.after(() => mock.close())
    await expectError(new OllamaAdapter(mock.server.baseUrl).listModels(), 'malformed_response')
    assert.ok(label.length > 0)
  }
  const conflicting = await startOllamaMock({
    models: [name],
    tagsRaw: {
      models: [{ name, digest: mockOllamaDigest(name), details: { context_length: 1024 } }],
    },
    psRaw: {
      models: [{ name, model: name, digest: mockOllamaDigest(name), context_length: 4096 }],
    },
  })
  t.after(() => conflicting.close())
  const conflictingModels = await new OllamaAdapter(conflicting.server.baseUrl).listModels()
  assert.equal(conflictingModels[0].metadata?.resident, null)
  assert.equal(conflictingModels[0].availability, 'unknown')
  const valid = await startOllamaMock({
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
  t.after(() => valid.close())
  const validModels = await new OllamaAdapter(valid.server.baseUrl).listModels()
  assert.equal(validModels[0].metadata?.resident, true)
  assert.equal(validModels[0].metadata?.loadedContextLength, 4096)
  assert.equal(validModels[0].availability, 'ready')
})

for (const provider of ['lmstudio', 'ollama']) {
  test(`Astra ${provider} does not convert tool output into a clean answer on later stop`, async t => {
    const message = { content:'42', tool_calls:[{ function: {name:'fixture'} }] }
    const mock = provider === 'lmstudio' ? await startOpenAiMock({chat(_req,res) {
      res.writeHead(200, { 'Content-Type':'text/event-stream' })
      res.write(`data: ${JSON.stringify({choices:[{delta:message}]})}\n\n`)
      res.end('data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    }}) : await startOllamaMock({chat(_req,res) {
      res.writeHead(200, { 'Content-Type':'application/x-ndjson' })
      res.write(`${JSON.stringify({message,done:false})}\n`)
      res.end('{"done":true,"done_reason":"stop"}\n')
    }})
    t.after(mock.close)
    const adapter = provider === 'lmstudio' ? new OpenAiCompatibleAdapter(mock.config.baseUrl) : new OllamaAdapter(mock.config.baseUrl)
    const terminal = (await collect(adapter.streamChat(chatRequest(), context()))).at(-1)
    assert.ok(terminal?.type === 'done')
    assert.equal(terminal.finishReason, 'tool_calls')
  })
}
