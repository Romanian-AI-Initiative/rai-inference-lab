/**
 * Central local-only network boundary .
 *
 * Every outbound gateway/provider request in this repository must pass through
 * these validators:
 * - loopback http URLs only with canonical raw syntax (exact loopback host
 * literal, explicit port, no credentials/query/fragments, clean paths);
 * - browser relative API paths require a verified loopback document origin and
 * are resolved and validated as absolute URLs at this single boundary;
 * - Node outbound local transport uses direct node:http (see directTransport)
 * rather than ambient fetch proxy routing;
 * - fetch helpers must use `LOCAL_FETCH_REDIRECT` ('manual'); redirects are
 * never followed and are reported as failures.
 */

export const LOOPBACK_HOSTNAMES = ['127.0.0.1', 'localhost', '[::1]'] as const

export interface LocalUrlPolicy {
 /** Exact allowed normalised pathnames, or 'any' (default) for any clean path. */
  allowedPaths?: readonly string[] | 'any'
 /** Exact allowed lowercase hostnames. Defaults to all loopback hostnames. */
  allowedHostnames?: readonly string[]
}

export type LocalUrlValidation =
  | {
      ok: true
      url: URL
      normalised: string
      origin: string
      hostname: string
      port: number
      pathname: string
    }
  | { ok: false; reason: string }

export type GatewayBaseValidation =
  | { ok: true; baseUrl: string }
  | { ok: false; reason: string }

export type OriginValidation =
  | { ok: true; origin: string }
  | { ok: false; reason: string }

export type RequestTargetValidation =
  | { ok: true; target: string }
  | { ok: false; reason: string }

export interface DocumentOriginContext {
 /** Explicit effective document origin (tests/Node); defaults to globalThis.location.origin. */
  documentOrigin?: string | null
 /** Explicit deployment public origin (tests/Node); defaults to the runtime deployment config. */
  publicOrigin?: string | null
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]'
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function hasControlOrWhitespace(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    const char = value[index]
    if (code <= 0x1f || code === 0x7f || char.trim() === '') return true
  }
  return false
}

function normalisePathname(pathname: string): string {
  if (pathname === '') return '/'
  const trimmed = pathname.replace(/\/+$/, '')
  return trimmed === '' ? '/' : trimmed
}

function fail(reason: string): { ok: false; reason: string } {
  return { ok: false, reason }
}

const RAW_AUTHORITY_PATTERN = /^(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/i

/**
 * Validates an absolute local http URL against the supplied policy using
 * canonical raw syntax before URL normalisation. Non-canonical numeric forms
 * (for example 127.1 or decimal IPv4), dot segments, encoded separators and
 * empty-userinfo forms are rejected rather than normalised into acceptance.
 */
export function validateLocalHttpUrl(raw: string, policy: LocalUrlPolicy = {}): LocalUrlValidation {
  if (typeof raw !== 'string') return fail('URL must be a string.')
  if (raw === '' || raw !== raw.trim()) {
    return fail('URL must not be empty or contain surrounding whitespace.')
  }
  if (hasControlOrWhitespace(raw)) {
    return fail('URL must not contain whitespace or control characters.')
  }
  if (raw.startsWith('//')) return fail('Scheme-relative URLs are not allowed.')
  if (raw.includes('\\')) return fail('Backslashes are not allowed in URLs.')
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw)
  if (schemeMatch === null) return fail('URL must be an absolute http:// URL.')
  if (schemeMatch[1].toLowerCase() !== 'http') {
    return fail('Only http:// loopback URLs are allowed.')
  }
  const afterScheme = raw.slice(schemeMatch[0].length)
  if (afterScheme.includes('?') || afterScheme.includes('#')) {
    return fail('Query strings and fragments are not allowed.')
  }
  const authorityEnd = afterScheme.search(/[/?#]/)
  const rawAuthority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd)
  if (rawAuthority.includes('@')) return fail('Credentials in URLs are not allowed.')
  const authorityMatch = RAW_AUTHORITY_PATTERN.exec(rawAuthority)
  if (authorityMatch === null) {
    return fail(
      'URL host and port must use canonical loopback syntax (127.0.0.1, localhost or [::1] with an explicit port).',
    )
  }
  const rawHost = authorityMatch[1].toLowerCase()
  const rawPort = Number(authorityMatch[2])
  if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) return fail('Invalid port.')
  const rawPath = authorityEnd === -1 ? '' : afterScheme.slice(authorityEnd)
  const rawPathname = rawPath === '' ? '/' : rawPath
  if (!rawPathname.startsWith('/')) return fail('Unsupported URL path form.')
  if (rawPathname.includes('//')) return fail('Unsupported path form (double slash).')
  for (const segment of rawPathname.split('/')) {
    if (segment === '') continue
    let decoded: string
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      return fail('Unsupported path encoding.')
    }
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      hasControlChar(decoded)
    ) {
      return fail('Unsupported path form.')
    }
  }
  const allowedHostnames = (policy.allowedHostnames ?? LOOPBACK_HOSTNAMES).map((host) =>
    host.toLowerCase(),
  )
  if (!allowedHostnames.includes(rawHost)) {
    return fail('Host must be a loopback address (127.0.0.1, localhost or [::1]).')
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return fail('Invalid URL.')
  }
  if (
    url.protocol !== 'http:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    return fail('Unsupported URL components.')
  }
  const hostname = url.hostname.toLowerCase()
  if (hostname !== rawHost || Number(url.port) !== rawPort) {
    return fail('URL host or port syntax is not canonical.')
  }
  const pathname = normalisePathname(rawPathname)
  if (policy.allowedPaths !== undefined && policy.allowedPaths !== 'any') {
    const allowed = policy.allowedPaths.map((path) => normalisePathname(path))
    if (!allowed.includes(pathname)) {
      return fail(`Path must be one of: ${allowed.join(', ')}.`)
    }
  }
  const origin = `http://${hostname}:${rawPort}`
  const normalised = `${origin}${pathname === '/' ? '' : pathname}`
  return { ok: true, url, normalised, origin, hostname, port: rawPort, pathname }
}

/** Validates a local gateway base override: loopback http root URL only. */
export function validateGatewayBaseUrl(raw: string): GatewayBaseValidation {
  const result = validateLocalHttpUrl(raw, { allowedPaths: ['/'] })
  return result.ok ? { ok: true, baseUrl: result.normalised } : result
}

/** Validates a complete local endpoint URL (any clean path by default). */
export function validateLocalEndpointUrl(
  raw: string,
  allowedPaths: readonly string[] | 'any' = 'any',
): LocalUrlValidation {
  return validateLocalHttpUrl(raw, { allowedPaths })
}

/**
 * Validates an allowed browser origin: explicit http loopback origin with
 * explicit port, no path/query/hash/credentials. Hostnames default to
 * localhost and 127.0.0.1 (existing gateway origin policy).
 */
export function validateLocalOrigin(
  raw: string,
  allowedHostnames: readonly string[] = ['localhost', '127.0.0.1'],
): OriginValidation {
  const result = validateLocalHttpUrl(raw, { allowedPaths: ['/'], allowedHostnames })
  if (!result.ok) return result
  return { ok: true, origin: result.origin }
}

/**
 * Validates an explicit public deployment origin: a canonical https:// origin
 * with an optional explicit port and no credentials, path, query, fragment or
 * wildcard. Only the opt-in container deployment mode uses this validator;
 * local loopback origins remain governed by validateLocalOrigin and
 * validateLoopbackDocumentOrigin.
 */
export function validatePublicOrigin(raw: string): OriginValidation {
  if (typeof raw !== 'string' || raw === '' || raw !== raw.trim()) {
    return fail('Public origin must be a non-empty canonical https:// origin.')
  }
  if (hasControlOrWhitespace(raw)) return fail('Public origin must not contain whitespace.')
  if (raw.includes('\\') || raw.startsWith('//')) {
    return fail('Public origin must be a canonical https:// origin.')
  }
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw)
  if (schemeMatch === null || schemeMatch[1].toLowerCase() !== 'https') {
    return fail('Public origin must use https://.')
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return fail('Public origin is not a valid URL.')
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    (url.pathname !== '/' && url.pathname !== '')
  ) {
    return fail('Public origin must not include credentials, a path, a query or a fragment.')
  }
  if (url.hostname === '' || url.hostname.includes('*')) {
    return fail('Public origin must name exactly one host.')
  }
  if (raw !== url.origin && raw !== `${url.origin}/`) {
    return fail('Public origin must be a canonical https:// origin (lowercase host, no default port).')
  }
  return { ok: true, origin: url.origin }
}

function deploymentRuntimeConfig(): Record<string, unknown> | null {
  const raw = (globalThis as { __RAI_DEPLOYMENT_CONFIG__?: unknown }).__RAI_DEPLOYMENT_CONFIG__
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  return raw as Record<string, unknown>
}

/**
 * Opt-in deployment origin injected at container startup through the
 * same-origin /rai-deploy-config.js runtime script. Missing, malformed or
 * legacy configuration fails closed to null, preserving loopback-only
 * behaviour for local builds and development.
 */
export function configuredPublicOrigin(): string | null {
  const config = deploymentRuntimeConfig()
  if (config === null) return null
  const raw = config.publicOrigin
  if (typeof raw !== 'string') return null
  const result = validatePublicOrigin(raw)
  return result.ok ? result.origin : null
}

/** True only for a clean https URL on the explicitly configured deployment origin. */
export function isConfiguredDeploymentUrl(raw: string): boolean {
  const origin = configuredPublicOrigin()
  if (origin === null) return false
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  return (
    url.protocol === 'https:' &&
    url.origin === origin &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === ''
  )
}

/** Validates the effective browser document origin for local-only API usage. */
export function validateLoopbackDocumentOrigin(origin: string): OriginValidation {
  if (typeof origin !== 'string' || origin === '' || origin === 'null') {
    return fail('Document origin is not a valid loopback origin.')
  }
  const result = validateLocalHttpUrl(origin, { allowedPaths: ['/'] })
  if (!result.ok) {
    return fail(`Document origin is not a loopback http origin: ${result.reason}`)
  }
  return { ok: true, origin: result.origin }
}

function effectiveDocumentOrigin(context: DocumentOriginContext = {}): string | null {
  if (Object.prototype.hasOwnProperty.call(context, 'documentOrigin')) {
    return typeof context.documentOrigin === 'string' && context.documentOrigin !== ''
      ? context.documentOrigin
      : null
  }
  const location = (globalThis as { location?: { origin?: unknown } }).location
  return typeof location?.origin === 'string' && location.origin !== '' ? location.origin : null
}

function effectivePublicOrigin(context: DocumentOriginContext): string | null {
  if (Object.prototype.hasOwnProperty.call(context, 'publicOrigin')) {
    const raw = context.publicOrigin
    if (typeof raw !== 'string') return null
    const result = validatePublicOrigin(raw)
    return result.ok ? result.origin : null
  }
  return configuredPublicOrigin()
}

function canonicalDocumentOrigin(raw: string): string | null {
  try {
    const url = new URL(raw)
    return url.origin === raw ? url.origin : null
  } catch {
    return null
  }
}

type VerifiedDocumentOrigin =
  | { ok: true; origin: string; deployment: boolean }
  | { ok: false; reason: string }

/**
 * The effective document origin must either be a verified loopback http
 * origin (local mode, unchanged) or exactly equal the explicitly configured
 * public https deployment origin. The latter is only ever armed by the
 * container runtime config; otherwise it is null and fails closed.
 */
function verifyDocumentOrigin(
  documentOriginRaw: string | null,
  context: DocumentOriginContext,
): VerifiedDocumentOrigin {
  if (documentOriginRaw === null) {
    return { ok: false, reason: 'Relative gateway requests require a verified loopback document origin.' }
  }
  const loopback = validateLoopbackDocumentOrigin(documentOriginRaw)
  if (loopback.ok) {
    return { ok: true, origin: loopback.origin, deployment: false }
  }
  const publicOrigin = effectivePublicOrigin(context)
  if (publicOrigin === null) {
    // Local mode: return the original loopback-validator failure unchanged.
    return loopback
  }
  if (canonicalDocumentOrigin(documentOriginRaw) === publicOrigin) {
    return { ok: true, origin: publicOrigin, deployment: true }
  }
  return {
    ok: false,
    reason: 'Document origin is neither a loopback origin nor the configured public deployment origin.',
  }
}

export const GATEWAY_STREAM_PATHS = ['/api/chat', '/api/completion', '/api/lab/run'] as const

/**
 * Validates a gateway request target at a single boundary.
 * - The effective document origin (when present) must be a loopback http origin.
 * - Relative API paths require a verified loopback document origin and are
 * resolved to an absolute URL that is validated against the allowed paths.
 * - Absolute paths are validated as canonical loopback http URLs.
 * - Node transport must be direct (no unexcluded environment proxy routing).
 */
export function validateGatewayRequestTarget(
  target: string,
  allowedPaths: readonly string[] = GATEWAY_STREAM_PATHS,
  context: DocumentOriginContext = {},
): RequestTargetValidation {
  if (typeof target !== 'string' || target === '') return fail('Request target is empty.')
  const documentOriginRaw = effectiveDocumentOrigin(context)
  let verifiedOrigin: string | null = null
  let deploymentMode = false
  if (documentOriginRaw !== null) {
    const originCheck = verifyDocumentOrigin(documentOriginRaw, context)
    if (!originCheck.ok) return originCheck
    verifiedOrigin = originCheck.origin
    deploymentMode = originCheck.deployment
  }
  let resolved: string
  if (target.startsWith('/')) {
    if (target.startsWith('//')) return fail('Scheme-relative request targets are not allowed.')
    if (target.includes('\\') || hasControlOrWhitespace(target)) {
      return fail('Unsupported request target.')
    }
    if (target.includes('?') || target.includes('#')) {
      return fail('Query strings and fragments are not allowed in gateway request targets.')
    }
    if (!allowedPaths.includes(target)) {
      return fail(`Request path must be one of: ${allowedPaths.join(', ')}.`)
    }
    if (verifiedOrigin === null) {
      return fail('Relative gateway requests require a verified loopback document origin.')
    }
    resolved = `${verifiedOrigin}${target}`
  } else {
    if (deploymentMode) {
      return fail('Deployment gateway requests must use relative same-origin API paths.')
    }
    resolved = target
  }
  if (deploymentMode) {
    // Relative path already passed the strict path checks above; absolute
    // https targets are never accepted. Same-origin is enforced by construction.
    return { ok: true, target: resolved }
  }
  const result = validateLocalHttpUrl(resolved, { allowedPaths })
  if (!result.ok) return result
  if (result.url.pathname !== result.pathname) {
    return fail('Request path must use its canonical form without trailing slashes.')
  }
  if (verifiedOrigin !== null && result.origin !== verifiedOrigin) {
    return fail('Resolved request origin does not match the verified document origin.')
  }
  return { ok: true, target: result.normalised }
}

/**
 * Builds and validates a same-origin gateway URL with explicit typed query
 * parameters (used for the runs comparison endpoint). Requires a verified
 * loopback document origin; query parameter names and values are type-checked.
 */
export function resolveGatewayQueryUrl(
  path: string,
  params: Readonly<Record<string, string>>,
  allowedPaths: readonly string[],
  context: DocumentOriginContext = {},
): RequestTargetValidation {
  const documentOriginRaw = effectiveDocumentOrigin(context)
  if (documentOriginRaw === null) {
    return fail('Query gateway requests require a verified loopback document origin.')
  }
  const originCheck = verifyDocumentOrigin(documentOriginRaw, context)
  if (!originCheck.ok) return originCheck
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    path.includes('\\') ||
    path.includes('?') ||
    path.includes('#') ||
    hasControlOrWhitespace(path)
  ) {
    return fail('Unsupported request path.')
  }
  if (!allowedPaths.includes(path)) {
    return fail(`Request path must be one of: ${allowedPaths.join(', ')}.`)
  }
  if (!originCheck.deployment) {
    const baseCheck = validateLocalHttpUrl(`${originCheck.origin}${path}`, { allowedPaths })
    if (!baseCheck.ok) return baseCheck
  }
  const url = new URL(`${originCheck.origin}${path}`)
  for (const [key, value] of Object.entries(params)) {
    if (!/^[a-z][a-zA-Z0-9_]*$/.test(key)) return fail('Invalid query parameter name.')
    if (typeof value !== 'string' || hasControlChar(value)) return fail('Invalid query parameter value.')
    url.searchParams.set(key, value)
  }
  return { ok: true, target: url.toString() }
}

/** Fetch redirect mode used everywhere: redirects are reported, never followed. */
export const LOCAL_FETCH_REDIRECT = 'manual' as const

export function isRedirectStatus(status: number): boolean {
  return Number.isInteger(status) && status >= 300 && status < 400
}

export function isRedirectResponse(response: Response): boolean {
  return response.type === 'opaqueredirect' || isRedirectStatus(response.status)
}

export const REDIRECT_BLOCKED_MESSAGE = 'Redirects are not permitted on local-only requests.'
