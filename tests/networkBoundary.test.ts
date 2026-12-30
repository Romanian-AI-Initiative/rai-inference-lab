import assert from 'node:assert/strict'
import test from 'node:test'
import {
  GATEWAY_STREAM_PATHS,
  isRedirectResponse,
  isRedirectStatus,
  isLoopbackHostname,
  LOCAL_FETCH_REDIRECT,
  resolveGatewayQueryUrl,
  validateGatewayBaseUrl,
  validateGatewayRequestTarget,
  validateLocalEndpointUrl,
  validateLocalHttpUrl,
  validateLocalOrigin,
  validateLoopbackDocumentOrigin,
} from '../src/lib/networkBoundary.ts'
test('local URL validator accepts loopback http origins with explicit ports and normalises paths', () => {
  for (const raw of ['http://127.0.0.1:8787', 'http://localhost:8787/', 'http://[::1]:8787', 'http://127.0.0.1:1234/v1/']) {
    const result = validateLocalHttpUrl(raw, { allowedPaths: raw.includes('/v1') ? ['/v1'] : ['/'] })
    assert.equal(result.ok, true, raw)
    if (result.ok) {
      assert.ok(result.normalised.startsWith('http://'))
      assert.equal(result.normalised.includes('?'), false)
      assert.equal(result.normalised.endsWith('/'), false)
      assert.equal(result.origin.startsWith('http://'), true)
    }
  }
  const gateway = validateGatewayBaseUrl('http://localhost:8787/')
  assert.deepEqual(gateway, { ok: true, baseUrl: 'http://localhost:8787' })
  const v6 = validateGatewayBaseUrl('http://[::1]:8787')
  assert.deepEqual(v6, { ok: true, baseUrl: 'http://[::1]:8787' })
  assert.equal(validateLocalEndpointUrl('http://127.0.0.1:1234/api/v0/models').ok, true)
})

test('local URL validator rejects non-loopback hosts, credentials, unsupported schemes, paths and queries', () => {
  const rejected = [
    'http://example.com:8787',
    'http://192.168.1.10:8787',
    'http://0.0.0.0:8787',
    'http://127.0.0.1.evil.example:8787',
    'https://127.0.0.1:8787',
    'file:///etc/passwd',
    'ftp://127.0.0.1:8787',
    'not a url',
    '//127.0.0.1:8787',
    'http://user:pass@127.0.0.1:8787',
    'http://@127.0.0.1:8787',
    'http://127.0.0.1:8787?x=1',
    'http://127.0.0.1:8787?',
    'http://127.0.0.1:8787#frag',
    'http://127.0.0.1:8787#',
    'http://127.0.0.1',
    'http://127.0.0.1:80',
    'http://127.0.0.1:0',
    'http://127.0.0.1:70000',
    ' http://127.0.0.1:8787',
    'http://127.0.0.1:8787 ',
    'http://127.0.0.1:8787\\evil',
    'http://127.0.0.1:8787/api//health',
    'http://127.1:4040',
    'http://2130706433:4040',
    'http://localhost.:4040',
    'http://127.0.0.1:4040/a/..',
    'http://127.0.0.1:4040/a/%2e%2e',
    'http:///@127.0.0.1:4040',
    'http://127.0.0.1:4040//',
    'http://127.0.0.1@review.invalid:4040',
    'http://review.invalid@127.0.0.1:4040',
  ]
  for (const raw of rejected) {
    assert.equal(validateLocalHttpUrl(raw, { allowedPaths: 'any' }).ok, false, raw)
  }
  for (const raw of [
    'http://127.0.0.1:1234/admin',
    'http://127.0.0.1:1234/v1/../../admin',
    'http://127.0.0.1:1234/v1/%2e%2e/admin',
    'http://127.0.0.1:1234/v1?x=1',
  ]) {
    assert.equal(validateLocalHttpUrl(raw, { allowedPaths: ['/v1'] }).ok, false, raw)
  }
  assert.equal(validateGatewayBaseUrl('http://127.0.0.1:8787/api').ok, false)
  assert.equal(validateGatewayBaseUrl('http://localhost:8787?x=1').ok, false)
  assert.equal(validateGatewayBaseUrl('http://user:pass@127.0.0.1:8787').ok, false)
  assert.equal(isLoopbackHostname('127.0.0.1'), true)
  assert.equal(isLoopbackHostname('example.com'), false)
})

test('local origin validator preserves the explicit localhost/127.0.0.1 origin policy', () => {
  assert.deepEqual(validateLocalOrigin('http://localhost:4180/'), { ok: true, origin: 'http://localhost:4180' })
  assert.deepEqual(validateLocalOrigin('http://127.0.0.1:4173'), { ok: true, origin: 'http://127.0.0.1:4173' })
  for (const raw of [
    'http://evil.example:4180',
    'https://localhost:4180',
    'http://localhost',
    'http://localhost:4180/path',
    'http://localhost:4180?x=1',
    'http://localhost:4180#x',
    'http://user:pass@localhost:4180',
    'http://*:4180',
    'http://[::1]:4180',
  ]) {
    assert.equal(validateLocalOrigin(raw).ok, false, raw)
  }
})

test('gateway request target validator allows only the contract API paths and verified document origins', () => {
  const loopbackOrigin = { documentOrigin: 'http://127.0.0.1:4173' }
  for (const target of ['/api/chat', '/api/completion', '/api/lab/run']) {
    assert.deepEqual(validateGatewayRequestTarget(target, GATEWAY_STREAM_PATHS, loopbackOrigin), {
      ok: true,
      target: `http://127.0.0.1:4173${target}`,
    })
  }
  const absolute = validateGatewayRequestTarget('http://127.0.0.1:8787/api/lab/run')
  assert.equal(absolute.ok, true)
  if (absolute.ok) assert.equal(absolute.target, 'http://127.0.0.1:8787/api/lab/run')
  assert.equal(validateGatewayRequestTarget('http://localhost:8787/api/chat').ok, true)
  assert.equal(validateGatewayRequestTarget('/api/chat').ok, false)

  for (const target of [
    'http://example.com/api/chat',
    'https://127.0.0.1:8787/api/chat',
    'http://user:pass@127.0.0.1:8787/api/chat',
    'http://127.0.0.1:8787/api/runs',
    'http://127.0.0.1:8787/api/chat?x=1',
    '//evil.example/api/chat',
    '/api/runs',
    '/api/chat?x=1',
    '/api/chat#x',
    '/api\\chat',
    '',
    'http://127.0.0.1:8787/api/chat/../runs',
    'http://127.0.0.1:8787/api/chat/',
  ]) {
    assert.equal(validateGatewayRequestTarget(target, GATEWAY_STREAM_PATHS, loopbackOrigin).ok, false, target)
  }
  assert.deepEqual([...GATEWAY_STREAM_PATHS], ['/api/chat', '/api/completion', '/api/lab/run'])
})

test('Effective browser document origin must be loopback and is validated before relative requests', () => {
  assert.equal(validateLoopbackDocumentOrigin('http://127.0.0.1:4173').ok, true)
  assert.equal(validateLoopbackDocumentOrigin('http://localhost:4173').ok, true)
  for (const origin of ['http://review.invalid:4040', 'https://127.0.0.1:4173', 'null', '', 'file://']) {
    assert.equal(validateLoopbackDocumentOrigin(origin).ok, false, origin)
  }
  for (const documentOrigin of ['http://review.invalid:4040', 'null', '', null]) {
    const result = validateGatewayRequestTarget('/api/chat', GATEWAY_STREAM_PATHS, { documentOrigin })
    assert.equal(result.ok, false, String(documentOrigin))
    if (!result.ok) assert.match(result.reason, /Document origin|Relative gateway requests/)
  }
  const resolved = validateGatewayRequestTarget('/api/chat', GATEWAY_STREAM_PATHS, {
    documentOrigin: 'http://localhost:4173',
  })
  assert.deepEqual(resolved, { ok: true, target: 'http://localhost:4173/api/chat' })
  assert.equal(
    validateGatewayRequestTarget('http://127.0.0.1:8787/api/chat', GATEWAY_STREAM_PATHS, {
      documentOrigin: 'http://review.invalid:4040',
    }).ok,
    false,
  )
})

test('Typed comparison URL builder requires loopback origin and validates query parameters', () => {
  const loopback = { documentOrigin: 'http://localhost:4173' }
  const built = resolveGatewayQueryUrl('/api/runs/compare', { ids: 'a,b c' }, ['/api/runs/compare'], loopback)
  assert.equal(built.ok, true)
  if (built.ok) {
    assert.equal(built.target, 'http://localhost:4173/api/runs/compare?ids=a%2Cb+c')
  }
  assert.equal(resolveGatewayQueryUrl('/api/runs/compare', { ids: 'a' }, ['/api/runs/compare'], { documentOrigin: 'http://review.invalid:4040' }).ok, false)
  assert.equal(resolveGatewayQueryUrl('/api/runs/compare', { ids: 'a' }, ['/api/runs/compare'], { documentOrigin: null }).ok, false)
  assert.equal(resolveGatewayQueryUrl('/api/runs/other', { ids: 'a' }, ['/api/runs/compare'], loopback).ok, false)
  assert.equal(resolveGatewayQueryUrl('/api/runs/compare', { 'bad name': 'a' }, ['/api/runs/compare'], loopback).ok, false)
  assert.equal(resolveGatewayQueryUrl('/api/runs/compare', { ids: 'a\u0000b' }, ['/api/runs/compare'], loopback).ok, false)
})

test('redirect helpers detect redirect statuses and manual redirect responses', () => {
  assert.equal(LOCAL_FETCH_REDIRECT, 'manual')
  for (const status of [300, 301, 302, 303, 307, 308]) {
    assert.equal(isRedirectStatus(status), true, String(status))
  }
  for (const status of [200, 204, 299, 400, 404, 500]) {
    assert.equal(isRedirectStatus(status), false, String(status))
  }
  assert.equal(isRedirectResponse({ status: 302, type: 'default' } as Response), true)
  assert.equal(isRedirectResponse({ status: 0, type: 'opaqueredirect' } as Response), true)
  assert.equal(isRedirectResponse({ status: 200, type: 'basic' } as Response), false)
})
