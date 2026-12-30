import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clearCsrfToken,
  fetchAuthSession,
  getCsrfHeaders,
  logoutAuth,
  parseAuthSession,
  rememberCsrfToken,
} from '../src/lib/authClient.ts'

function withGlobal<T>(name: string, value: unknown, fn: () => T): T {
  const target = globalThis as Record<string, unknown>
  const had = Object.prototype.hasOwnProperty.call(target, name)
  const previous = target[name]
  Object.defineProperty(target, name, { value, configurable: true, writable: true })
  try {
    return fn()
  } finally {
    if (had) Object.defineProperty(target, name, { value: previous, configurable: true, writable: true })
    else delete target[name]
  }
}

test('parseAuthSession accepts only well-formed session payloads', () => {
  assert.deepEqual(parseAuthSession({ authRequired: true, authenticated: false }), {
    authRequired: true,
    authenticated: false,
    login: null,
    expiresAt: null,
    csrfToken: null,
  })
  const valid = {
    authRequired: true,
    authenticated: true,
    login: 'octocat',
    expiresAt: '2026-12-30T20:00:00.000Z',
    csrfToken: 'csrf-token',
  }
  assert.deepEqual(parseAuthSession(valid), valid)
  assert.equal(parseAuthSession(null), null)
  assert.equal(parseAuthSession([]), null)
  assert.equal(parseAuthSession({ authenticated: true }), null)
  assert.equal(parseAuthSession({ authRequired: true, authenticated: true, login: 'octocat' }), null)
  assert.equal(
    parseAuthSession({ authRequired: true, authenticated: true, login: 'octocat', expiresAt: 'x', csrfToken: '' }),
    null,
  )
})

test('CSRF headers come from the remembered session token or the __Host-rai_csrf cookie', () => {
  clearCsrfToken()
  assert.deepEqual(getCsrfHeaders(), {})
  rememberCsrfToken('memory-token')
  assert.deepEqual(getCsrfHeaders(), { 'X-RAI-CSRF': 'memory-token' })
  clearCsrfToken()
  withGlobal('document', { cookie: 'theme=dark; __Host-rai_csrf=cookie%2Dtoken' }, () => {
    assert.deepEqual(getCsrfHeaders(), { 'X-RAI-CSRF': 'cookie-token' })
  })
  withGlobal('document', { cookie: 'other=1' }, () => {
    assert.deepEqual(getCsrfHeaders(), {})
  })
  withGlobal('document', { cookie: '__Host-rai_csrf=%E0%A4%A' }, () => {
    assert.deepEqual(getCsrfHeaders(), {})
  })
})

test('fetchAuthSession parses the session and remembers the CSRF token', async () => {
  clearCsrfToken()
  const originalFetch = globalThis.fetch
  const calls: Array<{ url: string; method: string | undefined }> = []
  const target = globalThis as Record<string, unknown>
  target.location = { origin: 'http://127.0.0.1:4173' }
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method })
    return new Response(
      JSON.stringify({
        authRequired: true,
        authenticated: true,
        login: 'octocat',
        expiresAt: '2026-12-30T20:00:00.000Z',
        csrfToken: 'session-csrf',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }) as typeof fetch
  try {
    const session = await fetchAuthSession()
    assert.equal(session?.authenticated, true)
    assert.equal(session?.login, 'octocat')
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.url, 'http://127.0.0.1:4173/api/auth/session')
    assert.equal(calls[0]?.method, 'GET')
    assert.deepEqual(getCsrfHeaders(), { 'X-RAI-CSRF': 'session-csrf' })
  } finally {
    globalThis.fetch = originalFetch
    delete target.location
    clearCsrfToken()
  }
})

test('fetchAuthSession returns null for 404 and malformed payloads without throwing', async () => {
  clearCsrfToken()
  const originalFetch = globalThis.fetch
  const target = globalThis as Record<string, unknown>
  target.location = { origin: 'http://127.0.0.1:4173' }
  try {
    globalThis.fetch = (async () => new Response('{"error":{"code":"not_found"}}', { status: 404 })) as typeof fetch
    assert.equal(await fetchAuthSession(), null)
    globalThis.fetch = (async () => new Response('not json', { status: 200 })) as typeof fetch
    assert.equal(await fetchAuthSession(), null)
    globalThis.fetch = (async () => {
      throw new Error('network down')
    }) as typeof fetch
    assert.equal(await fetchAuthSession(), null)
  } finally {
    globalThis.fetch = originalFetch
    delete target.location
    clearCsrfToken()
  }
})

test('logoutAuth posts with the CSRF header, clears the token, and fails closed', async () => {
  clearCsrfToken()
  rememberCsrfToken('logout-csrf')
  const originalFetch = globalThis.fetch
  const target = globalThis as Record<string, unknown>
  target.location = { origin: 'http://127.0.0.1:4173' }
  const calls: Array<{ url: string; method: string | undefined; headers: Record<string, string>; body: unknown }> = []
  try {
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body,
      })
      return new Response('{"loggedOut":true}', { status: 200 })
    }) as typeof fetch
    assert.equal(await logoutAuth(), true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.url, 'http://127.0.0.1:4173/api/auth/logout')
    assert.equal(calls[0]?.method, 'POST')
    assert.equal(calls[0]?.headers['X-RAI-CSRF'], 'logout-csrf')
    assert.equal(calls[0]?.headers['Content-Type'], 'application/json')
    assert.equal(calls[0]?.body, '{}')
    assert.deepEqual(getCsrfHeaders(), {})

    rememberCsrfToken('logout-csrf-2')
    globalThis.fetch = (async () => new Response('{"error":{"code":"csrf_invalid"}}', { status: 403 })) as typeof fetch
    assert.equal(await logoutAuth(), false)
    assert.deepEqual(getCsrfHeaders(), { 'X-RAI-CSRF': 'logout-csrf-2' })
  } finally {
    globalThis.fetch = originalFetch
    delete target.location
    clearCsrfToken()
  }
})
