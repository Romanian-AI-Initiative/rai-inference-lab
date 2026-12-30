import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchBenchmarkSuite, type BenchmarkSuite } from './benchmarks.ts'

export interface BenchmarkSuiteState {
  loading: boolean
  loaded: boolean
  suite: BenchmarkSuite | null
  error: string | null
  refresh: () => void
}

interface InternalState {
  loading: boolean
  loaded: boolean
  suite: BenchmarkSuite | null
  error: string | null
}

const INITIAL_STATE: InternalState = { loading: false, loaded: false, suite: null, error: null }

/** Loads the pinned trusted benchmark suite from the local gateway (read-only). */
export function useBenchmarkSuite(enabled: boolean, gatewayOnline: boolean): BenchmarkSuiteState {
  const [state, setState] = useState<InternalState>(INITIAL_STATE)
  const requestRef = useRef<AbortController | null>(null)

  const refresh = useCallback(() => {
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    setState((current) => ({ ...current, loading: true, error: null }))
    void fetchBenchmarkSuite(controller.signal)
      .then((suite) => {
        if (controller.signal.aborted) return
        setState({ loading: false, loaded: true, suite, error: null })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        if (error instanceof Error && error.name === 'AbortError') return
        setState((current) => ({
          ...current,
          loading: false,
          loaded: true,
          error: error instanceof Error ? error.message : 'Could not load benchmark suite.',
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
