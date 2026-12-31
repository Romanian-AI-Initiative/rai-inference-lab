import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AuthConfig } from '../config.ts'
import { GatewayError } from '../errors.ts'
import {
  buildClearCookie,
  buildCookie,
  CSRF_COOKIE,
  parseCookieHeader,
  SESSION_COOKIE,
  STATE_COOKIE,
} from './cookies.ts'
import { GITHUB_AUTHORIZE_URL, GITHUB_OAUTH_SCOPE, type GitHubAuthClient } from './github.ts'
import { AUTH_PAGE_HEADERS, loginLanguage, renderLoginPage } from './loginPage.ts'
import { AuthSessionStore, timingSafeStringEqual, type AuthSession } from './sessionStore.ts'

const STATE_COOKIE_MAX_AGE_SECONDS = 600
const STATE_MAX_AGE_MS = 600_000
const STATE_CLOCK_SKEW_MS = 60_000
const STATE_PATTERN = /^\d{13}\.[A-Za-z0-9_-]{32}$/

export type AuthFailureCode = 'session_required' | 'membership_required' | 'auth_unavailable'

export type SessionAuthorization =
  | { ok: true; session: AuthSession }
  | { ok: false; status: 401 | 403 | 503; code: AuthFailureCode; clearSession: boolean }

export interface AuthServiceDeps {
  githubClient: GitHubAuthClient
  now?: () => number
  logger?: (line: string) => void
}

const FAILURE_MESSAGES: Record<AuthFailureCode, string> = {
  session_required: 'Authentication is required.',
  membership_required: 'GitHub organisation membership is required.',
  auth_unavailable: 'Authentication verification is temporarily unavailable.',
}

const FAILURE_ERROR_CODES: Record<AuthFailureCode, 'unauthenticated' | 'membership_required' | 'auth_unavailable'> = {
  session_required: 'unauthenticated',
  membership_required: 'membership_required',
  auth_unavailable: 'auth_unavailable',
}

function requireMethod(req: IncomingMessage, method: string): void {
  if ((req.method ?? 'GET') !== method) {
    throw new GatewayError('method_not_allowed', `Use ${method} for this authentication route.`)
  }
}

function requestUrl(req: IncomingMessage): URL {
  try {
    return new URL(req.url ?? '/', 'http://127.0.0.1')
  } catch {
    throw new GatewayError('invalid_request', 'Malformed request URL.')
  }
}

export class AuthService {
  readonly config: AuthConfig
  private readonly sessions: AuthSessionStore
  private readonly github: GitHubAuthClient
  private readonly now: () => number
  private readonly logger: (line: string) => void

  constructor(config: AuthConfig, deps: AuthServiceDeps) {
    this.config = config
    this.sessions = new AuthSessionStore(config.sessionTtlSeconds * 1000)
    this.github = deps.githubClient
    this.now = deps.now ?? (() => Date.now())
    this.logger = deps.logger ?? (() => {})
  }

  get sessionCount(): number {
    return this.sessions.size
  }

  private appendSetCookie(res: ServerResponse, cookies: string[]): void {
    const existing = res.getHeader('Set-Cookie')
    const list =
      existing === undefined
        ? []
        : Array.isArray(existing)
          ? existing.map((entry) => String(entry))
          : [String(existing)]
    res.setHeader('Set-Cookie', [...list, ...cookies])
  }

  private clearSessionCookies(res: ServerResponse): void {
    this.appendSetCookie(res, [buildClearCookie(SESSION_COOKIE), buildClearCookie(CSRF_COOKIE)])
  }

  private sendHtml(res: ServerResponse, status: number, html: string, cors: Record<string, string>): void {
    res.writeHead(status, { ...AUTH_PAGE_HEADERS, ...cors })
    res.end(html)
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    payload: unknown,
    cors: Record<string, string>,
    extraHeaders: Record<string, string> = {},
  ): void {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      ...cors,
      ...extraHeaders,
    })
    res.end(JSON.stringify(payload))
  }

  private redirect(res: ServerResponse, location: string, cors: Record<string, string>): void {
    res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...cors })
    res.end()
  }

  private sessionFromRequest(req: IncomingMessage): AuthSession | null {
    const cookies = parseCookieHeader(req.headers.cookie)
    const id = cookies[SESSION_COOKIE]
    if (id === undefined || id === '') return null
    return this.sessions.get(id, this.now())
  }

  private async checkSession(session: AuthSession, nowMs: number): Promise<SessionAuthorization> {
    if (nowMs >= session.expiresAt) {
      this.sessions.delete(session.id)
      return { ok: false, status: 401, code: 'session_required', clearSession: true }
    }
    if (nowMs - session.lastVerifiedAt < this.config.membershipTtlSeconds * 1000) {
      return { ok: true, session }
    }
    let result
    try {
      result = await this.github.getOrgMembership(session.accessToken, this.config.githubOrg)
    } catch {
      result = { status: 'unavailable' } as const
    }
    if (result.status === 'active') {
      if (result.role === 'admin' || result.role === 'member') {
        session.lastVerifiedAt = nowMs
        session.role = result.role
        return { ok: true, session }
      }
      this.sessions.delete(session.id)
      this.logger('auth_membership_denied')
      return { ok: false, status: 403, code: 'membership_required', clearSession: true }
    }
    if (result.status === 'pending' || result.status === 'not_member') {
      this.sessions.delete(session.id)
      this.logger('auth_membership_denied')
      return { ok: false, status: 403, code: 'membership_required', clearSession: true }
    }
    if (result.status === 'unauthorized') {
      this.sessions.delete(session.id)
      this.logger('auth_token_rejected')
      return { ok: false, status: 401, code: 'session_required', clearSession: true }
    }
    // GitHub unavailable / rate limited / misconfigured scope: fail closed but
    // keep the session so a transient failure can recover after the TTL retry.
    this.logger('auth_membership_unavailable')
    return { ok: false, status: 503, code: 'auth_unavailable', clearSession: false }
  }

  /**
   * Enforces a valid, org-verified GitHub session plus Origin and CSRF token
   * checks on state-changing requests. Used by the gateway for every API route
   * in github and github-basic modes, so a direct call cannot bypass nginx.
   */
  async authenticateRequest(req: IncomingMessage, res: ServerResponse): Promise<AuthSession> {
    const session = this.sessionFromRequest(req)
    if (session === null) {
      this.clearSessionCookies(res)
      throw new GatewayError('unauthenticated', FAILURE_MESSAGES.session_required)
    }
    const check = await this.checkSession(session, this.now())
    if (!check.ok) {
      if (check.clearSession) this.clearSessionCookies(res)
      throw new GatewayError(FAILURE_ERROR_CODES[check.code], FAILURE_MESSAGES[check.code])
    }
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const origin = req.headers.origin
      if (typeof origin !== 'string' || origin !== this.config.publicOrigin) {
        throw new GatewayError('forbidden_origin', 'Origin is not allowed.')
      }
      const csrf = req.headers['x-rai-csrf']
      if (typeof csrf !== 'string' || !timingSafeStringEqual(csrf, session.csrfToken)) {
        throw new GatewayError('csrf_invalid', 'CSRF token is missing or invalid.')
      }
    }
    return session
  }

  private isValidState(stateParam: string | null, stateCookie: string | undefined): boolean {
    if (typeof stateParam !== 'string' || typeof stateCookie !== 'string') return false
    if (!STATE_PATTERN.test(stateParam) || !STATE_PATTERN.test(stateCookie)) return false
    if (!timingSafeStringEqual(stateParam, stateCookie)) return false
    const issuedAt = Number(stateParam.slice(0, 13))
    if (!Number.isFinite(issuedAt)) return false
    const nowMs = this.now()
    return nowMs - issuedAt <= STATE_MAX_AGE_MS && issuedAt - nowMs <= STATE_CLOCK_SKEW_MS
  }

  private handleLoginPage(req: IncomingMessage, res: ServerResponse, cors: Record<string, string>): void {
    requireMethod(req, 'GET')
    const url = requestUrl(req)
    const errorParam = url.searchParams.get('error')
    const session = this.sessionFromRequest(req)
    if (session !== null && (errorParam === null || errorParam === 'session_required')) {
      this.redirect(res, '/', cors)
      return
    }
    // A session_required redirect with no session cookie is a normal
    // unauthenticated visit. Only a presented but invalid session cookie is
    // reported as no longer active (neutral notice, not an error banner).
    const staleSession =
      session === null && (parseCookieHeader(req.headers.cookie)[SESSION_COOKIE] ?? '') !== ''
    const { language, cookie } = loginLanguage(url.searchParams, req.headers.cookie)
    if (cookie) this.appendSetCookie(res, [cookie])
    this.sendHtml(res, 200, renderLoginPage(errorParam, this.config.githubOrg, language, staleSession), cors)
  }

  private handleStart(req: IncomingMessage, res: ServerResponse, cors: Record<string, string>): void {
    requireMethod(req, 'GET')
    const state = `${this.now()}.${randomBytes(24).toString('base64url')}`
    const authorize = new URL(GITHUB_AUTHORIZE_URL)
    authorize.searchParams.set('client_id', this.config.githubClientId)
    authorize.searchParams.set('redirect_uri', `${this.config.publicOrigin}/api/auth/github/callback`)
    authorize.searchParams.set('scope', GITHUB_OAUTH_SCOPE)
    authorize.searchParams.set('state', state)
    authorize.searchParams.set('allow_signup', 'false')
    this.appendSetCookie(res, [
      buildCookie(STATE_COOKIE, state, {
        maxAgeSeconds: STATE_COOKIE_MAX_AGE_SECONDS,
        httpOnly: true,
      }),
    ])
    this.logger('auth_start')
    this.redirect(res, authorize.toString(), cors)
  }

  private async handleCallback(
    req: IncomingMessage,
    res: ServerResponse,
    cors: Record<string, string>,
  ): Promise<void> {
    requireMethod(req, 'GET')
    const url = requestUrl(req)
    const cookies = parseCookieHeader(req.headers.cookie)
 // The state cookie is single-use: clear it before any validation outcome.
    this.appendSetCookie(res, [buildClearCookie(STATE_COOKIE)])

    const deny = (error: string, logCode: string): void => {
      this.logger(`auth_callback_denied reason=${logCode}`)
      this.redirect(res, `/api/auth/login?error=${error}`, cors)
    }

    const oauthError = url.searchParams.get('error')
    if (oauthError !== null) {
      deny('access_denied', 'provider_error')
      return
    }
    const stateParam = url.searchParams.get('state')
    const stateCookie = cookies[STATE_COOKIE]
    if (!this.isValidState(stateParam, stateCookie)) {
      deny('invalid_state', 'invalid_state')
      return
    }
    const code = url.searchParams.get('code')
    if (typeof code !== 'string' || code === '' || code.length > 512) {
      deny('oauth_failed', 'missing_code')
      return
    }

    const exchange = await this.github.exchangeCode({
      code,
      clientId: this.config.githubClientId,
      clientSecret: this.config.githubClientSecret,
      redirectUri: `${this.config.publicOrigin}/api/auth/github/callback`,
      state: stateParam ?? '',
    })
    if (!exchange.ok) {
      deny(exchange.reason === 'unavailable' ? 'auth_unavailable' : 'oauth_failed', exchange.reason)
      return
    }
    const userResult = await this.github.getUser(exchange.accessToken)
    if (!userResult.ok) {
      deny(userResult.reason === 'unavailable' ? 'auth_unavailable' : 'oauth_failed', userResult.reason)
      return
    }
    let membership
    try {
      membership = await this.github.getOrgMembership(exchange.accessToken, this.config.githubOrg)
    } catch {
      membership = { status: 'unavailable' } as const
    }
    if (membership.status === 'pending' || membership.status === 'not_member') {
      deny('membership_required', 'membership_denied')
      return
    }
    if (membership.status === 'unauthorized') {
      deny('oauth_failed', 'membership_unauthorized')
      return
    }
    if (membership.status !== 'active') {
      deny('auth_unavailable', 'membership_unavailable')
      return
    }
    if (membership.role !== 'admin' && membership.role !== 'member') {
      deny('membership_required', 'membership_denied')
      return
    }

    const session = this.sessions.create({
      githubUserId: userResult.user.id,
      login: userResult.user.login,
      org: this.config.githubOrg,
      role: membership.role,
      accessToken: exchange.accessToken,
      now: this.now(),
    })
    this.appendSetCookie(res, [
      buildCookie(SESSION_COOKIE, session.id, {
        maxAgeSeconds: this.config.sessionTtlSeconds,
        httpOnly: true,
      }),
      buildCookie(CSRF_COOKIE, session.csrfToken, {
        maxAgeSeconds: this.config.sessionTtlSeconds,
        httpOnly: false,
      }),
    ])
    this.logger('auth_callback_ok')
    this.redirect(res, '/', cors)
  }

  private handleSession(req: IncomingMessage, res: ServerResponse, cors: Record<string, string>): void {
    requireMethod(req, 'GET')
    const cookies = parseCookieHeader(req.headers.cookie)
    const session = this.sessionFromRequest(req)
    if (session === null) {
      if (cookies[SESSION_COOKIE] !== undefined) this.clearSessionCookies(res)
      this.sendJson(res, 200, { authRequired: true, authenticated: false }, cors)
      return
    }
    this.sendJson(
      res,
      200,
      {
        authRequired: true,
        authenticated: true,
        login: session.login,
        expiresAt: new Date(session.expiresAt).toISOString(),
        csrfToken: session.csrfToken,
      },
      cors,
    )
  }

  private async handleVerify(
    req: IncomingMessage,
    res: ServerResponse,
    cors: Record<string, string>,
  ): Promise<void> {
    requireMethod(req, 'GET')
    const session = this.sessionFromRequest(req)
    const deny = (failure: SessionAuthorization & { ok: false }): void => {
      if (failure.clearSession) this.clearSessionCookies(res)
 // nginx auth_request only understands 401 and 403 as explicit denials;
 // outages and membership denials are both signalled as 403 plus the
 // X-RAI-Auth-Error header, with the structured error code in the body.
      const httpStatus = failure.code === 'session_required' ? 401 : 403
      this.sendJson(
        res,
        httpStatus,
        {
          error: {
            code: FAILURE_ERROR_CODES[failure.code],
            message: FAILURE_MESSAGES[failure.code],
            retryable: failure.code === 'auth_unavailable',
          },
        },
        cors,
        { 'X-RAI-Auth-Error': failure.code },
      )
    }
    if (session === null) {
      deny({ ok: false, status: 401, code: 'session_required', clearSession: true })
      return
    }
    const check = await this.checkSession(session, this.now())
    if (!check.ok) {
      deny(check)
      return
    }
    this.sendJson(res, 200, { ok: true }, cors)
  }

  private handleLogout(req: IncomingMessage, res: ServerResponse, cors: Record<string, string>): void {
    requireMethod(req, 'POST')
    const session = this.sessionFromRequest(req)
    if (session !== null) {
      const origin = req.headers.origin
      if (typeof origin !== 'string' || origin !== this.config.publicOrigin) {
        throw new GatewayError('forbidden_origin', 'Origin is not allowed.')
      }
      const csrf = req.headers['x-rai-csrf']
      if (typeof csrf !== 'string' || !timingSafeStringEqual(csrf, session.csrfToken)) {
        throw new GatewayError('csrf_invalid', 'CSRF token is missing or invalid.')
      }
      this.sessions.delete(session.id)
      this.logger('auth_logout')
    }
    this.clearSessionCookies(res)
    this.sendJson(res, 200, { loggedOut: true }, cors)
  }

  /** Returns true when the pathname is an authentication route handled here. */
  async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    cors: Record<string, string>,
  ): Promise<boolean> {
    switch (pathname) {
      case '/api/auth/login':
        this.handleLoginPage(req, res, cors)
        return true
      case '/api/auth/github/start':
        this.handleStart(req, res, cors)
        return true
      case '/api/auth/github/callback':
        await this.handleCallback(req, res, cors)
        return true
      case '/api/auth/session':
        this.handleSession(req, res, cors)
        return true
      case '/api/auth/logout':
        this.handleLogout(req, res, cors)
        return true
      case '/api/auth/verify':
        await this.handleVerify(req, res, cors)
        return true
      default:
        return false
    }
  }
}
