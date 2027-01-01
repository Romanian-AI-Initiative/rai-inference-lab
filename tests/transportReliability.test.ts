import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import net from 'node:net'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { verifyGatewayModelForBenchmark } from '../benchmarks/lib/runner.ts'
import { GatewayError } from '../server/errors.ts'
import { fetchChecked } from '../server/adapters/shared.ts'
import { directFetch } from '../src/lib/directTransport.ts'
import {
  streamInferenceRun,
  type InferenceErrorInfo,
} from '../src/lib/inferenceClient.ts'
import { startMockServer } from './helpers.ts'

const execFileAsync = promisify(execFile)

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return predicate()
}

async function startRawResponseServer(rawResponse: string): Promise<{
  port: number
  close: () => Promise<void>
}> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    socket.once('data', () => {
      try {
        socket.end(rawResponse)
      } catch {
 /* socket already closed */
      }
    })
  })
  server.on('error', () => {})
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as net.AddressInfo
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      }),
  }
}

test('Malformed HTTP responses fail with controlled errors in a child process without uncaught exceptions or prompt leaks', async () => {
  const marker = 'SECRET_PROMPT_MARKER_R3C'
  const variants: Array<{ label: string; raw: string }> = [
    {
      label: 'status 600',
      raw: 'HTTP/1.1 600 OutOfRange\r\nContent-Length: 4\r\nConnection: close\r\n\r\nmock',
    },
    {
      label: 'status 999',
      raw: 'HTTP/1.1 999 Weird\r\nContent-Length: 4\r\nConnection: close\r\n\r\nmock',
    },
    { label: 'invalid raw status line', raw: 'NOT HTTP AT ALL\r\n\r\n' },
  ]
  for (const variant of variants) {
    const server = await startRawResponseServer(variant.raw)
    try {
      const childScript = `
        import { fetchChecked } from './server/adapters/shared.ts'
        import { streamInferenceRun } from './src/lib/inferenceClient.ts'
        const marker = ${JSON.stringify(marker)}
        const result = { fetch: null, fetchMessage: '', stream: null, streamCode: null, streamMessage: '' }
        try {
          await fetchChecked('http://127.0.0.1:${server.port}/api/chat', { method: 'POST', body: marker, signal: AbortSignal.timeout(3000) })
          result.fetch = 'resolved'
        } catch (error) {
          result.fetch = error && error.code ? error.code : 'error'
          result.fetchMessage = error && error.message ? String(error.message) : ''
        }
        const outcome = await streamInferenceRun(
          'http://127.0.0.1:${server.port}/api/lab/run',
          { prompt: marker, params: {} },
          { onError: (error) => { result.streamCode = error.code; result.streamMessage = error.message } },
          AbortSignal.timeout(3000),
        )
        result.stream = outcome
        console.log(JSON.stringify(result))
      `
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        ['--input-type=module', '-e', childScript],
        { cwd: process.cwd(), encoding: 'utf8', timeout: 10000 },
      )
      assert.equal(stderr.trim(), '', variant.label)
      const result = JSON.parse(stdout.trim()) as Record<string, string | null>
      assert.equal(result.fetch, 'backend_unreachable', variant.label)
      assert.equal(result.stream, 'failed', variant.label)
      assert.equal(result.streamCode, 'backend_unreachable', variant.label)
      const serialized = JSON.stringify(result)
      assert.equal(serialized.includes(marker), false, `${variant.label}: prompt must not leak`)
      assert.equal(serialized.includes('RangeError'), false, variant.label)
      assert.equal(stderr.includes('RangeError'), false, variant.label)
    } finally {
      await server.close()
    }
  }
})

test('Wrong-content-type responses cancel the body and close the held-open connection without external abort', async (t) => {
  let closed = 0
  const server = await startMockServer((_req, res) => {
    res.on('close', () => {
      closed += 1
    })
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.write('partial body deliberately held open')
  })
  t.after(() => server.close())
  const controller = new AbortController()
  t.after(() => controller.abort())
  const errors: InferenceErrorInfo[] = []
  const outcome = await streamInferenceRun(
    `${server.baseUrl}/api/chat`,
    { prompt: 'synthetic' },
    { onError: (error) => errors.push(error) },
    controller.signal,
  )
  assert.equal(outcome, 'failed')
  assert.deepEqual(errors.map((error) => error.code), ['malformed_response'])
  assert.equal(errors[0]?.message.includes('synthetic'), false)
  assert.equal(controller.signal.aborted, false)
  assert.equal(
    await waitUntil(() => closed >= 1),
    true,
    'wrong-content-type connection should close promptly without external abort',
  )
})

test('Failed streaming, redirect and provider error responses close held-open connections promptly', async (t) => {
 // Malformed SSE frame: client stops reading and cancels the stream while the server holds open.
  let malformedClosed = 0
  const malformed = await startMockServer((_req, res) => {
    res.on('close', () => {
      malformedClosed += 1
    })
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    res.write('event: delta\ndata: {"text":"ok"}\n\n')
    res.write('event: delta\ndata: {not-json\n\n')
  })
  t.after(() => malformed.close())
  const controller = new AbortController()
  t.after(() => controller.abort())
  const malformedErrors: InferenceErrorInfo[] = []
  const malformedOutcome = await streamInferenceRun(
    `${malformed.baseUrl}/api/chat`,
    {},
    { onError: (error) => malformedErrors.push(error) },
    controller.signal,
  )
  assert.equal(malformedOutcome, 'failed')
  assert.equal(malformedErrors[0]?.code, 'malformed_response')
  assert.equal(await waitUntil(() => malformedClosed >= 1), true, 'malformed stream connection should close')

 // Mid-stream gateway error event while the server holds open.
  let errorEventClosed = 0
  const errorEvent = await startMockServer((_req, res) => {
    res.on('close', () => {
      errorEventClosed += 1
    })
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    res.write('event: error\ndata: {"error":{"code":"fixture","message":"failure","retryable":false}}\n\n')
  })
  t.after(() => errorEvent.close())
  const errorEventOutcome = await streamInferenceRun(
    `${errorEvent.baseUrl}/api/chat`,
    {},
    { onError: () => {} },
    controller.signal,
  )
  assert.equal(errorEventOutcome, 'failed')
  assert.equal(await waitUntil(() => errorEventClosed >= 1), true, 'stream error event connection should close')

 // Redirect response with a body held open.
  let redirectClosed = 0
  const redirect = await startMockServer((_req, res) => {
    res.on('close', () => {
      redirectClosed += 1
    })
    res.writeHead(302, { Location: 'http://127.0.0.1:9/other' })
    res.write('redirect body held open')
  })
  t.after(() => redirect.close())
  const redirectErrors: InferenceErrorInfo[] = []
  const redirectOutcome = await streamInferenceRun(
    `${redirect.baseUrl}/api/chat`,
    {},
    { onError: (error) => redirectErrors.push(error) },
    controller.signal,
  )
  assert.equal(redirectOutcome, 'failed')
  assert.equal(redirectErrors[0]?.code, 'redirect_blocked')
  assert.equal(await waitUntil(() => redirectClosed >= 1), true, 'redirect response connection should close')

 // Provider checked fetch: non-OK response with a body held open is cancelled promptly.
  let providerClosed = 0
  const provider = await startMockServer((_req, res) => {
    res.on('close', () => {
      providerClosed += 1
    })
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.write('{"error":"held open"}')
  })
  t.after(() => provider.close())
  await assert.rejects(
    fetchChecked(`${provider.baseUrl}/api/chat`, { method: 'POST', body: 'fixture' }),
    (error: unknown) => error instanceof GatewayError && error.code === 'upstream_http_error',
  )
  assert.equal(await waitUntil(() => providerClosed >= 1), true, 'provider non-OK body should be cancelled')

 // Benchmark gateway verification: non-OK health response with body held open closes promptly.
  let gatewayClosed = 0
  const gateway = await startMockServer((_req, res) => {
    res.on('close', () => {
      gatewayClosed += 1
    })
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.write('{"error":"held open"}')
  })
  t.after(() => gateway.close())
  await assert.rejects(
    verifyGatewayModelForBenchmark({ gatewayUrl: gateway.baseUrl, model: 'ollama:m', mode: 'chat' }),
    /Gateway returned HTTP 500/,
  )
  assert.equal(await waitUntil(() => gatewayClosed >= 1), true, 'benchmark verification error body should be cancelled')
})

test('Cancelling an unread direct response destroys the connection promptly', async (t) => {
  let closed = 0
  const server = await startMockServer((_req, res) => {
    res.on('close', () => {
      closed += 1
    })
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.write('held open body')
  })
  t.after(() => server.close())
  const response = await directFetch(`${server.baseUrl}/api/chat`, { method: 'POST', body: 'fixture' })
  await response.body?.cancel()
  assert.equal(await waitUntil(() => closed >= 1), true, 'cancelled direct response should close connection')
})

test('Synchronous and asynchronous Node HTTP request/response errors are caught and sanitized', async () => {
  const nodeProcess = process as unknown as {
    getBuiltinModule?: (id: string) => unknown
  }
  const original = nodeProcess.getBuiltinModule
  const marker = 'SECRET_CREDENTIAL_PROMPT_MARKER_R3C'
  const setHttpStub = (httpStub: unknown): void => {
    nodeProcess.getBuiltinModule = (id: string) =>
      id === 'node:http' ? httpStub : original?.call(process, id)
  }
  try {
 // Synchronous throw from http.request.
    setHttpStub({
      request() {
        throw new Error(`boom http://user:pass@127.0.0.1:1234?prompt=${marker}`)
      },
    })
    await assert.rejects(
      directFetch('http://127.0.0.1:9/api/chat', { method: 'POST', body: marker }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal(error.message, 'Direct local transport request failed.')
        assert.equal(error.message.includes(marker), false)
        assert.equal(error.message.includes('user:pass'), false)
        return true
      },
    )

 // Synchronous throw from request.write; request is destroyed and error sanitized.
    let destroyedOnWrite = 0
    setHttpStub({
      request() {
        return {
          on() {},
          write() {
            throw new Error(`write failed ${marker}`)
          },
          end() {},
          destroy() {
            destroyedOnWrite += 1
          },
        }
      },
    })
    await assert.rejects(
      directFetch('http://127.0.0.1:9/api/chat', { method: 'POST', body: 'fixture' }),
      (error: unknown) =>
        error instanceof Error &&
        error.message === 'Direct local transport request failed.' &&
        !error.message.includes(marker),
    )
    assert.ok(destroyedOnWrite >= 1)

 // Asynchronous request error event with sensitive text.
    let errorListener: ((error: unknown) => void) | null = null
    setHttpStub({
      request() {
        return {
          on(event: string, listener: (...args: unknown[]) => void) {
            if (event === 'error') errorListener = listener
          },
          write() {},
          end() {},
          destroy() {},
        }
      },
    })
    const asyncPending = directFetch('http://127.0.0.1:9/api/chat')
    assert.ok(errorListener)
    ;(errorListener as (error: unknown) => void)(new Error(`async fail ${marker}`))
    await assert.rejects(asyncPending, (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal(error.message, 'Direct local transport request failed.')
      assert.equal(error.message.includes(marker), false)
      return true
    })

 // Asynchronous malformed response: invalid status 600 is rejected, incoming destroyed.
    let destroyedIncoming = 0
    let responseListener: ((incoming: unknown) => void) | null = null
    setHttpStub({
      request() {
        return {
          on(event: string, listener: (...args: unknown[]) => void) {
            if (event === 'response') responseListener = listener
          },
          write() {},
          end() {},
          destroy() {},
        }
      },
    })
    const statusPending = directFetch('http://127.0.0.1:9/api/chat')
    assert.ok(responseListener)
    ;(responseListener as (incoming: unknown) => void)({
      statusCode: 600,
      statusMessage: 'OutOfRange',
      headers: {},
      on() {},
      pause() {},
      resume() {},
      destroy() {
        destroyedIncoming += 1
      },
    })
    await assert.rejects(statusPending, /Malformed HTTP response from direct local transport\./)
    assert.ok(destroyedIncoming >= 1)

 // A throwing response property is caught inside the asynchronous callback (no uncaught throw).
    let headerResponseListener: ((incoming: unknown) => void) | null = null
    setHttpStub({
      request() {
        return {
          on(event: string, listener: (...args: unknown[]) => void) {
            if (event === 'response') headerResponseListener = listener
          },
          write() {},
          end() {},
          destroy() {},
        }
      },
    })
    const headerPending = directFetch('http://127.0.0.1:9/api/chat')
    assert.ok(headerResponseListener)
    ;(headerResponseListener as (incoming: unknown) => void)({
      statusCode: 200,
      statusMessage: 'OK',
      get headers(): Record<string, string> {
        throw new Error(`header boom ${marker}`)
      },
      on() {},
      pause() {},
      resume() {},
      destroy() {},
    })
    await assert.rejects(
      headerPending,
      (error: unknown) =>
        error instanceof Error &&
        error.message === 'Malformed HTTP response from direct local transport.' &&
        !error.message.includes(marker),
    )
  } finally {
    if (original === undefined) delete nodeProcess.getBuiltinModule
    else nodeProcess.getBuiltinModule = original
  }
})

test('Direct transport preserves abort and timeout rejection semantics and closes connections', async (t) => {
  let timeoutClosed = 0
  const timeoutServer = await startMockServer((_req, res) => {
    res.on('close', () => {
      timeoutClosed += 1
    })
 // Never respond: directFetch waits for headers until the timeout fires.
  })
  t.after(() => timeoutServer.close())
  await assert.rejects(
    directFetch(`${timeoutServer.baseUrl}/api/chat`, { signal: AbortSignal.timeout(80) }),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal(error.name, 'TimeoutError')
      return true
    },
  )
  assert.equal(await waitUntil(() => timeoutClosed >= 1), true, 'timed-out connection should close')

  let abortClosed = 0
  let abortServerRequested = false
  const abortServer = await startMockServer((_req, res) => {
    abortServerRequested = true
    res.on('close', () => {
      abortClosed += 1
    })
  })
  t.after(() => abortServer.close())
  const controller = new AbortController()
  const pending = directFetch(`${abortServer.baseUrl}/api/chat`, { signal: controller.signal })
  assert.equal(await waitUntil(() => abortServerRequested), true, 'server should receive the pending request')
  controller.abort()
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.equal(error.name, 'AbortError')
    return true
  })
  assert.equal(await waitUntil(() => abortClosed >= 1), true, 'aborted connection should close')
})

test('Preflight cancels held-open non-OK responses and exits with a controlled failure', async (t) => {
  const preflightPath = fileURLToPath(new URL('../scripts/preflight.ts', import.meta.url))
  let closed = 0
  const server = await startMockServer((_req, res) => {
    res.on('close', () => {
      closed += 1
    })
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.write('{"error":"held open"}')
  })
  t.after(() => server.close())
  let code = 0
  try {
    await execFileAsync(
      process.execPath,
      [preflightPath, '--gateway', server.baseUrl, '--require-gateway', '--min-free-ram-mb', '0'],
      { cwd: process.cwd(), encoding: 'utf8', timeout: 20000 },
    )
  } catch (error) {
    code = typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1
  }
  assert.equal(code, 1)
  assert.equal(await waitUntil(() => closed >= 1), true, 'preflight non-OK response body should be cancelled')
})

for (const mode of ['205', '204', '304', 'held-error', 'done', 'error', 'echo-http', 'echo-sse'] as const) {
  test(`Astra transport: ${mode} settles without EOF, reflection or an abandoned socket`, async (t) => {
    const marker = 'PRIVATE_ECHO_874'
    let closed = false
    const server = await startMockServer((req, res) => {
      req.socket.once('close', () => { closed = true })
      const error = JSON.stringify({ error: { code: marker, message: marker, retryable: true } })
      if (mode === '205' || mode === '204' || mode === '304') {
        res.writeHead(Number(mode), { Connection: 'keep-alive' })
        res.flushHeaders()
      } else if (mode === 'held-error' || mode === 'echo-http') {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.write(error)
        if (mode === 'echo-http') res.end()
      } else {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(mode === 'done'
          ? 'event: done\ndata: {"finishReason":"stop"}\n\nevent: delta\ndata: {"text":"late"}\n\n'
          : `event: error\ndata: ${error}\n\n`)
        if (mode === 'echo-sse') res.end()
      }
    })
    t.after(() => server.close())
    const errors: InferenceErrorInfo[] = []
    const deltas: string[] = []
    const deadline = AbortSignal.timeout(2000)
    const result = await streamInferenceRun(`${server.baseUrl}/api/chat`, {}, {
      onError: error => errors.push(error), onDelta: text => deltas.push(text),
    }, deadline)
    assert.equal(result, mode === 'done' ? 'completed' : 'failed')
    assert.equal(await waitUntil(() => closed, 800), true)
    assert.equal(deadline.aborted, false)
    assert.deepEqual(deltas, [])
    assert.equal(JSON.stringify(errors).includes(marker), false)
  })
}
