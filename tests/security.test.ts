import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { loadConfigFromEnv } from '../server/config.ts'
import { createGateway } from '../server/gateway.ts'
import {
  basicChatBody,
  makeConfig,
  postChat,
  rawRequest,
  readSse,
  startGateway,
  startOllamaMock,
  startOpenAiMock,
} from './helpers.ts'

interface ErrorBody {
  error: { code: string; message: string; retryable: boolean }
}

function parse<T>(raw: string): T {
  return JSON.parse(raw) as T
}

test('gateway binds strictly to the 127.0.0.1 loopback interface', async (t) => {
  const gateway = await startGateway(makeConfig([]))
  t.after(() => gateway.close())
  const address = gateway.server.address() as AddressInfo
  assert.equal(address.address, '127.0.0.1')
  assert.ok(gateway.baseUrl.startsWith('http://127.0.0.1:'))
})

test('Host header: external and rebinding-style hosts are rejected with 403', async (t) => {
  const gateway = await startGateway(makeConfig([]))
  t.after(() => gateway.close())

  const rejectedHosts = [
    'evil.example',
    'evil.example:8787',
    '127.0.0.1.evil.example',
    'localhost.evil.example:5173',
    '192.168.1.5:8787',
    '127.0.0.1:8787@evil.example',
    '0.0.0.0:8787',
  ]
  for (const host of rejectedHosts) {
    const response = await rawRequest(gateway.baseUrl, { path: '/api/health', headers: { Host: host } })
    assert.equal(response.status, 403, host)
    assert.equal(parse<ErrorBody>(response.body).error.code, 'forbidden_host', host)
    assert.equal(response.headers['access-control-allow-origin'], undefined, host)
  }

  for (const host of ['127.0.0.1:8787', 'localhost:5173', '[::1]:5173']) {
    const response = await rawRequest(gateway.baseUrl, { path: '/api/models', headers: { Host: host } })
    assert.equal(response.status, 200, host)
  }
})

test('Host header: loopback hosts on non-allowed ports or without a port are rejected', async (t) => {
  const gateway = await startGateway(makeConfig([]))
  t.after(() => gateway.close())
  for (const host of [
    '127.0.0.1:9999',
    'localhost:1234',
    '127.0.0.1:11434',
    '[::1]:11434',
    '127.0.0.1',
    'localhost',
    '127.0.0.1:0',
    '127.0.0.1:99999',
  ]) {
    const response = await rawRequest(gateway.baseUrl, { path: '/api/health', headers: { Host: host } })
    assert.equal(response.status, 403, host)
    assert.equal(parse<ErrorBody>(response.body).error.code, 'forbidden_host', host)
  }
 // The actual bound socket port is always accepted (random test port).
  const bound = await rawRequest(gateway.baseUrl, {
    path: '/api/health',
    headers: { Host: `127.0.0.1:${gateway.port}` },
  })
  assert.equal(bound.status, 200)
  const sse = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(sse.headers.get('x-frame-options'), 'DENY')
})

test('Origin header: disallowed origins are rejected and allowed origins are echoed, never wildcarded', async (t) => {
  const ollama = await startOllamaMock()
  t.after(() => ollama.close())
  const gateway = await startGateway(
    makeConfig([ollama.config], {
      allowedOrigins: ['http://localhost:5173', 'http://127.0.0.1:4173'],
    }),
  )
  t.after(() => gateway.close())

  for (const origin of ['http://evil.example', 'null', 'http://localhost:5174', 'http://localhost:5173.evil.example']) {
    const response = await rawRequest(gateway.baseUrl, {
      path: '/api/health',
      headers: { Origin: origin },
    })
    assert.equal(response.status, 403, origin)
    assert.equal(parse<ErrorBody>(response.body).error.code, 'forbidden_origin', origin)
    assert.equal(response.headers['access-control-allow-origin'], undefined, origin)
  }

  const allowed = await rawRequest(gateway.baseUrl, {
    path: '/api/health',
    headers: { Origin: 'http://localhost:5173' },
  })
  assert.equal(allowed.status, 200)
  assert.equal(allowed.headers['access-control-allow-origin'], 'http://localhost:5173')
  assert.notEqual(allowed.headers['access-control-allow-origin'], '*')
  assert.match(String(allowed.headers.vary ?? ''), /Origin/)

  const second = await rawRequest(gateway.baseUrl, {
    path: '/api/models',
    headers: { Origin: 'http://127.0.0.1:4173' },
  })
  assert.equal(second.status, 200)
  assert.equal(second.headers['access-control-allow-origin'], 'http://127.0.0.1:4173')
})

test('cross-origin POST /api/chat is blocked before inference; allowed origin is accepted', async (t) => {
  const ollama = await startOllamaMock()
  t.after(() => ollama.close())
  const gateway = await startGateway(makeConfig([ollama.config]))
  t.after(() => gateway.close())

  const blocked = await fetch(`${gateway.baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
    body: JSON.stringify(basicChatBody()),
  })
  assert.equal(blocked.status, 403)
  assert.equal(((await blocked.json()) as ErrorBody).error.code, 'forbidden_origin')
  assert.equal(ollama.state.chatRequests.length, 0)

  const allowed = await fetch(`${gateway.baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: JSON.stringify(basicChatBody()),
  })
  assert.equal(allowed.status, 200)
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:5173')
  const events = await readSse(allowed)
  assert.equal(events[events.length - 1].event, 'done')
})

test('CSRF guard: non-JSON content types are rejected on state-changing endpoints', async (t) => {
  const gateway = await startGateway(makeConfig([]))
  t.after(() => gateway.close())

  for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
    const response = await rawRequest(gateway.baseUrl, {
      method: 'POST',
      path: '/api/chat',
      headers: {
        Host: 'localhost:5173',
        Origin: 'http://localhost:5173',
        'Content-Type': contentType,
      },
      body: JSON.stringify(basicChatBody()),
    })
    assert.equal(response.status, 415, contentType)
    assert.equal(parse<ErrorBody>(response.body).error.code, 'unsupported_media_type', contentType)
  }
})

test('CORS preflight: allowed origin receives scoped headers; disallowed origin is rejected', async (t) => {
  const gateway = await startGateway(makeConfig([]))
  t.after(() => gateway.close())

  const allowed = await rawRequest(gateway.baseUrl, {
    method: 'OPTIONS',
    path: '/api/chat',
    headers: {
      Host: 'localhost:5173',
      Origin: 'http://localhost:5173',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    },
  })
  assert.equal(allowed.status, 204)
  assert.equal(allowed.headers['access-control-allow-origin'], 'http://localhost:5173')
  assert.match(String(allowed.headers['access-control-allow-methods'] ?? ''), /POST/)
  assert.match(String(allowed.headers['access-control-allow-headers'] ?? ''), /Content-Type/i)

  const denied = await rawRequest(gateway.baseUrl, {
    method: 'OPTIONS',
    path: '/api/chat',
    headers: {
      Host: 'localhost:5173',
      Origin: 'http://evil.example',
      'Access-Control-Request-Method': 'POST',
    },
  })
  assert.equal(denied.status, 403)
  assert.equal(denied.headers['access-control-allow-origin'], undefined)
})

test('default environment configuration keeps inference disabled and rejects chat with 503', async (t) => {
  const config = loadConfigFromEnv({})
  assert.equal(config.inferenceEnabled, false)
  const gateway = await startGateway(config, { adapters: [] })
  t.after(() => gateway.close())

  const response = await rawRequest(gateway.baseUrl, {
    method: 'POST',
    path: '/api/chat',
    headers: {
      Host: '127.0.0.1:8787',
      Origin: 'http://localhost:5173',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(basicChatBody()),
  })
  assert.equal(response.status, 503)
  assert.equal(parse<ErrorBody>(response.body).error.code, 'inference_disabled')
})

test('provider allowlist is enforced at gateway construction time', () => {
  const unsafe = [
    { id: 'ollama' as const, baseUrl: 'http://192.168.1.50:11434' },
    { id: 'ollama' as const, baseUrl: 'http://example.com:11434' },
    { id: 'ollama' as const, baseUrl: 'https://127.0.0.1:11434' },
    { id: 'ollama' as const, baseUrl: 'http://127.0.0.1.evil.example:11434' },
    { id: 'ollama' as const, baseUrl: 'http://localhost:11434' },
    { id: 'lmstudio' as const, baseUrl: 'http://127.0.0.1:1234/v2' },
    { id: 'lmstudio' as const, baseUrl: 'http://127.0.0.1:1234/v1?redirect=http://evil.example' },
  ]
  for (const provider of unsafe) {
    assert.throws(() => createGateway(makeConfig([provider])), `${provider.id} ${provider.baseUrl}`)
  }
  assert.throws(
    () =>
      createGateway(
        makeConfig([
          { id: 'ollama', baseUrl: 'http://127.0.0.1:11434' },
          { id: 'ollama', baseUrl: 'http://127.0.0.1:11435' },
        ]),
      ),
    /Duplicate provider id/,
  )
})

test('request input cannot introduce upstream URLs or trigger requests to them', async (t) => {
  const ollama = await startOllamaMock()
  t.after(() => ollama.close())
  const openai = await startOpenAiMock()
  t.after(() => openai.close())
  const gateway = await startGateway(makeConfig([ollama.config, openai.config]))
  t.after(() => gateway.close())

  const withUrl = await postChat(gateway.baseUrl, {
    ...basicChatBody(),
    url: 'http://example.com:11434/api/chat',
    baseUrl: 'http://192.168.1.50:8000/v1',
  })
  assert.equal(withUrl.status, 400)
  assert.equal(((await withUrl.json()) as ErrorBody).error.code, 'invalid_request')

  const urlAsModel = await postChat(gateway.baseUrl, basicChatBody('http://example.com/model'))
  assert.equal(urlAsModel.status, 404)
  assert.equal(((await urlAsModel.json()) as ErrorBody).error.code, 'model_not_found')

  const absoluteForm = await rawRequest(gateway.baseUrl, {
    method: 'GET',
    path: 'http://example.com/api/health',
  })
  assert.ok([403, 404].includes(absoluteForm.status))

  assert.deepEqual(ollama.state.requests, [])
  assert.deepEqual(openai.state.requests, [])
  assert.equal(ollama.state.chatRequests.length, 0)
  assert.equal(openai.state.chatRequests.length, 0)
})

test('unknown routes never proxy and responses carry baseline security headers', async (t) => {
  const gateway = await startGateway(makeConfig([]))
  t.after(() => gateway.close())

  const unknown = await rawRequest(gateway.baseUrl, { path: '/api/proxy?target=http://example.com' })
  assert.equal(unknown.status, 404)
  assert.equal(parse<ErrorBody>(unknown.body).error.code, 'not_found')
  assert.equal(unknown.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(unknown.headers['x-content-type-options'], 'nosniff')
  assert.equal(unknown.headers['cache-control'], 'no-store')
  assert.equal(unknown.headers['x-frame-options'], 'DENY')
  assert.equal(unknown.headers['referrer-policy'], 'no-referrer')
})
