import { useCallback, useEffect, useRef, useState } from 'react'
import {
  streamInferenceRun,
  type InferenceErrorInfo,
  type TelemetryBundle,
} from './inferenceClient'

export type ChatMessageStatus = 'streaming' | 'complete' | 'stopped' | 'error' | 'no-answer'
export type ChatRunStatus = 'idle' | 'streaming'

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  status: ChatMessageStatus
  error?: InferenceErrorInfo
  finishReason?: string
  outcome?: 'final-answer' | 'no-final-answer'
  truncated?: boolean
  thinking?: boolean
  telemetry?: TelemetryBundle
  model?: string
  provider?: string
}

export interface ChatSession {
  messages: ChatMessage[]
  status: ChatRunStatus
  error: InferenceErrorInfo | null
  send: (text: string, model: string) => void
  stop: () => void
  clear: () => void
}

let messageCounter = 0

function nextMessageId(role: 'user' | 'assistant'): string {
  messageCounter += 1
  return `${role}-${messageCounter}`
}

/**
 * In-memory chat transcript and streaming state. Nothing is persisted and only
 * /api/chat is called when the caller decides a run is authorised.
 */
export function useChatSession(): ChatSession {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [status, setStatus] = useState<ChatRunStatus>('idle')
  const [error, setError] = useState<InferenceErrorInfo | null>(null)
  const controllerRef = useRef<AbortController | null>(null)
  const messagesRef = useRef<ChatMessage[]>([])

  useEffect(() => {
    messagesRef.current = messages
  }, [messages])

  const updateAssistant = useCallback(
    (id: string, updater: (message: ChatMessage) => ChatMessage) => {
      setMessages((current) =>
        current.map((message) => (message.id === id ? updater(message) : message)),
      )
    },
    [],
  )

  const send = useCallback(
    (text: string, model: string) => {
      const prompt = text.trim()
      if (prompt === '' || controllerRef.current !== null) return

      const history = messagesRef.current
        .filter((message) => message.content.trim() !== '')
        .map((message) => ({ role: message.role, content: message.content }))

      const userMessage: ChatMessage = {
        id: nextMessageId('user'),
        role: 'user',
        content: prompt,
        status: 'complete',
      }
      const assistantId = nextMessageId('assistant')
      const assistantMessage: ChatMessage = {
        id: assistantId,
        role: 'assistant',
        content: '',
        status: 'streaming',
        thinking: false,
        model,
      }

      setMessages((current) => [...current, userMessage, assistantMessage])
      setStatus('streaming')
      setError(null)

      const controller = new AbortController()
      controllerRef.current = controller

      void (async () => {
        const outcome = await streamInferenceRun(
          '/api/chat',
          { model, messages: [...history, { role: 'user', content: prompt }] },
          {
            onStart: (start) => {
              updateAssistant(assistantId, (message) => ({
                ...message,
                model: start.model,
                provider: start.provider,
              }))
            },
            onReasoning: (active) => {
              updateAssistant(assistantId, (message) =>
                message.status === 'streaming' ? { ...message, thinking: active } : message,
              )
            },
            onDelta: (delta) => {
              updateAssistant(assistantId, (message) => ({
                ...message,
                content: message.content + delta,
                thinking: false,
              }))
            },
            onTelemetry: (telemetry) => {
              updateAssistant(assistantId, (message) => ({ ...message, telemetry }))
            },
            onDone: (done) => {
              updateAssistant(assistantId, (message) => ({
                ...message,
                status: done.outcome === 'no-final-answer' ? 'no-answer' : 'complete',
                finishReason: done.finishReason,
                outcome: done.outcome,
                truncated: done.truncated,
                thinking: false,
              }))
            },
            onError: (inferenceError) => {
              updateAssistant(assistantId, (message) => ({
                ...message,
                status: 'error',
                error: inferenceError,
                thinking: false,
              }))
              setError(inferenceError)
            },
          },
          controller.signal,
        )

        if (outcome === 'aborted') {
          updateAssistant(assistantId, (message) =>
            message.status === 'streaming'
              ? { ...message, status: 'stopped', thinking: false }
              : message,
          )
        }
        if (controllerRef.current === controller) controllerRef.current = null
        setStatus('idle')
      })()
    },
    [updateAssistant],
  )

  const stop = useCallback(() => {
    controllerRef.current?.abort()
  }, [])

  const clear = useCallback(() => {
    if (controllerRef.current !== null) return
    setMessages([])
    setError(null)
  }, [])

  useEffect(
    () => () => {
      controllerRef.current?.abort()
    },
    [],
  )

  return { messages, status, error, send, stop, clear }
}
