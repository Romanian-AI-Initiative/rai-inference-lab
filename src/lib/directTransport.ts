import { isConfiguredDeploymentUrl, validateLocalHttpUrl } from './networkBoundary.ts'

/**
 * Local-only direct transport.
 *
 * Node's global fetch can be routed through environment proxies when
 * NODE_USE_ENV_PROXY / --use-env-proxy is active. For validated loopback
 * destinations we instead use Node's core http.request directly (resolved via
 * process.getBuiltinModule so no static Node import enters the browser bundle).
 * Core http.request does not consult ambient proxy configuration, so validated
 * local traffic is always direct. If the runtime cannot provide this direct
 * transport, requests fail closed.
 *
 * Reliability hardening :
 * - malformed HTTP status codes / headers are rejected with a controlled,
 * sanitized error (never an uncaught exception inside async callbacks);
 * - synchronous and asynchronous Node HTTP request/response errors are caught
 * and settled once;
 * - response bodies use demand-based backpressure and failed/cancelled streams
 * destroy their underlying request/response promptly;
 * - error messages never include URLs, prompts, headers or credentials.
 */

interface NodeIncomingMessage {
  statusCode?: number
  statusMessage?: string
  headers: Record<string, string | string[] | undefined>
  on(event: 'data', listener: (chunk: Uint8Array) => void): void
  on(event: 'end', listener: () => void): void
  on(event: 'error', listener: (error: unknown) => void): void
  pause(): void
  resume(): void
  destroy(error?: Error): void
}

interface NodeClientRequest {
  on(event: 'error', listener: (error: unknown) => void): void
  on(event: 'response', listener: (response: NodeIncomingMessage) => void): void
  write(chunk: Uint8Array): void
  end(): void
  destroy(error?: Error): void
}

interface NodeHttpModule {
  request(options: Record<string, unknown>): NodeClientRequest
}

interface NodeLikeProcess {
  versions?: { node?: unknown }
  getBuiltinModule?: (id: string) => unknown
}

const REQUEST_FAILED_MESSAGE = 'Direct local transport request failed.'
const MALFORMED_RESPONSE_MESSAGE = 'Malformed HTTP response from direct local transport.'
const STREAM_FAILED_MESSAGE = 'Direct local transport stream failed.'
const BODY_TYPE_MESSAGE = 'Unsupported request body type for direct local transport.'
const UNAVAILABLE_MESSAGE =
  'Direct local transport is unavailable in this Node runtime (process.getBuiltinModule node:http missing); refusing ambient fetch routing.'

function getNodeProcess(): NodeLikeProcess | null {
  const candidate = (globalThis as { process?: unknown }).process
  if (typeof candidate !== 'object' || candidate === null) return null
  return candidate as NodeLikeProcess
}

export function isNodeRuntime(): boolean {
  const proc = getNodeProcess()
  return proc !== null && typeof proc.versions?.node === 'string'
}

export function isDirectNodeTransportAvailable(): boolean {
  const proc = getNodeProcess()
  if (proc === null || typeof proc.versions?.node !== 'string') return true
  if (typeof proc.getBuiltinModule !== 'function') return false
  try {
    const module = proc.getBuiltinModule('node:http') as Partial<NodeHttpModule> | undefined
    return typeof module?.request === 'function'
  } catch {
    return false
  }
}

function getNodeHttp(): NodeHttpModule | null {
  const proc = getNodeProcess()
  if (proc === null || typeof proc.getBuiltinModule !== 'function') return null
  try {
    const module = proc.getBuiltinModule('node:http') as Partial<NodeHttpModule> | undefined
    return typeof module?.request === 'function' ? (module as NodeHttpModule) : null
  } catch {
    return null
  }
}

function isAborted(signal: AbortSignal | null): boolean {
  return signal !== null && signal.aborted
}

function abortReason(signal: AbortSignal | null): Error {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  try {
    return new DOMException('The operation was aborted.', 'AbortError')
  } catch {
    const error = new Error('Aborted')
    error.name = 'AbortError'
    return error
  }
}

function safeErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : undefined
}

/** Sanitized transport error: never includes URLs, headers, bodies or prompts. */
function transportFailure(message: string, cause?: unknown): Error {
  const error = new Error(message) as Error & { code?: string }
  const code = safeErrorCode(cause)
  if (code !== undefined) error.code = code
  return error
}

function safeDestroy(
  target: { destroy(error?: Error): void } | null | undefined,
  error?: Error,
): void {
  if (target === null || target === undefined) return
  try {
    target.destroy(error)
  } catch {
 /* already destroyed */
  }
}

function safeStatusText(value: unknown): string {
  if (typeof value !== 'string') return ''
  let result = ''
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0x20
    if (code <= 0x1f || code === 0x7f) {
      result += ' '
    } else if (code <= 0xff) {
      result += char
    } else {
      result += '?'
    }
    if (result.length >= 200) break
  }
  return result.trim()
}

function bodyToBytes(body: unknown): Uint8Array | null {
  if (body === undefined || body === null) return null
  if (typeof body === 'string') return new TextEncoder().encode(body)
  if (body instanceof Uint8Array) return body
  if (body instanceof ArrayBuffer) return new Uint8Array(body)
  throw new Error(BODY_TYPE_MESSAGE)
}

function headersToRecord(headers: unknown): Record<string, string> {
  const result: Record<string, string> = {}
  if (headers === undefined || headers === null) return result
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    headers.forEach((value, key) => {
      result[key] = value
    })
    return result
  }
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (Array.isArray(entry) && entry.length >= 2 && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
        result[entry[0]] = entry[1]
      }
    }
    return result
  }
  if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (typeof value === 'string') result[key] = value
    }
  }
  return result
}

function nodeDirectHttpFetch(http: NodeHttpModule, urlString: string, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    let url: URL
    try {
      url = new URL(urlString)
    } catch {
      reject(new Error('Invalid URL for direct local transport.'))
      return
    }
    if (url.protocol !== 'http:') {
      reject(new Error('Direct local transport supports http:// loopback URLs only.'))
      return
    }
    const signal = init.signal ?? null
    if (isAborted(signal)) {
      reject(abortReason(signal))
      return
    }
    let bodyBytes: Uint8Array | null
    try {
      bodyBytes = bodyToBytes(init.body)
    } catch {
      reject(new Error(BODY_TYPE_MESSAGE))
      return
    }
    let headers: Record<string, string>
    try {
      headers = headersToRecord(init.headers)
    } catch {
      reject(transportFailure(REQUEST_FAILED_MESSAGE))
      return
    }
    if (
      bodyBytes !== null &&
      !Object.keys(headers).some((key) => key.toLowerCase() === 'content-length')
    ) {
      headers['Content-Length'] = String(bodyBytes.byteLength)
    }
    const hostname =
      url.hostname.startsWith('[') && url.hostname.endsWith(']')
        ? url.hostname.slice(1, -1)
        : url.hostname
    let settled = false
    let activeRequest: NodeClientRequest | null = null
    let activeIncoming: NodeIncomingMessage | null = null
    let activeStream: { controller: ReadableStreamDefaultController<Uint8Array>; closed: boolean } | null =
      null
    const cleanupSignal = () => {
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (error: Error): void => {
      cleanupSignal()
      if (settled) return
      settled = true
      reject(error)
    }
    const destroyActive = (): void => {
      safeDestroy(activeIncoming)
      activeIncoming = null
      safeDestroy(activeRequest)
      activeRequest = null
    }
    const failActiveStream = (error: Error): void => {
      if (activeStream !== null && !activeStream.closed) {
        activeStream.closed = true
        try {
          activeStream.controller.error(error)
        } catch {
 /* stream already closed */
        }
      }
      cleanupSignal()
      safeDestroy(activeIncoming)
      activeIncoming = null
      safeDestroy(activeRequest)
      activeRequest = null
    }
    const onAbort = () => {
      const error = abortReason(signal)
      if (activeStream !== null && !activeStream.closed) {
        activeStream.closed = true
        try {
          activeStream.controller.error(error)
        } catch {
 /* stream already closed */
        }
      }
      destroyActive()
      fail(error)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    let request: NodeClientRequest
    try {
      request = http.request({
        protocol: 'http:',
        hostname,
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: init.method ?? 'GET',
        headers,
        agent: false,
      })
    } catch (error) {
      fail(transportFailure(REQUEST_FAILED_MESSAGE, error))
      return
    }
    activeRequest = request

    const handleResponse = (incoming: NodeIncomingMessage): void => {
      if (settled) {
        safeDestroy(incoming)
        return
      }
      activeIncoming = incoming
      const status = incoming.statusCode
      if (typeof status !== 'number' || !Number.isInteger(status) || status < 200 || status > 599) {
        failActiveStream(transportFailure(MALFORMED_RESPONSE_MESSAGE))
        fail(transportFailure(MALFORMED_RESPONSE_MESSAGE))
        return
      }
      let responseHeaders: Headers
      try {
        responseHeaders = new Headers()
        for (const [key, value] of Object.entries(incoming.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) {
              if (typeof item === 'string') responseHeaders.append(key, item)
            }
          } else if (typeof value === 'string') {
            responseHeaders.set(key, value)
          }
        }
      } catch (error) {
        failActiveStream(transportFailure(MALFORMED_RESPONSE_MESSAGE, error))
        fail(transportFailure(MALFORMED_RESPONSE_MESSAGE, error))
        return
      }
      const method = (init.method ?? 'GET').toUpperCase()
      const noBody = status === 204 || status === 205 || status === 304 || method === 'HEAD'
      const statusText = safeStatusText(incoming.statusMessage)
      if (noBody) {
 // No body can ever be exposed. Do not drain an unbounded chunked
 // 205 or detach the abort handler while the socket is still alive.
        incoming.on('error', () => {})
        destroyActive()
        cleanupSignal()
        if (!settled) {
          try {
            const response = new Response(null, { status, statusText, headers: responseHeaders })
            settled = true
            resolve(response)
          } catch (error) {
            safeDestroy(incoming)
            safeDestroy(request)
            activeRequest = null
            fail(transportFailure(MALFORMED_RESPONSE_MESSAGE, error))
          }
        }
        return
      }
      let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null
      let streamClosed = false
      const closeStreamResources = (): void => {
        cleanupSignal()
        safeDestroy(incoming)
        activeIncoming = null
        safeDestroy(request)
        activeRequest = null
      }
      const streamError = (error: Error): void => {
        if (streamClosed) return
        streamClosed = true
        if (activeStream !== null) activeStream.closed = true
        try {
          controllerRef?.error(error)
        } catch {
 /* stream already closed */
        }
        closeStreamResources()
      }
      let stream: ReadableStream<Uint8Array>
      try {
        stream = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              controllerRef = controller
              activeStream = { controller, closed: false }
              try {
                incoming.pause()
              } catch {
 /* ignore */
              }
            },
            pull() {
              if (streamClosed) return
              try {
                incoming.resume()
              } catch (error) {
                streamError(transportFailure(STREAM_FAILED_MESSAGE, error))
              }
            },
            cancel() {
              streamClosed = true
              if (activeStream !== null) activeStream.closed = true
              closeStreamResources()
            },
          },
          { highWaterMark: 0 },
        )
      } catch (error) {
        failActiveStream(transportFailure(MALFORMED_RESPONSE_MESSAGE, error))
        fail(transportFailure(MALFORMED_RESPONSE_MESSAGE, error))
        return
      }
      try {
        incoming.on('data', (chunk: Uint8Array) => {
          if (streamClosed || controllerRef === null) return
          try {
            controllerRef.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))
            const desired = controllerRef.desiredSize
            if (desired !== null && desired <= 0) incoming.pause()
          } catch (error) {
            streamError(transportFailure(STREAM_FAILED_MESSAGE, error))
          }
        })
        incoming.on('end', () => {
          if (streamClosed) return
          streamClosed = true
          if (activeStream !== null) activeStream.closed = true
          try {
            controllerRef?.close()
          } catch {
 /* stream already closed */
          }
          cleanupSignal()
          activeIncoming = null
        })
        incoming.on('error', (error: unknown) => {
          streamError(transportFailure(STREAM_FAILED_MESSAGE, error))
        })
        incoming.pause()
      } catch (error) {
        streamError(transportFailure(STREAM_FAILED_MESSAGE, error))
        fail(transportFailure(MALFORMED_RESPONSE_MESSAGE, error))
        return
      }
      try {
        const response = new Response(stream, { status, statusText, headers: responseHeaders })
        settled = true
        resolve(response)
      } catch (error) {
        streamError(transportFailure(MALFORMED_RESPONSE_MESSAGE, error))
        fail(transportFailure(MALFORMED_RESPONSE_MESSAGE, error))
      }
    }

    try {
      request.on('error', (error: unknown) => {
        const sanitized = transportFailure(REQUEST_FAILED_MESSAGE, error)
        if (activeStream !== null && !activeStream.closed) {
          activeStream.closed = true
          try {
            activeStream.controller.error(sanitized)
          } catch {
 /* stream already closed */
          }
        }
        cleanupSignal()
        safeDestroy(activeIncoming)
        activeIncoming = null
        activeRequest = null
        fail(sanitized)
      })
      request.on('response', (incoming: NodeIncomingMessage) => {
        try {
          handleResponse(incoming)
        } catch (error) {
          if (activeStream !== null && !activeStream.closed) {
            activeStream.closed = true
            try {
              activeStream.controller.error(transportFailure(STREAM_FAILED_MESSAGE, error))
            } catch {
 /* stream already closed */
            }
          }
          safeDestroy(incoming)
          safeDestroy(request)
          activeIncoming = null
          activeRequest = null
          fail(transportFailure(MALFORMED_RESPONSE_MESSAGE, error))
        }
      })
    } catch (error) {
      safeDestroy(request)
      activeRequest = null
      fail(transportFailure(REQUEST_FAILED_MESSAGE, error))
      return
    }
    try {
      if (bodyBytes !== null) request.write(bodyBytes)
      request.end()
    } catch (error) {
      safeDestroy(request)
      activeRequest = null
      fail(transportFailure(REQUEST_FAILED_MESSAGE, error))
      return
    }
    if (isAborted(signal)) onAbort()
  })
}

/**
 * Fetch used by all Node outbound local paths. Browser runtimes use platform
 * fetch (origin/redirect checks apply). Node runtimes use enforceable direct
 * http.request and fail closed if that mechanism is unavailable.
 */
export async function directFetch(input: string, init: RequestInit = {}): Promise<Response> {
  if (!isNodeRuntime()) {
    // Browser deployment mode: only same-origin https URLs on the explicitly
    // configured public origin are accepted in addition to loopback URLs.
    if (!validateLocalHttpUrl(input).ok && !isConfiguredDeploymentUrl(input)) {
      throw new Error('Blocked non-local transport URL.')
    }
    return fetch(input, { ...init, redirect: 'manual' })
  }
  // Node runtimes remain strictly loopback-only, even if a runtime config exists.
  if (!validateLocalHttpUrl(input).ok) throw new Error('Blocked non-local transport URL.')
  const http = getNodeHttp()
  if (http === null) {
    throw new Error(UNAVAILABLE_MESSAGE)
  }
  return nodeDirectHttpFetch(http, input, init)
}
