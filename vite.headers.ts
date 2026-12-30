/**
 * Security headers for the production preview server (private demonstration).
 * CSP allows only same-origin scripts/connections, images and inline style
 * attributes (used by the approved slider fill); no framing, objects or forms
 * to other origins are permitted. Dev server headers are intentionally not set
 * so Vite HMR remains functional; the gateway has its own API header set.
 */
export const PREVIEW_SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
}
