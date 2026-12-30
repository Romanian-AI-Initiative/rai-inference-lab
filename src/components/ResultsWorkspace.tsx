import { errorText } from '../i18n/errors'
import { comparisonWarning, differenceValue, resultLabel } from '../i18n/results'
import { reasoningLabel } from '../i18n/values'
import { yesNoUnknown } from '../lib/models'
import { useLanguage } from '../i18n/useLanguage'
import { useMemo, useState } from 'react'
import {
  filterRuns,
  formatProvenance,
  formatRunMetric,
  parseComparisonResponse,
  RUN_STATUS_OPTIONS,
  statusLabel,
  statusTone,
  type ClientRunRecord,
  type ComparisonView,
  type StatusTone,
} from '../lib/runRecords'
import {
  isRedirectResponse,
  LOCAL_FETCH_REDIRECT,
  REDIRECT_BLOCKED_MESSAGE,
  resolveGatewayQueryUrl,
} from '../lib/networkBoundary.ts'
import type { RunHistoryState } from '../lib/useRunHistory'
import { Badge } from './Badge'
import { ActivityIcon, InfoIcon, ResetIcon } from './icons'
import styles from './ResultsWorkspace.module.css'

interface ResultsWorkspaceProps {
  gatewayOnline: boolean
  history: RunHistoryState
}

const MAX_COMPARE = 8
const TONE_CLASS: Record<StatusTone, string> = {
  ok: styles.statusOk,
  warn: styles.statusWarn,
  error: styles.statusError,
  muted: styles.statusMuted,
}

function shortHash(hash: string | null): string {
  if (hash === null) return '—'
  return `${hash.slice(0, 12)}…`
}

function formatTimestamp(value: string): string {
  return value.replace('T', ' ').replace(/\.\d+Z$/, 'Z')
}

export function ResultsWorkspace({ gatewayOnline, history }: ResultsWorkspaceProps) {
  const { t, language } = useLanguage()
  const [statusFilter, setStatusFilter] = useState('all')
  const [modelFilter, setModelFilter] = useState('all')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [comparison, setComparison] = useState<ComparisonView | null>(null)
  const [comparisonError, setComparisonError] = useState<string | null>(null)
  const [comparing, setComparing] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [clearSucceeded, setClearSucceeded] = useState<boolean | null>(null)

  const modelOptions = useMemo(
    () => [...new Set(history.runs.map((run) => run.model.id))].sort(),
    [history.runs],
  )
  const filteredRuns = useMemo(
    () =>
      filterRuns(history.runs, {
        status: statusFilter === 'all' ? undefined : statusFilter,
        model: modelFilter === 'all' ? undefined : modelFilter,
      }),
    [history.runs, statusFilter, modelFilter],
  )

  const pageBadge = !gatewayOnline
    ? { tone: 'locked' as const, label: t.results.unavailable }
    : !history.recordingEnabled
      ? { tone: 'locked' as const, label: t.common.recordingOff }
      : { tone: 'local' as const, label: t.results.recording }

  const announcement = !gatewayOnline
    ? t.results.offlineAnnouncement
    : history.error !== null
      ? `${t.results.resultsError} ${errorText(history.error, language)}`
      : history.loading
        ? t.results.loadingAnnouncement
        : history.loaded
          ? t.results.announcement(filteredRuns.length, history.runs.length)
          : ''

  const toggleSelection = (runId: string) => {
    setSelectedIds((current) => {
      if (current.includes(runId)) return current.filter((id) => id !== runId)
      if (current.length >= MAX_COMPARE) return current
      return [...current, runId]
    })
  }

  const runComparison = async () => {
    if (selectedIds.length < 2 || comparing) return
    setComparing(true)
    setComparisonError(null)
    try {
      const target = resolveGatewayQueryUrl(
        '/api/runs/compare',
        { ids: selectedIds.join(',') },
        ['/api/runs/compare'],
      )
      if (!target.ok) throw new Error(`Blocked gateway request: ${target.reason}`)
      const response = await fetch(target.target, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        redirect: LOCAL_FETCH_REDIRECT,
      })
      if (isRedirectResponse(response)) throw new Error(REDIRECT_BLOCKED_MESSAGE)
      if (!response.ok) throw new Error(`Gateway returned HTTP ${response.status}.`)
      const parsed = parseComparisonResponse((await response.json()) as unknown)
      if (parsed === null) throw new Error('The gateway returned an unreadable comparison.')
      setComparison(parsed)
    } catch (error) {
      setComparison(null)
      setComparisonError(error instanceof Error ? error.message : 'Comparison failed.')
    } finally {
      setComparing(false)
    }
  }

  const handleConfirmClear = async () => {
    if (clearing) return
    setClearing(true)
    const ok = await history.clearRecords()
    setClearing(false)
    setConfirmClear(false)
    setSelectedIds([])
    setComparison(null)
    setComparisonError(null)
    setClearSucceeded(ok)
  }

  return (
    <section className={styles.workspace} aria-labelledby="results-title">
      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>

      <header className={styles.pageHead}>
        <p className={styles.eyebrow}>{t.common.workspace}</p>
        <div className={styles.titleRow}>
          <h1 id="results-title" className={styles.title}>
            {t.pages.results}
          </h1>
          <Badge tone={pageBadge.tone}>{pageBadge.label}</Badge>
        </div>
        <p className={styles.subtitle}>
          {t.results.intro}
        </p>
      </header>

      <section className={styles.card} aria-labelledby="runs-title">
        <header className={styles.cardHeader}>
          <h2 id="runs-title" className={styles.cardTitle}>
            <ActivityIcon size={17} />
            {t.results.recorded}
          </h2>
          <Badge tone="neutral">{t.results.shown(filteredRuns.length)}</Badge>
        </header>
        <div className={styles.cardBody}>
          {!gatewayOnline ? (
            <p className={styles.notice}>
              <InfoIcon size={15} />
              <span>
                {t.results.offline}
              </span>
            </p>
          ) : (
            <>
              <div className={styles.controls}>
                <div className={styles.control}>
                  <label htmlFor="results-status-filter" className={styles.controlLabel}>
                    {t.common.status}
                  </label>
                  <select
                    id="results-status-filter"
                    className={styles.select}
                    value={statusFilter}
                    onChange={(event) => setStatusFilter(event.target.value)}
                  >
                    <option value="all">{t.common.statuses}</option>
                    {RUN_STATUS_OPTIONS.map((status) => (
                      <option key={status} value={status}>
                        {statusLabel(status, language)}
                      </option>
                    ))}
                  </select>
                </div>
                <div className={styles.control}>
                  <label htmlFor="results-model-filter" className={styles.controlLabel}>
                    Model
                  </label>
                  <select
                    id="results-model-filter"
                    className={styles.select}
                    value={modelFilter}
                    onChange={(event) => setModelFilter(event.target.value)}
                  >
                    <option value="all">{t.common.allModels}</option>
                    {modelOptions.map((modelId) => (
                      <option key={modelId} value={modelId}>
                        {modelId}
                      </option>
                    ))}
                  </select>
                </div>
                <button
                  type="button"
                  className={styles.button}
                  onClick={history.refresh}
                  disabled={history.loading}
                >
                  <ResetIcon size={14} />
                  {history.loading ? t.common.refreshing : t.common.refresh}
                </button>
              </div>

              {history.error !== null && (
                <p className={styles.errorText} role="alert">
                  {t.common.loadError} {errorText(history.error, language)}
                </p>
              )}
              {history.errors.length > 0 && (
                <p className={styles.warningText}>
                  {t.results.skipped(history.errors.length)}
                </p>
              )}

              {history.loading && !history.loaded && (
                <p className={styles.notice}>{t.results.loading}</p>
              )}

              {history.loaded && !history.recordingEnabled && (
                <p className={styles.emptyState}>
                  {t.common.recordingHint} <code>RAI_GATEWAY_RECORD_RUNS=true</code>{' '}
                  {t.results.recordingDisabled}
                </p>
              )}

              {history.loaded && history.recordingEnabled && filteredRuns.length === 0 && (
                <p className={styles.emptyState}>
                  {history.runs.length === 0
                    ? t.results.empty
                    : t.common.noRuns}
                </p>
              )}

              {filteredRuns.length > 0 && (
                <>
                  <div className={styles.tableWrap}>
                    <table className={styles.table}>
                      <caption className="visually-hidden">
                        {t.results.caption}
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col">{t.results.compare}</th>
                          <th scope="col">{t.results.timestamp}</th>
                          <th scope="col">Model</th>
                          <th scope="col">{t.common.status}</th>
                          <th scope="col">{t.results.finish}</th>
                          <th scope="col">{t.results.tokens}</th>
                          <th scope="col">TTFT</th>
                          <th scope="col">{t.results.latency}</th>
                          <th scope="col">{t.results.throughput}</th>
                          <th scope="col">{t.results.details}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredRuns.map((run) => {
                          const expanded = expandedId === run.runId
                          const selected = selectedIds.includes(run.runId)
                          const disableSelect = !selected && selectedIds.length >= MAX_COMPARE
                          return (
                            <RunRow
                              key={run.runId}
                              run={run}
                              expanded={expanded}
                              selected={selected}
                              disableSelect={disableSelect}
                              onToggleSelect={() => toggleSelection(run.runId)}
                              onToggleDetails={() =>
                                setExpandedId((current) => (current === run.runId ? null : run.runId))
                              }
                            />
                          )
                        })}
                      </tbody>
                    </table>
                  </div>

                  <div className={styles.compareBar}>
                    <button
                      type="button"
                      className={styles.buttonPrimary}
                      onClick={() => void runComparison()}
                      disabled={selectedIds.length < 2 || comparing}
                    >
                      {comparing
                        ? t.results.comparing
                        : t.results.compareSelected(selectedIds.length, MAX_COMPARE)}
                    </button>
                    {selectedIds.length > 0 && (
                      <button
                        type="button"
                        className={styles.button}
                        onClick={() => setSelectedIds([])}
                      >
                        {t.common.clearSelection}
                      </button>
                    )}
                    <span className={styles.hint}>{t.results.selectHint(MAX_COMPARE)}</span>
                  </div>
                </>
              )}

              {comparisonError !== null && (
                <p className={styles.errorText} role="alert">
                  {t.results.comparisonFailed} {errorText(comparisonError, language)}
                </p>
              )}

              {comparison !== null && (
                <div className={styles.comparison} aria-label={t.results.comparisonLabel}>
                  <div className={styles.comparisonHead}>
                    <h3 className={styles.comparisonTitle}>{t.results.comparison}</h3>
                    <Badge tone={comparison.comparable ? 'local' : 'locked'}>
                      {comparison.comparable ? t.results.comparable : t.results.notComparable}
                    </Badge>
                  </div>
                  {comparison.warnings.length > 0 && (
                    <ul className={styles.warningList} aria-label={t.results.warnings}>
                      {comparison.warnings.map((warning) => (
                        <li key={warning}>{comparisonWarning(warning, language)}</li>
                      ))}
                    </ul>
                  )}
                  <div className={styles.tableWrap}>
                    <table className={styles.table}>
                      <caption className="visually-hidden">{t.results.metrics}</caption>
                      <thead>
                        <tr>
                          <th scope="col">{t.results.metric}</th>
                          {comparison.runIds.map((runId) => (
                            <th key={runId} scope="col" title={runId}>
                              {runId.slice(0, 8)}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {comparison.metrics.map((metric) => (
                          <tr key={metric.key}>
                            <th scope="row" className={styles.metricLabel}>
                              {resultLabel(metric.label, language)}
                            </th>
                            {metric.values.map((entry) => (
                              <td key={entry.runId}>
                                <span className={styles.metricValue}>
                                  {entry.value === null
                                    ? t.common.unavailable
                                    : formatRunMetric(entry.value, metric.unit, language)}
                                </span>
                                <span className={styles.metricProvenance}>
                                  {formatProvenance(entry.provenance, language)}
                                </span>
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {comparison.differences.length > 0 && (
                    <div className={styles.tableWrap}>
                      <table className={styles.table}>
                        <caption className={styles.tableCaption}>
                          {t.results.differences}
                        </caption>
                        <thead>
                          <tr>
                            <th scope="col">{t.results.field}</th>
                            {comparison.runIds.map((runId) => (
                              <th key={runId} scope="col" title={runId}>
                                {runId.slice(0, 8)}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {comparison.differences.map((difference) => (
                            <tr key={difference.field}>
                              <th scope="row" className={styles.metricLabel}>
                                {resultLabel(difference.field, language)}
                              </th>
                              {difference.values.map((entry) => (
                                <td key={entry.runId}>{differenceValue(difference.field, entry.value, language)}</td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </section>

      <section className={styles.card} aria-labelledby="storage-title">
        <header className={styles.cardHeader}>
          <h2 id="storage-title" className={styles.cardTitle}>
            <InfoIcon size={16} />
            {t.results.privacy}
          </h2>
          <Badge tone="neutral">{t.common.localOnly}</Badge>
        </header>
        <div className={styles.cardBody}>
          <p className={styles.privacyText}>
            {t.results.storage} <code>~/.rai-inference-lab/runs-v1.jsonl</code>{t.results.override}{' '}
            <code>RAI_GATEWAY_DATA_DIR</code>{t.results.storageDetails}
          </p>
          {gatewayOnline && history.recordingEnabled && (
            <div className={styles.clearRow}>
              {!confirmClear ? (
                <button
                  type="button"
                  className={styles.buttonDanger}
                  onClick={() => {
                    setConfirmClear(true)
                    setClearSucceeded(null)
                  }}
                  disabled={history.runs.length === 0 || clearing}
                >
                  {t.results.clear}
                </button>
              ) : (
                <div className={styles.confirmBox} role="group" aria-label={t.results.confirmLabel}>
                  <span>
                    {t.results.deletePrompt(history.total)}
                  </span>
                  <button
                    type="button"
                    className={styles.buttonDanger}
                    onClick={() => void handleConfirmClear()}
                    disabled={clearing}
                  >
                    {clearing ? t.results.clearing : t.results.confirm}
                  </button>
                  <button
                    type="button"
                    className={styles.button}
                    onClick={() => setConfirmClear(false)}
                    disabled={clearing}
                  >
                    {t.results.cancel}
                  </button>
                </div>
              )}
              {clearSucceeded !== null && (
                <p className={styles.notice} role="status">
                  {clearSucceeded ? t.results.cleared : t.results.clearError}
                </p>
              )}
            </div>
          )}
        </div>
      </section>
    </section>
  )
}

interface RunRowProps {
  run: ClientRunRecord
  expanded: boolean
  selected: boolean
  disableSelect: boolean
  onToggleSelect: () => void
  onToggleDetails: () => void
}

function RunRow({ run, expanded, selected, disableSelect, onToggleSelect, onToggleDetails }: RunRowProps) {
  const { t, language, locale } = useLanguage()
  const detailsId = `run-details-${run.runId}`
  const unknown = t.common.unknown.toLowerCase()
  const metadata = (value: string) => value === 'unknown' ? unknown : value
  const metricValue = (key: 'outputTokens' | 'timeToFirstTokenMs' | 'totalLatencyMs' | 'tokensPerSecond') => {
    if (run.telemetry === null) return t.common.unavailable
    return formatRunMetric(run.telemetry[key].value, run.telemetry[key].unit, language)
  }
  const bytes = run.hardware.totalMemoryBytes
  const memory = !Number.isFinite(bytes) || bytes <= 0
    ? t.common.unavailable
    : `${(bytes / 1024 ** 3).toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} GB`
  return (
    <>
      <tr>
        <td>
          <input
            type="checkbox"
            className={styles.checkbox}
            checked={selected}
            disabled={disableSelect}
            onChange={onToggleSelect}
            aria-label={t.results.compareRun(run.runId)}
            title={disableSelect ? t.results.maxCompare(MAX_COMPARE) : undefined}
          />
        </td>
        <td className={styles.mono} title={run.recordedAt}>
          {formatTimestamp(run.recordedAt)}
        </td>
        <td className={styles.modelCell}>{run.model.id}</td>
        <td>
          <span className={`${styles.status} ${TONE_CLASS[statusTone(run.status)]}`}>
            {statusLabel(run.status, language)}
          </span>
        </td>
        <td className={styles.mono}>{resultLabel(run.finishReason ?? '—', language)}</td>
        <td className={styles.mono}>{metricValue('outputTokens')}</td>
        <td className={styles.mono}>{metricValue('timeToFirstTokenMs')}</td>
        <td className={styles.mono}>{metricValue('totalLatencyMs')}</td>
        <td className={styles.mono}>{metricValue('tokensPerSecond')}</td>
        <td>
          <button
            type="button"
            className={styles.detailsButton}
            onClick={onToggleDetails}
            aria-expanded={expanded}
            aria-controls={detailsId}
          >
            {expanded ? t.results.hide : t.results.details}
          </button>
        </td>
      </tr>
      {expanded && (
        <tr className={styles.detailRow}>
          <td colSpan={10}>
            <div id={detailsId} className={styles.detailGrid}>
              <dl className={styles.detailList}>
                <dt>{t.results.id}</dt>
                <dd className={styles.mono}>{run.runId}</dd>
                <dt>{t.common.provider}</dt>
                <dd>
                  {run.provider.id}
                  {run.provider.version !== null ? ` · ${run.provider.version}` : ''}
                </dd>
                <dt>Model</dt>
                <dd>
                  {t.results.modelDetails(
                    run.model.rawId, run.model.quantisation ?? unknown, run.model.engine ?? unknown,
                    yesNoUnknown(run.model.resident, language).toLowerCase(),
                  )}
                </dd>
                <dt>Context</dt>
                <dd>
                  {t.results.context(
                    run.model.loadedContextLength?.toLocaleString(locale) ?? unknown,
                    run.model.maxContextLength?.toLocaleString(locale) ?? unknown,
                  )}
                </dd>
                <dt>{t.common.parameters}</dt>
                <dd>
                  {t.results.parameters(
                    run.generation.temperature.toLocaleString(locale, { maximumFractionDigits: 20 }),
                    run.generation.topP.toLocaleString(locale, { maximumFractionDigits: 20 }),
                    run.generation.maxTokens, run.generation.seed, reasoningLabel(run.generation.reasoning, language),
                  )}
                </dd>
                <dt>{t.results.limits}</dt>
                <dd>
                  {t.results.serverLimits(
                    run.limits.maxOutputTokens, run.limits.defaultMaxTokens,
                    yesNoUnknown(run.limits.requireResidentModel, language).toLowerCase(),
                  )}
                </dd>
              </dl>
              <dl className={styles.detailList}>
                <dt>{t.common.prompt}</dt>
                <dd>
                  {run.prompt.redacted ? t.common.redacted : t.results.included} · {t.common.characters(run.prompt.characters)} ·
                  SHA-256 {shortHash(run.prompt.sha256)}
                </dd>
                <dt>{t.common.output}</dt>
                <dd>
                  {t.common.characters(run.output.characters)} · SHA-256 {shortHash(run.output.sha256)}
                </dd>
                <dt>{t.results.hardware}</dt>
                <dd>
                  {metadata(run.hardware.platform)} {metadata(run.hardware.release)} ({metadata(run.hardware.arch)}) ·{' '}
                  {run.hardware.cpuModel ?? t.results.unknownCpu} · {memory}
                </dd>
                <dt>{t.results.software}</dt>
                <dd>
                  {t.results.gateway} {metadata(run.software.gatewayVersion)} · Node {metadata(run.software.nodeVersion)} · {t.results.revision}{' '}
                  {run.software.gitCommit === null ? unknown : run.software.gitCommit.slice(0, 10)}
                </dd>
                {run.error !== null && (
                  <>
                    <dt>{t.results.error}</dt>
                    <dd>
                      {run.error.code} · {errorText(run.error.message, language)}
                      {run.error.retryable ? t.results.retryable : ''}
                    </dd>
                  </>
                )}
                {run.telemetry !== null && run.telemetry.gpuAdapterMemory.note !== '' && (
                  <>
                    <dt>{t.results.memoryNote}</dt>
                    <dd>{resultLabel(run.telemetry.gpuAdapterMemory.note, language)}</dd>
                  </>
                )}
              </dl>
            </div>
          </td>
        </tr>
      )}
    </>
  )
}
