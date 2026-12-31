import { createRelay } from '../deploy/ollama-relay.ts'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { PrivateOllamaAdapter } from '../server/adapters/privateOllama.ts'
import { MODEL, MODEL_DIGEST, MODEL_REF, PRIVATE_MODEL_POLICIES, RAI_150M_DIGEST, RAI_150M_MODEL, RAI_150M_MODEL_REF } from '../server/privateOllamaPolicy.ts'
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { loadConfigFromEnv, type AuthConfig, type GatewayConfig } from '../server/config.ts'
import { createGitHubAuthClient } from '../server/auth/github.ts'
import { AUTH_PAGE_HEADERS, loginErrorMessage, renderLoginPage } from '../server/auth/loginPage.ts'
import { parseCookieHeader } from '../server/auth/cookies.ts'
import { AuthSessionStore, timingSafeStringEqual } from '../server/auth/sessionStore.ts'
import { PREVIEW_SECURITY_HEADERS } from '../vite.headers.ts'
import {
  makeConfig,
  rawRequest,
  sendJsonMock,
  startGateway,
  startMockServer,
  type TestServer,
} from './helpers.ts'

const BASE_TIME = Date.UTC(2026, 11, 30, 12, 0, 0)
const SESSION_COOKIE = '__Host-rai_session'
const STATE_COOKIE = '__Host-rai_oauth_state'
const CSRF_COOKIE = '__Host-rai_csrf'
const PUBLIC_ORIGIN = 'https://rai.example.com'

type MembershipMode =
  | 'active'
  | 'active_admin'
  | 'active_unknown_role'
  | 'pending'
  | 'not_member'
  | 'unauthorized'
  | 'unavailable'

interface MockGitHubState {
  userId?: number
  tokenRequests: Array<Record<string, string>>
  userRequests: number
  membershipRequests: number
  tokenMode: 'ok' | 'invalid_code' | 'unavailable'
  userMode: 'ok' | 'unauthorized' | 'unavailable'
  membershipMode: MembershipMode
  lastAuthorization: string | null
}

function mockGitHubState(): MockGitHubState {
  return {
    tokenRequests: [],
    userRequests: 0,
    membershipRequests: 0,
    tokenMode: 'ok',
    userMode: 'ok',
    membershipMode: 'active',
    lastAuthorization: null,
  }
}

async function startMockGitHub(state: MockGitHubState): Promise<TestServer> {
  return startMockServer((req, res, body) => {
    const path = (req.url ?? '/').split('?')[0]
    if (path === '/login/oauth/access_token' && req.method === 'POST') {
      const params = Object.fromEntries(new URLSearchParams(body)) as Record<string, string>
      state.tokenRequests.push(params)
      if (state.tokenMode === 'unavailable') {
        res.writeHead(503)
        res.end()
        return
      }
      if (state.tokenMode === 'invalid_code') {
        sendJsonMock(res, 200, { error: 'bad_verification_code' })
        return
      }
      if (
        params.client_id !== 'test-client-id' ||
        params.client_secret !== 'test-client-secret-0123456789' ||
        params.redirect_uri !== `${PUBLIC_ORIGIN}/api/auth/github/callback`
      ) {
        sendJsonMock(res, 200, { error: 'incorrect_client_credentials' })
        return
      }
      sendJsonMock(res, 200, { access_token: 'gho_test_access_token', token_type: 'bearer', scope: 'read:org' })
      return
    }
    if (path === '/user' && req.method === 'GET') {
      state.userRequests += 1
      state.lastAuthorization = String(req.headers.authorization ?? '')
      if (state.userMode === 'unavailable') {
        res.writeHead(502)
        res.end()
        return
      }
      if (state.userMode === 'unauthorized' || req.headers.authorization !== 'Bearer gho_test_access_token') {
        res.writeHead(401)
        res.end()
        return
      }
      sendJsonMock(res, 200, { id: state.userId ?? 12345, login: 'octocat' })
      return
    }
    if (path === '/user/memberships/orgs/Romanian-AI-Initiative' && req.method === 'GET') {
      state.membershipRequests += 1
      state.lastAuthorization = String(req.headers.authorization ?? '')
      if (req.headers.authorization !== 'Bearer gho_test_access_token') {
        res.writeHead(401)
        res.end()
        return
      }
      switch (state.membershipMode) {
        case 'unavailable':
          res.writeHead(503)
          res.end()
          return
        case 'unauthorized':
          res.writeHead(401)
          res.end()
          return
        case 'not_member':
          res.writeHead(404)
          res.end()
          return
        case 'pending':
          sendJsonMock(res, 200, { state: 'pending', role: 'member' })
          return
        case 'active_admin':
          sendJsonMock(res, 200, { state: 'active', role: 'admin' })
          return
        case 'active_unknown_role':
          sendJsonMock(res, 200, { state: 'active', role: 'billing_manager' })
          return
        default:
          sendJsonMock(res, 200, { state: 'active', role: 'member' })
          return
      }
    }
    res.writeHead(404)
    res.end()
  })
}

function testAuthConfig(overrides: Partial<AuthConfig> = {}): AuthConfig {
  return {
    mode: 'github',
    githubClientId: 'test-client-id',
    githubClientSecret: 'test-client-secret-0123456789',
    githubOrg: 'Romanian-AI-Initiative',
    publicOrigin: PUBLIC_ORIGIN,
    sessionTtlSeconds: 28800,
    membershipTtlSeconds: 300,
    ...overrides,
  }
}

interface AuthFixture {
  gateway: TestServer
  state: MockGitHubState
  clock: { value: number }
  logs: string[]
}

async function startAuthFixture(
  t: TestContext,
  options: { auth?: Partial<AuthConfig>; config?: Partial<GatewayConfig>; adapter?: PrivateOllamaAdapter } = {},
): Promise<AuthFixture> {
  const state = mockGitHubState()
  const github = await startMockGitHub(state)
  t.after(() => github.close())
  const clock = { value: BASE_TIME }
  const logs: string[] = []
  const auth = testAuthConfig(options.auth)
  const config = makeConfig([], {
    publicOrigin: auth.publicOrigin,
    authMode: auth.mode,
    allowedOrigins: [auth.publicOrigin],
    auth,
    ...options.config,
  })
  const githubAuthClient = createGitHubAuthClient({
    tokenUrl: `${github.baseUrl}/login/oauth/access_token`,
    apiBaseUrl: github.baseUrl,
    timeoutMs: 2000,
  })
  const gateway = await startGateway(config, {
    adapters: options.adapter ? [options.adapter] : undefined,
    githubAuthClient,
    authNow: () => clock.value,
    logger: (line) => logs.push(line),
  })
  t.after(() => gateway.close())
  return { gateway, state, clock, logs }
}

function headerValues(value: string | string[] | undefined): string[] {
  if (value === undefined) return []
  return Array.isArray(value) ? value : [value]
}

function findSetCookie(headers: Record<string, unknown>, name: string): string | null {
  for (const entry of headerValues(headers['set-cookie'] as string | string[] | undefined)) {
    if (entry.startsWith(`${name}=`)) return entry
  }
  return null
}

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0] ?? ''
}

async function beginLogin(baseUrl: string): Promise<{ state: string; cookie: string; location: URL }> {
  const response = await rawRequest(baseUrl, { path: '/api/auth/github/start' })
  assert.equal(response.status, 302)
  const location = new URL(String(response.headers.location))
  const state = location.searchParams.get('state') ?? ''
  const stateCookie = findSetCookie(response.headers as Record<string, unknown>, STATE_COOKIE)
  assert.ok(stateCookie, 'state cookie should be set')
  return { state, cookie: cookiePair(stateCookie), location }
}

async function loginSuccess(
  fixture: AuthFixture,
): Promise<{ sessionCookie: string; csrfToken: string; csrfCookie: string; callbackHeaders: Record<string, unknown> }> {
  const { state, cookie } = await beginLogin(fixture.gateway.baseUrl)
  const response = await rawRequest(fixture.gateway.baseUrl, {
    path: `/api/auth/github/callback?code=good-code&state=${encodeURIComponent(state)}`,
    headers: { Cookie: cookie },
  })
  assert.equal(response.status, 302)
  assert.equal(response.headers.location, '/')
  const headers = response.headers as Record<string, unknown>
  const sessionSetCookie = findSetCookie(headers, SESSION_COOKIE)
  const csrfSetCookie = findSetCookie(headers, CSRF_COOKIE)
  assert.ok(sessionSetCookie, 'session cookie should be set')
  assert.ok(csrfSetCookie, 'csrf cookie should be set')
  const csrfPair = cookiePair(csrfSetCookie)
  assert.ok(csrfPair.startsWith(`${CSRF_COOKIE}=`))
  return {
    sessionCookie: cookiePair(sessionSetCookie),
    csrfToken: decodeURIComponent(csrfPair.slice(CSRF_COOKIE.length + 1)),
    csrfCookie: csrfPair,
    callbackHeaders: headers,
  }
}

test('cookie parsing ignores malformed and duplicate entries and decodes values', () => {
  assert.deepEqual(parseCookieHeader(undefined), {})
  assert.deepEqual(parseCookieHeader(''), {})
  const parsed = parseCookieHeader('a=1; b=hello%20world; malformed; a=2; =x; c=')
  assert.deepEqual(parsed, { a: '1', b: 'hello world', c: '' })
  assert.equal(parseCookieHeader('bad=%E0%A4%A')[ 'bad'], '%E0%A4%A')
})

test('timing-safe comparison and session store expiry behave correctly', () => {
  assert.equal(timingSafeStringEqual('abc', 'abc'), true)
  assert.equal(timingSafeStringEqual('abc', 'abd'), false)
  assert.equal(timingSafeStringEqual('abc', 'abcd'), false)
  const store = new AuthSessionStore(1000)
  const session = store.create({
    githubUserId: 1,
    login: 'octocat',
    org: 'Romanian-AI-Initiative',
    role: 'member',
    accessToken: 'token',
    now: 100,
  })
  assert.equal(store.size, 1)
  assert.equal(store.get(session.id, 1099)?.login, 'octocat')
  assert.equal(store.get(session.id, 1100), null)
  assert.equal(store.size, 0)
})

test('sign-in page is script-free, escapes organisation text and maps fixed error messages', () => {
  const html = renderLoginPage('membership_required', 'Romanian-AI-Initiative')
  assert.match(html, /RAI Inference Lab/)
  assert.match(html, /href="\/api\/auth\/github\/start"/)
  assert.match(html, /not an active member of the authorised organisation/)
  assert.match(html, /Romanian-AI-Initiative/)
  assert.equal(/<script/i.test(html), false)
  assert.equal(/https?:\/\//.test(html), false)
  const escaped = renderLoginPage(null, '<script>alert(1)</script>')
  assert.equal(escaped.includes('<script>'), false)
  assert.ok(escaped.includes('&lt;script&gt;'))
  assert.equal(loginErrorMessage('membership_required'), 'Access denied. Your GitHub account is not an active member of the authorised organisation.')
  assert.equal(loginErrorMessage('unknown_code'), null)
  assert.equal(loginErrorMessage(null), null)
  assert.match(renderLoginPage('unknown_code', 'Org'), /RAI Inference Lab/)
  assert.notEqual(AUTH_PAGE_HEADERS['Content-Security-Policy'], undefined)
  for (const [name, value] of Object.entries(PREVIEW_SECURITY_HEADERS)) {
    assert.equal(AUTH_PAGE_HEADERS[name], value, name)
  }
  assert.equal(AUTH_PAGE_HEADERS['Cache-Control'], 'no-store')
})

test('sign-in page keeps missing sessions clean, expired sessions neutral and real errors prominent', () => {
  const clean = renderLoginPage('session_required', 'Romanian-AI-Initiative', 'ro')
  assert.match(clean, /Autentifică-te cu GitHub/)
  assert.match(clean, /<html lang="ro">/)
  assert.doesNotMatch(clean, /class="alert"|class="notice"|role="alert"|role="status"/)
  assert.equal(loginErrorMessage('session_required'), null)

  const expiredRo = renderLoginPage('session_required', 'Romanian-AI-Initiative', 'ro', true)
  assert.match(expiredRo, /class="notice" role="status"/)
  assert.match(expiredRo, /Sesiunea ta nu mai este activă/)
  assert.match(expiredRo, /lang=en&amp;error=session_required/)
  assert.doesNotMatch(expiredRo, /class="alert"|role="alert"/)
  assert.equal((expiredRo.match(/class="notice"/g) ?? []).length, 1)

  const expiredEn = renderLoginPage('session_required', 'Romanian-AI-Initiative', 'en', true)
  assert.match(expiredEn, /class="notice" role="status"/)
  assert.match(expiredEn, /Your session is no longer active/)
  assert.doesNotMatch(expiredEn, /class="alert"|role="alert"/)

  const oauth = renderLoginPage('oauth_failed', 'Org', 'en')
  assert.match(oauth, /class="alert" role="alert"/)
  assert.match(oauth, /could not be completed/)

  const denied = renderLoginPage('access_denied', 'Org', 'ro')
  assert.match(denied, /class="alert" role="alert"/)
  assert.match(denied, /Acces refuzat/)

  const unavailable = renderLoginPage('auth_unavailable', 'Org')
  assert.match(unavailable, /class="alert" role="alert"/)
  assert.match(unavailable, /temporarily unavailable/)
})

test('auth configuration defaults to basic mode and validates GitHub OAuth env strictly', () => {
  const basic = loadConfigFromEnv({})
  assert.equal(basic.authMode, 'basic')
  assert.equal(basic.auth, null)
  assert.equal(basic.publicOrigin, null)

  const github = loadConfigFromEnv({
    RAI_AUTH_MODE: 'github',
    RAI_GATEWAY_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
    RAI_AUTH_GITHUB_CLIENT_ID: 'test-client-id',
    RAI_AUTH_GITHUB_CLIENT_SECRET: 'test-client-secret-0123456789',
  })
  assert.equal(github.authMode, 'github')
  assert.equal(github.auth?.mode, 'github')
  assert.equal(github.auth?.githubOrg, 'Romanian-AI-Initiative')
  assert.deepEqual(github.allowedOrigins, [PUBLIC_ORIGIN])
  assert.equal(github.auth?.sessionTtlSeconds, 28800)
  assert.equal(github.auth?.membershipTtlSeconds, 300)

  const combined = loadConfigFromEnv({
    RAI_AUTH_MODE: 'GITHUB-BASIC',
    RAI_GATEWAY_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
    RAI_AUTH_GITHUB_CLIENT_ID: 'test-client-id',
    RAI_AUTH_GITHUB_CLIENT_SECRET: 'test-client-secret-0123456789',
    RAI_AUTH_GITHUB_ORG: 'Romanian-AI-Initiative',
    RAI_AUTH_SESSION_TTL_SECONDS: '600',
    RAI_AUTH_MEMBERSHIP_TTL_SECONDS: '60',
  })
  assert.equal(combined.authMode, 'github-basic')
  assert.equal(combined.auth?.sessionTtlSeconds, 600)
  assert.equal(combined.auth?.membershipTtlSeconds, 60)

  const missingOrigin = {
    RAI_AUTH_MODE: 'github',
    RAI_AUTH_GITHUB_CLIENT_ID: 'test-client-id',
    RAI_AUTH_GITHUB_CLIENT_SECRET: 'test-client-secret-0123456789',
  }
  assert.throws(() => loadConfigFromEnv(missingOrigin), /RAI_GATEWAY_PUBLIC_ORIGIN is required/)

  const base = {
    RAI_AUTH_MODE: 'github',
    RAI_GATEWAY_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
    RAI_AUTH_GITHUB_CLIENT_ID: 'test-client-id',
    RAI_AUTH_GITHUB_CLIENT_SECRET: 'test-client-secret-0123456789',
  }
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_AUTH_MODE: 'oauth' }), /RAI_AUTH_MODE/)
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_AUTH_GITHUB_CLIENT_ID: '' }), /RAI_AUTH_GITHUB_CLIENT_ID/)
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_AUTH_GITHUB_CLIENT_ID: 'bad client' }), /RAI_AUTH_GITHUB_CLIENT_ID/)
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_AUTH_GITHUB_CLIENT_SECRET: 'short' }), /RAI_AUTH_GITHUB_CLIENT_SECRET/)
  assert.throws(
    () => loadConfigFromEnv({ ...base, RAI_AUTH_GITHUB_CLIENT_SECRET: 'secret with spaces 1234567890' }),
    /RAI_AUTH_GITHUB_CLIENT_SECRET/,
  )
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_AUTH_GITHUB_ORG: 'invalid org!' }), /RAI_AUTH_GITHUB_ORG/)
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_AUTH_GITHUB_ORG: '-leading' }), /RAI_AUTH_GITHUB_ORG/)
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_AUTH_SESSION_TTL_SECONDS: '60' }), /RAI_AUTH_SESSION_TTL_SECONDS/)
  assert.throws(
    () => loadConfigFromEnv({ ...base, RAI_AUTH_MEMBERSHIP_TTL_SECONDS: '5' }),
    /RAI_AUTH_MEMBERSHIP_TTL_SECONDS/,
  )
 // Validation errors never echo the client secret value.
  try {
    loadConfigFromEnv({ ...base, RAI_AUTH_GITHUB_CLIENT_SECRET: 'short-secret' })
    assert.fail('expected error')
  } catch (error) {
    assert.equal(String(error).includes('short-secret'), false)
  }
})

test('OAuth start redirects to GitHub with state cookie and exact callback/scope', async (t) => {
  const fixture = await startAuthFixture(t)
  const { state, cookie, location } = await beginLogin(fixture.gateway.baseUrl)
  assert.equal(location.origin, 'https://github.com')
  assert.equal(location.pathname, '/login/oauth/authorize')
  assert.equal(location.searchParams.get('client_id'), 'test-client-id')
  assert.equal(location.searchParams.get('redirect_uri'), `${PUBLIC_ORIGIN}/api/auth/github/callback`)
  assert.equal(location.searchParams.get('scope'), 'read:org')
  assert.equal(location.searchParams.get('allow_signup'), 'false')
  assert.equal(location.searchParams.get('state'), state)
  assert.match(state, /^\d{13}\.[A-Za-z0-9_-]{32}$/)
  assert.match(cookie, new RegExp(`^${STATE_COOKIE.replace('$', '\\$')}=`))
  const response = await rawRequest(fixture.gateway.baseUrl, { path: '/api/auth/github/start' })
  const setCookie = findSetCookie(response.headers as Record<string, unknown>, STATE_COOKIE) ?? ''
  for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax', 'Max-Age=600']) {
    assert.ok(setCookie.includes(attribute), attribute)
  }
  assert.equal(fixture.state.tokenRequests.length, 0)
})

test('OAuth callback rejects missing, mismatched, expired state and provider errors without calling GitHub', async (t) => {
  const fixture = await startAuthFixture(t)
  const callbackPath = (query: string): Promise<{ status: number; headers: Record<string, unknown> }> =>
    rawRequest(fixture.gateway.baseUrl, { path: `/api/auth/github/callback${query}` })

  const missingCookie = await callbackPath('?code=good-code&state=1')
  assert.equal(missingCookie.status, 302)
  assert.equal(missingCookie.headers.location, '/api/auth/login?error=invalid_state')

  const started = await beginLogin(fixture.gateway.baseUrl)
  const other = await beginLogin(fixture.gateway.baseUrl)
  const mismatch = await rawRequest(fixture.gateway.baseUrl, {
    path: `/api/auth/github/callback?code=good-code&state=${encodeURIComponent(started.state)}`,
    headers: { Cookie: other.cookie },
  })
  assert.equal(mismatch.status, 302)
  assert.equal(mismatch.headers.location, '/api/auth/login?error=invalid_state')
  const clearedState = findSetCookie(mismatch.headers as Record<string, unknown>, STATE_COOKIE)
  assert.ok(clearedState?.includes('Max-Age=0'))

  fixture.clock.value += 601_000
  const expired = await rawRequest(fixture.gateway.baseUrl, {
    path: `/api/auth/github/callback?code=good-code&state=${encodeURIComponent(started.state)}`,
    headers: { Cookie: started.cookie },
  })
  assert.equal(expired.headers.location, '/api/auth/login?error=invalid_state')

  fixture.state.tokenRequests.length = 0
  const denied = await callbackPath('?error=access_denied')
  assert.equal(denied.headers.location, '/api/auth/login?error=access_denied')
  assert.equal(fixture.state.tokenRequests.length, 0)
  assert.equal(fixture.state.membershipRequests, 0)
})

test('successful OAuth login creates a secure session and never exposes tokens to the browser or logs', async (t) => {
  const fixture = await startAuthFixture(t)
  const { sessionCookie, csrfToken, callbackHeaders } = await loginSuccess(fixture)
  const sessionSetCookie = findSetCookie(callbackHeaders, SESSION_COOKIE) ?? ''
  const csrfSetCookie = findSetCookie(callbackHeaders, CSRF_COOKIE) ?? ''
  for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax', `Max-Age=${28800}`]) {
    assert.ok(sessionSetCookie.includes(attribute), attribute)
  }
  for (const attribute of ['Path=/', 'Secure', 'SameSite=Lax']) {
    assert.ok(csrfSetCookie.includes(attribute), attribute)
  }
  assert.equal(csrfSetCookie.includes('HttpOnly'), false)

  assert.equal(fixture.state.tokenRequests.length, 1)
  const tokenRequest = fixture.state.tokenRequests[0] ?? {}
  assert.equal(tokenRequest.client_id, 'test-client-id')
  assert.equal(tokenRequest.client_secret, 'test-client-secret-0123456789')
  assert.equal(tokenRequest.code, 'good-code')
  assert.equal(tokenRequest.redirect_uri, `${PUBLIC_ORIGIN}/api/auth/github/callback`)
  assert.equal(fixture.state.lastAuthorization, 'Bearer gho_test_access_token')

  const sessionResponse = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/session',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(sessionResponse.status, 200)
  const sessionPayload = JSON.parse(sessionResponse.body) as Record<string, unknown>
  assert.equal(sessionPayload.authRequired, true)
  assert.equal(sessionPayload.authenticated, true)
  assert.equal(sessionPayload.login, 'octocat')
  assert.equal(sessionPayload.csrfToken, csrfToken)
  assert.equal(sessionPayload.expiresAt, new Date(BASE_TIME + 28_800_000).toISOString())
  assert.equal(sessionResponse.body.includes('gho_test_access_token'), false)
  assert.equal(sessionResponse.body.includes('test-client-secret'), false)
  assert.equal(JSON.stringify(sessionPayload).includes('accessToken'), false)

  // The access token, client secret and authorization code never reach logs.
  const logs = fixture.logs.join('\n')
  assert.equal(logs.includes('gho_test_access_token'), false)
  assert.equal(logs.includes('test-client-secret'), false)
  assert.equal(logs.includes('good-code'), false)
  assert.match(logs, /auth_callback_ok/)

  const settingsResponse = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/settings',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(settingsResponse.status, 200)
  const settings = JSON.parse(settingsResponse.body) as { gateway: { authenticationEnabled: boolean; allowedOrigins: string[] } }
  assert.equal(settings.gateway.authenticationEnabled, true)
  assert.deepEqual(settings.gateway.allowedOrigins, [PUBLIC_ORIGIN])
  assert.equal(settingsResponse.body.includes('test-client-secret'), false)
  assert.equal(settingsResponse.body.includes('gho_test_access_token'), false)
})

test('protected API routes require a session; internal health stays open; Host/Origin checks remain', async (t) => {
  const fixture = await startAuthFixture(t)
  for (const path of ['/api/health', '/api/models', '/api/settings', '/api/runs']) {
    const denied = await rawRequest(fixture.gateway.baseUrl, { path })
    assert.equal(denied.status, 401, path)
    const payload = JSON.parse(denied.body) as { error: { code: string } }
    assert.equal(payload.error.code, 'unauthenticated', path)
  }
  // Proxy/identity headers never authenticate a request.
  const spoofed = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/health',
    headers: {
      'X-Forwarded-User': 'octocat',
      'X-Auth-Request-User': 'octocat',
      'X-Auth-Request-Email': 'octocat@example.com',
      'X-Remote-User': 'octocat',
    },
  })
  assert.equal(spoofed.status, 401)
  const session = await rawRequest(fixture.gateway.baseUrl, { path: '/api/auth/session' })
  assert.deepEqual(JSON.parse(session.body), { authRequired: true, authenticated: false })
  const internal = await rawRequest(fixture.gateway.baseUrl, { path: '/api/internal/health' })
  assert.equal(internal.status, 200)
  assert.deepEqual(JSON.parse(internal.body), { ok: true, service: 'rai-inference-gateway' })

  const { sessionCookie } = await loginSuccess(fixture)
  const health = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/health',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(health.status, 200)
  const models = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/models',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(models.status, 200)

  const staleAuth = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/health',
    headers: { Cookie: 'not-a-real-cookie' },
  })
  assert.equal(staleAuth.status, 401)

  const publicHost = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/health',
    headers: { Host: 'rai.example.com', Cookie: sessionCookie },
  })
  assert.equal(publicHost.status, 403)

  const evilOrigin = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/health',
    headers: { Cookie: sessionCookie, Origin: 'https://evil.example.com' },
  })
  assert.equal(evilOrigin.status, 403)
})

test('completion endpoint enforces session, Origin and CSRF protections like other inference routes', async (t) => {
  const fixture = await startAuthFixture(t)
  const completionBody = JSON.stringify({
    model: 'ollama:mock-chat:latest',
    prompt: 'Prefix ',
    parameters: { max_new_tokens: 8 },
  })
  const post = (headers: Record<string, string>) =>
    rawRequest(fixture.gateway.baseUrl, {
      method: 'POST',
      path: '/api/completion',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: completionBody,
    })

  const noSession = await post({ Origin: PUBLIC_ORIGIN })
  assert.equal(noSession.status, 401)
  assert.equal((JSON.parse(noSession.body) as { error: { code: string } }).error.code, 'unauthenticated')

  const { sessionCookie, csrfToken } = await loginSuccess(fixture)
  const noOrigin = await post({ Cookie: sessionCookie, 'X-RAI-CSRF': csrfToken })
  assert.equal(noOrigin.status, 403)
  assert.equal((JSON.parse(noOrigin.body) as { error: { code: string } }).error.code, 'forbidden_origin')

  const noCsrf = await post({ Cookie: sessionCookie, Origin: PUBLIC_ORIGIN })
  assert.equal(noCsrf.status, 403)
  assert.equal((JSON.parse(noCsrf.body) as { error: { code: string } }).error.code, 'csrf_invalid')

  const wrongCsrf = await post({ Cookie: sessionCookie, Origin: PUBLIC_ORIGIN, 'X-RAI-CSRF': 'wrong' })
  assert.equal(wrongCsrf.status, 403)
  assert.equal((JSON.parse(wrongCsrf.body) as { error: { code: string } }).error.code, 'csrf_invalid')

  const evilOrigin = await post({ Cookie: sessionCookie, Origin: 'https://evil.example.com', 'X-RAI-CSRF': csrfToken })
  assert.equal(evilOrigin.status, 403)

  // Reaches the gateway route after auth + CSRF: no provider is configured in this fixture.
  const authenticated = await post({ Cookie: sessionCookie, Origin: PUBLIC_ORIGIN, 'X-RAI-CSRF': csrfToken })
  assert.equal(authenticated.status, 404)
  assert.equal((JSON.parse(authenticated.body) as { error: { code: string } }).error.code, 'model_not_found')
})

test('state-changing requests require exact Origin and the session-bound CSRF token', async (t) => {
  const fixture = await startAuthFixture(t)
  const { sessionCookie, csrfToken } = await loginSuccess(fixture)
  const body = JSON.stringify({ confirm: true })
  const post = (headers: Record<string, string>) =>
    rawRequest(fixture.gateway.baseUrl, {
      method: 'POST',
      path: '/api/runs/clear',
      headers: { 'Content-Type': 'application/json', ...headers },
      body,
    })

  const noOrigin = await post({ Cookie: sessionCookie, 'X-RAI-CSRF': csrfToken })
  assert.equal(noOrigin.status, 403)
  assert.equal((JSON.parse(noOrigin.body) as { error: { code: string } }).error.code, 'forbidden_origin')

  const noCsrf = await post({ Cookie: sessionCookie, Origin: PUBLIC_ORIGIN })
  assert.equal(noCsrf.status, 403)
  assert.equal((JSON.parse(noCsrf.body) as { error: { code: string } }).error.code, 'csrf_invalid')

  const wrongCsrf = await post({ Cookie: sessionCookie, Origin: PUBLIC_ORIGIN, 'X-RAI-CSRF': 'wrong' })
  assert.equal(wrongCsrf.status, 403)
  assert.equal((JSON.parse(wrongCsrf.body) as { error: { code: string } }).error.code, 'csrf_invalid')

  const evilOrigin = await post({ Cookie: sessionCookie, Origin: 'https://evil.example.com', 'X-RAI-CSRF': csrfToken })
  assert.equal(evilOrigin.status, 403)

  const allowed = await post({ Cookie: sessionCookie, Origin: PUBLIC_ORIGIN, 'X-RAI-CSRF': csrfToken })
  assert.equal(allowed.status, 200)
  assert.deepEqual(JSON.parse(allowed.body), { cleared: 0, recordingEnabled: false })

  // Session expiry / revocation does not grant unsafe requests.
  const noSession = await post({ Origin: PUBLIC_ORIGIN, 'X-RAI-CSRF': csrfToken })
  assert.equal(noSession.status, 401)
})

test('logout requires Origin and CSRF, destroys the session and clears cookies', async (t) => {
  const fixture = await startAuthFixture(t)
  const { sessionCookie, csrfToken } = await loginSuccess(fixture)
  const logout = (headers: Record<string, string>) =>
    rawRequest(fixture.gateway.baseUrl, {
      method: 'POST',
      path: '/api/auth/logout',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: '{}',
    })

  const missingCsrf = await logout({ Cookie: sessionCookie, Origin: PUBLIC_ORIGIN })
  assert.equal(missingCsrf.status, 403)
  const missingOrigin = await logout({ Cookie: sessionCookie, 'X-RAI-CSRF': csrfToken })
  assert.equal(missingOrigin.status, 403)

  const ok = await logout({ Cookie: sessionCookie, Origin: PUBLIC_ORIGIN, 'X-RAI-CSRF': csrfToken })
  assert.equal(ok.status, 200)
  assert.deepEqual(JSON.parse(ok.body), { loggedOut: true })
  const clearedSession = findSetCookie(ok.headers as Record<string, unknown>, SESSION_COOKIE)
  const clearedCsrf = findSetCookie(ok.headers as Record<string, unknown>, CSRF_COOKIE)
  assert.ok(clearedSession?.includes('Max-Age=0'))
  assert.ok(clearedCsrf?.includes('Max-Age=0'))

  const afterLogout = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/health',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(afterLogout.status, 401)
  assert.match(fixture.logs.join('\n'), /auth_logout/)

  // Repeated logout with a dead session is a harmless cookie cleanup.
  const again = await logout({ Cookie: sessionCookie })
  assert.equal(again.status, 200)
})

test('non-members, pending members, invalid tokens and API failures are denied at login', async (t) => {
  const fixture = await startAuthFixture(t)
  const expectDenied = async (expectedError: string): Promise<Record<string, unknown>> => {
    const { state, cookie } = await beginLogin(fixture.gateway.baseUrl)
    const response = await rawRequest(fixture.gateway.baseUrl, {
      path: `/api/auth/github/callback?code=good-code&state=${encodeURIComponent(state)}`,
      headers: { Cookie: cookie },
    })
    assert.equal(response.status, 302)
    assert.equal(response.headers.location, `/api/auth/login?error=${expectedError}`)
    assert.equal(findSetCookie(response.headers as Record<string, unknown>, SESSION_COOKIE), null)
    return response.headers as Record<string, unknown>
  }

  fixture.state.membershipMode = 'pending'
  await expectDenied('membership_required')
  fixture.state.membershipMode = 'not_member'
  await expectDenied('membership_required')
  fixture.state.membershipMode = 'active_unknown_role'
  await expectDenied('membership_required')
  fixture.state.membershipMode = 'unauthorized'
  await expectDenied('oauth_failed')
  fixture.state.membershipMode = 'unavailable'
  await expectDenied('auth_unavailable')
  fixture.state.membershipMode = 'active'
  fixture.state.tokenMode = 'invalid_code'
  await expectDenied('oauth_failed')
  fixture.state.tokenMode = 'unavailable'
  await expectDenied('auth_unavailable')
  fixture.state.tokenMode = 'ok'
  fixture.state.userMode = 'unauthorized'
  await expectDenied('oauth_failed')
  fixture.state.userMode = 'unavailable'
  await expectDenied('auth_unavailable')
  fixture.state.userMode = 'ok'

  // Admin members are accepted like regular active members.
  fixture.state.membershipMode = 'active_admin'
  const { sessionCookie } = await loginSuccess(fixture)
  const session = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/session',
    headers: { Cookie: sessionCookie },
  })
  assert.equal((JSON.parse(session.body) as { authenticated: boolean }).authenticated, true)
})

test('membership revalidation revokes access and fails closed on GitHub outages', async (t) => {
  const fixture = await startAuthFixture(t, {
    auth: { membershipTtlSeconds: 30, sessionTtlSeconds: 300 },
  })
  const { sessionCookie, csrfToken } = await loginSuccess(fixture)
  assert.equal(fixture.state.membershipRequests, 1)

  const healthy = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/health',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(healthy.status, 200)
  assert.equal(fixture.state.membershipRequests, 1)

  // Transient GitHub outage: fail closed with 503, preserve the session, recover later.
  fixture.clock.value += 31_000
  fixture.state.membershipMode = 'unavailable'
  const outage = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/health',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(outage.status, 503)
  assert.equal((JSON.parse(outage.body) as { error: { code: string } }).error.code, 'auth_unavailable')
  const verifyOutage = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/verify',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(verifyOutage.status, 403)
  assert.equal(verifyOutage.headers['x-rai-auth-error'], 'auth_unavailable')

  fixture.state.membershipMode = 'active'
  const recovered = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/health',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(recovered.status, 200)
 // login + outage health + outage verify + recovered health
  assert.equal(fixture.state.membershipRequests, 4)

  // Revoked membership: deny, destroy session, clear cookies.
  fixture.clock.value += 31_000
  fixture.state.membershipMode = 'not_member'
  const revoked = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/health',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(revoked.status, 403)
  assert.equal((JSON.parse(revoked.body) as { error: { code: string } }).error.code, 'membership_required')
  assert.ok(findSetCookie(revoked.headers as Record<string, unknown>, SESSION_COOKIE)?.includes('Max-Age=0'))
  const afterRevoke = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/health',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(afterRevoke.status, 401)

  // Expired/revoked GitHub token: destroy session and require fresh login.
  fixture.state.membershipMode = 'active'
  const second = await loginSuccess(fixture)
  assert.notEqual(second.csrfToken, csrfToken)
  fixture.clock.value += 31_000
  fixture.state.membershipMode = 'unauthorized'
  const tokenRejected = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/health',
    headers: { Cookie: second.sessionCookie },
  })
  assert.equal(tokenRejected.status, 401)
  const afterRejected = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/health',
    headers: { Cookie: second.sessionCookie },
  })
  assert.equal(afterRejected.status, 401)
})

test('verify endpoint contract for nginx and session expiry behaviour', async (t) => {
  const fixture = await startAuthFixture(t, { auth: { sessionTtlSeconds: 1, membershipTtlSeconds: 30 } })
  const noSession = await rawRequest(fixture.gateway.baseUrl, { path: '/api/auth/verify' })
  assert.equal(noSession.status, 401)
  assert.equal(noSession.headers['x-rai-auth-error'], 'session_required')

  const { sessionCookie } = await loginSuccess(fixture)
  const valid = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/verify',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(valid.status, 200)
  assert.deepEqual(JSON.parse(valid.body), { ok: true })

  fixture.clock.value += 1001
  const expired = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/health',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(expired.status, 401)
  assert.equal((JSON.parse(expired.body) as { error: { code: string } }).error.code, 'unauthenticated')
  const verifyExpired = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/verify',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(verifyExpired.status, 401)
  assert.equal(verifyExpired.headers['x-rai-auth-error'], 'session_required')
})

test('sign-in page, methods and unknown auth routes behave safely', async (t) => {
  const fixture = await startAuthFixture(t)
  const page = await rawRequest(fixture.gateway.baseUrl, { path: '/api/auth/login' })
  assert.equal(page.status, 200)
  assert.match(String(page.headers['content-type']), /^text\/html/)
  assert.equal(page.headers['content-security-policy'], PREVIEW_SECURITY_HEADERS['Content-Security-Policy'])
  assert.equal(page.headers['x-frame-options'], 'DENY')
  assert.match(page.body, /Autentifică-te cu GitHub/)
  assert.match(page.body, /<html lang="ro">/)
  assert.match(page.body, /O contribuție independentă/)
  assert.doesNotMatch(page.body, /<script|Sign in with GitHub/i)
  assert.match(page.body, /Romanian-AI-Initiative/)
  assert.equal(page.body.includes('test-client-secret'), false)

  const missingSession = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/login?error=session_required',
  })
  assert.equal(missingSession.status, 200)
  assert.match(missingSession.body, /Autentifică-te cu GitHub/)
  assert.doesNotMatch(missingSession.body, /class="alert"|class="notice"|role="alert"|role="status"/)

  const expiredSession = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/login?error=session_required',
    headers: { Cookie: '__Host-rai_session=stale-session-id' },
  })
  assert.equal(expiredSession.status, 200)
  assert.match(expiredSession.body, /class="notice" role="status"/)
  assert.match(expiredSession.body, /Sesiunea ta nu mai este activă/)
  assert.doesNotMatch(expiredSession.body, /class="alert"|role="alert"/)
  assert.match(expiredSession.body, /lang=en&amp;error=session_required/)

  const expiredSessionEn = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/login?error=session_required&lang=en',
    headers: { Cookie: '__Host-rai_session=stale-session-id' },
  })
  assert.match(expiredSessionEn.body, /class="notice" role="status"/)
  assert.match(expiredSessionEn.body, /Your session is no longer active/)
  assert.match(expiredSessionEn.body, /Sign in with GitHub/)
  assert.doesNotMatch(expiredSessionEn.body, /class="alert"|role="alert"/)

  const failedOAuth = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/login?error=oauth_failed&lang=en',
  })
  assert.match(failedOAuth.body, /class="alert" role="alert"/)
  assert.match(failedOAuth.body, /could not be completed/)

  const errorPage = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/login?error=membership_required',
  })
  assert.match(errorPage.body, /nu este membru activ/)
  assert.match(errorPage.body, /lang=en&amp;error=membership_required/)
  const english = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/login?lang=en&error=membership_required',
    headers: { Cookie: '__Host-rai_lang=ro' },
  })
  assert.match(english.body, /not an active member/)
  assert.match(english.body, /Sign in with GitHub/)
  assert.match(String(english.headers['set-cookie']), /__Host-rai_lang=en; Path=\/; Max-Age=31536000; Secure; SameSite=Lax/)
  const remembered = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/login?lang=invalid&error=invalid_state',
    headers: { Cookie: '__Host-rai_lang=en' },
  })
  assert.match(remembered.body, /Sign-in could not be verified/)
  assert.equal(remembered.headers['set-cookie'], undefined)

  const { sessionCookie } = await loginSuccess(fixture)
  const redirect = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/login',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.location, '/')

  const validSessionWithStaleRedirect = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/login?error=session_required',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(validSessionWithStaleRedirect.status, 302)
  assert.equal(validSessionWithStaleRedirect.headers.location, '/')

  const wrongMethodStart = await rawRequest(fixture.gateway.baseUrl, {
    method: 'POST',
    path: '/api/auth/github/start',
  })
  assert.equal(wrongMethodStart.status, 405)
  const wrongMethodLogout = await rawRequest(fixture.gateway.baseUrl, { path: '/api/auth/logout' })
  assert.equal(wrongMethodLogout.status, 405)
  const unknownAuth = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/unknown',
    headers: { Cookie: sessionCookie },
  })
  assert.equal(unknownAuth.status, 404)
  const unknownUnauth = await rawRequest(fixture.gateway.baseUrl, { path: '/api/auth/unknown' })
  assert.equal(unknownUnauth.status, 404)

  // Malformed callback query strings never throw.
  const malformed = await rawRequest(fixture.gateway.baseUrl, {
    path: '/api/auth/github/callback?code=%E0%A4%A&state=bad',
  })
  assert.equal(malformed.status, 302)
  assert.equal(malformed.headers.location, '/api/auth/login?error=invalid_state')
})

test('basic mode remains the unchanged default with no OAuth routes or session requirement', async (t) => {
  const gateway = await startGateway(makeConfig([]))
  t.after(() => gateway.close())
  const health = await rawRequest(gateway.baseUrl, { path: '/api/health' })
  assert.equal(health.status, 200)
  const internal = await rawRequest(gateway.baseUrl, { path: '/api/internal/health' })
  assert.equal(internal.status, 200)
  const login = await rawRequest(gateway.baseUrl, { path: '/api/auth/login' })
  assert.equal(login.status, 404)
  const session = await rawRequest(gateway.baseUrl, { path: '/api/auth/session' })
  assert.equal(session.status, 404)
  const config = loadConfigFromEnv({})
  assert.equal(config.authMode, 'basic')
  assert.equal(config.auth, null)
})

test('private Ollama: authenticated raw SSE, member quota across sessions, admin visibility and allowlist', async (t) => {
  const digest = MODEL_DIGEST
  const calls: string[] = []
  const bodies: string[] = []
  const mock = await startMockServer((req, res, body) => {
    calls.push(`${req.method} ${req.url}`)
    if (req.url === '/api/tags') {
      return sendJsonMock(res, 200, { models: [
        { name: 'other-private-model' },
        { name: MODEL, model: MODEL, digest, details: { family: 'llama', quantization_level: 'Q5_K_M' } },
      ] })
    }
    bodies.push(body)
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.write(JSON.stringify({ model: MODEL, response: ' continuare', done: false }) + '\n')
    res.end(JSON.stringify({ model: MODEL, response: '', done: true, done_reason: 'stop', eval_count: 2 }) + '\n')
  })
  t.after(() => mock.close())
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\rai-${randomUUID()}` : `/tmp/rai-${randomUUID()}.sock`
  const relay = createRelay(PRIVATE_MODEL_POLICIES, true, mock.port)
  relay.listen(path)
  await once(relay, 'listening')
  t.after(() => { relay.close() })
  const fixture = await startAuthFixture(t, { adapter: new PrivateOllamaAdapter(path), config: {
    privateOllama: true, allowedModels: [MODEL_REF], maxOutputTokens: 128, defaultMaxTokens: 128,
  } })
  const post = (cookie: string, csrf: string, model = MODEL_REF, prompt = '  Prefix țară \n', tokens = 8) =>
    rawRequest(fixture.gateway.baseUrl, { path: '/api/completion', method: 'POST', headers: {
      Cookie: cookie, Origin: PUBLIC_ORIGIN, 'X-RAI-CSRF': csrf, 'Content-Type': 'application/json',
    }, body: JSON.stringify({ model, prompt, parameters: { max_new_tokens: tokens } }) })
  assert.equal((await post('', '')).status, 401)
  const { sessionCookie, csrfToken } = await loginSuccess(fixture)
  assert.equal((await post(sessionCookie, 'bad')).status, 403)
  assert.equal((await post(sessionCookie, csrfToken, 'ollama:other')).status, 404)
  assert.equal((await post(sessionCookie, csrfToken, MODEL_REF, 'ș'.repeat(257))).status, 413)
  assert.equal((await post(sessionCookie, csrfToken, MODEL_REF, 'x', 129)).status, 400)
  assert.deepEqual(calls, [])
  const settings = (cookie: string) => rawRequest(fixture.gateway.baseUrl, { path: '/api/settings', headers: { Cookie: cookie } })
  const member = await settings(sessionCookie)
  assert.doesNotMatch(member.body, /adminPolicy|11434|relay.sock|other-private-model/)
  assert.equal(JSON.parse(member.body).modelAvailable, true)
  const list = await rawRequest(fixture.gateway.baseUrl, { path: '/api/models', headers: { Cookie: sessionCookie } })
  assert.doesNotMatch(list.body, /other-private-model/)
  const [model] = JSON.parse(list.body).models
  assert.equal(model.id, MODEL_REF)
  assert.equal(model.revision, digest)
  assert.equal(model.capabilities.chat, false)
  assert.equal(model.resident, null)
  for (let i = 0; i < 6; i++) {
    const response = await post(sessionCookie, csrfToken)
    assert.equal(response.status, 200)
    assert.match(response.body, /event: delta[\s\S]* continuare[\s\S]*event: done/)
  }
  assert.deepEqual(JSON.parse(bodies[0]), { model: MODEL, prompt: '  Prefix țară \n', raw: true, stream: true,
    options: { num_ctx: 1024, num_predict: 8, temperature: 0.7, top_p: 0.9, num_thread: 2 } })
  const second = await loginSuccess(fixture)
  const denied = await post(second.sessionCookie, second.csrfToken)
  assert.equal(denied.status, 429)
  assert.equal(JSON.parse(denied.body).error.code, 'quota_exceeded')
  fixture.state.userId = 9876
  fixture.state.membershipMode = 'active_admin'
  const admin = await loginSuccess(fixture)
  assert.equal(JSON.parse((await settings(admin.sessionCookie)).body).adminPolicy.revision, digest)
  assert.equal((await post(admin.sessionCookie, admin.csrfToken)).status, 200)
  assert.equal(bodies.length, 7)
  assert.ok(calls.every(c => c === 'GET /api/tags' || c === 'POST /api/generate'))
  assert.doesNotMatch(fixture.logs.join('\n'), /Prefix|continuare|gho_test_access_token/)
})


test('private Ollama: default RAI 150M discovery, authorised model switching and per-model limits', async (t) => {
  const calls: string[] = []
  const bodies: string[] = []
  interface TaggedBody { model: string; prompt: string; options: Record<string, unknown> }
  const mock = await startMockServer((req, res, body) => {
    calls.push(`${req.method} ${req.url}`)
    if (req.url === '/api/tags') {
      return sendJsonMock(res, 200, { models: [
        { name: RAI_150M_MODEL, model: RAI_150M_MODEL, digest: RAI_150M_DIGEST, details: { family: 'qwen3', quantization_level: 'F16' } },
        { name: MODEL, model: MODEL, digest: MODEL_DIGEST, details: { family: 'llama', quantization_level: 'Q5_K_M' } },
        { name: 'unapproved:latest', model: 'unapproved:latest', digest: 'f'.repeat(64), details: { family: 'llama', quantization_level: 'Q4_0' } },
      ] })
    }
    const parsed = JSON.parse(body) as TaggedBody
    bodies.push(body)
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.write(JSON.stringify({ model: parsed.model, response: ' continuare', done: false }) + '\n')
    res.end(JSON.stringify({ model: parsed.model, response: '', done: true, done_reason: 'stop', eval_count: 2 }) + '\n')
  })
  t.after(() => mock.close())
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\rai-${randomUUID()}` : `/tmp/rai-${randomUUID()}.sock`
  const relay = createRelay(PRIVATE_MODEL_POLICIES, true, mock.port)
  relay.listen(path)
  await once(relay, 'listening')
  t.after(() => { relay.close() })
  const fixture = await startAuthFixture(t, { adapter: new PrivateOllamaAdapter(path), config: {
    privateOllama: true, allowedModels: [RAI_150M_MODEL_REF, MODEL_REF], maxOutputTokens: 128, defaultMaxTokens: 128,
  } })
  const { sessionCookie, csrfToken } = await loginSuccess(fixture)
  const health = await rawRequest(fixture.gateway.baseUrl, { path: '/api/health', headers: { Cookie: sessionCookie } })
  assert.equal(health.status, 200)
  assert.equal((JSON.parse(health.body) as { defaultCompletionModel: string }).defaultCompletionModel, RAI_150M_MODEL_REF)
  const list = await rawRequest(fixture.gateway.baseUrl, { path: '/api/models', headers: { Cookie: sessionCookie } })
  const listed = JSON.parse(list.body) as { models: Array<{ id: string; label: string; revision: string }>; catalogue: unknown[] }
  assert.deepEqual(listed.models.map(model => model.id), [RAI_150M_MODEL_REF, MODEL_REF])
  assert.equal(listed.models[0].label, 'RAI 150M Base — Experimental')
  assert.equal(listed.models[0].revision, RAI_150M_DIGEST)
  assert.deepEqual(listed.catalogue, [])
  assert.equal(JSON.parse(list.body).models.some((model: { id: string }) => model.id.includes('unapproved')), false)
  const post = (model: string, prompt = '  Prefix țară \n', tokens = 8) =>
    rawRequest(fixture.gateway.baseUrl, { path: '/api/completion', method: 'POST', headers: {
      Cookie: sessionCookie, Origin: PUBLIC_ORIGIN, 'X-RAI-CSRF': csrfToken, 'Content-Type': 'application/json',
    }, body: JSON.stringify({ model, prompt, parameters: { max_new_tokens: tokens } }) })
  assert.equal((await post('ollama:unapproved:latest')).status, 404)
  assert.equal((await post(RAI_150M_MODEL_REF, 'ș'.repeat(257))).status, 413)
  const first = await post(RAI_150M_MODEL_REF)
  assert.equal(first.status, 200)
  assert.match(first.body, /event: delta[\s\S]* continuare[\s\S]*event: done/)
  assert.deepEqual(JSON.parse(bodies[0]), { model: RAI_150M_MODEL, prompt: '  Prefix țară \n', raw: true, stream: true,
    options: { num_ctx: 1024, num_predict: 8, temperature: 0.7, top_p: 0.9, num_thread: 2 } })
  const second = await post(MODEL_REF, 'Alt prefix ')
  assert.equal(second.status, 200)
  assert.deepEqual(JSON.parse(bodies[1]), { model: MODEL, prompt: 'Alt prefix ', raw: true, stream: true,
    options: { num_ctx: 1024, num_predict: 8, temperature: 0.7, top_p: 0.9, num_thread: 2 } })
  fixture.state.userId = 9876
  fixture.state.membershipMode = 'active_admin'
  const admin = await loginSuccess(fixture)
  const settings = await rawRequest(fixture.gateway.baseUrl, { path: '/api/settings', headers: { Cookie: admin.sessionCookie } })
  const adminPolicy = (JSON.parse(settings.body) as { adminPolicy: { model: string; revision: string } }).adminPolicy
  assert.equal(adminPolicy.model, RAI_150M_MODEL_REF)
  assert.equal(adminPolicy.revision, RAI_150M_DIGEST)
  assert.equal(bodies.length, 2)
  assert.ok(calls.every(call => call === 'GET /api/tags' || call === 'POST /api/generate'))
  assert.doesNotMatch(fixture.logs.join('\n'), /Prefix|continuare|gho_test_access_token/)
})
