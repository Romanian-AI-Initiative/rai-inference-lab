import { useCallback, useEffect, useRef, useState } from 'react'
import {
  streamInferenceRun,
  type InferenceErrorInfo,
  type TelemetryBundle,
} from './inferenceClient'
import type { LabParams } from './lab'

export type LabRunStatus = 'idle' | 'streaming' | 'complete' | 'stopped' | 'error' | 'no-answer'
export type LabOutcome = 'final-answer' | 'no-final-answer'

export interface LabRunRequest {
  model: string
  prompt: string
  params: LabParams
}

export interface LabRunState {
  status: LabRunStatus
  output: string
  error: InferenceErrorInfo | null
  telemetry: TelemetryBundle | null
  finishReason: string | null
  outcome: LabOutcome | null
  truncated: boolean
  thinking: boolean
  model: string | null
  provider: string | null
  run: (request: LabRunRequest) => void
  stop: () => void
  clear: () => void
}

/**
 * In-memory Advanced Lab run state. Streams /api/lab/run only when the caller
 * has verified that live inference is server-enabled and a model is eligible.
 */
export function useLabRun(): LabRunState {
  const [status, setStatus] = useState<LabRunStatus>('idle')
  const [output, setOutput] = useState('')
  const [error, setError] = useState<InferenceErrorInfo | null>(null)
  const [telemetry, setTelemetry] = useState<TelemetryBundle | null>(null)
  const [finishReason, setFinishReason] = useState<string | null>(null)
  const [outcome, setOutcome] = useState<LabOutcome | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [thinking, setThinking] = useState(false)
  const [model, setModel] = useState<string | null>(null)
  const [provider, setProvider] = useState<string | null>(null)
  const controllerRef = useRef<AbortController | null>(null)

  const run = useCallback((request: LabRunRequest) => {
    if (controllerRef.current !== null) return
    const prompt = request.prompt.trim()
    if (prompt === '') return

    setStatus('streaming')
    setOutput('')
    setError(null)
    setTelemetry(null)
    setFinishReason(null)
    setOutcome(null)
    setTruncated(false)
    setThinking(false)
    setModel(request.model)
    setProvider(null)

    const controller = new AbortController()
    controllerRef.current = controller

    void (async () => {
      const result = await streamInferenceRun(
        '/api/lab/run',
        { model: request.model, prompt, params: request.params },
        {
          onStart: (start) => {
            setProvider(start.provider)
            setModel(start.model)
          },
          onReasoning: (active) => setThinking(active),
          onDelta: (delta) => {
            setThinking(false)
            setOutput((current) => current + delta)
          },
          onTelemetry: (bundle) => setTelemetry(bundle),
          onDone: (done) => {
            setFinishReason(done.finishReason)
            setOutcome(done.outcome)
            setTruncated(done.truncated)
            setThinking(false)
            setStatus(done.outcome === 'no-final-answer' ? 'no-answer' : 'complete')
          },
          onError: (inferenceError) => {
            setThinking(false)
            setError(inferenceError)
            setStatus('error')
          },
        },
        controller.signal,
      )

      if (result === 'aborted') {
        setThinking(false)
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
    setThinking(false)
    setModel(null)
    setProvider(null)
  }, [])

  useEffect(
    () => () => {
      controllerRef.current?.abort()
    },
    [],
  )

  return { status, output, error, telemetry, finishReason, outcome, truncated, thinking, model, provider, run, stop, clear }
}
