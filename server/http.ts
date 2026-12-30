import type { IncomingMessage, ServerResponse } from 'node:http'
import { parseStrictProviderJson } from './adapters/strictJson.ts'
import { GatewayError } from './errors.ts'

export const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
} as const

export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-store, no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
} as const

export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent || res.destroyed) return
  res.writeHead(status, { ...JSON_HEADERS, ...extraHeaders })
  res.end(JSON.stringify(payload))
}

export function writeSse(res: ServerResponse, event: string, data: unknown): void {
  if (res.destroyed || res.writableEnded) return
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

export function readJsonBody(req: IncomingMessage, limitBytes: number, strict = false): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const declared = req.headers['content-length']
    const declaredLength = declared === undefined ? NaN : Number(declared)
    if (Number.isFinite(declaredLength) && declaredLength > limitBytes) {
      req.resume()
      reject(new GatewayError('payload_too_large', `Request body must not exceed ${limitBytes} bytes.`))
      return
    }

    const chunks: Buffer[] = []
    let size = 0
    let settled = false

    const cleanup = () => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
    }
    const fail = (error: GatewayError) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onData = (chunk: Buffer) => {
      size += chunk.length
      if (size > limitBytes) {
        req.resume()
        fail(new GatewayError('payload_too_large', `Request body must not exceed ${limitBytes} bytes.`))
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      if (settled) return
      settled = true
      cleanup()
      let raw: string
      try {
        raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
      } catch {
        reject(new GatewayError('invalid_request', 'Request must be UTF-8.'))
        return
      }
      if (raw.trim() === '') {
        reject(new GatewayError('invalid_request', 'Request body is empty.'))
        return
      }
      try {
        if (strict) {
          const parsed = parseStrictProviderJson(raw)
          if (!parsed.ok) throw new Error()
          resolve(parsed.value)
        } else resolve(JSON.parse(raw) as unknown)
      } catch {
        reject(new GatewayError('invalid_request', 'Request body must be valid JSON.'))
      }
    }
    const onError = () => fail(new GatewayError('invalid_request', 'Request body could not be read.'))
    const onAborted = () => fail(new GatewayError('cancelled', 'The client cancelled the request.'))

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
  })
}
