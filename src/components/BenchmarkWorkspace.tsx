import { errorText } from '../i18n/errors'
import { tokens } from '../i18n/format'
import { benchmarkLabel, categoryLabel } from '../i18n/benchmarkLabels'
import { useLanguage } from '../i18n/useLanguage'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  createBenchmarkPlan,
  type BenchmarkCaseDetail,
  type BenchmarkPlanResponse,
} from '../lib/benchmarks.ts'
import { isEligibleModel, type GatewayModel } from '../lib/gateway.ts'
import { useBenchmarkSuite } from '../lib/useBenchmarkSuite.ts'
import { Badge } from './Badge'
import {
  BenchmarkIcon,
  CheckIcon,
  InfoIcon,
  LockIcon,
  PlayIcon,
  ResetIcon,
  ShieldIcon,
} from './icons'
import kit from './WorkspaceKit.module.css'
import styles from './BenchmarkWorkspace.module.css'

interface BenchmarkWorkspaceProps {
  gatewayOnline: boolean
  gatewayLoading: boolean
  models: GatewayModel[]
  selectedModel: string
  onSelectedModelChange: (modelId: string) => void
  inferenceEnabled: boolean
  requireResidentModel: boolean
}

export function BenchmarkWorkspace({
  gatewayOnline,
  gatewayLoading,
  models,
  selectedModel,
  onSelectedModelChange,
  inferenceEnabled,
  requireResidentModel,
}: BenchmarkWorkspaceProps) {
  const { t, language, locale } = useLanguage()
  const languageLabel = (code: string) => {
    if (code === 'ro') return t.benchmark.romanian
    if (code === 'en') return t.benchmark.english
    return code
  }
  const reviewStatusLabel = (status: string) => {
    if (status === 'draft_review') return t.benchmark.draftStatus
    if (status === 'approved') return t.benchmark.approved
    return status
  }
  const suiteState = useBenchmarkSuite(true, gatewayOnline)
  const suite = suiteState.suite
  const [query, setQuery] = useState('')
  const [languageFilter, setLanguageFilter] = useState('all')
  const [categoryFilter, setCategoryFilter] = useState('all')
  const [expandedCaseId, setExpandedCaseId] = useState<string | null>(null)
  const [selection, setSelection] = useState<string[] | null>(null)
  const [planLoading, setPlanLoading] = useState(false)
  const [planResponse, setPlanResponse] = useState<BenchmarkPlanResponse | null>(null)
  const [planError, setPlanError] = useState<string | null>(null)
  const planControllerRef = useRef<AbortController | null>(null)

  useEffect(
    () => () => {
      planControllerRef.current?.abort()
    },
    [],
  )

  const allCaseIds = useMemo(() => suite?.cases.map((entry) => entry.caseId) ?? [], [suite])
  const selectedCaseIds = useMemo(
    () => (selection === null ? allCaseIds : selection.filter((id) => allCaseIds.includes(id))),
    [selection, allCaseIds],
  )

  const filteredCases = useMemo(() => {
    if (suite === null) return []
    const term = query.trim().toLowerCase()
    return suite.cases.filter((entry) => {
      if (languageFilter !== 'all' && entry.language !== languageFilter) return false
      if (categoryFilter !== 'all' && entry.category !== categoryFilter) return false
      if (term !== '') {
        const haystack = [
          entry.caseId,
          entry.title,
          benchmarkLabel(entry.title, language),
          categoryLabel(entry.category, language),
          benchmarkLabel(entry.difficulty, language),
          ...entry.tags.map((tag) => benchmarkLabel(tag, language)),
          entry.prompt,
          entry.category,
          entry.language,
          entry.difficulty,
          ...entry.tags,
        ]
          .join(' ')
          .toLowerCase()
        if (!haystack.includes(term)) return false
      }
      return true
    })
  }, [suite, query, languageFilter, categoryFilter, language])

  const toggleCase = (caseId: string) => {
    const base = selection === null ? allCaseIds : selection.filter((id) => allCaseIds.includes(id))
    if (base.includes(caseId)) setSelection(base.filter((id) => id !== caseId))
    else setSelection([...base, caseId])
  }

  const selectAll = () => setSelection(null)
  const clearSelection = () => setSelection([])

  const eligibleModels = models.filter(isEligibleModel)
  const selectedModelInfo = models.find((model) => model.id === selectedModel)
  const canCreatePlan =
    gatewayOnline && !suiteState.loading && suite !== null && selectedModel !== '' && selectedCaseIds.length > 0 && !planLoading

  const handleCreatePlan = () => {
    if (!canCreatePlan || suite === null) return
    planControllerRef.current?.abort()
    const controller = new AbortController()
    planControllerRef.current = controller
    setPlanLoading(true)
    setPlanError(null)
    setPlanResponse(null)
    const allSelected = selectedCaseIds.length === suite.caseCount
    void createBenchmarkPlan(
      {
        model: selectedModel,
        ...(allSelected ? {} : { caseIds: selectedCaseIds }),
      },
      controller.signal,
    )
      .then((response) => {
        if (controller.signal.aborted) return
        setPlanResponse(response)
        setPlanLoading(false)
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        if (error instanceof Error && error.name === 'AbortError') return
        setPlanError(error instanceof Error ? error.message : 'The dry-run plan could not be created.')
        setPlanLoading(false)
      })
  }

  const renderCaseCard = (entry: BenchmarkCaseDetail) => {
    const expanded = expandedCaseId === entry.caseId
    const detailId = `benchmark-case-detail-${entry.caseId}`
    const included = selectedCaseIds.includes(entry.caseId)
    return (
      <li key={entry.caseId} className={styles.caseCard}>
        <div className={styles.caseTop}>
          <label className={styles.caseSelect}>
            <input
              type="checkbox"
              className={kit.checkbox}
              checked={included}
              onChange={() => toggleCase(entry.caseId)}
              aria-label={t.benchmark.include(entry.caseId)}
            />
            <span className={kit.hint}>{included ? t.benchmark.included : t.benchmark.excluded}</span>
          </label>
          <div className={kit.badgeRow}>
            <span className={`${kit.status} ${kit.statusInfo}`}>{languageLabel(entry.language)}</span>
            <span className={`${kit.status} ${kit.statusMuted}`}>{categoryLabel(entry.category, language)}</span>
            <span className={`${kit.status} ${kit.statusMuted}`}>{benchmarkLabel(entry.difficulty, language)}</span>
            {entry.manualReviewRequired ? (
              <span className={`${kit.status} ${kit.statusWarn}`}>{t.benchmark.manual}</span>
            ) : (
              <span className={`${kit.status} ${kit.statusOk}`}>{t.benchmark.deterministicGrader}</span>
            )}
            <span className={`${kit.status} ${kit.statusWarn}`}>{reviewStatusLabel(entry.reviewStatus)}</span>
          </div>
        </div>
        <div className={styles.caseHead}>
          <div className={styles.caseIdentity}>
            <h4 className={styles.caseTitle}>{benchmarkLabel(entry.title, language)}</h4>
            <p className={`${kit.hint} ${kit.mono}`}>
              {entry.caseId}@v{entry.caseVersion} · {t.benchmark.digest} {entry.caseDigest.slice(0, 12)}…
            </p>
          </div>
          <button
            type="button"
            className={kit.detailsButton}
            aria-expanded={expanded}
            aria-controls={detailId}
            onClick={() => setExpandedCaseId(expanded ? null : entry.caseId)}
          >
            {expanded ? t.benchmark.hide : t.benchmark.details}
          </button>
        </div>
        <div className={kit.badgeRow}>
          <span className={kit.hint}>{t.benchmark.budget} {tokens(entry.maxOutputTokens, language)}</span>
          <span className={kit.hint}>· {t.lab.temperature.toLowerCase()} {entry.parameters.temperature.toLocaleString(locale, { maximumFractionDigits: 20 })}</span>
          <span className={kit.hint}>· top-p {entry.parameters.topP.toLocaleString(locale, { maximumFractionDigits: 20 })}</span>
          <span className={kit.hint}>
            · {t.common.seed} {entry.parameters.seed === undefined ? t.benchmark.none : entry.parameters.seed}
          </span>
          <span className={kit.hint}>
            · {t.benchmark.grading.toLowerCase()}: {entry.gradingMode === 'human' ? t.benchmark.human : `${t.benchmark.deterministic.toLowerCase()} (${benchmarkLabel(entry.graderType ?? t.common.unknown.toLowerCase(), language)})`}
          </span>
        </div>
        {expanded && (
          <div id={detailId} className={styles.caseDetails}>
            <div>
              <p className={kit.keyLabel}>{t.benchmark.task}</p>
              <pre className={styles.promptBlock} lang={entry.language}>{entry.prompt}</pre>
            </div>
            {entry.rubric !== null && (
              <div className={styles.rubricBox}>
                <p className={kit.keyLabel}>{t.benchmark.rubric}</p>
                <p className={styles.rubricInstructions} lang={entry.language}>{entry.rubric.instructions}</p>
                <ul className={styles.rubricList}>
                  {entry.rubric.criteria.map((criterion) => (
                    <li key={criterion.id}>
                      <span className={kit.mono}>{criterion.id}</span> — <span lang={entry.language}>{criterion.description}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {entry.gradingMode === 'human' && (
              <p className={kit.warningText}>
                {t.benchmark.manualWarning}
              </p>
            )}
            <div className={kit.keyGrid}>
              <div className={kit.keyItem}>
                <span className={kit.keyLabel}>{t.benchmark.source}</span>
                <span className={kit.keyValue}>{t.benchmark.repositoryCorpus} v{entry.corpusVersion}</span>
              </div>
              <div className={kit.keyItem}>
                <span className={kit.keyLabel}>{t.benchmark.version}</span>
                <span className={kit.keyValue}>{entry.caseVersion}</span>
              </div>
              <div className={kit.keyItem}>
                <span className={kit.keyLabel}>{t.benchmark.grader}</span>
                <span className={kit.keyValue}>
                  {entry.graderType === null ? t.benchmark.noGrader : benchmarkLabel(entry.graderType, language)}
                </span>
              </div>
              <div className={kit.keyItem}>
                <span className={kit.keyLabel}>{t.benchmark.tags}</span>
                <span className={kit.keyValue}>{entry.tags.map((tag) => benchmarkLabel(tag, language)).join(', ')}</span>
              </div>
              <div className={kit.keyItem}>
                <span className={kit.keyLabel}>{t.benchmark.author}</span>
                <span className={kit.keyValue}>
                  {entry.author} · {benchmarkLabel(entry.license, language)}
                </span>
              </div>
              <div className={kit.keyItem}>
                <span className={kit.keyLabel}>{t.benchmark.hash}</span>
                <span className={`${kit.keyValue} ${kit.mono}`}>{entry.caseDigest}</span>
              </div>
              {entry.notes !== null && (
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.benchmark.notes}</span>
                  <span className={kit.keyValue} lang={entry.language}>{entry.notes}</span>
                </div>
              )}
            </div>
          </div>
        )}
      </li>
    )
  }

  return (
    <section className={kit.workspace} aria-labelledby="benchmark-title">
      <header className={kit.pageHead}>
        <p className={kit.eyebrow}>{t.common.workspace}</p>
        <div className={kit.titleRow}>
          <h1 id="benchmark-title" className={kit.title}>
            {t.pages.benchmark}
          </h1>
          <Badge tone="local">{t.benchmark.badge}</Badge>
          {!gatewayOnline && <Badge tone="locked">{t.common.offline}</Badge>}
        </div>
        <p className={kit.subtitle}>
          {t.benchmark.intro}
        </p>
      </header>

      {!gatewayOnline && !gatewayLoading && (
        <section className={kit.card} aria-labelledby="benchmark-offline-title">
          <header className={kit.cardHeader}>
            <h2 id="benchmark-offline-title" className={kit.cardTitle}>
              <InfoIcon size={16} />
              {t.common.offline}
            </h2>
          </header>
          <div className={kit.cardBody}>
            <p className={kit.emptyState} role="status">
              {t.benchmark.offlineIntro} <code>npm run gateway</code>{t.benchmark.offlineEnd}
            </p>
          </div>
        </section>
      )}

      {gatewayOnline && suiteState.loading && suite === null && (
        <section className={kit.card} aria-labelledby="benchmark-loading-title">
          <header className={kit.cardHeader}>
            <h2 id="benchmark-loading-title" className={kit.cardTitle}>
              <BenchmarkIcon size={16} />
              {t.benchmark.loading}
            </h2>
          </header>
          <div className={kit.cardBody}>
            <p className={kit.emptyState} role="status">
              {t.benchmark.validating}
            </p>
          </div>
        </section>
      )}

      {gatewayOnline && suiteState.error !== null && (
        <section className={kit.card} aria-labelledby="benchmark-error-title">
          <header className={kit.cardHeader}>
            <h2 id="benchmark-error-title" className={kit.cardTitle}>
              <InfoIcon size={16} />
              {t.benchmark.unavailable}
            </h2>
            <button type="button" className={kit.button} onClick={suiteState.refresh}>
              <ResetIcon size={14} />
              {t.common.retry}
            </button>
          </header>
          <div className={kit.cardBody}>
            <p className={kit.errorText} role="alert">
              {t.benchmark.suiteError} {errorText(suiteState.error, language)}
            </p>
          </div>
        </section>
      )}

      {gatewayOnline && suite !== null && (
        <>
          <section className={kit.card} aria-labelledby="benchmark-provenance-title">
            <header className={kit.cardHeader}>
              <h2 id="benchmark-provenance-title" className={kit.cardTitle}>
                <ShieldIcon size={16} />
                {t.benchmark.provenanceTitle}
              </h2>
              <div className={kit.badgeRow}>
                <Badge tone="local">{t.benchmark.trusted}</Badge>
                <Badge tone="locked">{t.benchmark.draft}</Badge>
              </div>
            </header>
            <div className={kit.cardBody}>
              <div className={kit.keyGrid}>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.benchmark.suite}</span>
                  <span className={`${kit.keyValue} ${kit.mono}`}>{suite.suiteId}</span>
                </div>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.benchmark.corpusVersion}</span>
                  <span className={kit.keyValue}>v{suite.corpusVersion}</span>
                </div>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.benchmark.provenance}</span>
                  <span className={`${kit.keyValue} ${kit.mono}`}>{t.benchmark.trustedSource}</span>
                </div>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.benchmark.cases}</span>
                  <span className={kit.keyValue}>{suite.caseCount}</span>
                </div>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.benchmark.reviewStatus}</span>
                  <span className={kit.keyValue}>
                    {t.benchmark.reviewSummary(suite.reviewSummary.draft_review, suite.reviewSummary.approved)}
                  </span>
                </div>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.benchmark.coverage}</span>
                  <span className={kit.keyValue}>
                    {Object.entries(suite.coverage.languages)
                      .map(([language, count]) => `${language.toUpperCase()}: ${count}`)
                      .join(' · ')}
                    {suite.coverage.missing.length === 0
                      ? t.benchmark.allPairs
                      : t.benchmark.missing(suite.coverage.missing.length)}
                  </span>
                </div>
              </div>
              <div className={kit.warningBox}>
                <InfoIcon size={16} />
                <span>
                  {t.benchmark.warning(suite.caseCount)}
                </span>
              </div>
            </div>
            <footer className={kit.cardFooter}>
              <span>{t.benchmark.integrity}</span>
              <button type="button" className={kit.button} onClick={suiteState.refresh} disabled={suiteState.loading}>
                <ResetIcon size={14} />
                {suiteState.loading ? t.common.refreshing : t.benchmark.refresh}
              </button>
            </footer>
          </section>

          <section className={kit.card} aria-labelledby="benchmark-cases-title">
            <header className={kit.cardHeader}>
              <h2 id="benchmark-cases-title" className={kit.cardTitle}>
                <BenchmarkIcon size={16} />
                {t.benchmark.browser}
              </h2>
              <Badge tone="neutral">
                {t.benchmark.shown(filteredCases.length, suite.caseCount)}
              </Badge>
            </header>
            <div className={kit.cardBody}>
              <div className={kit.controls} role="search" aria-label={t.benchmark.filters}>
                <div className={kit.control}>
                  <label htmlFor="benchmark-search" className={kit.controlLabel}>
                    {t.benchmark.search}
                  </label>
                  <input
                    id="benchmark-search"
                    type="search"
                    className={kit.input}
                    placeholder={t.benchmark.placeholder}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </div>
                <div className={kit.control}>
                  <label htmlFor="benchmark-language-filter" className={kit.controlLabel}>
                    {t.benchmark.language}
                  </label>
                  <select
                    id="benchmark-language-filter"
                    className={kit.select}
                    value={languageFilter}
                    onChange={(event) => setLanguageFilter(event.target.value)}
                  >
                    <option value="all">{t.benchmark.languages}</option>
                    {suite.languages.map((language) => (
                      <option key={language} value={language}>
                        {languageLabel(language)}
                      </option>
                    ))}
                  </select>
                </div>
                <div className={kit.control}>
                  <label htmlFor="benchmark-category-filter" className={kit.controlLabel}>
                    {t.benchmark.category}
                  </label>
                  <select
                    id="benchmark-category-filter"
                    className={kit.select}
                    value={categoryFilter}
                    onChange={(event) => setCategoryFilter(event.target.value)}
                  >
                    <option value="all">{t.benchmark.categories}</option>
                    {suite.categories.map((category) => (
                      <option key={category} value={category}>
                        {categoryLabel(category, language)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              {filteredCases.length === 0 ? (
                <p className={kit.emptyState}>{t.benchmark.noMatch}</p>
              ) : (
                <ul className={styles.caseList}>{filteredCases.map(renderCaseCard)}</ul>
              )}
            </div>
          </section>
        </>
      )}

      <section className={kit.card} aria-labelledby="benchmark-plan-title">
        <header className={kit.cardHeader}>
          <h2 id="benchmark-plan-title" className={kit.cardTitle}>
            <PlayIcon size={16} />
            {t.benchmark.plan}
          </h2>
          <Badge tone="locked">{t.benchmark.noInference}</Badge>
        </header>
        <div className={kit.cardBody}>
          <div className={kit.controls}>
            <div className={kit.control}>
              <label htmlFor="benchmark-model-select" className={kit.controlLabel}>
                {t.benchmark.planModel}
              </label>
              <select
                id="benchmark-model-select"
                className={kit.select}
                value={models.some((model) => model.id === selectedModel) ? selectedModel : ''}
                onChange={(event) => onSelectedModelChange(event.target.value)}
                disabled={models.length === 0 || planLoading}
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
            </div>
            <div className={styles.planActions}>
              <button
                type="button"
                className={kit.button}
                onClick={selectAll}
                disabled={suite === null || selectedCaseIds.length === allCaseIds.length || planLoading}
              >
                {t.benchmark.selectAll}
              </button>
              <button
                type="button"
                className={kit.button}
                onClick={clearSelection}
                disabled={selectedCaseIds.length === 0 || planLoading}
              >
                {t.common.clearSelection}
              </button>
              <button
                type="button"
                id="benchmark-plan-create"
                className={kit.buttonPrimary}
                onClick={handleCreatePlan}
                disabled={!canCreatePlan}
              >
                <CheckIcon size={14} />
                {planLoading ? t.benchmark.validatingPlan : t.benchmark.create(selectedCaseIds.length)}
              </button>
            </div>
          </div>
          <p className={kit.hint}>
            {models.length === 0
              ? t.benchmark.noProvider
              : selectedModelInfo === undefined
                ? t.benchmark.noModel
                : t.benchmark.modelHint(eligibleModels.length)}{' '}
            {t.benchmark.planNote}
          </p>

          {planError !== null && (
            <p className={kit.errorText} role="alert">
              {t.benchmark.planError} {errorText(planError, language)}
            </p>
          )}

          {planResponse !== null && (
            <div id="benchmark-plan-result" className={styles.planResult}>
              <div className={kit.badgeRow}>
                <span className={`${kit.status} ${kit.statusOk}`}>{t.benchmark.verified}</span>
                <span className={`${kit.status} ${kit.statusMuted}`}>{t.benchmark.notRun}</span>
                <span className={`${kit.status} ${kit.statusWarn}`}>
                  {t.benchmark.manualCount(planResponse.manualReviewCases)}
                </span>
              </div>
              <div className={kit.keyGrid}>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.benchmark.schema}</span>
                  <span className={`${kit.keyValue} ${kit.mono}`}>{planResponse.plan.schemaVersion}</span>
                </div>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>Model</span>
                  <span className={`${kit.keyValue} ${kit.mono}`}>{planResponse.plan.model}</span>
                </div>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.benchmark.corpusVersion}</span>
                  <span className={kit.keyValue}>v{planResponse.plan.corpusVersion}</span>
                </div>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.benchmark.total}</span>
                  <span className={kit.keyValue}>
                    {t.benchmark.totals(planResponse.plan.totalCases, planResponse.deterministicCases, planResponse.manualReviewCases)}
                  </span>
                </div>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.benchmark.simulation}</span>
                  <span className={kit.keyValue}>{planResponse.plan.dryRun ? t.benchmark.dryRun : t.common.no}</span>
                </div>
                <div className={kit.keyItem}>
                  <span className={kit.keyLabel}>{t.benchmark.generated}</span>
                  <span className={kit.keyValue}>{planResponse.plan.generatedAt}</span>
                </div>
              </div>
              <div className={kit.tableWrap}>
                <table className={kit.table}>
                  <caption className={kit.tableCaption}>
                    {t.benchmark.caption}
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">{t.benchmark.case}</th>
                      <th scope="col">{t.benchmark.versionLabel}</th>
                      <th scope="col">{t.benchmark.language}</th>
                      <th scope="col">{t.benchmark.category}</th>
                      <th scope="col">{t.benchmark.grading}</th>
                      <th scope="col">{t.benchmark.budget}</th>
                      <th scope="col">{t.common.parameters}</th>
                      <th scope="col">{t.common.status}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {planResponse.plan.entries.map((entry) => (
                      <tr key={`${entry.caseId}@${entry.caseVersion}`}>
                        <td className={kit.mono}>{entry.caseId}</td>
                        <td>{entry.caseVersion}</td>
                        <td>{entry.language.toUpperCase()}</td>
                        <td>{categoryLabel(entry.category, language)}</td>
                        <td>{entry.gradingMode === 'human' ? t.benchmark.manualLabel : t.benchmark.deterministic}</td>
                        <td>{tokens(entry.maxOutputTokens, language)}</td>
                        <td className={kit.mono}>
                          T {entry.parameters.temperature.toLocaleString(locale, { maximumFractionDigits: 20 })} · P {entry.parameters.topP.toLocaleString(locale, { maximumFractionDigits: 20 })}
                          {entry.parameters.seed !== undefined ? ` · S ${entry.parameters.seed}` : ''}
                        </td>
                        <td>
                          <span className={`${kit.status} ${kit.statusMuted}`}>{t.benchmark.notRunLabel}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </section>

      <section className={kit.card} aria-labelledby="benchmark-gates-title">
        <header className={kit.cardHeader}>
          <h2 id="benchmark-gates-title" className={kit.cardTitle}>
            <LockIcon size={16} />
            {t.benchmark.eligibility}
          </h2>
          <Badge tone="locked">{t.benchmark.unavailableUI}</Badge>
        </header>
        <div className={kit.cardBody}>
          <div className={kit.warningBox}>
            <LockIcon size={16} />
            <span>
              {t.benchmark.safety}
            </span>
          </div>
          <div className={kit.keyGrid}>
            <div className={kit.keyItem}>
              <span className={kit.keyLabel}>{t.benchmark.cli}</span>
              <span className={`${kit.keyValue} ${kit.mono}`}>
                {t.benchmark.cliFlags}
              </span>
            </div>
            <div className={kit.keyItem}>
              <span className={kit.keyLabel}>{t.benchmark.inference}</span>
              <span className={kit.keyValue}>
                {inferenceEnabled ? t.benchmark.enabled : t.common.safeDefault}
              </span>
            </div>
            <div className={kit.keyItem}>
              <span className={kit.keyLabel}>{t.benchmark.residency}</span>
              <span className={kit.keyValue}>
                {requireResidentModel ? t.benchmark.required : t.common.optional}
              </span>
            </div>
            <div className={kit.keyItem}>
              <span className={kit.keyLabel}>{t.benchmark.manualCases}</span>
              <span className={kit.keyValue}>{t.benchmark.reviewOnly}</span>
            </div>
          </div>
          {planResponse !== null && (
            <p className={kit.hint} role="status">
              {t.benchmark.eligibilityNote(planResponse.eligibility.note, planResponse.eligibility.reason)}
            </p>
          )}
        </div>
      </section>
    </section>
  )
}
