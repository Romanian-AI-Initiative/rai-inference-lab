import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TOOL_GUARD_ROUTES } from '../src/lib/toolGuard.ts'
import { makeConfig, startGateway, startMockServer, startOllamaMock, type TestServer } from './helpers.ts'

const HTTP_STATUS = {
  ok: 200,
  badRequest: 400,
  serviceUnavailable: 503,
} as const

const TEST_MODEL = 'mock-chat:latest'
const TEST_MODEL_REF = `ollama:${TEST_MODEL}`

const TEST_POLICY = {
  get_weather: {
    required: ['city'],
    properties: {
      city: { type: 'string', min_length: 1, max_length: 80 },
      units: { type: 'string', enum: ['celsius', 'fahrenheit'] },
    },
  },
} as const

interface MockPdp {
  server: TestServer
  requests: Array<{ method: string; path: string; body: unknown }>
}

async function startPdpMock(): Promise<MockPdp> {
  const requests: MockPdp['requests'] = []
  const server = await startMockServer((req, res, body) => {
    const path = (req.url ?? '').split('?')[0]
    const parsedBody = body === '' ? null : (JSON.parse(body) as unknown)
    requests.push({ method: req.method ?? '?', path, body: parsedBody })

    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(payload))
    }

    if (req.method === 'GET' && path === '/health') {
      send(HTTP_STATUS.ok, { status: 'ok', service: 'test-pdp' })
      return
    }
    if (req.method === 'GET' && path === '/policy') {
      send(HTTP_STATUS.ok, { policy: TEST_POLICY, limits: { max_depth: 8 } })
      return
    }
    if (req.method === 'POST' && path === '/validate') {
      const requestBody = parsedBody as { tool?: string; arguments?: unknown }
      send(HTTP_STATUS.ok, {
        result: {
          decision: 'ALLOW',
          tool: requestBody.tool ?? null,
          code: 'allowed',
          reason: 'mock allow',
          field: null,
        },
      })
      return
    }
    if (req.method === 'POST' && path === '/validate_tool_calls') {
      const requestBody = parsedBody as {
        tool_calls?: Array<{ id?: string; function?: { name?: string } }>
      }
      const calls = requestBody.tool_calls ?? []
      send(HTTP_STATUS.ok, {
        decision: 'ALLOW',
        results: calls.map((call, index) => ({
          decision: 'ALLOW',
          tool: call.function?.name ?? null,
          code: 'allowed',
          reason: 'mock allow',
          field: null,
          call_id: call.id ?? `call_${index}`,
        })),
      })
      return
    }
    send(404, { error: 'not_found' })
  })
  return { server, requests }
}

async function postJson(baseUrl: string, path: string, body: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, json: text === '' ? null : JSON.parse(text) as any }
}

async function postRaw(baseUrl: string, path: string, raw: string) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: raw,
  })
  const text = await response.text()
  return { status: response.status, json: text === '' ? null : JSON.parse(text) as any }
}

test('Tool Guard validate forwards object calls and returns the PDP result', async () => {
  const pdp = await startPdpMock()
  const gateway = await startGateway(makeConfig([], { toolGuardPdpUrl: pdp.server.baseUrl }))
  try {
    const response = await postJson(gateway.baseUrl, TOOL_GUARD_ROUTES.validate, {
      tool: 'get_weather',
      arguments: { city: 'Bucharest' },
    })
    assert.equal(response.status, HTTP_STATUS.ok)
    assert.equal(response.json.result.decision, 'ALLOW')
    assert.equal(response.json.result.tool, 'get_weather')

    const validateRequest = pdp.requests.find((entry) => entry.path === '/validate')
    assert.ok(validateRequest)
    const validateBody = validateRequest.body as { tool: string; arguments: unknown }
    assert.equal(validateBody.tool, 'get_weather')
    assert.deepEqual(validateBody.arguments, { city: 'Bucharest' })
  } finally {
    await gateway.close()
    await pdp.server.close()
  }
})

test('Tool Guard validate rounds oversized integer literals to doubles at the gateway', async () => {
  const pdp = await startPdpMock()
  const gateway = await startGateway(makeConfig([], { toolGuardPdpUrl: pdp.server.baseUrl }))
  try {
    // The gateway's strict parser converts integer literals above 2^53 - 1 to
    // IEEE-754 doubles before the validator sees them. This locks the forwarded
    // value is the rounded one (the validator still denies it).
    const response = await postRaw(
      gateway.baseUrl,
      TOOL_GUARD_ROUTES.validate,
      '{"tool":"search_docs","arguments":{"limit":9007199254740993}}',
    )
    assert.equal(response.status, HTTP_STATUS.ok)
    const validateRequest = pdp.requests.find((entry) => entry.path === '/validate')
    assert.ok(validateRequest)
    const forwarded = validateRequest.body as { arguments: { limit: number } }
    assert.equal(forwarded.arguments.limit, 9007199254740992)
  } finally {
    await gateway.close()
    await pdp.server.close()
  }
})

test('Tool Guard validate rejects unknown fields before contacting the PDP', async () => {
  const pdp = await startPdpMock()
  const gateway = await startGateway(makeConfig([], { toolGuardPdpUrl: pdp.server.baseUrl }))
  try {
    const response = await postJson(gateway.baseUrl, TOOL_GUARD_ROUTES.validate, {
      tool: 'get_weather',
      arguments: {},
      unexpected: true,
    })
    assert.equal(response.status, HTTP_STATUS.badRequest)
    assert.equal(response.json.error.code, 'invalid_request')
    assert.equal(pdp.requests.some((entry) => entry.path === '/validate'), false)
  } finally {
    await gateway.close()
    await pdp.server.close()
  }
})

test('Tool Guard validate returns 503 when the PDP is unreachable', async () => {
  const pdp = await startPdpMock()
  const unreachableUrl = pdp.server.baseUrl
  await pdp.server.close()
  const gateway = await startGateway(makeConfig([], { toolGuardPdpUrl: unreachableUrl }))
  try {
    const response = await postJson(gateway.baseUrl, TOOL_GUARD_ROUTES.validate, {
      tool: 'get_weather',
      arguments: {},
    })
    assert.equal(response.status, HTTP_STATUS.serviceUnavailable)
    assert.equal(response.json.error.code, 'backend_unreachable')
  } finally {
    await gateway.close()
  }
})

test('Tool Guard probe asks Ollama for tools and validates returned calls', async () => {
  const pdp = await startPdpMock()
  const ollama = await startOllamaMock({
    chat: (_req, res) => {
      res.writeHead(HTTP_STATUS.ok, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{
            id: 'call_weather',
            function: {
              name: 'get_weather',
              arguments: { city: 'Bucharest', units: 'celsius' },
            },
          }],
        },
        done: true,
      }))
    },
  })
  const gateway = await startGateway(
    makeConfig([ollama.config], { toolGuardPdpUrl: pdp.server.baseUrl }),
  )
  try {
    const response = await postJson(gateway.baseUrl, TOOL_GUARD_ROUTES.probe, {
      model: TEST_MODEL_REF,
      prompt: 'What is the weather in Bucharest?',
    })
    assert.equal(response.status, HTTP_STATUS.ok)
    assert.equal(response.json.decision, 'ALLOW')
    assert.equal(response.json.toolCalls.length, 1)
    assert.equal(response.json.toolCalls[0].name, 'get_weather')
    assert.deepEqual(response.json.toolCalls[0].arguments, {
      city: 'Bucharest',
      units: 'celsius',
    })
    assert.equal(response.json.results[0].call_id, 'call_weather')

    const ollamaChat = ollama.state.chatRequests[0]
    assert.ok(ollamaChat)
    assert.equal(ollamaChat.model, TEST_MODEL)
    assert.equal(ollamaChat.stream, false)
    assert.ok(Array.isArray(ollamaChat.tools))
    assert.equal(ollamaChat.tools[0].function.name, 'get_weather')

    const batchRequest = pdp.requests.find((entry) => entry.path === '/validate_tool_calls')
    assert.ok(batchRequest)
    const batchBody = batchRequest.body as {
      tool_calls: Array<{ function: { name: string } }>
    }
    assert.equal(batchBody.tool_calls[0].function.name, 'get_weather')
  } finally {
    await gateway.close()
    await ollama.close()
    await pdp.server.close()
  }
})

test('Tool Guard probe reports no tool calls when Ollama returns content only', async () => {
  const pdp = await startPdpMock()
  const ollama = await startOllamaMock({
    chat: (_req, res) => {
      res.writeHead(HTTP_STATUS.ok, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ message: { role: 'assistant', content: 'No tool needed.' }, done: true }))
    },
  })
  const gateway = await startGateway(
    makeConfig([ollama.config], { toolGuardPdpUrl: pdp.server.baseUrl }),
  )
  try {
    const response = await postJson(gateway.baseUrl, TOOL_GUARD_ROUTES.probe, {
      model: TEST_MODEL_REF,
      prompt: 'Say hello.',
    })
    assert.equal(response.status, HTTP_STATUS.ok)
    assert.equal(response.json.decision, null)
    assert.deepEqual(response.json.toolCalls, [])
    assert.equal(response.json.content, 'No tool needed.')
  } finally {
    await gateway.close()
    await ollama.close()
    await pdp.server.close()
  }
})

test('Tool Guard probe requires inference and an Ollama model ref', async () => {
  const pdp = await startPdpMock()
  const ollama = await startOllamaMock()
  try {
    const disabledGateway = await startGateway(
      makeConfig([ollama.config], {
        inferenceEnabled: false,
        toolGuardPdpUrl: pdp.server.baseUrl,
      }),
    )
    const disabledResponse = await postJson(disabledGateway.baseUrl, TOOL_GUARD_ROUTES.probe, {
      model: TEST_MODEL_REF,
      prompt: 'Weather?',
    })
    assert.equal(disabledResponse.status, HTTP_STATUS.serviceUnavailable)
    assert.equal(disabledResponse.json.error.code, 'inference_disabled')
    await disabledGateway.close()

    const gateway = await startGateway(
      makeConfig([ollama.config], { toolGuardPdpUrl: pdp.server.baseUrl }),
    )
    const wrongProvider = await postJson(gateway.baseUrl, TOOL_GUARD_ROUTES.probe, {
      model: 'lmstudio:model',
      prompt: 'Weather?',
    })
    assert.equal(wrongProvider.status, HTTP_STATUS.badRequest)
    assert.equal(wrongProvider.json.error.code, 'invalid_request')
    await gateway.close()
  } finally {
    await ollama.close()
    await pdp.server.close()
  }
})
