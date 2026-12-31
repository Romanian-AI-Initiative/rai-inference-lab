import { useState } from 'react'
import { errorText } from '../i18n/errors'
import { tokens } from '../i18n/format'
import { useLanguage } from '../i18n/useLanguage'
import {
  DEFAULT_COMPLETION_MODEL_LABEL,
  DEFAULT_COMPLETION_MODEL_REF,
  completionParameters,
  type CompletionParams,
} from '../lib/completion'
import {
  isCompletionEligibleModel,
  type GatewayCatalogueModel,
  type GatewayModel,
} from '../lib/gateway'
import { providerLabel } from '../lib/models'
import { describeCompletion } from '../lib/runStatus'
import {
  formatMetricValue,
  formatOutputTokens,
  provenanceLowerLabel,
} from '../lib/telemetryDisplay'
import type { TokenPresetAvailability } from '../lib/tokenPresets'
import type { CompletionRunState } from '../lib/useCompletionRun'
import { Badge } from './Badge'
import { ParameterControl } from './ParameterControl'
import {
  CpuIcon,
  InfoIcon,
  LockIcon,
  PlayIcon,
  ResetIcon,
  SparkIcon,
  StopIcon,
} from './icons'
import styles from './AdvancedLab.module.css'
import completionStyles from './CompletionWorkspace.module.css'

interface CompletionWorkspaceProps {
  params: CompletionParams
  maxNewTokensLimit: number
  maxPrefixBytes?: number
  tokenPresets: TokenPresetAvailability
  paramsAreDefault: boolean
  seedInvalid: boolean
  prompt: string
  onParamChange: (key: 'temperature' | 'topP' | 'maxNewTokens', value: number) => void
  onSeedChange: (value: string) => void
  onResetParams: () => void
  onPromptChange: (value: string) => void
  onClearPrompt: () => void
  gatewayOnline: boolean
  gatewayReachable: boolean
  inferenceEnabled: boolean
  executionAllowed: boolean
  models: GatewayModel[]
  selectedModel: string
  onSelectedModelChange: (value: string) => void
  catalogue: GatewayCatalogueModel[]
  completionRun: CompletionRunState
  onRun: () => void
  onStop: () => void
  onClearResult: () => void
}

export function CompletionWorkspace({
  params,
  maxNewTokensLimit,
  maxPrefixBytes,
  tokenPresets,
  paramsAreDefault,
  seedInvalid,
  prompt,
  onParamChange,
  onSeedChange,
  onResetParams,
  onPromptChange,
  onClearPrompt,
  gatewayOnline,
  gatewayReachable,
  inferenceEnabled,
  executionAllowed,
  models,
  selectedModel,
  onSelectedModelChange,
  catalogue,
  completionRun,
  onRun,
  onStop,
  onClearResult,
}: CompletionWorkspaceProps) {
  const { t, language } = useLanguage()
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle')
  const completionModels = models.filter(isCompletionEligibleModel)
  const selectedModelInfo = completionModels.find((model) => model.id === selectedModel)
  const selectedModelMissing = selectedModel !== '' && selectedModelInfo === undefined
  const selectedModelDisplay =
    selectedModel === DEFAULT_COMPLETION_MODEL_REF
      ? `${DEFAULT_COMPLETION_MODEL_LABEL} (${DEFAULT_COMPLETION_MODEL_REF})`
      : selectedModel
  const isStreaming = completionRun.status === 'streaming'
  const hasOutputPanel = completionRun.status !== 'idle'
  const prefixBytes = maxPrefixBytes === undefined ? 0 : new TextEncoder().encode(prompt).length
  const tooLong = maxPrefixBytes !== undefined && prefixBytes > maxPrefixBytes
  const canRun = !tooLong && executionAllowed && prompt.trim() !== '' && !seedInvalid && !isStreaming
  const telemetry = completionRun.telemetry
  const completion = describeCompletion(
    completionRun.finishReason,
    completionRun.truncated,
    completionRun.outcome,
    language,
  )

  const failure = !gatewayReachable || (inferenceEnabled && !gatewayOnline)
  const pageBadge = !gatewayReachable
    ? { tone: 'locked' as const, label: t.textCompletion.offline }
    : !inferenceEnabled
      ? { tone: 'neutral' as const, label: t.textCompletion.approval }
      : !gatewayOnline
        ? { tone: 'locked' as const, label: t.textCompletion.offline }
        : { tone: 'local' as const, label: t.textCompletion.enabled }

  const subtitle = !gatewayReachable
    ? t.textCompletion.introOffline
    : !inferenceEnabled
      ? t.textCompletion.introLocked
      : !gatewayOnline
        ? t.textCompletion.introOffline
        : t.textCompletion.introReady

  const executionBadge = isStreaming
    ? { tone: 'local' as const, label: t.textCompletion.running }
    : executionAllowed
      ? { tone: 'local' as const, label: t.textCompletion.ready }
      : { tone: failure ? ('locked' as const) : ('neutral' as const), label: t.textCompletion.unavailable }

  const runMeta = !gatewayReachable
    ? t.textCompletion.offline
    : !inferenceEnabled
      ? selectedModelInfo !== undefined
        ? t.lab.selectedLocked(selectedModelInfo.label)
        : t.lab.locked
      : !gatewayOnline
        ? t.textCompletion.offline
        : !executionAllowed
          ? selectedModelMissing
            ? t.textCompletion.modelUnavailable(selectedModelDisplay)
            : t.lab.select
          : selectedModelInfo !== undefined
            ? t.lab.selected(selectedModelInfo.label)
            : t.textCompletion.noCompatibleModel
  const runMetaTone = executionAllowed ? 'ready' : failure ? 'warning' : 'info'

  const warningText = !gatewayReachable
    ? t.textCompletion.warnOffline
    : !inferenceEnabled
      ? t.textCompletion.warnLocked
      : !gatewayOnline
        ? t.textCompletion.warnOffline
        : t.textCompletion.warnIncompatible

  const infoText = isStreaming
    ? t.textCompletion.outputStreamingHint
    : t.textCompletion.outputReadyHint

  const promptPlaceholder = executionAllowed
    ? t.textCompletion.promptPlaceholder
    : t.textCompletion.promptPlaceholderLocked

  const statusLabel = isStreaming
    ? t.textCompletion.streaming
    : completionRun.status === 'complete'
      ? completion.state === 'completed'
        ? t.textCompletion.statusComplete
        : completion.state === 'truncated'
          ? t.textCompletion.statusTruncated
          : completion.label
      : completionRun.status === 'no-answer'
        ? t.textCompletion.statusNoAnswer
        : completionRun.status === 'stopped'
          ? t.textCompletion.statusStopped
          : completionRun.status === 'error'
            ? t.textCompletion.statusError
            : t.textCompletion.statusIdle

  const announcement = isStreaming
    ? t.textCompletion.streaming
    : completionRun.status === 'complete'
      ? completion.state === 'completed'
        ? t.textCompletion.complete
        : t.textCompletion.incomplete(completion.label)
      : completionRun.status === 'no-answer'
        ? t.textCompletion.noAnswer
        : completionRun.status === 'stopped'
          ? completionRun.output === ''
            ? t.textCompletion.stoppedEmpty
            : t.textCompletion.stopped
          : completionRun.status === 'error' && completionRun.error !== null
            ? t.textCompletion.failed(errorText(completionRun.error.message, language))
            : ''

  const modelId = completionRun.model ?? selectedModelInfo?.id ?? null
  const revision = completionRun.revision ?? selectedModelInfo?.revision ?? null
  const backend = completionRun.provider ?? selectedModelInfo?.provider ?? null
  const generatedTokens =
    telemetry !== null ? formatOutputTokens(telemetry, language) : null
  const duration =
    telemetry !== null && telemetry.totalLatencyMs.value !== null
      ? `${formatMetricValue(telemetry.totalLatencyMs.value, telemetry.totalLatencyMs.unit, language)} ${telemetry.totalLatencyMs.unit} (${provenanceLowerLabel(telemetry.totalLatencyMs.provenance, language)})`
      : null
  const throughput =
    telemetry !== null && telemetry.tokensPerSecond.value !== null
      ? `${formatMetricValue(telemetry.tokensPerSecond.value, telemetry.tokensPerSecond.unit, language)} ${telemetry.tokensPerSecond.unit} (${provenanceLowerLabel(telemetry.tokensPerSecond.provenance, language)})`
      : null
  const unavailable = t.textCompletion.notAvailable

  const copyOutput = () => {
    if (completionRun.output === '') return
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
    if (clipboard === undefined || typeof clipboard.writeText !== 'function') {
      setCopyState('error')
      return
    }
    void clipboard.writeText(completionRun.output).then(
      () => setCopyState('copied'),
      () => setCopyState('error'),
    )
  }

  return (
    <section className={styles.workspace} aria-labelledby="completion-title">
      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>

      <header className={styles.pageHead}>
        <p className={styles.eyebrow}>{t.common.workspace}</p>
        <div className={styles.titleRow}>
          <h1 id="completion-title" className={styles.title}>
            {t.pages.completion}
          </h1>
          <Badge tone={pageBadge.tone}>{pageBadge.label}</Badge>
        </div>
        <p className={styles.subtitle}>{subtitle}</p>
      </header>

      <div className={completionStyles.layout}>
        <section className={styles.card} aria-labelledby="completion-parameters-title">
          <header className={styles.cardHeader}>
            <h2 id="completion-parameters-title" className={styles.cardTitle}>
              <SparkIcon size={17} />
              {t.textCompletion.modelLabel}
            </h2>
            <Badge tone="local">{t.textCompletion.completionOnly}</Badge>
          </header>
          <div className={styles.cardBody}>
            <div className={styles.field}>
              <label htmlFor="completion-model-select" className={styles.fieldLabel}>
                {t.textCompletion.modelLabel}
              </label>
              <select
                id="completion-model-select"
                className={styles.modelSelect}
                value={selectedModelInfo !== undefined ? selectedModel : ''}
                onChange={(event) => onSelectedModelChange(event.target.value)}
                disabled={isStreaming || completionModels.length === 0}
              >
                {selectedModelMissing && (
                  <option value="">{t.textCompletion.modelUnavailable(selectedModelDisplay)}</option>
                )}
                {completionModels.length === 0 && !selectedModelMissing && (
                  <option value="">{t.textCompletion.noCompatibleModel}</option>
                )}
                {completionModels.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.label} · {providerLabel(model.provider)}
                  </option>
                ))}
              </select>
              {selectedModelMissing && (
                <p className={styles.fieldHint} role="status" data-tone="warning">
                  {t.textCompletion.modelUnavailableHint(selectedModelDisplay)}
                </p>
              )}
              <p className={styles.fieldHint}>{t.textCompletion.modelHint}</p>
            </div>

            {catalogue.length > 0 && (
              <div className={completionStyles.catalogueBox} aria-label={t.textCompletion.catalogueTitle}>
                <p className={completionStyles.catalogueHeading}>{t.textCompletion.catalogueTitle}</p>
                {catalogue.map((entry) => (
                  <div key={entry.id} className={completionStyles.catalogueEntry}>
                    <div className={completionStyles.catalogueTop}>
                      <span className={completionStyles.catalogueName}>
                        {entry.label}{' '}
                        <code className={completionStyles.mono}>{entry.id}</code>
                      </span>
                      <Badge tone="locked">{t.textCompletion.catalogueStatus}</Badge>
                    </div>
                    <p className={completionStyles.catalogueMeta}>
                      {t.textCompletion.catalogueBase} · {t.textCompletion.catalogueTask}
                    </p>
                    <p className={completionStyles.catalogueHint}>
                      {t.textCompletion.catalogueHint(entry.id)}
                    </p>
                  </div>
                ))}
              </div>
            )}

            <div className={styles.field}>
              <div className={completionStyles.labelRow}>
                <label htmlFor="completion-prompt" className={styles.fieldLabel}>
                  {t.textCompletion.promptLabel}
                </label>
                <button
                  type="button"
                  className={styles.clearResult}
                  onClick={onClearPrompt}
                  disabled={isStreaming || prompt === ''}
                >
                  {t.textCompletion.clearPrompt}
                </button>
              </div>
              <textarea
                id="completion-prompt"
                className={styles.textarea}
                rows={5}
                placeholder={promptPlaceholder}
                value={prompt}
                onChange={(event) => onPromptChange(event.target.value)}
                disabled={isStreaming}
                aria-invalid={tooLong}
                aria-describedby="completion-prompt-hint"
              />
              <p id="completion-prompt-hint" className={styles.fieldHint}>
                {t.textCompletion.promptHint}{' '}
                {maxPrefixBytes !== undefined && <strong>{prefixBytes} / {maxPrefixBytes} {language === 'ro' ? 'octeți' : 'bytes'} UTF-8</strong>}
              </p>
            </div>

            <details className={completionStyles.advanced}>
              <summary className={completionStyles.advancedSummary}>
                {t.textCompletion.advanced}
              </summary>
              <div className={completionStyles.advancedBody}>
                {completionParameters(language).map(({ key, ...control }) => {
                  const isMaxNewTokens = key === 'maxNewTokens'
                  const max = isMaxNewTokens ? maxNewTokensLimit : control.max
                  const hintParts = [control.hint]
                  if (isMaxNewTokens) {
                    hintParts.push(t.lab.serverLimit(tokens(maxNewTokensLimit, language)))
                    if (tokenPresets.contextLimit !== null) {
                      hintParts.push(t.lab.contextLimit(tokens(tokenPresets.contextLimit, language)))
                    }
                  }
                  if (isStreaming) hintParts.push(t.lab.controlsLocked)
                  return (
                    <ParameterControl
                      key={key}
                      {...control}
                      max={max}
                      hint={hintParts.join(' ')}
                      value={params[key]}
                      onChange={(value) => onParamChange(key, value)}
                      disabled={isStreaming}
                      unit={isMaxNewTokens ? t.common.tokenUnit : undefined}
                      presets={isMaxNewTokens ? tokenPresets.options : undefined}
                      onSelectPreset={
                        isMaxNewTokens ? (value) => onParamChange('maxNewTokens', value) : undefined
                      }
                    />
                  )
                })}
                <div className={styles.field}>
                  <label htmlFor="completion-seed" className={styles.fieldLabel}>
                    {t.textCompletion.seed}
                  </label>
                  <input
                    id="completion-seed"
                    type="number"
                    min={0}
                    max={2147483647}
                    step={1}
                    inputMode="numeric"
                    className={completionStyles.seedInput}
                    placeholder={t.textCompletion.seedPlaceholder}
                    value={params.seed}
                    onChange={(event) => onSeedChange(event.target.value)}
                    disabled={isStreaming}
                    aria-describedby="completion-seed-hint"
                    aria-invalid={seedInvalid}
                  />
                  <p id="completion-seed-hint" className={styles.fieldHint}>
                    {t.textCompletion.seedHint}
                  </p>
                </div>
              </div>
            </details>
          </div>
          <footer className={styles.cardFooter}>
            <span>{t.lab.localHint}</span>
            <button
              type="button"
              className={styles.resetButton}
              onClick={onResetParams}
              disabled={paramsAreDefault || isStreaming}
            >
              <ResetIcon size={14} />
              {t.textCompletion.resetParams}
            </button>
          </footer>
        </section>

        <section className={styles.card} aria-labelledby="completion-execution-title">
          <header className={styles.cardHeader}>
            <h2 id="completion-execution-title" className={styles.cardTitle}>
              <PlayIcon size={16} />
              {t.lab.execution}
            </h2>
            <Badge tone={executionBadge.tone}>{executionBadge.label}</Badge>
          </header>
          <div className={styles.cardBody}>
            <div className={styles.runRow}>
              {isStreaming ? (
                <button
                  type="button"
                  id="completion-stop"
                  className={styles.stopButton}
                  onClick={onStop}
                >
                  <StopIcon size={14} />
                  {t.textCompletion.stop}
                </button>
              ) : (
                <button
                  type="button"
                  id="completion-run"
                  className={styles.runButton}
                  disabled={!canRun}
                  onClick={onRun}
                  aria-describedby="completion-execution-hint"
                >
                  <PlayIcon size={15} />
                  {t.textCompletion.generate}
                </button>
              )}
              <span
                className={`${styles.runMeta} ${
                  runMetaTone === 'warning'
                    ? styles.runMetaWarning
                    : runMetaTone === 'ready'
                      ? styles.runMetaReady
                      : ''
                }`}
                data-tone={runMetaTone}
              >
                <CpuIcon size={14} />
                {runMeta}
              </span>
            </div>

            {executionAllowed ? (
              <p id="completion-execution-hint" className={styles.executionInfo} data-tone="ready">
                <InfoIcon size={15} />
                <span>{infoText}</span>
              </p>
            ) : (
              <p
                id="completion-execution-hint"
                className={failure ? styles.executionHint : styles.executionHintInfo}
                data-tone={failure ? 'warning' : 'info'}
              >
                {failure ? <LockIcon size={15} /> : <InfoIcon size={15} />}
                <span>{warningText}</span>
              </p>
            )}

            <p className={completionStyles.separationNote}>{t.textCompletion.separationNote}</p>

            {hasOutputPanel && (
              <div
                className={styles.outputPanel}
                role="region"
                aria-label={t.textCompletion.outputLabel}
              >
                <div className={styles.outputHeader}>
                  <span className={styles.outputTitle}>
                    {t.textCompletion.continuationTitle}
                  </span>
                  <div className={styles.outputMeta}>
                    {isStreaming ? (
                      <span className={styles.outputStatus}>
                        <span className={styles.streamDot} aria-hidden="true" />
                        {t.textCompletion.streaming}
                      </span>
                    ) : (
                      <span
                        className={
                          completionRun.status === 'error'
                            ? styles.outputStatusError
                            : styles.outputStatus
                        }
                      >
                        {statusLabel}
                      </span>
                    )}
                    {!isStreaming && (
                      <>
                        <button
                          type="button"
                          id="completion-copy"
                          className={styles.clearResult}
                          onClick={copyOutput}
                          disabled={completionRun.output === ''}
                        >
                          {copyState === 'copied' ? t.textCompletion.copied : t.textCompletion.copy}
                        </button>
                        <button
                          type="button"
                          id="completion-clear"
                          className={styles.clearResult}
                          onClick={onClearResult}
                        >
                          {t.textCompletion.clearOutput}
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {completionRun.output !== '' && (
                  <p id="completion-output" className={styles.outputText}>
                    {completionRun.output}
                  </p>
                )}
                {isStreaming && completionRun.output === '' && (
                  <p className={styles.outputWaiting}>{t.textCompletion.waiting}</p>
                )}
                {completionRun.status === 'no-answer' && (
                  <p className={styles.outputNoAnswer}>{t.textCompletion.noAnswer}</p>
                )}
                {completionRun.status === 'error' && completionRun.error !== null && (
                  <p className={styles.outputError} role="alert">
                    <strong>{completionRun.error.code}</strong> ·{' '}
                    {errorText(completionRun.error.message, language)}
                    {completionRun.error.retryable ? t.common.retryHint : ''}
                  </p>
                )}
                {copyState === 'error' && (
                  <p className={styles.outputError} role="status">
                    {t.textCompletion.copyFailed}
                  </p>
                )}
              </div>
            )}

            {hasOutputPanel && (
              <section
                className={completionStyles.metadata}
                aria-labelledby="completion-metadata-title"
              >
                <h3 id="completion-metadata-title" className={completionStyles.metadataTitle}>
                  {t.textCompletion.metadataTitle}
                </h3>
                <dl className={completionStyles.metadataGrid}>
                  <div className={completionStyles.metadataItem}>
                    <dt>{t.textCompletion.modelId}</dt>
                    <dd>{modelId ?? unavailable}</dd>
                  </div>
                  <div className={completionStyles.metadataItem}>
                    <dt>{t.textCompletion.revision}</dt>
                    <dd>{revision ?? t.textCompletion.notReported}</dd>
                  </div>
                  <div className={completionStyles.metadataItem}>
                    <dt>{t.textCompletion.backend}</dt>
                    <dd>{backend !== null ? providerLabel(backend) : unavailable}</dd>
                  </div>
                  <div className={completionStyles.metadataItem}>
                    <dt>{t.textCompletion.generatedTokens}</dt>
                    <dd>{generatedTokens ?? unavailable}</dd>
                  </div>
                  <div className={completionStyles.metadataItem}>
                    <dt>{t.textCompletion.duration}</dt>
                    <dd>{duration ?? unavailable}</dd>
                  </div>
                  <div className={completionStyles.metadataItem}>
                    <dt>{t.textCompletion.throughput}</dt>
                    <dd>{throughput ?? unavailable}</dd>
                  </div>
                  <div className={completionStyles.metadataItem}>
                    <dt>{t.textCompletion.executionStatus}</dt>
                    <dd>{statusLabel}</dd>
                  </div>
                  {completionRun.error !== null && (
                    <div className={completionStyles.metadataItem}>
                      <dt>{t.textCompletion.errorInfo}</dt>
                      <dd>
                        {completionRun.error.code} ·{' '}
                        {errorText(completionRun.error.message, language)}
                      </dd>
                    </div>
                  )}
                </dl>
                <p className={completionStyles.metadataNote}>{t.textCompletion.metadataNote}</p>
              </section>
            )}
          </div>
        </section>
      </div>
    </section>
  )
}
