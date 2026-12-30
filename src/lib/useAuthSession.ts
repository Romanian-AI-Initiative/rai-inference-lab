import { useCallback, useEffect, useState } from 'react'
import {
  clearCsrfToken,
  fetchAuthSession,
  logoutAuth,
  type AuthSessionInfo,
} from './authClient'

export interface AuthSessionState {
  session: AuthSessionInfo | null
  loggingOut: boolean
  logout: () => Promise<void>
}

/**
 * Loads the optional GitHub OAuth session state once on mount. In Basic Auth
 * mode the session endpoint is absent (404), so this resolves to null and the
 * header shows no account controls.
 */
export function useAuthSession(): AuthSessionState {
  const [session, setSession] = useState<AuthSessionInfo | null>(null)
  const [loggingOut, setLoggingOut] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    void fetchAuthSession(controller.signal).then((next) => {
      if (controller.signal.aborted) return
      setSession(next)
    })
    return () => controller.abort()
  }, [])

  const logout = useCallback(async () => {
    setLoggingOut(true)
    const ok = await logoutAuth()
    if (ok) {
      clearCsrfToken()
      window.location.reload()
      return
    }
    setLoggingOut(false)
  }, [])

  return { session, loggingOut, logout }
}
