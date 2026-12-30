import { errorText } from '../i18n/errors'
import { formatBytes } from '../i18n/format'
import { resultLabel } from '../i18n/results'
import { useLanguage } from '../i18n/useLanguage'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  REPORT_FORMATS,
  readPreferredReportFormat,
  type ReportFormat,
} from '../lib/uiPreferences.ts'
import {
  REPORT_FORMAT_INFO,
  exportRunsReport,
  triggerBrowserDownload,
} from '../lib/reports.ts'
import {
  RUN_STATUS_OPTIONS,
  filterRuns,
  statusLabel,
  statusTone,
} from '../lib/runRecords.ts'
import type { RunHistoryState } from '../lib/useRunHistory.ts'
import { Badge } from './Badge'
import { InfoIcon, LockIcon, ReportIcon, ResetIcon, ShieldIcon } from './icons'
import kit from './WorkspaceKit.module.css'
import styles from './ReportsWorkspace.module.css'

interface ReportsWorkspaceProps {
  gatewayOnline: boolean
  history: RunHistoryState
}

const MAX_REPORT_RUNS = 50

function toneClass(status: string): string {
  switch (statusTone(status)) {
    case 'ok':
      return kit.statusOk
    case 'warn':
      return kit.statusWarn
    case 'error':
      return kit.statusError
    default:
      return kit.statusMuted
  }
}

export function ReportsWorkspace({ gatewayOnline, history }: ReportsWorkspaceProps) {
  const { t, language } = useLanguage()
  const [statusFilter, setStatusFilter] = useState('all')
  const [modelFilter, setModelFilter] = useState('all')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [format, setFormat] = useState<ReportFormat>(() => readPreferredReportFormat())
  const [generating, setGenerating] = useState(false)
  const [success, setSuccess] = useState<{ filename: string; bytes: number; count: number } | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const controllerRef = useRef<AbortController | null>(null)

  useEffect(
    () => () => {
      controllerRef.current?.abort()
    },
    [],
  )

  const filteredRuns = useMemo(
    () =>
      filterRuns(history.runs, {
        ...(statusFilter === 'all' ? {} : { status: statusFilter }),
        ...(modelFilter === 'all' ? {} : { model: modelFilter }),
      }),
    [history.runs, statusFilter, modelFilter],
  )

  const modelOptions = useMemo(
    () => [...new Set(history.runs.map((run) => run.model.id))].sort(),
    [history.runs],
  )

  const existingIds = useMemo(() => new Set(history.runs.map((run) => run.runId)), [history.runs])
  const validSelectedIds = useMemo(
    () => selectedIds.filter((id) => existingIds.has(id)),
    [selectedIds, existingIds],
  )
  const allVisibleSelected =
    filteredRuns.length > 0 && filteredRuns.every((run) => validSelectedIds.includes(run.runId))

  const toggleRun = (runId: string) => {
    setSuccess(null)
    setErrorMessage(null)
    const exists = validSelectedIds.includes(runId)
    if (exists) {
      setSelectedIds(validSelectedIds.filter((id) => id !== runId))
      return
    }
    if (validSelectedIds.length >= MAX_REPORT_RUNS) {
      setErrorMessage('too-many-runs')
      return
    }
    setSelectedIds([...validSelectedIds, runId])
  }

  const selectAllVisible = () => {
    setSuccess(null)
    setErrorMessage(null)
    const merged = new Set(validSelectedIds)
    for (const run of filteredRuns) {
      if (merged.size >= MAX_REPORT_RUNS) break
      merged.add(run.runId)
    }
    setSelectedIds([...merged])
  }

  const clearSelection = () => {
    setSelectedIds([])
    setSuccess(null)
    setErrorMessage(null)
  }

  const handleGenerate = () => {
    if (!gatewayOnline || generating || validSelectedIds.length === 0) return
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setGenerating(true)
    setSuccess(null)
    setErrorMessage(null)
    void exportRunsReport(validSelectedIds, format, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return
        triggerBrowserDownload(result.blob, result.filename)
        setSuccess({ filename: result.filename, bytes: result.bytes, count: validSelectedIds.length })
        setGenerating(false)
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        if (error instanceof Error && error.name === 'AbortError') return
        setErrorMessage(error instanceof Error ? error.message : 'Report generation failed.')
        setGenerating(false)
      })
  }

  const canExport = gatewayOnline && history.loaded && history.recordingEnabled && validSelectedIds.length > 0 && !generating

  return (
    <section className={kit.workspace} aria-labelledby="reports-title">
      <header className={kit.pageHead}>
        <p className={kit.eyebrow}>{t.common.workspace}</p>
        <div className={kit.titleRow}>
          <h1 id="reports-title" className={kit.title}>
            {t.pages.reports}
          </h1>
          <Badge tone="local">{t.reports.local}</Badge>
          {history.loaded && !history.recordingEnabled && <Badge tone="locked">{t.common.recordingOff}</Badge>}
          {!gatewayOnline && <Badge tone="locked">{t.common.offline}</Badge>}
        </div>
        <p className={kit.subtitle}>
          {t.reports.intro}
        </p>
      </header>

      {!gatewayOnline && (
        <section className={kit.card} aria-labelledby="reports-offline-title">
          <header className={kit.cardHeader}>
            <h2 id="reports-offline-title" className={kit.cardTitle}>
              <InfoIcon size={16} />
              {t.common.offline}
            </h2>
          </header>
          <div className={kit.cardBody}>
            <p className={kit.emptyState} role="status">
              {t.common.gatewayAt} <code>http://127.0.0.1:8787</code> {t.reports.offline}{' '}
              <code>npm run gateway</code>{t.reports.offlineEnd}
            </p>
          </div>
        </section>
      )}

      {gatewayOnline && history.loading && !history.loaded && (
        <section className={kit.card} aria-labelledby="reports-loading-title">
          <header className={kit.cardHeader}>
            <h2 id="reports-loading-title" className={kit.cardTitle}>
              <ReportIcon size={16} />
              {t.reports.loading}
            </h2>
          </header>
          <div className={kit.cardBody}>
            <p className={kit.emptyState} role="status">
              {t.reports.reading}
            </p>
          </div>
        </section>
      )}

      {gatewayOnline && history.error !== null && (
        <section className={kit.card} aria-labelledby="reports-error-title">
          <header className={kit.cardHeader}>
            <h2 id="reports-error-title" className={kit.cardTitle}>
              <InfoIcon size={16} />
              {t.reports.unavailable}
            </h2>
            <button
              type="button"
              id="reports-refresh"
              className={kit.button}
              onClick={history.refresh}
              disabled={history.loading}
            >
              <ResetIcon size={14} />
              {t.common.retry}
            </button>
          </header>
          <div className={kit.cardBody}>
            <p className={kit.errorText} role="alert">
              {t.common.loadError} {errorText(history.error, language)}
            </p>
          </div>
        </section>
      )}

      {gatewayOnline && history.loaded && history.error === null && !history.recordingEnabled && (
        <section className={kit.card} aria-labelledby="reports-disabled-title">
          <header className={kit.cardHeader}>
            <h2 id="reports-disabled-title" className={kit.cardTitle}>
              <LockIcon size={16} />
              {t.reports.eligibility}
            </h2>
            <Badge tone="locked">{t.common.recordingOff}</Badge>
          </header>
          <div className={kit.cardBody}>
            <p className={kit.emptyState} id="reports-disabled-state">
              {t.common.recordingHint} <code>RAI_GATEWAY_RECORD_RUNS=true</code>{' '}
              {t.reports.disabled}
            </p>
            <p className={kit.hint}>
              {t.reports.cli} <code>npm run export:runs</code>{t.reports.cliEnd}
            </p>
          </div>
        </section>
      )}

      {gatewayOnline && history.loaded && history.error === null && history.recordingEnabled && history.runs.length === 0 && (
        <section className={kit.card} aria-labelledby="reports-empty-title">
          <header className={kit.cardHeader}>
            <h2 id="reports-empty-title" className={kit.cardTitle}>
              <ReportIcon size={16} />
              {t.reports.eligibility}
            </h2>
            <Badge tone="neutral">{t.reports.noRuns}</Badge>
          </header>
          <div className={kit.cardBody}>
            <p className={kit.emptyState} id="reports-empty-state">
              {t.reports.empty}
            </p>
            <button
              type="button"
              id="reports-refresh"
              className={kit.button}
              onClick={history.refresh}
              disabled={history.loading}
            >
              <ResetIcon size={14} />
              {history.loading ? t.common.refreshing : t.reports.refresh}
            </button>
          </div>
        </section>
      )}

      {gatewayOnline && history.loaded && history.error === null && history.recordingEnabled && history.runs.length > 0 && (
        <>
          <section className={kit.card} aria-labelledby="reports-inventory-title">
            <header className={kit.cardHeader}>
              <h2 id="reports-inventory-title" className={kit.cardTitle}>
                <ReportIcon size={16} />
                {t.reports.inventory}
              </h2>
              <div className={kit.badgeRow}>
                <Badge tone="local">
                  {t.reports.count(history.total)}
                </Badge>
                <button
                  type="button"
                  id="reports-refresh"
                  className={kit.button}
                  onClick={history.refresh}
                  disabled={history.loading || generating}
                >
                  <ResetIcon size={14} />
                  {history.loading ? t.common.refreshing : t.common.refresh}
                </button>
              </div>
            </header>
            <div className={kit.cardBody}>
              {history.errors.length > 0 && (
                <p className={kit.warningText} role="alert">
                  {t.reports.skipped(history.errors.length)}
                </p>
              )}
              <div className={kit.controls}>
                <div className={kit.control}>
                  <label htmlFor="reports-status-filter" className={kit.controlLabel}>
                    {t.common.status}
                  </label>
                  <select
                    id="reports-status-filter"
                    className={kit.select}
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
                <div className={kit.control}>
                  <label htmlFor="reports-model-filter" className={kit.controlLabel}>
                    Model
                  </label>
                  <select
                    id="reports-model-filter"
                    className={kit.select}
                    value={modelFilter}
                    onChange={(event) => setModelFilter(event.target.value)}
                  >
                    <option value="all">{t.common.allModels}</option>
                    {modelOptions.map((model) => (
                      <option key={model} value={model}>
                        {model}
                      </option>
                    ))}
                  </select>
                </div>
                <button
                  type="button"
                  className={kit.button}
                  onClick={selectAllVisible}
                  disabled={allVisibleSelected || generating || filteredRuns.length === 0}
                >
                  {t.reports.selectAll}
                </button>
                <button
                  type="button"
                  className={kit.button}
                  onClick={clearSelection}
                  disabled={validSelectedIds.length === 0 || generating}
                >
                  {t.common.clearSelection}
                </button>
              </div>
              <p className={kit.hint} role="status">
                {t.reports.shown(filteredRuns.length, history.runs.length, validSelectedIds.length, MAX_REPORT_RUNS)}
              </p>
              {filteredRuns.length === 0 ? (
                <p className={kit.emptyState}>{t.common.noRuns}</p>
              ) : (
                <div className={kit.tableWrap}>
                  <table className={kit.table}>
                    <caption className={kit.tableCaption}>
                      {t.reports.caption}
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">{t.reports.select}</th>
                        <th scope="col">{t.reports.run}</th>
                        <th scope="col">{t.reports.recorded}</th>
                        <th scope="col">{t.reports.kind}</th>
                        <th scope="col">Model</th>
                        <th scope="col">{t.common.status}</th>
                        <th scope="col">{t.common.prompt}</th>
                        <th scope="col">{t.reports.output}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredRuns.map((run) => {
                        const checked = validSelectedIds.includes(run.runId)
                        const disabled =
                          generating || (!checked && validSelectedIds.length >= MAX_REPORT_RUNS)
                        return (
                          <tr key={run.runId}>
                            <td>
                              <input
                                type="checkbox"
                                className={kit.checkbox}
                                checked={checked}
                                disabled={disabled}
                                onChange={() => toggleRun(run.runId)}
                                aria-label={t.reports.selectRun(run.runId)}
                              />
                            </td>
                            <td className={kit.mono}>{run.runId}</td>
                            <td className={kit.mono}>{run.recordedAt}</td>
                            <td>{resultLabel(run.kind, language)}</td>
                            <td className={kit.mono}>{run.model.id}</td>
                            <td>
                              <span className={`${kit.status} ${toneClass(run.status)}`}>
                                {statusLabel(run.status, language)}
                              </span>
                            </td>
                            <td>{run.prompt.redacted ? t.common.redacted : t.reports.stored}</td>
                            <td>{t.common.characters(run.output.characters)} · {t.reports.digestOnly}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>

          <section className={kit.card} aria-labelledby="reports-export-title">
            <header className={kit.cardHeader}>
              <h2 id="reports-export-title" className={kit.cardTitle}>
                <ShieldIcon size={16} />
                {t.reports.export}
              </h2>
              <Badge tone="neutral">{t.reports.sanitised}</Badge>
            </header>
            <div className={kit.cardBody}>
              <fieldset className={styles.formatFieldset}>
                <legend className={kit.controlLabel}>{t.reports.formats}</legend>
                <div className={styles.formatGrid}>
                  {REPORT_FORMATS.map((candidate) => (
                    <label
                      key={candidate}
                      className={`${styles.formatCard} ${format === candidate ? styles.formatCardActive : ''}`}
                    >
                      <input
                        id={`reports-format-${candidate}`}
                        type="radio"
                        name="report-format"
                        className={kit.radio}
                        value={candidate}
                        checked={format === candidate}
                        onChange={() => setFormat(candidate)}
                        disabled={generating}
                      />
                      <span className={styles.formatText}>
                        <span className={styles.formatTitle}>{REPORT_FORMAT_INFO[candidate].label}</span>
                        <span className={kit.hint}>{t.formats[candidate]}</span>
                        {candidate === 'pdf' && (
                          <span className={kit.hint}>
                            {t.reports.pdfHint}
                          </span>
                        )}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <div className={kit.infoBox}>
                <ShieldIcon size={16} />
                <span>
                  {t.reports.policy}
                </span>
              </div>

              <div className={styles.generateRow}>
                <button
                  type="button"
                  id="reports-generate"
                  className={kit.buttonPrimary}
                  onClick={handleGenerate}
                  disabled={!canExport}
                >
                  <ReportIcon size={15} />
                  {generating
                    ? t.reports.generating(REPORT_FORMAT_INFO[format].label)
                    : t.reports.generate(REPORT_FORMAT_INFO[format].label, validSelectedIds.length)}
                </button>
                <p className={kit.hint}>
                  {validSelectedIds.length === 0
                    ? t.reports.selectHint
                    : t.reports.generateHint}
                </p>
              </div>

              {errorMessage !== null && (
                <p className={kit.errorText} role="alert">
                  {t.reports.error}{' '}
                  {errorMessage === 'too-many-runs'
                    ? t.reports.tooMany(MAX_REPORT_RUNS)
                    : errorText(errorMessage, language)}
                  {format === 'pdf'
                    ? t.reports.pdfError
                    : ''}
                </p>
              )}
              {success !== null && (
                <p className={kit.successText} role="status">
                  {t.reports.success(success.filename, formatBytes(success.bytes, language), success.count)}
                </p>
              )}

              <p className={kit.hint}>
                {t.reports.history}
              </p>
            </div>
          </section>
        </>
      )}
    </section>
  )
}
