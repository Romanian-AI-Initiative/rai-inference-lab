import { errorText, probeError } from '../i18n/errors'
import { formatBytes, tokens } from '../i18n/format'
import { useLanguage } from '../i18n/useLanguage'
import { useState } from 'react'
import { useSettings } from '../lib/useSettings.ts'
import {
  REPORT_FORMATS,
  readPreferredReportFormat,
  writePreferredReportFormat,
  type ReportFormat,
} from '../lib/uiPreferences.ts'
import { REPORT_FORMAT_INFO } from '../lib/reports.ts'
import { Badge } from './Badge'
import { InfoIcon, LockIcon, ResetIcon, SettingsIcon, ShieldIcon } from './icons'
import kit from './WorkspaceKit.module.css'
import styles from './SettingsWorkspace.module.css'

interface SettingsWorkspaceProps {
  hasModels: boolean
  gatewayOnline: boolean
  gatewayLoading: boolean
  gatewayCheckedAt: string | null
  onRefreshGateway: () => void
}

export function SettingsWorkspace({
  hasModels,
  gatewayOnline,
  gatewayLoading,
  gatewayCheckedAt,
  onRefreshGateway,
}: SettingsWorkspaceProps) {
  const { t, language, locale } = useLanguage()
  const settings = useSettings(true, gatewayOnline)
  const [preferredFormat, setPreferredFormat] = useState<ReportFormat>(() => readPreferredReportFormat())
  const [preferenceSaved, setPreferenceSaved] = useState(false)
  const data = settings.data
  const connected = data?.providers.some(p => p.configured && p.reachable === true) === true
  const available = connected && (data?.modelAvailable ?? hasModels)
  const refreshing = settings.loading || gatewayLoading
  const formatMs = (value: number) => {
    const ms = `${value.toLocaleString(locale)} ms`
    const seconds = (value / 1000).toLocaleString(locale, { maximumFractionDigits: 2 })
    return value >= 1000 ? `${seconds} s (${ms})` : ms
  }

  const handleRefresh = () => {
    onRefreshGateway()
    settings.refresh()
  }

  const handlePreferredFormat = (format: ReportFormat) => {
    setPreferredFormat(format)
    setPreferenceSaved(writePreferredReportFormat(format))
  }

  return (
    <section className={kit.workspace} aria-labelledby="settings-title">
      <header className={kit.pageHead}>
        <p className={kit.eyebrow}>{t.common.explore}</p>
        <div className={kit.titleRow}>
          <h1 id="settings-title" className={kit.title}>
            {t.pages.settings}
          </h1>
          <Badge tone="local">{t.settings.readOnly}</Badge>
          {!gatewayOnline && <Badge tone="locked">{t.common.offline}</Badge>}
        </div>
        <p className={kit.subtitle}>
          {t.settings.intro}
        </p>
      </header>

      {!gatewayOnline && !gatewayLoading && (
        <section className={kit.card} aria-labelledby="settings-offline-title">
          <header className={kit.cardHeader}>
            <h2 id="settings-offline-title" className={kit.cardTitle}>
              <InfoIcon size={16} />
              {t.common.offline}
            </h2>
            <button
              type="button"
              id="settings-refresh"
              className={kit.button}
              onClick={handleRefresh}
              disabled={refreshing}
            >
              <ResetIcon size={14} />
              {refreshing ? t.settings.checking : t.settings.check}
            </button>
          </header>
          <div className={kit.cardBody}>
            <p className={kit.emptyState} role="status">
              {t.settings.noConnection}
            </p>
          </div>
        </section>
      )}

      {gatewayOnline && settings.loading && data === null && (
        <section className={kit.card} aria-labelledby="settings-loading-title">
          <header className={kit.cardHeader}>
            <h2 id="settings-loading-title" className={kit.cardTitle}>
              <SettingsIcon size={16} />
              {t.settings.loading}
            </h2>
          </header>
          <div className={kit.cardBody}>
            <p className={kit.emptyState} role="status">
              {t.settings.reading}
            </p>
          </div>
        </section>
      )}

      {gatewayOnline && settings.error !== null && (
        <section className={kit.card} aria-labelledby="settings-error-title">
          <header className={kit.cardHeader}>
            <h2 id="settings-error-title" className={kit.cardTitle}>
              <InfoIcon size={16} />
              {t.settings.unavailable}
            </h2>
            <button type="button" id="settings-refresh" className={kit.button} onClick={handleRefresh}>
              <ResetIcon size={14} />
              {t.common.retry}
            </button>
          </header>
          <div className={kit.cardBody}>
            <p className={kit.errorText} role="alert">
              {t.settings.error} {errorText(settings.error, language)}
            </p>
          </div>
        </section>
      )}

      {gatewayOnline && data !== null && (
        <>
          <div className={kit.badgeRow} role="status" id="settings-status">
            <Badge tone="local">{t.settings.gatewayOnline}</Badge>
            <Badge tone={data.inference.enabled ? 'local' : 'neutral'}>{data.inference.enabled ? t.settings.inferenceOn : t.settings.inferenceOff}</Badge>
            <Badge tone={connected ? 'local' : 'neutral'}>{connected ? t.settings.providerConnected : t.settings.providerDisconnected}</Badge>
            <Badge tone={available ? 'local' : 'neutral'}>{available ? t.settings.modelAvailable : t.settings.modelUnavailable}</Badge>
          </div>
          {data.adminPolicy && (
            <section className={kit.card} aria-labelledby="settings-admin-title">
              <h2 id="settings-admin-title" className={kit.cardTitle}>{t.settings.adminPolicy}</h2>
              <div className={kit.cardBody}>
                <p className={kit.mono}>{data.adminPolicy.model}</p>
                <p className={kit.hint}>{t.settings.relay}: {data.adminPolicy.relayEnabled ? t.settings.enabled : t.settings.disabled}</p>
                <p className={kit.hint}>{t.settings.digest}: {data.adminPolicy.revision ?? '—'}</p>
                <p className={kit.hint}>{t.settings.policyHint}</p>
              </div>
            </section>
          )}
          <section className={kit.card} aria-labelledby="settings-gateway-title">
            <header className={kit.cardHeader}>
              <h2 id="settings-gateway-title" className={kit.cardTitle}>
                <SettingsIcon size={16} />
                {t.settings.connection}
              </h2>
              <div className={kit.badgeRow}>
                <Badge tone="local">{t.common.connected}</Badge>
                <button
                  type="button"
                  id="settings-refresh"
                  className={kit.button}
                  onClick={handleRefresh}
                  disabled={refreshing}
                >
                  <ResetIcon size={14} />
                  {refreshing ? t.common.refreshing : t.settings.refresh}
                </button>
              </div>
            </header>
            <div className={kit.cardBody}>
              <div className={kit.keyGrid}>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.settings.version}</span>
                  <span className={kit.keyValue}>{data.gateway.version}</span>
                </div>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.settings.address}</span>
                  <span className={`${kit.keyValue} ${kit.mono}`}>
                    http://{data.gateway.host}:{data.gateway.port}
                  </span>
                </div>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.settings.node}</span>
                  <span className={kit.keyValue}>{data.gateway.nodeVersion}</span>
                </div>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.settings.loopback}</span>
                  <span className={kit.keyValue}>{data.gateway.loopbackOnly ? t.common.yes : t.common.no}</span>
                </div>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.settings.authentication}</span>
                  <span className={kit.keyValue}>
                    {data.gateway.authenticationEnabled ? t.settings.enabled : t.settings.noAuthentication}
                  </span>
                </div>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.settings.checked}</span>
                  <span className={kit.keyValue}>{data.checkedAt}</span>
                </div>
              </div>
              <p className={kit.hint}>
                {t.settings.snapshot(gatewayCheckedAt)}{' '}
                {data.gateway.allowedOrigins.length === 0
                  ? t.settings.noOrigins
                  : data.gateway.allowedOrigins.join(', ')}
                {t.settings.connectionNote}
              </p>
            </div>
          </section>

          <div className={styles.twoColumn}>
            <section className={kit.card} aria-labelledby="settings-inference-title">
              <header className={kit.cardHeader}>
                <h2 id="settings-inference-title" className={kit.cardTitle}>
                  <LockIcon size={16} />
                  {t.settings.authorisation}
                </h2>
                <Badge tone={data.inference.enabled ? 'local' : 'locked'}>
                  {data.inference.enabled ? t.settings.byEnvironment : t.settings.defaultOff}
                </Badge>
              </header>
              <div className={kit.cardBody}>
                <div className={kit.keyGrid}>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.live}</span>
                    <span className={kit.keyValue}>
                      {data.inference.enabled ? t.settings.enabled : t.common.safeDefault}
                    </span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.residency}</span>
                    <span className={kit.keyValue}>
                      {data.inference.requireResidentModel ? t.settings.required : t.common.optional}
                    </span>
                  </div>
                  <div className={`${kit.keyItem} ${styles.spanAll}`}>
                    <span className={kit.keyLabel}>{t.settings.environmentVariable}</span>
                    <span className={`${kit.keyValue} ${kit.mono}`}>{data.inference.envVar}</span>
                  </div>
                </div>
                <div className={kit.infoBox}>
                  <ShieldIcon size={16} />
                  <span>
                    {t.settings.safety}
                  </span>
                </div>
              </div>
            </section>

            <section className={kit.card} aria-labelledby="settings-privacy-title">
              <header className={kit.cardHeader}>
                <h2 id="settings-privacy-title" className={kit.cardTitle}>
                  <ShieldIcon size={16} />
                  {t.settings.privacy}
                </h2>
                <Badge tone={data.privacy.recordRuns ? 'local' : 'neutral'}>
                  {data.privacy.recordRuns ? t.settings.recordingOn : t.common.recordingOff}
                </Badge>
              </header>
              <div className={kit.cardBody}>
                <div className={kit.keyGrid}>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.records}</span>
                    <span className={kit.keyValue}>
                      {data.privacy.recordRuns ? t.settings.enabled : t.settings.disabledDefault}
                    </span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.prompt}</span>
                    <span className={kit.keyValue}>
                      {data.privacy.recordPrompts ? t.settings.included : t.settings.redacted}
                    </span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.reasoning}</span>
                    <span className={kit.keyValue}>{data.privacy.reasoningTextStored ? t.common.yes : t.settings.never}</span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.memory}</span>
                    <span className={kit.keyValue}>
                      {data.privacy.gpuMemorySamplerEnabled ? t.settings.whole : t.settings.off}
                    </span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.directory}</span>
                    <span className={kit.keyValue}>
                      {data.privacy.runDataDirectory === 'default'
                        ? t.settings.defaultPath
                        : t.settings.customPath}
                    </span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.directoryVariable}</span>
                    <span className={`${kit.keyValue} ${kit.mono}`}>{data.privacy.runDataEnvVar}</span>
                  </div>
                </div>
                <p className={kit.hint}>
                  {t.settings.dataNote}
                </p>
              </div>
            </section>
          </div>

          <section className={kit.card} aria-labelledby="settings-providers-title">
            <header className={kit.cardHeader}>
              <h2 id="settings-providers-title" className={kit.cardTitle}>
                <SettingsIcon size={16} />
                {t.settings.providers}
              </h2>
              <Badge tone="neutral">{t.settings.readOnly}</Badge>
            </header>
            <div className={kit.cardBody}>
              <div className={styles.providerGrid}>
                {data.providers.map((provider) => (
                  <article key={provider.id} className={styles.providerCard}>
                    <header className={styles.providerHead}>
                      <h3>{provider.label}</h3>
                      <div className={kit.badgeRow}>
                        <span className={`${kit.status} ${provider.configured ? kit.statusInfo : kit.statusMuted}`}>
                          {provider.configured ? t.settings.configured : t.settings.disabled}
                        </span>
                        {provider.configured && (
                          <span className={`${kit.status} ${provider.reachable ? kit.statusOk : kit.statusWarn}`}>
                            {provider.reachable ? t.settings.reachable : t.settings.unreachable}
                          </span>
                        )}
                      </div>
                    </header>
                    <div className={kit.keyGrid}>
                      <div className={kit.keyItem}>
                        <span className={kit.keyLabel}>{t.settings.probe}</span>
                        <span className={kit.keyValue} title={provider.error ?? undefined}>
                          {provider.configured
                            ? provider.reachable
                              ? `${t.settings.reachable}${provider.latencyMs !== null ? ` · ${provider.latencyMs.toLocaleString(locale)} ms` : ''}`
                              : `${t.settings.unreachable}${provider.error !== null ? ` · ${probeError(provider.error, language)}` : ''}`
                            : t.settings.notProbed}
                        </span>
                      </div>
                      <div className={kit.keyItem}>
                        <span className={kit.keyLabel}>{t.settings.environmentVariable}</span>
                        <span className={`${kit.keyValue} ${kit.mono}`}>{provider.envVar}</span>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
              <p className={kit.hint}>
                {t.settings.providerHint}
              </p>
            </div>
          </section>

          <div className={styles.twoColumn}>
            <section className={kit.card} aria-labelledby="settings-limits-title">
              <header className={kit.cardHeader}>
                <h2 id="settings-limits-title" className={kit.cardTitle}>
                  <SettingsIcon size={16} />
                  {t.settings.limits}
                </h2>
                <Badge tone="neutral">{t.settings.enforced}</Badge>
              </header>
              <div className={kit.cardBody}>
                <div className={kit.keyGrid}>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.lab.maxTokens}</span>
                    <span className={kit.keyValue}>{tokens(data.limits.maxOutputTokens, language)}</span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.defaultLimit}</span>
                    <span className={kit.keyValue}>{tokens(data.limits.defaultMaxTokens, language)}</span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.maxRequest}</span>
                    <span className={kit.keyValue}>{formatBytes(data.limits.maxBodyBytes, language)}</span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.concurrency}</span>
                    <span className={kit.keyValue}>{data.limits.maxConcurrentRuns}</span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.discoveryTimeout}</span>
                    <span className={kit.keyValue}>{formatMs(data.limits.discoveryTimeoutMs)}</span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.firstTokenTimeout}</span>
                    <span className={kit.keyValue}>{formatMs(data.limits.firstTokenTimeoutMs)}</span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.idleTimeout}</span>
                    <span className={kit.keyValue}>{formatMs(data.limits.idleTimeoutMs)}</span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.totalTimeout}</span>
                    <span className={kit.keyValue}>{formatMs(data.limits.totalTimeoutMs)}</span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.allowed}</span>
                    <span className={`${kit.keyValue} ${data.limits.allowedModels === null ? '' : kit.mono}`}>
                      {data.limits.allowedModels === null
                        ? t.settings.unrestricted
                        : data.limits.allowedModels.join(', ')}
                    </span>
                  </div>
                </div>
                <p className={kit.hint}>
                  {t.settings.limitHint} {data.limits.maxPrefixBytes !== null && data.limits.requestsPerMinute !== null &&
                    t.settings.memberLimit(data.limits.maxPrefixBytes, data.limits.requestsPerMinute)}
                </p>
              </div>
            </section>

            <section className={kit.card} aria-labelledby="settings-benchmark-title">
              <header className={kit.cardHeader}>
                <h2 id="settings-benchmark-title" className={kit.cardTitle}>
                  <ShieldIcon size={16} />
                  {t.settings.safetyTitle}
                </h2>
                <Badge tone="neutral">{t.common.localOnly}</Badge>
              </header>
              <div className={kit.cardBody}>
                <div className={kit.keyGrid}>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.trustedVersion}</span>
                    <span className={kit.keyValue}>v{data.benchmark.trustedCorpusVersion}</span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.browserExecution}</span>
                    <span className={kit.keyValue}>
                      {data.benchmark.browserExecutionAvailable ? t.settings.available : t.settings.noExecution}
                    </span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.cli}</span>
                    <span className={`${kit.keyValue} ${kit.mono}`}>
                      {data.benchmark.liveExecutionRequires.join('  +  ')}
                    </span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.pdf}</span>
                    <span className={kit.keyValue}>
                      {data.reports.pdfGenerationAvailable
                        ? t.settings.pdfAvailable
                        : t.settings.pdfUnavailable}
                    </span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.promptPolicy}</span>
                    <span className={kit.keyValue}>
                      {data.reports.defaultPromptPolicy === 'redacted' ? t.settings.hidden : data.reports.defaultPromptPolicy}
                    </span>
                  </div>
                  <div className={kit.keyItem}>
                    <span className={kit.keyLabel}>{t.settings.protection}</span>
                    <span className={kit.keyValue}>
                      {data.reports.defaultPathsRedacted ? t.settings.protectionEnabled : t.settings.protectionOff}
                    </span>
                  </div>
                </div>
                <p className={kit.hint}>
                  {t.settings.exportNote}
                </p>
              </div>
            </section>
          </div>

          {!data.gateway.authenticationEnabled && <section className={kit.card} aria-labelledby="settings-env-title">
            <header className={kit.cardHeader}>
              <h2 id="settings-env-title" className={kit.cardTitle}>
                <InfoIcon size={16} />
                {t.settings.environment}
              </h2>
              <Badge tone="locked">{t.settings.restart}</Badge>
            </header>
            <div className={kit.cardBody}>
              <div className={kit.tableWrap}>
                <table className={kit.table}>
                  <caption className={kit.tableCaption}>
                    {t.settings.caption}
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">{t.settings.environmentVariable}</th>
                      <th scope="col">{t.settings.value}</th>
                      <th scope="col">{t.settings.purpose}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td className={kit.mono}>RAI_GATEWAY_ENABLE_INFERENCE</td>
                      <td>{String(data.inference.enabled)}</td>
                      <td>{t.settings.optIn}</td>
                    </tr>
                    <tr>
                      <td className={kit.mono}>RAI_GATEWAY_REQUIRE_RESIDENT_MODEL</td>
                      <td>{String(data.inference.requireResidentModel)}</td>
                      <td>{t.settings.requireResident}</td>
                    </tr>
                    <tr>
                      <td className={kit.mono}>RAI_GATEWAY_OLLAMA_URL</td>
                      <td className={kit.mono}>{data.providers.find((p) => p.id === 'ollama')?.configured ? t.settings.configured : 'off'}</td>
                      <td>{t.settings.ollama}</td>
                    </tr>
                    <tr>
                      <td className={kit.mono}>RAI_GATEWAY_LMSTUDIO_URL</td>
                      <td className={kit.mono}>{data.providers.find((p) => p.id === 'lmstudio')?.configured ? t.settings.configured : 'off'}</td>
                      <td>{t.settings.lmstudio}</td>
                    </tr>
                    <tr>
                      <td className={kit.mono}>RAI_GATEWAY_MAX_OUTPUT_TOKENS</td>
                      <td>{data.limits.maxOutputTokens}</td>
                      <td>{t.settings.ceiling}</td>
                    </tr>
                    <tr>
                      <td className={kit.mono}>RAI_GATEWAY_DEFAULT_MAX_TOKENS</td>
                      <td>{data.limits.defaultMaxTokens}</td>
                      <td>{t.settings.defaultTokens}</td>
                    </tr>
                    <tr>
                      <td className={kit.mono}>RAI_GATEWAY_MAX_CONCURRENT_RUNS</td>
                      <td>{data.limits.maxConcurrentRuns}</td>
                      <td>{t.settings.simultaneous}</td>
                    </tr>
                    <tr>
                      <td className={kit.mono}>RAI_GATEWAY_ALLOWED_MODELS</td>
                      <td className={kit.mono}>{data.limits.allowedModels === null ? t.settings.noRestrictions : data.limits.allowedModels.join(', ')}</td>
                      <td>{t.settings.allowlist}</td>
                    </tr>
                    <tr>
                      <td className={kit.mono}>RAI_GATEWAY_RECORD_RUNS</td>
                      <td>{String(data.privacy.recordRuns)}</td>
                      <td>{t.settings.save}</td>
                    </tr>
                    <tr>
                      <td className={kit.mono}>RAI_GATEWAY_RECORD_PROMPTS</td>
                      <td>{String(data.privacy.recordPrompts)}</td>
                      <td>{t.settings.savePrompts}</td>
                    </tr>
                    <tr>
                      <td className={kit.mono}>RAI_GATEWAY_DATA_DIR</td>
                      <td>{data.privacy.runDataDirectory === 'default' ? t.settings.defaultValue : t.settings.customValue}</td>
                      <td>{t.settings.path}</td>
                    </tr>
                    <tr>
                      <td className={kit.mono}>RAI_GATEWAY_GPU_MEMORY_SAMPLER</td>
                      <td>{String(data.privacy.gpuMemorySamplerEnabled)}</td>
                      <td>{t.settings.sampler}</td>
                    </tr>
                    <tr>
                      <td className={kit.mono}>RAI_GATEWAY_ALLOWED_ORIGINS</td>
                      <td>{t.settings.originCount(data.gateway.allowedOrigins.length)}</td>
                      <td>{t.settings.origins}</td>
                    </tr>
                    <tr>
                      <td className={kit.mono}>RAI_BENCHMARK_ALLOW_LIVE</td>
                      <td>{t.settings.notEvaluated}</td>
                      <td>{t.settings.benchmarkGate}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p className={kit.hint}>
                {t.settings.restartHint}
              </p>
            </div>
          </section>}
        </>
      )}

      <section className={kit.card} aria-labelledby="settings-preferences-title">
        <header className={kit.cardHeader}>
          <h2 id="settings-preferences-title" className={kit.cardTitle}>
            <SettingsIcon size={16} />
            {t.settings.preferences}
          </h2>
          <Badge tone="neutral">{t.settings.local}</Badge>
        </header>
        <div className={kit.cardBody}>
          <div className={kit.controls}>
            <div className={kit.control}>
              <label htmlFor="settings-report-format" className={kit.controlLabel}>
                {t.settings.preferredFormat}
              </label>
              <select
                id="settings-report-format"
                className={kit.select}
                value={preferredFormat}
                onChange={(event) => handlePreferredFormat(event.target.value as ReportFormat)}
              >
                {REPORT_FORMATS.map((format) => (
                  <option key={format} value={format}>
                    {REPORT_FORMAT_INFO[format].label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <p className={kit.hint} role="status">
            {preferenceSaved
              ? t.settings.saved(REPORT_FORMAT_INFO[preferredFormat].label)
              : t.settings.preferenceHint}
          </p>
          <p className={kit.hint}>
            {t.settings.stored}
          </p>
        </div>
      </section>
    </section>
  )
}
