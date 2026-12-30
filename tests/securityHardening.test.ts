import assert from 'node:assert/strict'
import test from 'node:test'
import { PREVIEW_SECURITY_HEADERS } from '../vite.headers.ts'

test('preview security headers enforce same-origin CSP, no framing and no external resources', () => {
  const csp = PREVIEW_SECURITY_HEADERS['Content-Security-Policy']
  assert.ok(csp)
  for (const directive of [
    "default-src 'self'",
    "script-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ]) {
    assert.ok(csp.includes(directive), directive)
  }
  assert.equal(/script-src[^;]*\*/.test(csp), false)
  assert.equal(/script-src[^;]*unsafe-inline/.test(csp), false)
  assert.equal(/script-src[^;]*unsafe-eval/.test(csp), false)
  assert.equal(PREVIEW_SECURITY_HEADERS['X-Frame-Options'], 'DENY')
  assert.equal(PREVIEW_SECURITY_HEADERS['X-Content-Type-Options'], 'nosniff')
  assert.equal(PREVIEW_SECURITY_HEADERS['Referrer-Policy'], 'no-referrer')
  assert.match(PREVIEW_SECURITY_HEADERS['Permissions-Policy'], /camera=\(\)/)
})
