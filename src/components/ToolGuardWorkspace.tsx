import { useCallback, useEffect, useMemo, useState } from 'react'
import demoPolicy from '../../tools/tool_call_validator/examples/demo_policy.json'
import { useLanguage } from '../i18n/useLanguage.ts'
import type { GatewayModel } from '../lib/gateway.ts'
import {
  probeModelToolCall,
  ToolGuardRequestError,
  validateToolCall,
} from '../lib/toolGuardClient.ts'
import {
  TOOL_GUARD_DECISIONS,
  type ProbeResponse,
  type ToolValidationResult,
} from '../lib/toolGuard.ts'
import { Badge } from './Badge.tsx'
import { PlayIcon, ShieldIcon } from './icons.tsx'
import kit from './WorkspaceKit.module.css'
import styles from './ToolGuardWorkspace.module.css'

const MAX_RECENT_CHECKS = 10
const JSON_INDENT_SPACES = 2

const ARGUMENT_FORMATS = {
  object: 'object',
  json: 'json',
} as const

const PDP_STATUS = {
  unknown: 'unknown',
  online: 'online',
  offline: 'offline',
} as const

type PdpStatus = (typeof PDP_STATUS)[keyof typeof PDP_STATUS]

const CONNECTION_CHECK = {
  tool: 'get_weather',
  arguments: { city: 'Bucharest', units: 'celsius' },
} as const

type ArgumentFormat = (typeof ARGUMENT_FORMATS)[keyof typeof ARGUMENT_FORMATS]

const EXAMPLE_IDS = [
  'weather',
  'docs',
  'unknown',
  'reserved',
  'integer',
  'duplicate',
  'nonPrintable',
  'oversizedString',
  'wrongType',
  'missing',
] as const

type ExampleId = (typeof EXAMPLE_IDS)[number]

interface ExamplePayload {
  tool: string
  format: ArgumentFormat
  argumentsText: string
}

interface RecentCheck {
  id: string
  tool: string
  code: string
  decision: string
  at: string
}

interface ToolGuardWorkspaceProps {
  models: GatewayModel[]
  gatewayReachable: boolean
  inferenceEnabled: boolean
}

function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, JSON_INDENT_SPACES)
  } catch {
    return String(value)
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof ToolGuardRequestError) return error.message
  if (error instanceof Error) return error.message
  return 'Unexpected Tool Guard error.'
}

function decisionTone(decision: string | null | undefined): 'local' | 'locked' | 'neutral' {
  if (decision === TOOL_GUARD_DECISIONS.allow) return 'local'
  if (decision === TOOL_GUARD_DECISIONS.deny) return 'locked'
  return 'neutral'
}

function DecisionDetails({ result }: { result: ToolValidationResult }) {
  const { t } = useLanguage()
  return (
    <dl className={styles.resultGrid}>
      <div className={styles.resultRow}>
        <dt>{t.toolGuard.codeLabel}</dt>
        <dd>
          <code>{result.code}</code>
        </dd>
      </div>
      <div className={styles.resultRow}>
        <dt>{t.toolGuard.fieldLabel}</dt>
        <dd>{result.field ?? '—'}</dd>
      </div>
      <div className={styles.resultRow}>
        <dt>{t.toolGuard.reasonLabel}</dt>
        <dd>{result.reason}</dd>
      </div>
    </dl>
  )
}

export function ToolGuardWorkspace({
  models,
  gatewayReachable,
  inferenceEnabled,
}: ToolGuardWorkspaceProps) {
  const { t, locale } = useLanguage()

  const [pdpStatus, setPdpStatus] = useState<PdpStatus>(PDP_STATUS.unknown)
  const [pdpLatencyMs, setPdpLatencyMs] = useState<number | null>(null)
  const [showPolicy, setShowPolicy] = useState(false)

  const [requestedModel, setRequestedModel] = useState('')
  const [prompt, setPrompt] = useState('')
  const [probeLoading, setProbeLoading] = useState(false)
  const [probeResult, setProbeResult] = useState<ProbeResponse | null>(null)
  const [probeError, setProbeError] = useState<string | null>(null)

  const [toolName, setToolName] = useState('get_weather')
  const [argumentFormat, setArgumentFormat] = useState<ArgumentFormat>(ARGUMENT_FORMATS.object)
  const [argumentsText, setArgumentsText] = useState(
    prettyJson({ city: 'Bucharest', units: 'celsius' }),
  )
  const [validateLoading, setValidateLoading] = useState(false)
  const [validateResult, setValidateResult] = useState<ToolValidationResult | null>(null)
  const [validateError, setValidateError] = useState<string | null>(null)
  const [recent, setRecent] = useState<RecentCheck[]>([])

  const toolModels = useMemo(
    () =>
      models.filter(
        (model) =>
          model.provider === 'ollama' &&
          model.capabilities.chat === true &&
          model.capabilities.tools === true,
      ),
    [models],
  )

  const selectedModel = useMemo(
    () =>
      toolModels.some((model) => model.id === requestedModel)
        ? requestedModel
        : (toolModels[0]?.id ?? ''),
    [toolModels, requestedModel],
  )

  const checkConnection = useCallback(async () => {
    const startedAt = performance.now()
    try {
      await validateToolCall(CONNECTION_CHECK.tool, CONNECTION_CHECK.arguments)
      setPdpStatus(PDP_STATUS.online)
      setPdpLatencyMs(Math.round(performance.now() - startedAt))
    } catch {
      setPdpStatus(PDP_STATUS.offline)
      setPdpLatencyMs(null)
    }
  }, [])

  // Initial PDP reachability probe; setState happens after `await`, so this is
  // a false positive of react(set-state-in-effect).
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect
    void checkConnection()
  }, [checkConnection])

  const addRecent = useCallback((entries: Array<Pick<ToolValidationResult, 'tool' | 'code' | 'decision'>>) => {
    const timestamp = new Date().toISOString()
    setRecent((current) => [
      ...entries.map((entry, index) => ({
        id: `${timestamp}-${index}-${entry.code}`,
        tool: entry.tool ?? '—',
        code: entry.code,
        decision: entry.decision,
        at: timestamp,
      })),
      ...current,
    ].slice(0, MAX_RECENT_CHECKS))
  }, [])

  const handleProbe = useCallback(async () => {
    if (selectedModel === '' || prompt.trim() === '' || probeLoading) return
    setProbeLoading(true)
    setProbeError(null)
    setProbeResult(null)
    try {
      const result = await probeModelToolCall(selectedModel, prompt)
      setProbeResult(result)
      setPdpStatus(PDP_STATUS.online)
      setPdpLatencyMs(result.pdpLatencyMs)
      addRecent(result.results)
    } catch (error) {
      setProbeError(errorMessage(error))
    } finally {
      setProbeLoading(false)
    }
  }, [selectedModel, prompt, probeLoading, addRecent])

  const handleValidate = useCallback(async () => {
    if (toolName === '' || validateLoading) return
    setValidateLoading(true)
    setValidateError(null)
    setValidateResult(null)

    let argumentsValue: unknown = argumentsText
    if (argumentFormat === ARGUMENT_FORMATS.object) {
      try {
        argumentsValue = JSON.parse(argumentsText) as unknown
      } catch (error) {
        setValidateLoading(false)
        setValidateError(error instanceof Error ? error.message : 'Invalid JSON.')
        return
      }
    }

    const startedAt = performance.now()
    try {
      const response = await validateToolCall(toolName, argumentsValue)
      setValidateResult(response.result)
      setPdpStatus(PDP_STATUS.online)
      setPdpLatencyMs(Math.round(performance.now() - startedAt))
      addRecent([response.result])
    } catch (error) {
      setPdpStatus(PDP_STATUS.offline)
      setPdpLatencyMs(null)
      setValidateError(errorMessage(error))
    } finally {
      setValidateLoading(false)
    }
  }, [toolName, argumentsText, argumentFormat, validateLoading, addRecent])

  const examples = useMemo<Record<ExampleId, ExamplePayload>>(() => ({
    weather: {
      tool: 'get_weather',
      format: ARGUMENT_FORMATS.object,
      argumentsText: prettyJson({ city: 'Bucharest', units: 'celsius' }),
    },
    docs: {
      tool: 'search_docs',
      format: ARGUMENT_FORMATS.object,
      argumentsText: prettyJson({ query: 'gpu memory', limit: 3 }),
    },
    unknown: {
      tool: 'not_an_approved_tool',
      format: ARGUMENT_FORMATS.object,
      argumentsText: prettyJson({}),
    },
    reserved: {
      tool: 'get_weather',
      format: ARGUMENT_FORMATS.object,
      // Keep this as literal JSON: an object literal __proto__ key would set the
      // prototype instead of becoming an own enumerable property.
      argumentsText: '{\n  "city": "Bucharest",\n  "__proto__": { "polluted": true }\n}',
    },
    integer: {
      tool: 'search_docs',
      // Raw JSON preserves the exact 2^53 + 1 literal; a JavaScript number
      // literal would be rounded before it could be sent to Python.
      format: ARGUMENT_FORMATS.json,
      argumentsText: '{\n  "query": "large id",\n  "limit": 9007199254740993\n}',
    },
    duplicate: {
      tool: 'get_weather',
      format: ARGUMENT_FORMATS.json,
      argumentsText: '{"city":"Bucharest","city":"Cluj"}',
    },
    nonPrintable: {
      tool: 'bad\u001b[31mname',
      format: ARGUMENT_FORMATS.object,
      argumentsText: prettyJson({}),
    },
    oversizedString: {
      tool: 'search_docs',
      format: ARGUMENT_FORMATS.object,
      argumentsText: prettyJson({ query: 'a'.repeat(600) }),
    },
    wrongType: {
      tool: 'get_weather',
      format: ARGUMENT_FORMATS.object,
      argumentsText: prettyJson({ city: 42 }),
    },
    missing: {
      tool: 'get_weather',
      format: ARGUMENT_FORMATS.object,
      argumentsText: prettyJson({ units: 'celsius' }),
    },
  }), [])

  const applyExample = useCallback((id: ExampleId) => {
    const example = examples[id]
    setToolName(example.tool)
    setArgumentFormat(example.format)
    setArgumentsText(example.argumentsText)
    setValidateResult(null)
    setValidateError(null)
  }, [examples])

  const exampleLabel = (id: ExampleId): string => {
    const labels: Record<ExampleId, string> = {
      weather: t.toolGuard.exampleWeather,
      docs: t.toolGuard.exampleDocs,
      unknown: t.toolGuard.exampleUnknown,
      reserved: t.toolGuard.exampleReserved,
      integer: t.toolGuard.exampleInteger,
      duplicate: t.toolGuard.exampleDuplicate,
      nonPrintable: t.toolGuard.exampleNonPrintable,
      oversizedString: t.toolGuard.exampleOversizedString,
      wrongType: t.toolGuard.exampleWrongType,
      missing: t.toolGuard.exampleMissing,
    }
    return labels[id]
  }

  const healthBadge = !gatewayReachable
    ? { tone: 'locked' as const, label: t.common.offline }
    : pdpStatus === PDP_STATUS.online
      ? { tone: 'local' as const, label: t.toolGuard.healthOnline }
      : pdpStatus === PDP_STATUS.offline
        ? { tone: 'locked' as const, label: t.toolGuard.healthOffline }
        : { tone: 'neutral' as const, label: t.toolGuard.healthChecking }

  return (
    <section className={kit.workspace} aria-labelledby="tool-guard-title">
      <header className={kit.pageHead}>
        <p className={kit.eyebrow}>{t.toolGuard.eyebrow}</p>
        <div className={kit.titleRow}>
          <h1 id="tool-guard-title" className={kit.title}>
            {t.toolGuard.title}
          </h1>
          <Badge tone="neutral">{t.toolGuard.shadowBadge}</Badge>
        </div>
        <p className={kit.subtitle}>{t.toolGuard.intro}</p>
      </header>

      <div className={styles.notice} role="note">
        {t.toolGuard.shadowNotice}
      </div>

      {!gatewayReachable && (
        <div className={styles.errorBox} role="alert">
          {t.common.offline}
        </div>
      )}

      <div className={styles.grid}>
        <section className={kit.card} aria-labelledby="tool-guard-health-title">
          <header className={kit.cardHeader}>
            <h2 id="tool-guard-health-title" className={kit.cardTitle}>
              <ShieldIcon size={16} />
              {t.toolGuard.healthTitle}
            </h2>
            <Badge tone={healthBadge.tone}>{healthBadge.label}</Badge>
          </header>
          <div className={kit.cardBody}>
            <div className={styles.metaRow}>
              {pdpStatus === PDP_STATUS.online && pdpLatencyMs !== null && (
                <span>{t.toolGuard.latency(pdpLatencyMs)}</span>
              )}
              <span>{t.toolGuard.localOnly}</span>
            </div>
            <div className={styles.inlineActions}>
              <button
                type="button"
                className={kit.button}
                onClick={() => void checkConnection()}
              >
                {pdpStatus === PDP_STATUS.unknown
                  ? t.toolGuard.healthChecking
                  : t.toolGuard.refresh}
              </button>
            </div>
            {!inferenceEnabled && (
              <div className={styles.notice}>{t.toolGuard.inferenceLocked}</div>
            )}
          </div>
        </section>

        <section className={kit.card} aria-labelledby="tool-guard-policy-title">
          <header className={kit.cardHeader}>
            <h2 id="tool-guard-policy-title" className={kit.cardTitle}>
              {t.toolGuard.policyTitle}
            </h2>
            <Badge tone="local">
              {t.toolGuard.policyTools(Object.keys(demoPolicy).length)}
            </Badge>
          </header>
          <div className={kit.cardBody}>
            <details
              className={styles.policyDetails}
              open={showPolicy}
              onToggle={(event) => setShowPolicy(event.currentTarget.open)}
            >
              <summary>{showPolicy ? t.toolGuard.hidePolicy : t.toolGuard.showPolicy}</summary>
              <pre className={styles.codeBlock}>{prettyJson(demoPolicy)}</pre>
            </details>
          </div>
        </section>
      </div>

      <div className={styles.grid}>
        <section className={kit.card} aria-labelledby="tool-guard-probe-title">
          <header className={kit.cardHeader}>
            <h2 id="tool-guard-probe-title" className={kit.cardTitle}>
              <PlayIcon size={16} />
              {t.toolGuard.probeTitle}
            </h2>
          </header>
          <div className={kit.cardBody}>
            <p className={kit.subtitle}>{t.toolGuard.probeDescription}</p>
            <div className={styles.formGrid}>
              <label className={styles.field}>
                <span className={kit.controlLabel}>{t.toolGuard.modelLabel}</span>
                <select
                  className={kit.select}
                  value={selectedModel}
                  onChange={(event) => setRequestedModel(event.target.value)}
                  disabled={toolModels.length === 0 || probeLoading}
                >
                  {toolModels.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.label}
                    </option>
                  ))}
                </select>
                {toolModels.length === 0 && (
                  <span className={styles.metaRow}>{t.toolGuard.modelEmpty}</span>
                )}
              </label>

              <label className={styles.field}>
                <span className={kit.controlLabel}>{t.toolGuard.promptLabel}</span>
                <textarea
                  className={styles.textarea}
                  value={prompt}
                  placeholder={t.toolGuard.promptPlaceholder}
                  onChange={(event) => setPrompt(event.target.value)}
                  disabled={probeLoading}
                />
              </label>

              <div className={styles.inlineActions}>
                <button
                  type="button"
                  className={kit.buttonPrimary}
                  onClick={() => void handleProbe()}
                  disabled={probeLoading || selectedModel === '' || prompt.trim() === '' || !inferenceEnabled}
                >
                  <PlayIcon size={15} />
                  {probeLoading ? t.toolGuard.probing : t.toolGuard.probeButton}
                </button>
              </div>

              {probeError !== null && (
                <div className={styles.errorBox} role="alert">
                  {probeError}
                </div>
              )}

              {probeResult !== null && (
                <div className={styles.stack}>
                  {probeResult.toolCalls.length === 0 && (
                    <div className={styles.callCard}>
                      <p>{t.toolGuard.noToolCalls}</p>
                      {probeResult.content !== '' && (
                        <>
                          <span className={kit.controlLabel}>{t.toolGuard.modelContent}</span>
                          <pre className={styles.codeBlock}>{probeResult.content}</pre>
                        </>
                      )}
                    </div>
                  )}

                  {probeResult.toolCalls.map((call, index) => {
                    const result = probeResult.results[index]
                    return (
                      <article key={call.id} className={styles.callCard}>
                        <div className={styles.callHeader}>
                          <div className={styles.callTitle}>
                            <code>{call.name ?? 'unknown'}</code>
                            <span className={styles.metaRow}>{call.id}</span>
                          </div>
                          <Badge tone={decisionTone(result?.decision)}>
                            {result?.decision ?? t.toolGuard.decisionNone}
                          </Badge>
                        </div>
                        <span className={kit.controlLabel}>{t.toolGuard.argumentsLabel}</span>
                        <pre className={styles.codeBlock}>{prettyJson(call.arguments)}</pre>
                        {result !== undefined && <DecisionDetails result={result} />}
                      </article>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        </section>

        <section className={kit.card} aria-labelledby="tool-guard-playground-title">
          <header className={kit.cardHeader}>
            <h2 id="tool-guard-playground-title" className={kit.cardTitle}>
              <ShieldIcon size={16} />
              {t.toolGuard.playgroundTitle}
            </h2>
          </header>
          <div className={kit.cardBody}>
            <p className={kit.subtitle}>{t.toolGuard.playgroundDescription}</p>

            <div className={styles.examples} aria-label={t.toolGuard.examplesLabel}>
              {EXAMPLE_IDS.map((id) => (
                <button
                  key={id}
                  type="button"
                  className={`${kit.button} ${styles.exampleButton}`}
                  onClick={() => applyExample(id)}
                >
                  {exampleLabel(id)}
                </button>
              ))}
            </div>

            <div className={styles.formGrid}>
              <label className={styles.field}>
                <span className={kit.controlLabel}>{t.toolGuard.toolLabel}</span>
                <input
                  className={kit.input}
                  list="tool-guard-tool-names"
                  value={toolName}
                  placeholder={t.toolGuard.toolPlaceholder}
                  onChange={(event) => setToolName(event.target.value)}
                />
                <datalist id="tool-guard-tool-names">
                  {Object.keys(demoPolicy).map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
              </label>

              <label className={styles.field}>
                <span className={kit.controlLabel}>{t.toolGuard.formatLabel}</span>
                <select
                  className={kit.select}
                  value={argumentFormat}
                  onChange={(event) => setArgumentFormat(event.target.value as ArgumentFormat)}
                >
                  <option value={ARGUMENT_FORMATS.object}>{t.toolGuard.formatObject}</option>
                  <option value={ARGUMENT_FORMATS.json}>{t.toolGuard.formatJson}</option>
                </select>
              </label>

              <label className={styles.field}>
                <span className={kit.controlLabel}>{t.toolGuard.argumentsJsonLabel}</span>
                <textarea
                  className={styles.jsonInput}
                  value={argumentsText}
                  spellCheck={false}
                  onChange={(event) => setArgumentsText(event.target.value)}
                />
              </label>

              <div className={styles.inlineActions}>
                <button
                  type="button"
                  className={kit.buttonPrimary}
                  onClick={() => void handleValidate()}
                  disabled={validateLoading || toolName === ''}
                >
                  <ShieldIcon size={15} />
                  {validateLoading ? t.toolGuard.validating : t.toolGuard.validateButton}
                </button>
              </div>

              {validateError !== null && (
                <div className={styles.errorBox} role="alert">
                  {validateError}
                </div>
              )}

              {validateResult !== null && (
                <article className={styles.callCard}>
                  <div className={styles.callHeader}>
                    <code>{validateResult.tool ?? toolName}</code>
                    <Badge tone={decisionTone(validateResult.decision)}>
                      {validateResult.decision}
                    </Badge>
                  </div>
                  <DecisionDetails result={validateResult} />
                </article>
              )}
            </div>
          </div>
        </section>
      </div>

      <section className={kit.card} aria-labelledby="tool-guard-recent-title">
        <header className={kit.cardHeader}>
          <h2 id="tool-guard-recent-title" className={kit.cardTitle}>
            {t.toolGuard.recentTitle}
          </h2>
          {recent.length > 0 && (
            <button type="button" className={kit.detailsButton} onClick={() => setRecent([])}>
              {t.toolGuard.clearRecent}
            </button>
          )}
        </header>
        <div className={kit.cardBody}>
          {recent.length === 0 ? (
            <p className={styles.metaRow}>{t.toolGuard.recentEmpty}</p>
          ) : (
            <div className={styles.recentList}>
              {recent.map((item) => (
                <div key={item.id} className={styles.recentItem}>
                  <div className={styles.recentMain}>
                    <Badge tone={decisionTone(item.decision)}>{item.decision}</Badge>
                    <span className={styles.recentName}>{item.tool}</span>
                    <code>{item.code}</code>
                  </div>
                  <time dateTime={item.at}>
                    {new Date(item.at).toLocaleTimeString(locale === 'ro' ? 'ro-RO' : 'en-GB')}
                  </time>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </section>
  )
}
