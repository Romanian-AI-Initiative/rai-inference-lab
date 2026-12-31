import { errorText } from '../i18n/errors'
import { useLanguage } from '../i18n/useLanguage'
import { useEffect, useRef, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { GatewayModel } from '../lib/gateway'
import { describeCompletion } from '../lib/runStatus'
import { chatTelemetryItems } from '../lib/telemetryDisplay'
import type { ChatMessage, ChatRunStatus } from '../lib/useChatSession'
import { Badge } from './Badge'
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  InfoIcon,
  LockIcon,
  SendIcon,
  SparkIcon,
  StopIcon,
} from './icons'
import styles from './ChatWorkspace.module.css'

interface ChatWorkspaceProps {
  draft: string
  onDraftChange: (value: string) => void
  gatewayOnline: boolean
  gatewayReachable: boolean
  inferenceEnabled: boolean
  executionAllowed: boolean
  models: GatewayModel[]
  selectedModel: string
  onSelectedModelChange: (value: string) => void
  messages: ChatMessage[]
  runStatus: ChatRunStatus
  onSend: () => void
  onStop: () => void
  onClearConversation: () => void
}

const MAX_DRAFT_LENGTH = 4000

export function ChatWorkspace({
  draft,
  onDraftChange,
  gatewayOnline,
  gatewayReachable,
  inferenceEnabled,
  executionAllowed,
  models,
  selectedModel,
  onSelectedModelChange,
  messages,
  runStatus,
  onSend,
  onStop,
  onClearConversation,
}: ChatWorkspaceProps) {
  const { t, language } = useLanguage()
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const transcriptRef = useRef<HTMLDivElement>(null)
  const hasModels = models.length > 0
  const isStreaming = runStatus === 'streaming'
  const canSend = executionAllowed && draft.trim() !== '' && !isStreaming
  const selectValue = hasModels
    ? models.some((model) => model.id === selectedModel)
      ? selectedModel
      : models[0].id
    : ''
  const activeModel = models.find((model) => model.id === selectValue)

  const modelHint = hasModels
    ? inferenceEnabled
      ? executionAllowed
        ? t.chat.found(models.length)
        : `${t.chat.found(models.length)} ${t.chat.selectEligible}`
      : `${t.chat.found(models.length)} ${t.chat.awaitingApproval}`
    : gatewayReachable
      ? t.chat.noneFound
      : t.chat.selectOffline

  // Real failures (gateway unreachable, or inference enabled with no provider)
  // keep warning styling. Intentional disabling and model selection are
  // expected operational states and use neutral informational styling.
  const failure = !gatewayReachable || (inferenceEnabled && !gatewayOnline)
  const sendHintText = !gatewayReachable
    ? t.chat.sendOffline
    : !inferenceEnabled
      ? gatewayOnline
        ? t.chat.sendLocked
        : t.chat.sendOffline
      : !gatewayOnline
        ? t.chat.sendOffline
        : !executionAllowed
          ? t.chat.sendIneligible
          : t.chat.sendReady
  const sendHintTone = failure ? 'warning' : executionAllowed ? 'ready' : 'info'

  const subtitle = !gatewayReachable
    ? t.chat.introOffline
    : !inferenceEnabled
      ? t.chat.introLocked
      : !gatewayOnline
        ? t.chat.introOffline
        : executionAllowed
          ? t.chat.introReady
          : t.chat.introSelect

  const emptyText = !gatewayReachable
    ? t.chat.emptyOffline
    : !inferenceEnabled
      ? t.chat.emptyLocked
      : !gatewayOnline
        ? t.chat.emptyOffline
        : executionAllowed
          ? t.chat.emptyReady
          : t.chat.emptySelect

  const thirdFactTone = executionAllowed ? 'ok' : failure ? 'warning' : 'info'
  const thirdFactLabel = executionAllowed
    ? t.chat.live
    : failure
      ? t.chat.offline
      : !inferenceEnabled
        ? gatewayOnline
          ? t.chat.locked
          : t.chat.offline
        : t.chat.selectEligible

  const composerPlaceholder = executionAllowed
    ? t.chat.placeholder
    : t.chat.draftPlaceholder

  const localNote = executionAllowed
    ? t.chat.local
    : t.chat.draftOnly

  const lastAssistant = [...messages].reverse().find((message) => message.role === 'assistant')
  const assistantIsThinking =
    isStreaming &&
    lastAssistant?.status === 'streaming' &&
    lastAssistant.content === '' &&
    lastAssistant.thinking === true
  const lastCompletion =
    lastAssistant !== undefined
      ? describeCompletion(lastAssistant.finishReason, lastAssistant.truncated, lastAssistant.outcome, language)
      : null
  const announcement = isStreaming
    ? assistantIsThinking
      ? t.chat.thinking
      : t.chat.responding
    : lastAssistant?.status === 'complete'
      ? lastCompletion?.state === 'completed'
        ? t.chat.complete
        : t.chat.incomplete(lastCompletion?.label ?? t.chat.unknownReason)
      : lastAssistant?.status === 'no-answer'
        ? t.chat.noAnswer
        : lastAssistant?.status === 'stopped'
          ? lastAssistant.content === ''
            ? t.chat.stoppedEmpty
            : t.chat.stopped
          : lastAssistant?.status === 'error' && lastAssistant.error !== undefined
            ? t.chat.failed(errorText(lastAssistant.error.message, language))
            : ''

  useEffect(() => {
    const node = transcriptRef.current
    if (node !== null) node.scrollTop = node.scrollHeight
  }, [messages])

  const applyStarter = (prompt: string) => {
    onDraftChange(prompt)
    textareaRef.current?.focus()
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (canSend) onSend()
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && canSend) {
      event.preventDefault()
      onSend()
    }
  }

  return (
    <section className={styles.workspace} aria-labelledby="chat-title">
      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>

      <header className={styles.pageHead}>
        <p className={styles.eyebrow}>{t.common.workspace}</p>
        <div className={styles.titleRow}>
          <h1 id="chat-title" className={styles.title}>
            {t.pages.chat}
          </h1>
          <Badge tone="neutral">{t.chat.preview}</Badge>
        </div>
        <p className={styles.subtitle}>{subtitle}</p>
      </header>

      <div className={styles.stage}>
        {messages.length === 0 ? (
          <div className={styles.emptyCard}>
            <div className={styles.emptyIcon}>
              <SparkIcon size={26} />
            </div>
            <h2 className={styles.emptyTitle}>{t.chat.emptyTitle}</h2>
            <p className={styles.emptyText}>{emptyText}</p>

            <ul className={styles.facts} aria-label={t.chat.facts}>
              <li className={styles.fact}>
                <CheckIcon size={13} className={styles.factOk} />
                {t.chat.controls}
              </li>
              <li className={styles.fact}>
                <CheckIcon size={13} className={styles.factOk} />
                {t.chat.privateDraft}
              </li>
              <li className={styles.fact} data-tone={thirdFactTone}>
                {thirdFactTone === 'ok' ? (
                  <CheckIcon size={13} className={styles.factOk} />
                ) : (
                  <LockIcon
                    size={13}
                    className={thirdFactTone === 'warning' ? styles.factLocked : styles.factNeutral}
                  />
                )}
                {thirdFactLabel}
              </li>
            </ul>

            <div className={styles.starters}>
              <p className={styles.startersLabel}>
                {t.chat.suggestions}
              </p>
              <div className={styles.starterGrid}>
                {t.chat.starters.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className={styles.starter}
                    onClick={() => applyStarter(prompt)}
                    disabled={isStreaming}
                  >
                    <span>{prompt}</span>
                    <ArrowUpRightIcon size={14} />
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <div className={styles.transcriptShell}>
            <div className={styles.transcriptBar}>
              <span className={styles.transcriptMeta}>
                {activeModel
                  ? `${activeModel.label} · ${activeModel.provider}`
                  : t.chat.conversation}
              </span>
              <button
                type="button"
                className={styles.clearConversation}
                onClick={onClearConversation}
                disabled={isStreaming}
              >
                {t.chat.clear}
              </button>
            </div>
            <div
              className={styles.transcript}
              ref={transcriptRef}
              role="log"
              aria-label={t.chat.transcript}
              aria-live="off"
            >
              {messages.map((message) => (
                <article
                  key={message.id}
                  className={`${styles.message} ${
                    message.role === 'user' ? styles.userMessage : styles.assistantMessage
                  }`}
                >
                  <p className={styles.messageRole}>
                    {message.role === 'user'
                      ? t.chat.you
                      : `${t.chat.assistant}${message.model !== undefined ? ` · ${message.model}` : ''}`}
                  </p>
                  {message.role === 'assistant' &&
                    message.status === 'streaming' &&
                    message.content === '' && (
                      <p className={styles.messagePending}>
                        <span className={styles.streamDot} aria-hidden="true" />
                        {message.thinking === true ? t.common.thinking : t.common.waiting}
                      </p>
                    )}
                  {message.content !== '' && (
                    <p className={styles.messageContent}>{message.content}</p>
                  )}
                  {message.role === 'assistant' &&
                    message.status === 'streaming' &&
                    message.content !== '' && (
                      <p className={styles.messageStatus}>
                        <span className={styles.streamDot} aria-hidden="true" />
                        {t.chat.generating}
                      </p>
                    )}
                  {message.role === 'assistant' && message.status === 'stopped' && (
                    <p className={styles.messageStatus}>
                      {message.content === ''
                        ? t.chat.stopNoAnswer
                        : t.chat.stopPartial}
                    </p>
                  )}
                  {message.role === 'assistant' && message.status === 'complete' && (
                    <p className={styles.messageStatus}>
                      {describeCompletion(message.finishReason, message.truncated, message.outcome, language).label}
                    </p>
                  )}
                  {message.role === 'assistant' && message.status === 'no-answer' && (
                    <p className={styles.messageNoAnswer}>
                      {describeCompletion(message.finishReason, message.truncated, message.outcome, language).label}
                    </p>
                  )}
                  {message.role === 'assistant' &&
                    (message.status === 'complete' || message.status === 'no-answer') &&
                    message.telemetry !== undefined && (
                      <ul className={styles.telemetrySummary} aria-label={t.chat.telemetry}>
                        {chatTelemetryItems(message.telemetry, language).map((item) => (
                          <li key={item} className={styles.telemetryItem}>
                            {item}
                          </li>
                        ))}
                      </ul>
                    )}
                  {message.role === 'assistant' &&
                    message.status === 'error' &&
                    message.error !== undefined && (
                      <p className={styles.messageError} role="alert">
                        <strong>{message.error.code}</strong> · {errorText(message.error.message, language)}
                        {message.error.retryable ? t.common.retryHint : ''}
                      </p>
                    )}
                </article>
              ))}
            </div>
          </div>
        )}
      </div>

      <form className={styles.composer} onSubmit={handleSubmit}>
        <div className={styles.composerTop}>
          <label htmlFor="model-select" className={styles.modelLabel}>
            Model
          </label>
          <div className={styles.selectWrap}>
            <select
              id="model-select"
              className={styles.select}
              disabled={!hasModels || isStreaming}
              value={selectValue}
              onChange={(event) => onSelectedModelChange(event.target.value)}
              aria-describedby="model-hint"
            >
              {hasModels ? (
                models.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.label} · {model.provider}
                  </option>
                ))
              ) : (
                <option value="">{t.common.noModels}</option>
              )}
            </select>
            <ChevronDownIcon size={15} className={styles.selectChevron} />
          </div>
          <span id="model-hint" className={styles.modelHint}>
            {modelHint}
          </span>
        </div>

        <label htmlFor="chat-prompt" className="visually-hidden">
          {t.chat.message}
        </label>
        <textarea
          id="chat-prompt"
          ref={textareaRef}
          className={styles.input}
          rows={3}
          maxLength={MAX_DRAFT_LENGTH}
          placeholder={composerPlaceholder}
          value={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={handleKeyDown}
          aria-describedby="send-hint"
        />

        <div className={styles.composerBottom}>
          <span className={styles.localNote}>
            <span className={styles.localDot} aria-hidden="true" />
            {localNote}
          </span>
          <div className={styles.composerActions}>
            {draft.length > 0 && (
              <button
                type="button"
                className={styles.clearButton}
                onClick={() => onDraftChange('')}
              >
                {t.chat.clearDraft}
              </button>
            )}
            <span className={styles.counter} aria-hidden="true">
              {draft.length} / {MAX_DRAFT_LENGTH}
            </span>
            {isStreaming ? (
              <button type="button" className={styles.stopButton} onClick={onStop}>
                <StopIcon size={14} />
                {t.common.stop}
              </button>
            ) : (
              <button
                type="submit"
                className={styles.sendButton}
                disabled={!canSend}
                aria-describedby="send-hint"
              >
                <SendIcon size={16} />
                {t.chat.send}
              </button>
            )}
          </div>
        </div>

        <p
          id="send-hint"
          className={`${styles.sendHint} ${
            sendHintTone === 'warning'
              ? styles.sendHintWarning
              : sendHintTone === 'ready'
                ? styles.sendHintReady
                : styles.sendHintInfo
          }`}
          data-tone={sendHintTone}
        >
          {sendHintTone === 'warning' ? <LockIcon size={14} /> : <InfoIcon size={14} />}
          <span>{sendHintText}</span>
        </p>
      </form>
    </section>
  )
}
