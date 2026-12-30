/**
 * Cookie helpers for the GitHub OAuth deployment mode.
 *
 * All cookies use the __Host- prefix, Path=/, Secure and SameSite=Lax, with
 * no Domain attribute, so they are bound to the exact HTTPS origin. Session
 * and OAuth state cookies are HttpOnly; the CSRF cookie is readable by the
 * same-origin application script (double-submit alongside the session-bound
 * token required by the gateway on state-changing requests).
 */

export const SESSION_COOKIE = '__Host-rai_session'
export const STATE_COOKIE = '__Host-rai_oauth_state'
export const CSRF_COOKIE = '__Host-rai_csrf'

export interface CookieOptions {
  maxAgeSeconds: number
  httpOnly: boolean
}

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {}
  if (typeof header !== 'string' || header === '') return result
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator <= 0) continue
    const name = part.slice(0, separator).trim()
    const rawValue = part.slice(separator + 1).trim()
    if (name === '' || Object.prototype.hasOwnProperty.call(result, name)) continue
    try {
      result[name] = decodeURIComponent(rawValue)
    } catch {
      result[name] = rawValue
    }
  }
  return result
}

export function buildCookie(name: string, value: string, options: CookieOptions): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`,
    'Secure',
    'SameSite=Lax',
  ]
  if (options.httpOnly) parts.push('HttpOnly')
  return parts.join('; ')
}

export function buildClearCookie(name: string): string {
  return `${name}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; SameSite=Lax; HttpOnly`
}
