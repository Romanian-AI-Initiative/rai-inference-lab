export type GatewayErrorCode =
  | 'invalid_request'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'forbidden_host'
  | 'forbidden_origin'
  | 'unauthenticated'
  | 'membership_required'
  | 'auth_unavailable'
  | 'capability_mismatch'
  | 'csrf_invalid'
  | 'method_not_allowed'
  | 'not_found'
  | 'inference_disabled'
  | 'overloaded'
  | 'quota_exceeded'
  | 'model_not_found'
  | 'model_not_ready'
  | 'blocked_destination'
  | 'redirect_blocked'
  | 'backend_unreachable'
  | 'upstream_http_error'
  | 'upstream_disconnected'
  | 'malformed_stream'
  | 'malformed_response'
  | 'timeout'
  | 'cancelled'
  | 'internal_error'

const STATUS_BY_CODE: Record<GatewayErrorCode, number> = {
  invalid_request: 400,
  payload_too_large: 413,
  unsupported_media_type: 415,
  forbidden_host: 403,
  forbidden_origin: 403,
  unauthenticated: 401,
  membership_required: 403,
  auth_unavailable: 503,
  capability_mismatch: 400,
  csrf_invalid: 403,
  method_not_allowed: 405,
  not_found: 404,
  inference_disabled: 503,
  overloaded: 429,
  quota_exceeded: 429,
  model_not_found: 404,
  model_not_ready: 409,
  blocked_destination: 502,
  redirect_blocked: 502,
  backend_unreachable: 503,
  upstream_http_error: 502,
  upstream_disconnected: 502,
  malformed_stream: 502,
  malformed_response: 502,
  timeout: 504,
  cancelled: 499,
  internal_error: 500,
}

const RETRYABLE_BY_CODE: Partial<Record<GatewayErrorCode, boolean>> = {
  auth_unavailable: true,
  overloaded: true,
  backend_unreachable: true,
  upstream_http_error: true,
  upstream_disconnected: true,
  timeout: true,
}

export interface GatewayErrorBody {
  error: {
    code: GatewayErrorCode
    message: string
    retryable: boolean
  }
}

export class GatewayError extends Error {
  readonly code: GatewayErrorCode
  readonly status: number
  readonly retryable: boolean

  constructor(code: GatewayErrorCode, message: string, options: { retryable?: boolean } = {}) {
    super(message)
    this.name = 'GatewayError'
    this.code = code
    this.status = STATUS_BY_CODE[code]
    this.retryable = options.retryable ?? RETRYABLE_BY_CODE[code] ?? false
  }

  toBody(): GatewayErrorBody {
    return { error: { code: this.code, message: this.message, retryable: this.retryable } }
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}
