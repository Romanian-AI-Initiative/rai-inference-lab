/**
 * Minimal GitHub OAuth App client used by the authentication service.
 *
 * Endpoints are fixed production URLs by default; tests may inject local
 * endpoints. Access tokens, client secrets and authorisation codes are never
 * logged or included in returned error values. Responses are size-bounded and
 * redirects are never followed.
 */

export const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize'
export const DEFAULT_GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token'
export const DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com'
export const GITHUB_OAUTH_SCOPE = 'read:org'

export interface GitHubUser {
  id: number
  login: string
}

export interface ExchangeCodeInput {
  code: string
  clientId: string
  clientSecret: string
  redirectUri: string
  state: string
}

export type ExchangeCodeResult =
  | { ok: true; accessToken: string }
  | { ok: false; reason: 'invalid_code' | 'unavailable' }

export type GitHubUserResult =
  | { ok: true; user: GitHubUser }
  | { ok: false; reason: 'unauthorized' | 'unavailable' }

export type OrgMembershipResult =
  | { status: 'active'; role: 'admin' | 'member' }
  | { status: 'pending' }
  | { status: 'not_member' }
  | { status: 'unauthorized' }
  | { status: 'unavailable' }

export interface GitHubAuthClient {
  exchangeCode(input: ExchangeCodeInput): Promise<ExchangeCodeResult>
  getUser(accessToken: string): Promise<GitHubUserResult>
  getOrgMembership(accessToken: string, org: string): Promise<OrgMembershipResult>
}

export interface GitHubAuthClientOptions {
  fetchImpl?: typeof fetch
  tokenUrl?: string
  apiBaseUrl?: string
  timeoutMs?: number
}

const MAX_RESPONSE_BYTES = 64 * 1024
const USER_AGENT = 'rai-inference-lab-auth'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readJson(response: Response): Promise<unknown | null> {
  let text: string
  try {
    text = await response.text()
  } catch {
    return null
  }
  if (text.length > MAX_RESPONSE_BYTES) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

function githubHeaders(accessToken: string | null, accept: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    'User-Agent': USER_AGENT,
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (accessToken !== null) headers.Authorization = `Bearer ${accessToken}`
  return headers
}

async function safeFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response | null> {
  try {
    return await fetchImpl(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    return null
  }
}

export function createGitHubAuthClient(options: GitHubAuthClientOptions = {}): GitHubAuthClient {
  const fetchImpl = options.fetchImpl ?? fetch
  const tokenUrl = options.tokenUrl ?? DEFAULT_GITHUB_TOKEN_URL
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE_URL).replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? 5000

  async function exchangeCode(input: ExchangeCodeInput): Promise<ExchangeCodeResult> {
    const body = new URLSearchParams({
      client_id: input.clientId,
      client_secret: input.clientSecret,
      code: input.code,
      redirect_uri: input.redirectUri,
      state: input.state,
    }).toString()
    const response = await safeFetch(
      fetchImpl,
      tokenUrl,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': USER_AGENT,
        },
        body,
      },
      timeoutMs,
    )
    if (response === null) return { ok: false, reason: 'unavailable' }
    try {
      if (response.status < 200 || response.status >= 300) {
        return { ok: false, reason: 'unavailable' }
      }
      const payload = await readJson(response)
      if (!isRecord(payload)) return { ok: false, reason: 'unavailable' }
      const accessToken = payload.access_token
      if (typeof accessToken === 'string' && accessToken !== '' && accessToken.length <= 512) {
        return { ok: true, accessToken }
      }
      const error = typeof payload.error === 'string' ? payload.error : ''
      if (error === 'bad_verification_code' || error === 'invalid_code') {
        return { ok: false, reason: 'invalid_code' }
      }
      return { ok: false, reason: 'unavailable' }
    } finally {
      try {
        await response.body?.cancel()
      } catch {
 /* body already consumed */
      }
    }
  }

  async function getUser(accessToken: string): Promise<GitHubUserResult> {
    const response = await safeFetch(
      fetchImpl,
      `${apiBaseUrl}/user`,
      { method: 'GET', headers: githubHeaders(accessToken, 'application/vnd.github+json') },
      timeoutMs,
    )
    if (response === null) return { ok: false, reason: 'unavailable' }
    try {
      if (response.status === 401) return { ok: false, reason: 'unauthorized' }
      if (response.status !== 200) return { ok: false, reason: 'unavailable' }
      const payload = await readJson(response)
      if (
        !isRecord(payload) ||
        typeof payload.id !== 'number' ||
        !Number.isInteger(payload.id) ||
        payload.id <= 0 ||
        typeof payload.login !== 'string' ||
        payload.login === '' ||
        payload.login.length > 100
      ) {
        return { ok: false, reason: 'unavailable' }
      }
      return { ok: true, user: { id: payload.id, login: payload.login } }
    } finally {
      try {
        await response.body?.cancel()
      } catch {
 /* body already consumed */
      }
    }
  }

  async function getOrgMembership(accessToken: string, org: string): Promise<OrgMembershipResult> {
    const response = await safeFetch(
      fetchImpl,
      `${apiBaseUrl}/user/memberships/orgs/${encodeURIComponent(org)}`,
      { method: 'GET', headers: githubHeaders(accessToken, 'application/vnd.github+json') },
      timeoutMs,
    )
    if (response === null) return { status: 'unavailable' }
    try {
      if (response.status === 404) return { status: 'not_member' }
      if (response.status === 401) return { status: 'unauthorized' }
      if (response.status !== 200) return { status: 'unavailable' }
      const payload = await readJson(response)
      if (!isRecord(payload) || typeof payload.state !== 'string') {
        return { status: 'unavailable' }
      }
      if (payload.state === 'pending') return { status: 'pending' }
      if (payload.state === 'active') {
        if (payload.role === 'admin' || payload.role === 'member') {
          return { status: 'active', role: payload.role }
        }
 // An active membership with an unexpected/missing role fails closed.
        return { status: 'not_member' }
      }
      return { status: 'not_member' }
    } finally {
      try {
        await response.body?.cancel()
      } catch {
 /* body already consumed */
      }
    }
  }

  return { exchangeCode, getUser, getOrgMembership }
}
