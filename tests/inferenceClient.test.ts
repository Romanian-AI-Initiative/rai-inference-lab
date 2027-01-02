import assert from 'node:assert/strict'
import test from 'node:test'
import {
  parseSseBuffer,
  streamInferenceRun,
  type InferenceErrorInfo,
  type StreamDoneInfo,
  type StreamStartInfo,
  type TelemetryBundle,
} from '../src/lib/inferenceClient.ts'
import { sleep, startMockServer } from './helpers.ts'

interface Collected {
  starts: StreamStartInfo[]
  reasoning: boolean[]
  deltas: string[]
  telemetry: TelemetryBundle[]
  done: StreamDoneInfo[]
  errors: InferenceErrorInfo[]
}

function collect(): Collected {
  return { starts: [], reasoning: [], deltas: [], telemetry: [], done: [], errors: [] }
}

function handlersFor(collected: Collected) {
  return {
    onStart: (start: StreamStartInfo) => collected.starts.push(start),
    onReasoning: (active: boolean) => collected.reasoning.push(active),
    onDelta: (text: string) => collected.deltas.push(text),
    onTelemetry: (telemetry: TelemetryBundle) => collected.telemetry.push(telemetry),
    onDone: (done: StreamDoneInfo) => collected.done.push(done),
    onError: (error: InferenceErrorInfo) => collected.errors.push(error),
  }
}

const sampleTelemetry: TelemetryBundle = {
  timeToFirstTokenMs: { value: 42.5, unit: 'ms', provenance: 'measured' },
  totalLatencyMs: { value: 120.3, unit: 'ms', provenance: 'measured' },
  outputTokens: { value: 12, unit: 'tokens', provenance: 'provider-reported' },
  tokensPerSecond: { value: 6, unit: 'tok/s', provenance: 'provider-reported' },
  gpuMemoryMb: { value: null, unit: 'MB', provenance: 'unavailable', note: 'not supplied' },
  gpuAdapterMemory: {
    baselineMb: null,
    peakMb: null,
    postMb: null,
    provenance: 'unavailable',
    note: 'GPU adapter memory sampling is disabled or unavailable.',
  },
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

test('parseSseBuffer splits complete events, keeps the remainder and handles CRLF and multi-line data', () => {
  const partial = 'event: start\ndata: {"a":1}\n\nevent: delta\ndata: {"text":"he'
  const parsed = parseSseBuffer(partial)
  assert.deepEqual(parsed.events, [{ event: 'start', data: '{"a":1}' }])
  assert.equal(parsed.rest, 'event: delta\ndata: {"text":"he')

  const crlf = parseSseBuffer('event: delta\r\ndata: {"text":"A"}\r\n\r\n')
  assert.deepEqual(crlf.events, [{ event: 'delta', data: '{"text":"A"}' }])
  assert.equal(crlf.rest, '')

  const multi = parseSseBuffer(': keep-alive comment\n\nevent: note\ndata: line1\ndata: line2\n\n')
  assert.deepEqual(multi.events, [{ event: 'note', data: 'line1\nline2' }])

  const defaultEvent = parseSseBuffer('data: only\n\n')
  assert.deepEqual(defaultEvent.events, [{ event: 'message', data: 'only' }])
})

test('streamInferenceRun dispatches start, deltas, telemetry and done in order', async (t) => {
  let captured: Record<string, unknown> = {}
  const server = await startMockServer((req, res, body) => {
    captured = {
      method: req.method,
      url: req.url,
      contentType: req.headers['content-type'],
      accept: req.headers.accept,
      body,
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    res.write(
      sse('start', {
        runId: 'run-1',
        kind: 'chat',
        provider: 'ollama',
        model: 'ollama:mock',
        startedAt: '2026-01-01T00:00:00.000Z',
      }),
    )
    res.write(sse('progress', { ignored: true }))
    res.write(sse('delta', { text: 'Hello ' }))
    res.write(sse('delta', { text: 'world' }))
    res.write(sse('telemetry', { telemetry: sampleTelemetry }))
    res.end(sse('done', { finishReason: 'stop' }))
  })
  t.after(() => server.close())

  const collected = collect()
  const payload = { model: 'ollama:mock', messages: [{ role: 'user', content: 'Hi' }] }
  const outcome = await streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    payload,
    handlersFor(collected),
    new AbortController().signal,
  )

  assert.equal(outcome, 'completed')
  assert.equal(captured.method, 'POST')
  assert.equal(captured.url, '/api/chat')
  assert.match(String(captured.contentType), /^application\/json/)
  assert.equal(captured.accept, 'text/event-stream')
  assert.deepEqual(JSON.parse(String(captured.body)), payload)

  assert.deepEqual(collected.starts, [
    {
      runId: 'run-1',
      kind: 'chat',
      provider: 'ollama',
      model: 'ollama:mock',
      startedAt: '2026-01-01T00:00:00.000Z',
    },
  ])
  assert.deepEqual(collected.deltas, ['Hello ', 'world'])
  assert.deepEqual(collected.telemetry, [sampleTelemetry])
  assert.deepEqual(collected.done, [{ finishReason: 'stop', outcome: 'final-answer', truncated: false }])
  assert.deepEqual(collected.errors, [])
})

test('streamInferenceRun parses SSE split across arbitrary chunk boundaries', async (t) => {
  const server = await startMockServer(async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const full =
      sse('start', { runId: 'r1', provider: 'lmstudio', model: 'lmstudio:m' }) +
      sse('delta', { text: 'AB' }) +
      sse('delta', { text: 'CD' }) +
      sse('done', { finishReason: 'length' })
    for (let index = 0; index < full.length; index += 7) {
      res.write(full.slice(index, index + 7))
      await sleep(2)
    }
    res.end()
  })
  t.after(() => server.close())

  const collected = collect()
  const outcome = await streamInferenceRun(
    `${server.baseUrl}/api/lab/run`,
    { model: 'lmstudio:m', prompt: 'x', params: { temperature: 0.5, topP: 0.5, maxTokens: 256 } },
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(outcome, 'completed')
  assert.deepEqual(collected.deltas, ['AB', 'CD'])
  assert.deepEqual(collected.done, [{ finishReason: 'length', outcome: 'final-answer', truncated: true }])
  assert.equal(collected.starts[0].provider, 'lmstudio')
  assert.deepEqual(collected.errors, [])
})

test('streamInferenceRun reports structured HTTP errors from the gateway', async (t) => {
  const server = await startMockServer((_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        error: { code: 'inference_disabled', message: 'Live inference is disabled.', retryable: false },
      }),
    )
  })
  t.after(() => server.close())

  const collected = collect()
  const outcome = await streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    { model: 'ollama:mock' },
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(outcome, 'failed')
  assert.deepEqual(collected.errors, [
    { code: 'inference_disabled', message: 'Live inference is disabled.', retryable: false },
  ])
})

test('streamInferenceRun falls back to an HTTP error when the error body is not JSON', async (t) => {
  const server = await startMockServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'text/html' })
    res.end('<h1>proxy error</h1>')
  })
  t.after(() => server.close())

  const collected = collect()
  const outcome = await streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    {},
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(outcome, 'failed')
  assert.equal(collected.errors.length, 1)
  assert.equal(collected.errors[0].code, 'http_error')
  assert.equal(collected.errors[0].retryable, true)
})

test('streamInferenceRun reports malformed SSE JSON frames after earlier deltas', async (t) => {
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(sse('delta', { text: 'ok' }))
    res.end('event: delta\ndata: not-json\n\n')
  })
  t.after(() => server.close())

  const collected = collect()
  const outcome = await streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    {},
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(outcome, 'failed')
  assert.deepEqual(collected.deltas, ['ok'])
  assert.equal(collected.errors[0].code, 'malformed_response')
  assert.equal(collected.errors[0].retryable, false)
})

test('streamInferenceRun reports a stream that ends without a done event', async (t) => {
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(sse('start', { runId: 'r2', provider: 'ollama', model: 'ollama:mock' }))
    res.end(sse('delta', { text: 'partial' }))
  })
  t.after(() => server.close())

  const collected = collect()
  const outcome = await streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    {},
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(outcome, 'failed')
  assert.deepEqual(collected.deltas, ['partial'])
  assert.deepEqual(collected.done, [])
  assert.equal(collected.errors[0].code, 'upstream_disconnected')
  assert.equal(collected.errors[0].retryable, true)
})

test('streamInferenceRun surfaces mid-stream gateway error events', async (t) => {
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(sse('delta', { text: 'tick' }))
    res.end(
      sse('error', {
        error: { code: 'timeout', message: 'The run exceeded the total time limit.', retryable: true },
      }),
    )
  })
  t.after(() => server.close())

  const collected = collect()
  const outcome = await streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    {},
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(outcome, 'failed')
  assert.deepEqual(collected.deltas, ['tick'])
  assert.deepEqual(collected.errors, [
    { code: 'timeout', message: 'The run exceeded the total time limit.', retryable: true },
  ])
})

test('streamInferenceRun rejects telemetry frames with missing or invalid fields', async (t) => {
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(sse('delta', { text: 'ok' }))
    res.end(
      sse('telemetry', {
        telemetry: {
          ...sampleTelemetry,
          outputTokens: { value: 'twelve', unit: 'tokens', provenance: 'provider-reported' },
        },
      }),
    )
  })
  t.after(() => server.close())

  const collected = collect()
  const outcome = await streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    {},
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(outcome, 'failed')
  assert.equal(collected.telemetry.length, 0)
  assert.equal(collected.errors[0].code, 'malformed_response')
})

test('streamInferenceRun rejects non-SSE success responses', async (t) => {
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{}')
  })
  t.after(() => server.close())

  const collected = collect()
  const outcome = await streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    {},
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(outcome, 'failed')
  assert.equal(collected.errors[0].code, 'malformed_response')
})

test('streamInferenceRun returns aborted without onError when the caller cancels', async (t) => {
  let abortedCount = 0
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(sse('delta', { text: 'tick' }))
    const timer = setInterval(() => {
      if (!res.writableEnded) res.write(sse('delta', { text: 'tick' }))
    }, 30)
    res.on('close', () => {
      clearInterval(timer)
      if (!res.writableEnded) abortedCount += 1
    })
  })
  t.after(() => server.close())

  const collected = collect()
  const controller = new AbortController()
  const promise = streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    {},
    handlersFor(collected),
    controller.signal,
  )
  await sleep(90)
  controller.abort()
  const outcome = await promise
  assert.equal(outcome, 'aborted')
  assert.ok(collected.deltas.length >= 1, 'expected at least one delta before abort')
  assert.deepEqual(collected.errors, [])
  await sleep(100)
  assert.ok(abortedCount >= 1, 'expected the mock server connection to be aborted')
})

test('streamInferenceRun maps network failures to backend_unreachable', async (t) => {
  const dead = await startMockServer((_req, res) => {
    res.end('ok')
  })
  const url = `${dead.baseUrl}/api/chat`
  await dead.close()
  t.after(() => dead.close())

  const collected = collect()
  const outcome = await streamInferenceRun(
    url,
    {},
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(outcome, 'failed')
  assert.deepEqual(collected.errors, [
    { code: 'backend_unreachable', message: 'Could not reach the local gateway.', retryable: true },
  ])
})


test('streamInferenceRun separates reasoning activity from content and propagates no-final-answer', async (t) => {
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(sse('reasoning', { active: true }))
    res.write(sse('reasoning', { active: true }))
    res.write(sse('reasoning', { active: false }))
    res.write(sse('telemetry', { telemetry: sampleTelemetry }))
    res.end(sse('done', { finishReason: 'length', outcome: 'no-final-answer' }))
  })
  t.after(() => server.close())

  const collected = collect()
  const outcome = await streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    {},
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(outcome, 'completed')
  assert.deepEqual(collected.reasoning, [true, true, false])
  assert.deepEqual(collected.deltas, [])
  assert.deepEqual(collected.done, [{ finishReason: 'length', outcome: 'no-final-answer', truncated: true }])
  assert.deepEqual(collected.errors, [])
})

test('streamInferenceRun transitions from reasoning to content and marks final-answer', async (t) => {
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(sse('start', { runId: 'r', kind: 'chat', provider: 'ollama', model: 'ollama:m' }))
    res.write(sse('reasoning', { active: true }))
    res.write(sse('reasoning', { active: false }))
    res.write(sse('delta', { text: 'Answer' }))
    res.end(sse('done', { finishReason: 'stop', outcome: 'final-answer' }))
  })
  t.after(() => server.close())

  const collected = collect()
  const outcome = await streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    {},
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(outcome, 'completed')
  assert.deepEqual(collected.reasoning, [true, false])
  assert.deepEqual(collected.deltas, ['Answer'])
  assert.deepEqual(collected.done, [{ finishReason: 'stop', outcome: 'final-answer', truncated: false }])
  assert.deepEqual(collected.errors, [])
})

test('streamInferenceRun rejects malformed reasoning frames', async (t) => {
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(sse('reasoning', { active: 'yes' }))
  })
  t.after(() => server.close())

  const collected = collect()
  const outcome = await streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    {},
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(outcome, 'failed')
  assert.deepEqual(collected.reasoning, [])
  assert.equal(collected.errors[0].code, 'malformed_response')
})

test('streamInferenceRun returns aborted without onError when cancelled during thinking', async (t) => {
  let abortedCount = 0
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(sse('reasoning', { active: true }))
    const timer = setInterval(() => {
      if (!res.writableEnded) res.write(sse('reasoning', { active: true }))
    }, 30)
    res.on('close', () => {
      clearInterval(timer)
      if (!res.writableEnded) abortedCount += 1
    })
  })
  t.after(() => server.close())

  const collected = collect()
  const controller = new AbortController()
  const promise = streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    {},
    handlersFor(collected),
    controller.signal,
  )
  await sleep(90)
  controller.abort()
  const outcome = await promise
  assert.equal(outcome, 'aborted')
  assert.ok(collected.reasoning.length >= 1)
  assert.deepEqual(collected.deltas, [])
  assert.deepEqual(collected.errors, [])
  await sleep(100)
  assert.ok(abortedCount >= 1)
})


test('streamInferenceRun accepts gateway-derived throughput and gateway-observed adapter memory', async (t) => {
  const extendedTelemetry = {
    ...sampleTelemetry,
    tokensPerSecond: {
      value: 107.31,
      unit: 'tok/s',
      provenance: 'gateway-derived',
      note: 'Derived from provider-reported output tokens over the gateway-measured decode window.',
    },
    gpuAdapterMemory: {
      baselineMb: 5704,
      peakMb: 8245,
      postMb: 8100,
      provenance: 'gateway-observed',
      note: 'Whole-adapter dedicated GPU memory observed on Windows via system performance counters; includes all GPU consumers and is not model-specific VRAM.',
    },
  }
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(sse('delta', { text: 'Done' }))
    res.write(sse('telemetry', { telemetry: extendedTelemetry }))
    res.end(sse('done', { finishReason: 'stop', outcome: 'final-answer' }))
  })
  t.after(() => server.close())

  const collected = collect()
  const outcome = await streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    {},
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(outcome, 'completed')
  assert.deepEqual(collected.telemetry, [extendedTelemetry])
})

test('streamInferenceRun stays compatible with legacy telemetry frames without adapter memory', async (t) => {
  const legacyTelemetry = {
    timeToFirstTokenMs: sampleTelemetry.timeToFirstTokenMs,
    totalLatencyMs: sampleTelemetry.totalLatencyMs,
    outputTokens: sampleTelemetry.outputTokens,
    tokensPerSecond: sampleTelemetry.tokensPerSecond,
    gpuMemoryMb: sampleTelemetry.gpuMemoryMb,
  }
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(sse('delta', { text: 'Legacy' }))
    res.write(sse('telemetry', { telemetry: legacyTelemetry }))
    res.end(sse('done', { finishReason: 'stop' }))
  })
  t.after(() => server.close())

  const collected = collect()
  const outcome = await streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    {},
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(outcome, 'completed')
  assert.equal(collected.telemetry.length, 1)
  assert.deepEqual(collected.telemetry[0].gpuAdapterMemory, {
    baselineMb: null,
    peakMb: null,
    postMb: null,
    provenance: 'unavailable',
    note: 'GPU adapter memory sampling is disabled or unavailable.',
  })
  assert.deepEqual(collected.done, [{ finishReason: 'stop', outcome: 'final-answer', truncated: false }])
})

test('streamInferenceRun rejects invalid adapter-memory frames and unknown provenances', async () => {
  const invalidMemory = {
    ...sampleTelemetry,
    gpuAdapterMemory: {
      baselineMb: null,
      peakMb: 'lots',
      postMb: null,
      provenance: 'gateway-observed',
      note: '',
    },
  }
  const invalidProvenance = {
    ...sampleTelemetry,
    tokensPerSecond: { value: 10, unit: 'tok/s', provenance: 'estimated' },
  }
  for (const telemetry of [invalidMemory, invalidProvenance]) {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(sse('telemetry', { telemetry }))
      res.end(sse('done', { finishReason: 'stop' }))
    })
    const collected = collect()
    const outcome = await streamInferenceRun(
      `${server.baseUrl}/api/chat`,
      {},
      handlersFor(collected),
      new AbortController().signal,
    )
    await server.close()
    assert.equal(outcome, 'failed')
    assert.equal(collected.errors[0].code, 'malformed_response')
  }
})

for (const [finishReason, truncated, expected, limited] of [
  ['content_filter', false, 'content_filter', false],
  ['brand_new_reason', true, 'other', true],
  ['stop', undefined, 'stop', false],
  ['length', undefined, 'length', true],
] as const) {
  test(`done is terminal: ${finishReason}, explicit truncated=${truncated}`, async (t) => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(sse('done', { finishReason, outcome: 'final-answer', truncated }))
      res.end(sse('done', { finishReason: 'stop' }))
    })
    t.after(() => server.close())
    const collected = collect()
    const outcome = await streamInferenceRun(
      `${server.baseUrl}/api/chat`, {}, handlersFor(collected), new AbortController().signal,
    )
    assert.equal(outcome, 'completed')
    assert.deepEqual(collected.done, [{ finishReason: expected, outcome: 'final-answer', truncated: limited }])
    assert.deepEqual(collected.errors, [])
  })
}

test('start parsing accepts effective params and reasoning mode while legacy frames omit them', async (t) => {
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(sse('start', {
      runId: 'r-new',
      kind: 'lab',
      provider: 'lmstudio',
      model: 'lmstudio:m',
      params: { temperature: 0.2, topP: 0.5, maxTokens: 128 },
      reasoning: 'off',
    }))
    res.write(sse('start', { runId: 'r-legacy', provider: 'ollama', model: 'ollama:m' }))
    res.end(sse('done', { finishReason: 'stop', outcome: 'final-answer', truncated: false }))
  })
  t.after(() => server.close())
  const collected = collect()
  await streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    {},
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(collected.starts.length, 2)
  assert.deepEqual(collected.starts[0].params, { temperature: 0.2, topP: 0.5, maxTokens: 128 })
  assert.equal(collected.starts[0].reasoning, 'off')
  assert.equal(Object.hasOwn(collected.starts[1], 'params'), false)
  assert.equal(Object.hasOwn(collected.starts[1], 'reasoning'), false)
})
test('start parsing carries an explicit seed when present', async (t) => {
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(sse('start', {
      runId: 'r-seed',
      provider: 'ollama',
      model: 'ollama:m',
      params: { temperature: 0, topP: 1, maxTokens: 128, seed: 0 },
    }))
    res.end(sse('done', { finishReason: 'stop', outcome: 'final-answer', truncated: false }))
  })
  t.after(() => server.close())
  const collected = collect()
  await streamInferenceRun(`${server.baseUrl}/api/chat`, {}, handlersFor(collected), new AbortController().signal)
  assert.deepEqual(collected.starts[0].params, { temperature: 0, topP: 1, maxTokens: 128, seed: 0 })
})

// ---------------------- local boundary + redirects ----------------------

test('Streaming client rejects gateway redirects and never follows them', async (t) => {
  const targetRequests: string[] = []
  const target = await startMockServer((req, res) => {
    targetRequests.push(`${req.method} ${req.url}`)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(sse('done', { finishReason: 'stop', outcome: 'final-answer', truncated: false }))
  })
  t.after(() => target.close())
  const redirector = await startMockServer((req, res) => {
    res.writeHead(302, { Location: `${target.baseUrl}${req.url ?? '/'}` })
    res.end()
  })
  t.after(() => redirector.close())
  const collected = collect()
  const outcome = await streamInferenceRun(
    `${redirector.baseUrl}/api/chat`,
    {},
    handlersFor(collected),
    new AbortController().signal,
  )
  assert.equal(outcome, 'failed')
  assert.deepEqual(collected.errors.map((error) => error.code), ['redirect_blocked'])
  assert.equal(collected.errors[0].retryable, false)
  assert.deepEqual(targetRequests, [])
})

test('Streaming client rejects non-loopback and malformed targets before any fetch', async () => {
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error('fetch must not be called for blocked targets')
  }) as typeof fetch
  try {
    for (const target of [
      'http://example.com/api/chat',
      'https://127.0.0.1:8787/api/chat',
      'http://user:pass@127.0.0.1:8787/api/chat',
      '//evil.example/api/chat',
      '/api/other',
      '/api/chat?x=1',
      '/api/chat#frag',
    ]) {
      const collected = collect()
      const outcome = await streamInferenceRun(
        target,
        {},
        handlersFor(collected),
        new AbortController().signal,
      )
      assert.equal(outcome, 'failed', target)
      assert.deepEqual(collected.errors.map((error) => error.code), ['blocked_destination'], target)
      assert.equal(collected.errors[0].retryable, false, target)
    }
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Gateway snapshot fetch treats redirects as offline failures', async () => {
  const originalFetch = globalThis.fetch
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  let calls = 0
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(null, { status: 302, headers: { Location: 'http://example.com/api/health' } })
  }) as typeof fetch
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'http://127.0.0.1:4173' },
    configurable: true,
    writable: true,
  })
  try {
    const { fetchGatewaySnapshot, OFFLINE_SNAPSHOT } = await import('../src/lib/gateway.ts')
    const snapshot = await fetchGatewaySnapshot(new AbortController().signal)
    assert.equal(snapshot.status, 'offline')
    assert.deepEqual(snapshot, OFFLINE_SNAPSHOT)
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = originalFetch
    if (originalLocation === undefined) delete (globalThis as { location?: unknown }).location
    else Object.defineProperty(globalThis, 'location', originalLocation)
  }
})

test('Gateway snapshot keeps gateway reachability distinct from provider and model availability', async () => {
  const originalFetch = globalThis.fetch
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  const payloads: Record<string, unknown> = {
    '/api/health': {
      ok: true,
      inferenceEnabled: false,
      requireResidentModel: false,
      providers: [],
      limits: { maxOutputTokens: 256, defaultMaxTokens: 128 },
      checkedAt: '2026-12-30T00:00:00.000Z',
    },
    '/api/models': { models: [], providers: [], catalogue: [] },
  }
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const path = new URL(String(input)).pathname
    return new Response(JSON.stringify(payloads[path] ?? {}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'http://127.0.0.1:4173' },
    configurable: true,
    writable: true,
  })
  try {
    const { fetchGatewaySnapshot } = await import('../src/lib/gateway.ts')
    const snapshot = await fetchGatewaySnapshot(new AbortController().signal)
    assert.equal(snapshot.gatewayReachable, true)
    assert.equal(snapshot.inferenceEnabled, false)
    assert.equal(snapshot.providersReachable, 0)
    assert.deepEqual(snapshot.providers, [])
    assert.deepEqual(snapshot.models, [])
    assert.equal(snapshot.status, 'offline')

    payloads['/api/health'] = {
      ...(payloads['/api/health'] as Record<string, unknown>),
      inferenceEnabled: true,
      providers: [{ id: 'ollama', reachable: false, latencyMs: null, error: 'connect ECONNREFUSED' }],
    }
    const providerDown = await fetchGatewaySnapshot(new AbortController().signal)
    assert.equal(providerDown.gatewayReachable, true)
    assert.equal(providerDown.inferenceEnabled, true)
    assert.equal(providerDown.providersReachable, 0)
    assert.equal(providerDown.providers[0]?.reachable, false)
    assert.equal(providerDown.status, 'offline')
  } finally {
    globalThis.fetch = originalFetch
    if (originalLocation === undefined) delete (globalThis as { location?: unknown }).location
    else Object.defineProperty(globalThis, 'location', originalLocation)
  }
})

test('Browser requests refuse non-loopback effective document origins before any fetch', async () => {
  const originalFetch = globalThis.fetch
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error('fetch must not be called for non-loopback document origin')
  }) as typeof fetch
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'http://review.invalid:4040' },
    configurable: true,
    writable: true,
  })
  try {
    const collected = collect()
    const outcome = await streamInferenceRun(
      '/api/chat',
      {},
      handlersFor(collected),
      new AbortController().signal,
    )
    assert.equal(outcome, 'failed')
    assert.deepEqual(collected.errors.map((error) => error.code), ['blocked_destination'])
    assert.match(collected.errors[0].message, /Document origin is not a loopback http origin/)
    const { fetchGatewaySnapshot } = await import('../src/lib/gateway.ts')
    const snapshot = await fetchGatewaySnapshot(new AbortController().signal)
    assert.equal(snapshot.status, 'offline')
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
    if (originalLocation === undefined) delete (globalThis as { location?: unknown }).location
    else Object.defineProperty(globalThis, 'location', originalLocation)
  }
})

test('Loopback browser document origin resolves relative streaming targets to same-origin absolute URLs', async (t) => {
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(sse('done', { finishReason: 'stop', outcome: 'final-answer', truncated: false }))
  })
  t.after(() => server.close())
  Object.defineProperty(globalThis, 'location', {
    value: { origin: server.baseUrl },
    configurable: true,
    writable: true,
  })
  try {
    const collected = collect()
    const outcome = await streamInferenceRun(
      '/api/chat',
      {},
      handlersFor(collected),
      new AbortController().signal,
    )
    assert.equal(outcome, 'completed')
    assert.equal(collected.done[0]?.finishReason, 'stop')
  } finally {
    if (originalLocation === undefined) delete (globalThis as { location?: unknown }).location
    else Object.defineProperty(globalThis, 'location', originalLocation)
  }
})

test('SSE start validation: the client signals start frames without required fields', async (t) => {
  const validStart = { runId: 'run-1', kind: 'completion', provider: 'ollama', model: 'ollama:mock' }
  const scenarios: Array<{ name: string; start: unknown; malformed: number }> = [
    { name: 'valid', start: validStart, malformed: 0 },
    { name: 'null', start: null, malformed: 1 },
    { name: 'empty', start: {}, malformed: 1 },
    { name: 'no runId', start: { ...validStart, runId: undefined }, malformed: 1 },
    { name: 'no provider', start: { ...validStart, provider: undefined }, malformed: 1 },
    { name: 'non-string model', start: { ...validStart, model: 7 }, malformed: 1 },
  ]
  for (const { name, start, malformed } of scenarios) {
    await t.test(name, async (st) => {
      const server = await startMockServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(sse('start', start) + sse('delta', { text: 'ok' }) + sse('done', { finishReason: 'stop' }))
      })
      st.after(() => server.close())
      const collected = collect()
      let malformedStarts = 0
      const outcome = await streamInferenceRun(
        `${server.baseUrl}/api/completion`,
        {},
        {
          ...handlersFor(collected),
          onMalformedStart: () => {
            malformedStarts += 1
          },
        },
        new AbortController().signal,
      )
      assert.equal(malformedStarts, malformed)
      assert.equal(collected.starts.length, 1 - malformed)
 // The signal is informational: callers without the handler keep the same outcome.
      assert.equal(outcome, 'completed')
      assert.deepEqual(collected.deltas, ['ok'])
      assert.deepEqual(collected.errors, [])
    })
  }
})
