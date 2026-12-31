import { errorText } from '../i18n/errors'
import { tokens } from '../i18n/format'
import { useLanguage } from '../i18n/useLanguage'
import type { GatewayModel } from '../lib/gateway'
import { labParameters, type LabParams } from '../lib/lab'
import type { TokenPresetAvailability } from '../lib/tokenPresets'
import { describeCompletion } from '../lib/runStatus'
import {
  adapterMemoryDetail,
  buildTelemetryTiles,
  formatOutputTokens,
  type TelemetryTone,
} from '../lib/telemetryDisplay'
import type { LabRunState } from '../lib/useLabRun'
import { Badge } from './Badge'
import { ParameterControl } from './ParameterControl'
import {
  ActivityIcon,
  CpuIcon,
  InfoIcon,
  LockIcon,
  PlayIcon,
  ResetIcon,
  SettingsIcon,
  StopIcon,
} from './icons'
import styles from './AdvancedLab.module.css'

interface AdvancedLabProps {
  params: LabParams
  maxTokensLimit: number
  maxTokensStep: number
  tokenPresets: TokenPresetAvailability
  paramsAreDefault: boolean
  prompt: string
  onParamChange: (key: keyof LabParams, value: number) => void
  onResetParams: () => void
  onPromptChange: (value: string) => void
  gatewayOnline: boolean
  gatewayReachable: boolean
  inferenceEnabled: boolean
  executionAllowed: boolean
  models: GatewayModel[]
  selectedModel: string
  onSelectedModelChange: (value: string) => void
  selectedModelLabel: string | null
  labRun: LabRunState
  onRun: () => void
  onStop: () => void
  onClearResult: () => void
}

export function AdvancedLab({
  params,
  maxTokensLimit,
  maxTokensStep,
  tokenPresets,
  paramsAreDefault,
  prompt,
  onParamChange,
  onResetParams,
  onPromptChange,
  gatewayOnline,
  gatewayReachable,
  inferenceEnabled,
  executionAllowed,
  models,
  selectedModel,
  onSelectedModelChange,
  selectedModelLabel,
  labRun,
  onRun,
  onStop,
  onClearResult,
}: AdvancedLabProps) {
  const { t, language } = useLanguage()
  const isStreaming = labRun.status === 'streaming'
  const hasOutputPanel = labRun.status !== 'idle'
  const canRun = executionAllowed && prompt.trim() !== '' && !isStreaming
  const telemetry = labRun.telemetry
  const telemetryTiles = buildTelemetryTiles(telemetry, language)
  const adapterMemoryNote = telemetry !== null ? adapterMemoryDetail(telemetry, language) : null

  // Amber warnings are reserved for real failures. Intentional disabling and
  // model selection are expected operational states with neutral styling.
  const failure = !gatewayReachable || (inferenceEnabled && !gatewayOnline)
  const pageBadge = !gatewayReachable
    ? { tone: 'locked' as const, label: t.lab.offline }
    : !inferenceEnabled
      ? { tone: 'neutral' as const, label: t.lab.approval }
      : !gatewayOnline
        ? { tone: 'locked' as const, label: t.lab.offline }
        : { tone: 'local' as const, label: t.lab.enabled }

  const subtitle = !gatewayReachable
    ? t.lab.introOffline
    : !inferenceEnabled
      ? t.lab.introLocked
      : !gatewayOnline
        ? t.lab.introOffline
        : t.lab.introReady

  const executionBadge = isStreaming
    ? { tone: 'local' as const, label: t.lab.running }
    : executionAllowed
      ? { tone: 'local' as const, label: t.lab.ready }
      : { tone: failure ? ('locked' as const) : ('neutral' as const), label: t.lab.unavailable }

  const runMeta = !gatewayReachable
    ? t.lab.disconnected
    : !inferenceEnabled
      ? selectedModelLabel !== null
        ? t.lab.selectedLocked(selectedModelLabel)
        : t.lab.locked
      : !gatewayOnline
        ? t.lab.disconnected
        : !executionAllowed
          ? t.lab.select
          : selectedModelLabel !== null
            ? t.lab.selected(selectedModelLabel)
            : t.lab.connected
  const runMetaTone = executionAllowed ? 'ready' : failure ? 'warning' : 'info'

  const warningText = !gatewayReachable
    ? t.lab.warnOffline
    : !inferenceEnabled
      ? t.lab.warnLocked
      : !gatewayOnline
        ? t.lab.warnOffline
        : t.lab.warnIneligible

  const infoText = isStreaming
    ? t.lab.outputStreaming
    : t.lab.outputReady

  const telemetryNote =
    telemetry !== null
      ? [t.lab.metricsNote, adapterMemoryNote].filter(Boolean).join(' ')
      : gatewayReachable
        ? t.lab.noMetrics
        : t.lab.noMetricsOffline

  const promptPlaceholder = executionAllowed
    ? t.lab.placeholder
    : t.lab.placeholderLocked

  const labIsThinking = isStreaming && labRun.output === '' && labRun.thinking
  const completion = describeCompletion(labRun.finishReason, labRun.truncated, labRun.outcome, language)
  const announcement = isStreaming
    ? labIsThinking
      ? t.lab.thinking
      : t.lab.streaming
    : labRun.status === 'complete'
      ? completion.state === 'completed'
        ? t.lab.complete
        : t.lab.incomplete(completion.label)
      : labRun.status === 'no-answer'
        ? t.lab.noAnswer
        : labRun.status === 'stopped'
          ? labRun.output === ''
            ? t.lab.stoppedEmpty
            : t.lab.stopped
          : labRun.status === 'error' && labRun.error !== null
            ? t.lab.failed(errorText(labRun.error.message, language))
            : ''

  return (
    <section className={styles.workspace} aria-labelledby="lab-title">
      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>

      <header className={styles.pageHead}>
        <p className={styles.eyebrow}>{t.common.workspace}</p>
        <div className={styles.titleRow}>
          <h1 id="lab-title" className={styles.title}>
            {t.pages.lab}
          </h1>
          <Badge tone={pageBadge.tone}>{pageBadge.label}</Badge>
        </div>
        <p className={styles.subtitle}>{subtitle}</p>
      </header>

      <div className={styles.grid}>
        <section className={styles.card} aria-labelledby="parameters-title">
          <header className={styles.cardHeader}>
            <h2 id="parameters-title" className={styles.cardTitle}>
              <SettingsIcon size={17} />
              {t.common.parameters}
            </h2>
            <Badge tone="local">{t.lab.local}</Badge>
          </header>
          <div className={styles.cardBody}>
            {labParameters(language).map(({ key, ...control }) => {
              const isMaxTokens = key === 'maxTokens'
              const max = isMaxTokens ? maxTokensLimit : control.max
              const step = isMaxTokens ? maxTokensStep : control.step
              const hintParts = [control.hint]
              if (isMaxTokens) {
                hintParts.push(t.lab.serverLimit(tokens(maxTokensLimit, language)))
                if (tokenPresets.contextLimit !== null) {
                  hintParts.push(
                    t.lab.contextLimit(tokens(tokenPresets.contextLimit, language)),
                  )
                }
              }
              if (isStreaming) hintParts.push(t.lab.controlsLocked)
              const hint = hintParts.join(' ')
              return (
                <ParameterControl
                  key={key}
                  {...control}
                  max={max}
                  step={step}
                  hint={hint}
                  value={params[key]}
                  onChange={(value) => onParamChange(key, value)}
                  disabled={isStreaming}
                  unit={isMaxTokens ? t.common.tokenUnit : undefined}
                  presets={isMaxTokens ? tokenPresets.options : undefined}
                  onSelectPreset={
                    isMaxTokens ? (value) => onParamChange('maxTokens', value) : undefined
                  }
                />
              )
            })}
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
              {t.lab.reset}
            </button>
          </footer>
        </section>

        <section className={styles.card} aria-labelledby="execution-title">
          <header className={styles.cardHeader}>
            <h2 id="execution-title" className={styles.cardTitle}>
              <PlayIcon size={16} />
              {t.lab.execution}
            </h2>
            <Badge tone={executionBadge.tone}>{executionBadge.label}</Badge>
          </header>
          <div className={styles.cardBody}>
            <div className={styles.field}>
              <label htmlFor="lab-model-select" className={styles.fieldLabel}>
                Model
              </label>
              <select
                id="lab-model-select"
                className={styles.modelSelect}
                value={models.some((model) => model.id === selectedModel) ? selectedModel : ''}
                onChange={(event) => onSelectedModelChange(event.target.value)}
                disabled={isStreaming || models.length === 0}
              >
                {models.length === 0 ? (
                  <option value="">{t.common.noModels}</option>
                ) : (
                  models.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.label} · {model.provider}
                    </option>
                  ))
                )}
              </select>
              <p className={styles.fieldHint}>
                {t.lab.modelHint}
              </p>
            </div>
            <div className={styles.field}>
              <label htmlFor="lab-prompt" className={styles.fieldLabel}>
                {t.common.prompt}
              </label>
              <textarea
                id="lab-prompt"
                className={styles.textarea}
                rows={4}
                placeholder={promptPlaceholder}
                value={prompt}
                onChange={(event) => onPromptChange(event.target.value)}
                disabled={isStreaming}
                aria-describedby="execution-hint"
              />
            </div>

            <div className={styles.runRow}>
              {isStreaming ? (
                <button type="button" className={styles.stopButton} onClick={onStop}>
                  <StopIcon size={14} />
                  {t.common.stop}
                </button>
              ) : (
                <button
                  type="button"
                  className={styles.runButton}
                  disabled={!canRun}
                  onClick={onRun}
                  aria-describedby="execution-hint"
                >
                  <PlayIcon size={15} />
                  {t.lab.run}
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
              <p id="execution-hint" className={styles.executionInfo} data-tone="ready">
                <InfoIcon size={15} />
                <span>{infoText}</span>
              </p>
            ) : (
              <p
                id="execution-hint"
                className={failure ? styles.executionHint : styles.executionHintInfo}
                data-tone={failure ? 'warning' : 'info'}
              >
                {failure ? <LockIcon size={15} /> : <InfoIcon size={15} />}
                <span>{warningText}</span>
              </p>
            )}

            {hasOutputPanel && (
              <div className={styles.outputPanel} role="region" aria-label={t.lab.outputLabel}>
                <div className={styles.outputHeader}>
                  <span className={styles.outputTitle}>{t.common.output}</span>
                  <div className={styles.outputMeta}>
                    {isStreaming ? (
                      <span className={styles.outputStatus}>
                        <span className={styles.streamDot} aria-hidden="true" />
                        {labIsThinking ? t.common.thinking : t.lab.sending}
                      </span>
                    ) : labRun.status === 'complete' ? (
                      <span className={styles.outputStatus}>{completion.label}</span>
                    ) : labRun.status === 'no-answer' ? (
                      <span className={styles.outputStatusNoAnswer}>{t.lab.noFinal}</span>
                    ) : labRun.status === 'stopped' ? (
                      <span className={styles.outputStatus}>
                        {labRun.output === ''
                          ? t.lab.stopNoAnswer
                          : t.lab.stopPartial}
                      </span>
                    ) : (
                      <span className={styles.outputStatusError}>{t.lab.failedStatus}</span>
                    )}
                    {!isStreaming && telemetry !== null && (
                      <span className={styles.outputTokens}>
                        {formatOutputTokens(telemetry, language) ?? t.lab.noTokens}
                      </span>
                    )}
                    {!isStreaming && (
                      <button
                        type="button"
                        className={styles.clearResult}
                        onClick={onClearResult}
                      >
                        {t.lab.clear}
                      </button>
                    )}
                  </div>
                </div>
                {labRun.output !== '' && <p className={styles.outputText}>{labRun.output}</p>}
                {isStreaming && labRun.output === '' && !labIsThinking && (
                  <p className={styles.outputWaiting}>{t.common.waiting}</p>
                )}
                {labRun.status === 'no-answer' && (
                  <p className={styles.outputNoAnswer}>{completion.label}</p>
                )}
                {labRun.status === 'error' && labRun.error !== null && (
                  <p className={styles.outputError} role="alert">
                    <strong>{labRun.error.code}</strong> · {errorText(labRun.error.message, language)}
                    {labRun.error.retryable ? t.common.retryHint : ''}
                  </p>
                )}
              </div>
            )}
          </div>
        </section>

        <section
          className={`${styles.card} ${styles.telemetryCard}`}
          aria-labelledby="telemetry-title"
        >
          <header className={styles.cardHeader}>
            <h2 id="telemetry-title" className={styles.cardTitle}>
              <ActivityIcon size={17} />
              {t.lab.telemetry}
            </h2>
            {telemetry !== null ? (
              <Badge tone="local">{t.lab.latest}</Badge>
            ) : (
              <Badge tone="locked">{t.lab.unavailable}</Badge>
            )}
          </header>
          <div className={styles.telemetryGrid}>
            {telemetryTiles.map((tile) => {
              const chipClass: Record<TelemetryTone, string> = {
                measured: styles.metricChipMeasured,
                provider: styles.metricChipReported,
                derived: styles.metricChipDerived,
                observed: styles.metricChipObserved,
                muted: '',
              }
              return (
                <div
                  key={tile.key}
                  className={styles.metric}
                  role="group"
                  aria-label={tile.ariaLabel}
                >
                  <span className={styles.metricLabel}>{tile.label}</span>
                  <div className={styles.metricFoot}>
                    <p className={styles.metricValue}>
                      {tile.value}
                      <span className={styles.metricUnit}>{tile.unit}</span>
                    </p>
                    <span className={`${styles.metricChip} ${chipClass[tile.tone]}`}>
                      {tile.chip}
                    </span>
                  </div>
                </div>
              )
            })}
          </div>
          <p className={styles.telemetryNote}>
            <InfoIcon size={14} />
            <span>{telemetryNote}</span>
          </p>
        </section>
      </div>
    </section>
  )
}
