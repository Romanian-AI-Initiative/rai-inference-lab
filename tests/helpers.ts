import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { DEFAULT_LIMITS, type GatewayConfig, type ProviderConfig } from '../server/config.ts'
import { createGateway, type GatewayDependencies } from '../server/gateway.ts'

export function mockOllamaDigest(name: string): string {
  return createHash('sha256').update(`mock-ollama-artifact:${name}`).digest('hex')
}

export interface TestServer {
  server: Server
  baseUrl: string
  port: number
  close: () => Promise<void>
}

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>

async function listen(server: Server): Promise<TestServer> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as AddressInfo
  return {
    server,
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

export async function startMockServer(handler: Handler): Promise<TestServer> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      Promise.resolve(handler(req, res, Buffer.concat(chunks).toString('utf8'))).catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end('{"error":"mock failure"}')
        } else {
          res.end()
        }
      })
    })
  })
  return listen(server)
}

export async function startGateway(
  config: GatewayConfig,
  deps: GatewayDependencies = {},
): Promise<TestServer> {
  const server = createGateway(config, { logger: () => {}, ...deps })
  return listen(server)
}

export function makeConfig(
  providers: ProviderConfig[],
  overrides: Partial<GatewayConfig> = {},
): GatewayConfig {
  return {
    port: 8787,
    inferenceEnabled: true,
    ...DEFAULT_LIMITS,
    allowedOrigins: ['http://localhost:5173'],
    providers,
    lmstudioReasoningOffModels: [],
    runDataDir: null,
    publicOrigin: null,
    authMode: 'basic',
    auth: null,
    ...overrides,
  }
}

export function sendJsonMock(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

export interface MockProviderState {
  requests: string[]
  chatRequests: Array<Record<string, unknown>>
  completionRequests: Array<Record<string, unknown>>
  abortedCount: number
}

export interface MockProvider {
  config: ProviderConfig
  server: TestServer
  state: MockProviderState
  close: () => Promise<void>
}

export type ChatOverride = (
  req: IncomingMessage,
  res: ServerResponse,
  body: string,
  state: MockProviderState,
) => void | Promise<void>

export interface MockOllamaOptions {
  models?: string[]
  chat?: ChatOverride
  completion?: ChatOverride
 /** Tag detail/capability fixtures keyed by model name (read-only metadata). */
  tags?: Record<string, { digest?: string | null; details?: Record<string, unknown>; capabilities?: string[] }>
 /** When set, GET /api/tags returns this raw JSON payload (malformed/duplicate tests). */
  tagsRaw?: unknown
 /** When set, GET /api/tags returns this exact JSON text (duplicate-key/precision tests). */
  tagsRawText?: string
 /** Models reported by GET /api/ps. Omit or leave empty to report none loaded. */
  psModels?: Array<{ name: string; context_length?: number; digest?: string | null }>
 /** When set, GET /api/ps returns this exact JSON text (duplicate-key/precision tests). */
  psRawText?: string
 /** When set, GET /api/ps responds with this HTTP status (simulates unavailable metadata). */
  psStatus?: number
 /** When set, GET /api/ps returns this raw JSON payload (for malformed metadata tests). */
  psRaw?: unknown
 /** Provider version reported by GET /api/version; null serves 404. */
  version?: string | null
}

export async function startOllamaMock(options: MockOllamaOptions = {}): Promise<MockProvider> {
  const state: MockProviderState = { requests: [], chatRequests: [], completionRequests: [], abortedCount: 0 }
  const models = options.models ?? ['mock-chat:latest', 'mock-small:1b']
  const server = await startMockServer((req, res, body) => {
    const path = (req.url ?? '').split('?')[0]
    state.requests.push(`${req.method ?? '-'} ${path}`)
    if (req.method === 'GET' && path === '/api/version') {
      if (options.version === null) {
        sendJsonMock(res, 404, { error: 'not found' })
        return
      }
      sendJsonMock(res, 200, { version: options.version ?? 'mock-ollama' })
      return
    }
    if (req.method === 'GET' && path === '/api/tags') {
      if (options.tagsRawText !== undefined) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(options.tagsRawText)
        return
      }
      if (options.tagsRaw !== undefined) {
        sendJsonMock(res, 200, options.tagsRaw)
        return
      }
      sendJsonMock(res, 200, {
        models: models.map((name) => {
          const fixture = options.tags?.[name]
          return fixture === undefined
            ? { name, digest: mockOllamaDigest(name) }
            : { name, digest: mockOllamaDigest(name), ...fixture }
        }),
      })
      return
    }
    if (req.method === 'GET' && path === '/api/ps') {
      if (options.psRawText !== undefined) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(options.psRawText)
        return
      }
      if (options.psRaw !== undefined) {
        sendJsonMock(res, 200, options.psRaw)
        return
      }
      if (options.psStatus !== undefined && options.psStatus !== 200) {
        sendJsonMock(res, options.psStatus, { error: 'unavailable' })
        return
      }
      sendJsonMock(res, 200, {
        models: (options.psModels ?? []).map((entry) => {
          const digest = entry.digest === undefined ? mockOllamaDigest(entry.name) : entry.digest
          return {
            name: entry.name,
            model: entry.name,
            ...(digest === null ? {} : { digest }),
            ...(entry.context_length !== undefined ? { context_length: entry.context_length } : {}),
          }
        }),
      })
      return
    }
    if (req.method === 'POST' && path === '/api/generate') {
      state.completionRequests.push(JSON.parse(body) as Record<string, unknown>)
      res.on('close', () => {
        if (!res.writableEnded) state.abortedCount += 1
      })
      if (options.completion !== undefined) {
        void options.completion(req, res, body, state)
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      res.write('{"response":" continue ","done":false}\n')
      res.write('{"response":"from mock","done":false}\n')
      res.end(
        `${JSON.stringify({
          response: '',
          done: true,
          done_reason: 'stop',
          eval_count: 9,
          eval_duration: 1_500_000_000,
        })}\n`,
      )
      return
    }
    if (req.method === 'POST' && path === '/api/chat') {
      state.chatRequests.push(JSON.parse(body) as Record<string, unknown>)
      res.on('close', () => {
        if (!res.writableEnded) state.abortedCount += 1
      })
      if (options.chat !== undefined) {
        void options.chat(req, res, body, state)
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      res.write('{"message":{"content":"Hello "},"done":false}\n')
      res.write('{"message":{"content":"from mock"},"done":false}\n')
      res.end(
        `${JSON.stringify({
          message: { content: '' },
          done: true,
          done_reason: 'stop',
          eval_count: 12,
          eval_duration: 2_000_000_000,
        })}\n`,
      )
      return
    }
    sendJsonMock(res, 404, { error: 'not found' })
  })
  return { config: { id: 'ollama', baseUrl: server.baseUrl }, server, state, close: server.close }
}

export interface MockOpenAiOptions {
  models?: string[]
 /** Raw 200 JSON text for GET /v1/models (duplicate-key/precision tests). */
  modelsRawText?: string | Buffer
  chat?: ChatOverride
  completion?: ChatOverride
 /** LM Studio REST v0 /api/v0/models data entries (omit to serve 404). */
  v0Models?: unknown[]
 /** Raw 200 JSON text for GET /api/v0/models (duplicate-key/precision tests). */
  v0RawText?: string
 /** Raw 200 JSON payload for GET /api/v0/models (bypasses { data: v0Models }). */
  v0Raw?: unknown
 /** LM Studio REST v1 /api/v1/models model entries (omit to serve 404). */
  v1Models?: unknown[]
 /** Raw 200 JSON text for GET /api/v1/models (duplicate-key/precision tests). */
  v1RawText?: string | Buffer
 /** Raw 200 JSON payload for GET /api/v1/models (bypasses { models: v1Models }). */
  v1Raw?: unknown
 /** Paths that return HTTP 200 with invalid JSON. */
  invalidJsonPaths?: string[]
}

export async function startOpenAiMock(options: MockOpenAiOptions = {}): Promise<MockProvider> {
  const state: MockProviderState = { requests: [], chatRequests: [], completionRequests: [], abortedCount: 0 }
  const models = options.models ?? ['mock-openai']
  const server = await startMockServer((req, res, body) => {
    const path = (req.url ?? '').split('?')[0]
    state.requests.push(`${req.method ?? '-'} ${path}`)
    if (req.method === 'GET' && path === '/v1/models') {
      if (options.modelsRawText !== undefined) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(options.modelsRawText)
        return
      }
      sendJsonMock(res, 200, { object: 'list', data: models.map((id) => ({ id, object: 'model' })) })
      return
    }
    if (req.method === 'GET' && path === '/api/v0/models') {
      if (options.invalidJsonPaths?.includes(path)) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{')
        return
      }
      if (options.v0RawText !== undefined) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(options.v0RawText)
        return
      }
      if (options.v0Raw !== undefined) {
        sendJsonMock(res, 200, options.v0Raw)
        return
      }
      if (options.v0Models === undefined) {
        sendJsonMock(res, 404, { error: 'not found' })
        return
      }
      sendJsonMock(res, 200, { data: options.v0Models, object: 'list' })
      return
    }
    if (req.method === 'GET' && path === '/api/v1/models') {
      if (options.invalidJsonPaths?.includes(path)) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{')
        return
      }
      if (options.v1RawText !== undefined) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(options.v1RawText)
        return
      }
      if (options.v1Raw !== undefined) {
        sendJsonMock(res, 200, options.v1Raw)
        return
      }
      if (options.v1Models === undefined) {
        sendJsonMock(res, 404, { error: 'not found' })
        return
      }
      sendJsonMock(res, 200, { models: options.v1Models })
      return
    }
    if (req.method === 'POST' && path === '/v1/completions') {
      state.completionRequests.push(JSON.parse(body) as Record<string, unknown>)
      res.on('close', () => {
        if (!res.writableEnded) state.abortedCount += 1
      })
      if (options.completion !== undefined) {
        void options.completion(req, res, body, state)
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"text":" continues ","finish_reason":null}]}\n\n')
      res.write('data: {"choices":[{"text":"from mock","finish_reason":"stop"}]}\n\n')
      res.write('data: {"choices":[],"usage":{"completion_tokens":5}}\n\n')
      res.end('data: [DONE]\n\n')
      return
    }
    if (req.method === 'POST' && path === '/v1/chat/completions') {
      state.chatRequests.push(JSON.parse(body) as Record<string, unknown>)
      res.on('close', () => {
        if (!res.writableEnded) state.abortedCount += 1
      })
      if (options.chat !== undefined) {
        void options.chat(req, res, body, state)
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"Hi "},"finish_reason":null}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"there"},"finish_reason":null}]}\n\n')
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
      res.write('data: {"choices":[],"usage":{"completion_tokens":7}}\n\n')
      res.end('data: [DONE]\n\n')
      return
    }
    sendJsonMock(res, 404, { error: 'not found' })
  })
  return { config: { id: 'lmstudio', baseUrl: `${server.baseUrl}/v1` }, server, state, close: server.close }
}

export interface SseEvent {
  event: string
  data: Record<string, unknown>
}

function parseSseBlock(block: string): SseEvent | null {
  let event = 'message'
  const dataLines: string[] = []
  for (const rawLine of block.split('\n')) {
    const line = rawLine.trimEnd()
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
  }
  if (dataLines.length === 0) return null
  return { event, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> }
}

export async function readSse(response: Response): Promise<SseEvent[]> {
  if (response.body === null) return []
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const events: SseEvent[] = []
  let buffer = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
    let separator = buffer.indexOf('\n\n')
    while (separator !== -1) {
      const parsed = parseSseBlock(buffer.slice(0, separator))
      if (parsed !== null) events.push(parsed)
      buffer = buffer.slice(separator + 2)
      separator = buffer.indexOf('\n\n')
    }
  }
  const tail = parseSseBlock(buffer)
  if (tail !== null) events.push(tail)
  return events
}

export function postChat(
  baseUrl: string,
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  })
}

export function postCompletion(
  baseUrl: string,
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${baseUrl}/api/completion`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  })
}

export function basicCompletionBody(
  model = 'ollama:mock-chat:latest',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    model,
    prompt: 'Inteligența artificială poate ajuta societatea prin ',
    parameters: { max_new_tokens: 16, temperature: 0.5, top_p: 0.8 },
    ...extra,
  }
}

export function basicChatBody(
  model = 'ollama:mock-chat:latest',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    model,
    messages: [{ role: 'user', content: 'Hello mock provider' }],
    ...extra,
  }
}

export interface RawResponse {
  status: number
  headers: IncomingHttpHeaders
  body: string
}

export function rawRequest(
  baseUrl: string,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
): Promise<RawResponse> {
  const url = new URL(baseUrl)
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        method: options.method ?? 'GET',
        path: options.path ?? '/',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
