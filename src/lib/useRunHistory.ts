import { useCallback, useEffect, useRef, useState } from 'react'
import { getCsrfHeaders } from './authClient.ts'
import {
  isRedirectResponse,
  LOCAL_FETCH_REDIRECT,
  REDIRECT_BLOCKED_MESSAGE,
  validateGatewayRequestTarget,
} from './networkBoundary.ts'
import { parseRunsResponse, type ClientRunRecord } from './runRecords'

export interface RunHistoryState {
  loading: boolean
  loaded: boolean
  recordingEnabled: boolean
  runs: ClientRunRecord[]
  total: number
  errors: string[]
  error: string | null
  refresh: () => void
  clearRecords: () => Promise<boolean>
}

interface InternalState {
  loading: boolean
  loaded: boolean
  recordingEnabled: boolean
  runs: ClientRunRecord[]
  total: number
  errors: string[]
  error: string | null
}

const INITIAL_STATE: InternalState = {
  loading: false,
  loaded: false,
  recordingEnabled: false,
  runs: [],
  total: 0,
  errors: [],
  error: null,
}

/** Loads local run records from the gateway (/api/runs). Read-only GET; never invents data. */
export function useRunHistory(enabled: boolean, gatewayOnline: boolean): RunHistoryState {
  const [state, setState] = useState<InternalState>(INITIAL_STATE)
  const requestRef = useRef<AbortController | null>(null)

  const refresh = useCallback(() => {
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    setState((current) => ({ ...current, loading: true, error: null }))
    void (async () => {
      try {
        const target = validateGatewayRequestTarget('/api/runs', ['/api/runs'])
        if (!target.ok) throw new Error(`Blocked gateway request: ${target.reason}`)
        const response = await fetch(target.target, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          signal: controller.signal,
          redirect: LOCAL_FETCH_REDIRECT,
        })
        if (isRedirectResponse(response)) throw new Error(REDIRECT_BLOCKED_MESSAGE)
        if (!response.ok) throw new Error(`Gateway returned HTTP ${response.status}.`)
        const parsed = parseRunsResponse((await response.json()) as unknown)
        if (parsed === null) throw new Error('The gateway returned an unreadable run list.')
        if (controller.signal.aborted) return
        setState({
          loading: false,
          loaded: true,
          recordingEnabled: parsed.recordingEnabled,
          runs: parsed.runs,
          total: parsed.total,
          errors: parsed.errors,
          error: null,
        })
      } catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof Error && error.name === 'AbortError') return
        setState((current) => ({
          ...current,
          loading: false,
          loaded: true,
          error: error instanceof Error ? error.message : 'Could not load recorded runs.',
        }))
      }
    })()
  }, [])

  useEffect(() => {
    if (!enabled) {
      requestRef.current?.abort()
      return
    }
    if (!gatewayOnline) return
    const timer = window.setTimeout(() => refresh(), 0)
    return () => window.clearTimeout(timer)
  }, [enabled, gatewayOnline, refresh])

  useEffect(
    () => () => {
      requestRef.current?.abort()
    },
    [],
  )

  const clearRecords = useCallback(async (): Promise<boolean> => {
    try {
      const target = validateGatewayRequestTarget('/api/runs/clear', ['/api/runs/clear'])
      if (!target.ok) return false
      const response = await fetch(target.target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...getCsrfHeaders() },
        body: JSON.stringify({ confirm: true }),
        cache: 'no-store',
        redirect: LOCAL_FETCH_REDIRECT,
      })
      if (isRedirectResponse(response)) return false
      if (!response.ok) return false
      refresh()
      return true
    } catch {
      return false
    }
  }, [refresh])

  return { ...state, refresh, clearRecords }
}
