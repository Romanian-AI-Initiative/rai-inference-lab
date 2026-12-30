import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchSettings, type SettingsData } from './settings.ts'

export interface SettingsState {
  loading: boolean
  loaded: boolean
  data: SettingsData | null
  error: string | null
  refresh: () => void
}

interface InternalState {
  loading: boolean
  loaded: boolean
  data: SettingsData | null
  error: string | null
}

const INITIAL_STATE: InternalState = { loading: false, loaded: false, data: null, error: null }

/** Loads read-only gateway diagnostics for the Settings workspace. */
export function useSettings(enabled: boolean, gatewayOnline: boolean): SettingsState {
  const [state, setState] = useState<InternalState>(INITIAL_STATE)
  const requestRef = useRef<AbortController | null>(null)

  const refresh = useCallback(() => {
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    setState((current) => ({ ...current, loading: true, error: null }))
    void fetchSettings(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return
        setState({ loading: false, loaded: true, data, error: null })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        if (error instanceof Error && error.name === 'AbortError') return
        setState((current) => ({
          ...current,
          data: null,
          loading: false,
          loaded: true,
          error: error instanceof Error ? error.message : 'Could not load gateway settings.',
        }))
      })
  }, [])

  useEffect(() => {
    if (!enabled) {
      requestRef.current?.abort()
      return
    }
    if (!gatewayOnline) {
      requestRef.current?.abort()
      return
    }
    const timer = window.setTimeout(() => refresh(), 0)
    return () => window.clearTimeout(timer)
  }, [enabled, gatewayOnline, refresh])

  useEffect(
    () => () => {
      requestRef.current?.abort()
    },
    [],
  )

  const effectiveState = !enabled || !gatewayOnline ? INITIAL_STATE : state
  return { ...effectiveState, refresh }
}
