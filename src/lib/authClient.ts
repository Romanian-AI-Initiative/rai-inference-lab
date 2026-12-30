import {
  isRedirectResponse,
  LOCAL_FETCH_REDIRECT,
  validateGatewayRequestTarget,
} from './networkBoundary.ts'

export interface AuthSessionInfo {
  authRequired: boolean
  authenticated: boolean
  login: string | null
  expiresAt: string | null
  csrfToken: string | null
}

const CSRF_COOKIE = '__Host-rai_csrf'
let csrfToken: string | null = null

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parses the gateway /api/auth/session payload. Returns null for malformed or
 * legacy payloads; the UI then renders no account controls (as in Basic Auth
 * mode where the endpoint returns 404).
 */
export function parseAuthSession(value: unknown): AuthSessionInfo | null {
  if (!isRecord(value)) return null
  if (typeof value.authRequired !== 'boolean' || typeof value.authenticated !== 'boolean') return null
  const login = typeof value.login === 'string' && value.login !== '' ? value.login : null
  const expiresAt = typeof value.expiresAt === 'string' && value.expiresAt !== '' ? value.expiresAt : null
  const sessionCsrf = typeof value.csrfToken === 'string' && value.csrfToken !== '' ? value.csrfToken : null
  if (value.authenticated === false) {
    return { authRequired: value.authRequired, authenticated: false, login: null, expiresAt: null, csrfToken: null }
  }
  if (login === null || expiresAt === null || sessionCsrf === null) return null
  return { authRequired: value.authRequired, authenticated: true, login, expiresAt, csrfToken: sessionCsrf }
}

function readCsrfCookie(): string | null {
  const doc = (globalThis as { document?: { cookie?: unknown } }).document
  if (typeof doc?.cookie !== 'string') return null
  for (const part of doc.cookie.split(';')) {
    const separator = part.indexOf('=')
    if (separator <= 0) continue
    if (part.slice(0, separator).trim() !== CSRF_COOKIE) continue
    try {
      const value = decodeURIComponent(part.slice(separator + 1).trim())
      return value === '' ? null : value
    } catch {
      return null
    }
  }
  return null
}

/** Stores the session-bound CSRF token returned by /api/auth/session in memory. */
export function rememberCsrfToken(token: string | null): void {
  csrfToken = token
}

export function clearCsrfToken(): void {
  csrfToken = null
}

/**
 * CSRF header for state-changing requests in GitHub OAuth mode. Empty in
 * local/Basic Auth mode (no session, no cookie), preserving existing requests.
 */
export function getCsrfHeaders(): Record<string, string> {
  const token = csrfToken ?? readCsrfCookie()
  return token === null ? {} : { 'X-RAI-CSRF': token }
}

export async function fetchAuthSession(signal?: AbortSignal): Promise<AuthSessionInfo | null> {
  const target = validateGatewayRequestTarget('/api/auth/session', ['/api/auth/session'])
  if (!target.ok) return null
  try {
    const response = await fetch(target.target, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      redirect: LOCAL_FETCH_REDIRECT,
      ...(signal !== undefined ? { signal } : {}),
    })
    if (isRedirectResponse(response)) {
      await response.body?.cancel().catch(() => {})
      return null
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return null
    }
    const parsed = parseAuthSession((await response.json()) as unknown)
    if (parsed === null) return null
    rememberCsrfToken(parsed.authenticated ? parsed.csrfToken : null)
    return parsed
  } catch {
    return null
  }
}

/** Logs out through the same-origin gateway with the session CSRF token. */
export async function logoutAuth(): Promise<boolean> {
  const target = validateGatewayRequestTarget('/api/auth/logout', ['/api/auth/logout'])
  if (!target.ok) return false
  try {
    const response = await fetch(target.target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...getCsrfHeaders(),
      },
      body: '{}',
      cache: 'no-store',
      redirect: LOCAL_FETCH_REDIRECT,
    })
    if (isRedirectResponse(response) || !response.ok) {
      await response.body?.cancel().catch(() => {})
      return false
    }
    await response.body?.cancel().catch(() => {})
    clearCsrfToken()
    return true
  } catch {
    return false
  }
}
