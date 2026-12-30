/** Host only. Socket activation, one bounded JSON line per connection. No TCP listener. */
import { createServer, type Socket } from 'node:net'
import { get, type IncomingMessage, request } from 'node:http'
import { parseStrictProviderJson } from '../server/adapters/strictJson.ts'
import { CONTEXT, MAX_OUTPUT, MODEL, validDigest, validPrefix } from '../server/privateOllamaPolicy.ts'

type ObjectData = Record<string, unknown>
function object(value: unknown): value is ObjectData {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function parse(text: string): ObjectData {
  const result = parseStrictProviderJson(text)
  if (!result.ok || !object(result.value)) throw new Error('Invalid frame')
  return result.value
}
function bounded(v: unknown, max: number): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max
}
function generation(data: ObjectData) {
  const p = data.params
  if (Object.keys(data).length !== 3 || data.model !== MODEL || !validPrefix(data.prompt) || !object(p) ||
      Object.keys(p).some(k => !['temperature', 'topP', 'maxTokens', 'seed'].includes(k)) ||
      !bounded(p.temperature, 2) || !bounded(p.topP, 1) || !bounded(p.maxTokens, MAX_OUTPUT) ||
      !Number.isInteger(p.maxTokens) || p.maxTokens < 1 ||
      (p.seed !== undefined && (!bounded(p.seed, 2147483647) || !Number.isInteger(p.seed)))) return null
  return { model: MODEL, prompt: data.prompt, raw: true, stream: true,
    options: { num_ctx: CONTEXT, num_predict: p.maxTokens, temperature: p.temperature, top_p: p.topP, seed: p.seed } }
}

// No redirect handling, proxy agent, cookies, credentials, client headers or arbitrary HTTP forwarding.
function upstream(port: number, signal: AbortSignal, body?: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port, signal, agent: false as const }
    const req = body === undefined
      ? get({ ...options, path: '/api/tags' }, resolve)
      : request({ ...options, method: 'POST', path: '/api/generate',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, resolve)
    req.on('error', reject)
    if (body !== undefined) req.end(body)
  })
}

async function* lines(res: IncomingMessage, limit: number) {
  if (res.statusCode !== 200) {
    res.destroy()
    throw new Error('Upstream unavailable')
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  for await (const chunk of res) {
    limit -= chunk.length
    if (limit < 0) throw new Error('Oversize response')
    pending += decoder.decode(chunk, { stream: true })
    const frames = pending.split('\n')
    pending = frames.pop() ?? ''
    for (const frame of frames) if (frame.trim()) yield frame
  }
  pending += decoder.decode()
  if (pending.trim()) yield pending
}

async function installed(port: number, signal: AbortSignal, digest: string) {
  const res = await upstream(port, signal)
  let text = ''
  for await (const line of lines(res, 1024 * 1024)) text += line + '\n'
  const payload = parse(text)
  if (!Array.isArray(payload.models)) throw new Error('Invalid tags')
  const matches = payload.models.filter(row => object(row) && (row.name === MODEL || row.model === MODEL))
  const row = matches[0]
  if (matches.length !== 1 || row.name !== MODEL || (row.model !== undefined && row.model !== MODEL) ||
      row.digest !== digest || !object(row.details) || row.details.family !== 'llama' ||
      row.details.quantization_level !== 'Q5_K_M') return null
  return { model: MODEL, digest, family: row.details.family, quantisation: row.details.quantization_level }
}

// Port injection is only for isolated tests. The systemd entrypoint always uses 11434.
export function createRelay(digest: string, enabled: boolean, port = 11434) {
  if (!validDigest(digest)) throw new Error('A verified model digest is required')
  let busy = false
  const server = createServer(socket => {
    const controller = new AbortController()
    const timer = setTimeout(() => socket.destroy(), 125_000)
    socket.setTimeout(3000, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.once('close', () => { clearTimeout(timer); controller.abort() })
    let buffer = Buffer.alloc(0)
    const receive = (chunk: Buffer) => {
      if (chunk.length + buffer.length > 8192) return socket.destroy()
      buffer = Buffer.concat([buffer, chunk])
      const end = buffer.indexOf(10)
      if (end < 0) return
      socket.off('data', receive)
      socket.on('data', () => socket.destroy())
      if (end !== buffer.length - 1) return socket.destroy()
      socket.setTimeout(0)
      void handle(socket, controller.signal, buffer).catch(() => {
        if (!socket.destroyed && !socket.writableEnded) socket.end('{"error":"unavailable"}\n')
      })
    }
    socket.on('data', receive)
  })
  server.maxConnections = 8

  async function handle(socket: Socket, signal: AbortSignal, bytes: Buffer) {
    const data = parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    const finish = (value: object) => socket.end(JSON.stringify(value) + '\n')
    if (data.discover === true && Object.keys(data).length === 1) {
      return finish({ installed: await installed(port, signal, digest), enabled })
    }
    const body = generation(data)
    if (!enabled || !body) return finish({ error: 'denied' })
    if (busy) return finish({ error: 'busy' })
    busy = true
    try {
      if (!(await installed(port, signal, digest))) return finish({ error: 'missing' })
      signal.throwIfAborted()
      const response = await upstream(port, signal, JSON.stringify(body))
      if (!response.headers['content-type']?.startsWith('application/x-ndjson')) {
        response.destroy()
        throw new Error('Unexpected stream')
      }
      for await (const line of lines(response, 65536)) {
        const f = parse(line)
        if ('error' in f || f.model !== MODEL || typeof f.done !== 'boolean' || typeof f.response !== 'string') {
          throw new Error('Invalid generation')
        }
        if (f.done) {
          if (!bounded(f.eval_count, body.options.num_predict) || !Number.isInteger(f.eval_count) ||
              !['length', 'stop'].includes(String(f.done_reason)) || typeof f.done_reason !== 'string' ||
              (f.prompt_eval_count !== undefined && !bounded(f.prompt_eval_count, CONTEXT - MAX_OUTPUT))) {
            throw new Error('Invalid usage')
          }
          return finish({ response: f.response, done: true, done_reason: f.done_reason, eval_count: f.eval_count,
            eval_duration: bounded(f.eval_duration, Number.MAX_SAFE_INTEGER) ? f.eval_duration : undefined })
        }
        if (f.response) socket.write(JSON.stringify({ response: f.response, done: false }) + '\n')
      }
      throw new Error('Truncated stream')
    } finally {
      busy = false
    }
  }
  return server
}

if (import.meta.main) {
  if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== '1') {
    throw new Error('Requires systemd socket activation')
  }
  createRelay(process.env.RAI_OLLAMA_DIGEST ?? '', process.env.RAI_RELAY_ALLOW_GENERATION === 'true').listen({ fd: 3 })
}
