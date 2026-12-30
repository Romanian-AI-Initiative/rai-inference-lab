import { useEffect, useState } from 'react'
import { modeFromHash, WORKSPACES, type WorkspaceMode } from './workspace'

/**
 * Keeps the active workspace in sync with the URL hash so both views are
 * directly addressable (#/chat, #/lab) and support browser back/forward.
 */
export function useHashWorkspace(): WorkspaceMode {
  const [mode, setMode] = useState<WorkspaceMode>(() => modeFromHash(window.location.hash))

  useEffect(() => {
    const syncFromHash = () => setMode(modeFromHash(window.location.hash))
    window.addEventListener('hashchange', syncFromHash)
    return () => window.removeEventListener('hashchange', syncFromHash)
  }, [])

  useEffect(() => {
    const canonical = WORKSPACES[mode].hash
    if (window.location.hash !== canonical) {
      window.history.replaceState(null, '', canonical)
    }
  }, [mode])

  return mode
}
