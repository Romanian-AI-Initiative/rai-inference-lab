import {
  isRedirectResponse,
  LOCAL_FETCH_REDIRECT,
  REDIRECT_BLOCKED_MESSAGE,
  validateGatewayRequestTarget,
} from './networkBoundary.ts'
import {
  TOOL_GUARD_ROUTES,
  type ProbeResponse,
  type ValidateResponse,
} from './toolGuard.ts'

const TOOL_GUARD_PATHS = Object.values(TOOL_GUARD_ROUTES)

export class ToolGuardRequestError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ToolGuardRequestError'
    this.code = code
  }
}

function resolveTarget(path: string): string {
  const target = validateGatewayRequestTarget(path, TOOL_GUARD_PATHS)
  if (!target.ok) throw new ToolGuardRequestError('blocked_target', target.reason)
  return target.target
}

async function parseError(response: Response): Promise<ToolGuardRequestError> {
  const payload = (await response.json().catch(() => null)) as
    | { error?: { code?: unknown; message?: unknown } }
    | null
  const code = payload?.error?.code
  const message = payload?.error?.message
  return new ToolGuardRequestError(
    typeof code === 'string' ? code : `http_${response.status}`,
    typeof message === 'string' && message !== '' ? message : `Gateway returned HTTP ${response.status}.`,
  )
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(resolveTarget(path), {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...init?.headers,
    },
    cache: 'no-store',
    redirect: LOCAL_FETCH_REDIRECT,
  })

  if (isRedirectResponse(response)) {
    await response.body?.cancel().catch(() => {})
    throw new ToolGuardRequestError('redirect_blocked', REDIRECT_BLOCKED_MESSAGE)
  }
  if (!response.ok) throw await parseError(response)
  return (await response.json()) as T
}

export function validateToolCall(
  tool: string,
  argumentsValue: unknown,
  signal?: AbortSignal,
): Promise<ValidateResponse> {
  return request<ValidateResponse>(TOOL_GUARD_ROUTES.validate, {
    method: 'POST',
    body: JSON.stringify({ tool, arguments: argumentsValue }),
    signal,
  })
}

export function probeModelToolCall(
  model: string,
  prompt: string,
  signal?: AbortSignal,
): Promise<ProbeResponse> {
  return request<ProbeResponse>(TOOL_GUARD_ROUTES.probe, {
    method: 'POST',
    body: JSON.stringify({ model, prompt }),
    signal,
  })
}
