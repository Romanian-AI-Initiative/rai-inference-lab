import { randomBytes, timingSafeEqual } from 'node:crypto'

export interface AuthSession {
 /** Opaque session identifier stored in the HttpOnly __Host-rai_session cookie. */
  id: string
 /** GitHub user identity confirmed through GET /user with the OAuth token. */
  githubUserId: number
  login: string
  org: string
  role: 'admin' | 'member'
  createdAt: number
  expiresAt: number
  lastVerifiedAt: number
 /** Session-bound CSRF token required on state-changing requests. */
  csrfToken: string
 /** GitHub OAuth access token. Server-side only; never sent to the browser. */
  accessToken: string
}

export interface CreateSessionInput {
  githubUserId: number
  login: string
  org: string
  role: 'admin' | 'member'
  accessToken: string
  now: number
}

export const MAX_SESSIONS = 256

export function timingSafeStringEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * In-memory session store. Sessions are intentionally not persisted: a process
 * restart invalidates every session and requires a fresh GitHub sign-in.
 */
export class AuthSessionStore {
  private readonly sessions = new Map<string, AuthSession>()
  private readonly ttlMs: number

  constructor(ttlMs: number) {
    this.ttlMs = ttlMs
  }

  get size(): number {
    return this.sessions.size
  }

  create(input: CreateSessionInput): AuthSession {
    this.prune(input.now)
    if (this.sessions.size >= MAX_SESSIONS) {
 // Evict the oldest insertion to bound memory; Map preserves insertion order.
      const oldest = this.sessions.keys().next().value
      if (oldest !== undefined) this.sessions.delete(oldest)
    }
    const session: AuthSession = {
      id: randomBytes(32).toString('base64url'),
      githubUserId: input.githubUserId,
      login: input.login,
      org: input.org,
      role: input.role,
      createdAt: input.now,
      expiresAt: input.now + this.ttlMs,
      lastVerifiedAt: input.now,
      csrfToken: randomBytes(32).toString('base64url'),
      accessToken: input.accessToken,
    }
    this.sessions.set(session.id, session)
    return session
  }

  get(id: string, now: number): AuthSession | null {
    const session = this.sessions.get(id)
    if (session === undefined) return null
    if (now >= session.expiresAt) {
      this.sessions.delete(id)
      return null
    }
    return session
  }

  delete(id: string): void {
    this.sessions.delete(id)
  }

  prune(now: number): void {
    for (const [id, session] of this.sessions) {
      if (now >= session.expiresAt) this.sessions.delete(id)
    }
  }
}
