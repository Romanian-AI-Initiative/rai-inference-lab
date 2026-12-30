import { useCallback, useEffect, useRef, useState } from 'react'
import {
  streamInferenceRun,
  type InferenceErrorInfo,
  type TelemetryBundle,
} from './inferenceClient'
import { buildCompletionRequest, type CompletionParams } from './completion'

export type CompletionRunStatus = 'idle' | 'streaming' | 'complete' | 'stopped' | 'error' | 'no-answer'
export type CompletionOutcome = 'final-answer' | 'no-final-answer'

export interface CompletionRunRequest {
  model: string
  prompt: string
  params: CompletionParams
}

export interface CompletionRunState {
  status: CompletionRunStatus
  output: string
  error: InferenceErrorInfo | null
  telemetry: TelemetryBundle | null
  finishReason: string | null
  outcome: CompletionOutcome | null
  truncated: boolean
  model: string | null
  provider: string | null
  revision: string | null
  run: (request: CompletionRunRequest) => void
  stop: () => void
  clear: () => void
}

/**
 * In-memory base-model completion run state. Streams /api/completion only when
 * the caller has verified live inference is server-enabled and the selected
 * model advertises text-completion capability. No prompt or result is persisted.
 */
export function useCompletionRun(): CompletionRunState {
  const [status, setStatus] = useState<CompletionRunStatus>('idle')
  const [output, setOutput] = useState('')
  const [error, setError] = useState<InferenceErrorInfo | null>(null)
  const [telemetry, setTelemetry] = useState<TelemetryBundle | null>(null)
  const [finishReason, setFinishReason] = useState<string | null>(null)
  const [outcome, setOutcome] = useState<CompletionOutcome | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [model, setModel] = useState<string | null>(null)
  const [provider, setProvider] = useState<string | null>(null)
  const [revision, setRevision] = useState<string | null>(null)
  const controllerRef = useRef<AbortController | null>(null)

  const run = useCallback((request: CompletionRunRequest) => {
    if (controllerRef.current !== null) return
    if (request.prompt.trim() === '') return

    setStatus('streaming')
    setOutput('')
    setError(null)
    setTelemetry(null)
    setFinishReason(null)
    setOutcome(null)
    setTruncated(false)
    setModel(request.model)
    setProvider(null)
    setRevision(null)

    const controller = new AbortController()
    controllerRef.current = controller

    void (async () => {
      const result = await streamInferenceRun(
        '/api/completion',
        buildCompletionRequest(request.model, request.prompt, request.params),
        {
          onStart: (start) => {
            setProvider(start.provider)
            setModel(start.model)
            setRevision(start.revision ?? null)
          },
          onDelta: (delta) => setOutput((current) => current + delta),
          onTelemetry: (bundle) => setTelemetry(bundle),
          onDone: (done) => {
            setFinishReason(done.finishReason)
            setOutcome(done.outcome)
            setTruncated(done.truncated)
            setStatus(done.outcome === 'no-final-answer' ? 'no-answer' : 'complete')
          },
          onError: (inferenceError) => {
            setError(inferenceError)
            setStatus('error')
          },
        },
        controller.signal,
      )

      if (result === 'aborted') {
        setStatus((current) => (current === 'streaming' ? 'stopped' : current))
      }
      if (controllerRef.current === controller) controllerRef.current = null
    })()
  }, [])

  const stop = useCallback(() => {
    controllerRef.current?.abort()
  }, [])

  const clear = useCallback(() => {
    if (controllerRef.current !== null) return
    setStatus('idle')
    setOutput('')
    setError(null)
    setTelemetry(null)
    setFinishReason(null)
    setOutcome(null)
    setTruncated(false)
    setModel(null)
    setProvider(null)
    setRevision(null)
  }, [])

  useEffect(
    () => () => {
      controllerRef.current?.abort()
    },
    [],
  )

  return {
    status,
    output,
    error,
    telemetry,
    finishReason,
    outcome,
    truncated,
    model,
    provider,
    revision,
    run,
    stop,
    clear,
  }
}
