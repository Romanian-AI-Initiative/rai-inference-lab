import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchGatewaySnapshot, OFFLINE_SNAPSHOT, type GatewaySnapshot } from './gateway'

export const GATEWAY_POLL_INTERVAL_MS = 10000

export interface GatewayConnection extends GatewaySnapshot {
 /** True while a health/models refresh is in flight. */
  loading: boolean
  refresh: () => void
}

/**
 * Polls the local gateway for connection state and discovered models.
 * If the gateway is not running, the UI stays in the approved offline state.
 */
export function useGatewayConnection(
  pollIntervalMs = GATEWAY_POLL_INTERVAL_MS,
): GatewayConnection {
  const [snapshot, setSnapshot] = useState<GatewaySnapshot>(OFFLINE_SNAPSHOT)
  const [loading, setLoading] = useState(true)
  const controllerRef = useRef<AbortController | null>(null)

  const refresh = useCallback(() => {
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setLoading(true)
    void fetchGatewaySnapshot(controller.signal).then((next) => {
      if (controller.signal.aborted) return
      setSnapshot(next)
      setLoading(false)
    })
  }, [])

  useEffect(() => {
    const initial = window.setTimeout(refresh, 0)
    const interval = window.setInterval(refresh, pollIntervalMs)
    const onFocus = () => refresh()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refresh()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearTimeout(initial)
      window.clearInterval(interval)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
      controllerRef.current?.abort()
    }
  }, [refresh, pollIntervalMs])

  return { ...snapshot, loading, refresh }
}
