import { reasoningLabel } from '../i18n/values'
import { useLanguage } from '../i18n/useLanguage'
import { useMemo, useState } from 'react'
import {
  findEligibleModel,
  isEligibleModel,
  type GatewayCatalogueModel,
  type GatewayModel,
  type GatewayModelProviderStatus,
  type GatewayProviderStatus,
} from '../lib/gateway.ts'
import {
  availabilityLabel,
  describeModelState,
  filterModels,
  groupModelsByProvider,
  metadataNumber,
  metadataText,
  providerLabel,
  providerStatusLabel,
  yesNoUnknown,
  type ModelLoadState,
} from '../lib/models.ts'
import { Badge } from './Badge'
import {
  ArrowUpRightIcon,
  CheckIcon,
  CpuIcon,
  InfoIcon,
  LibraryIcon,
  ResetIcon,
} from './icons'
import kit from './WorkspaceKit.module.css'
import styles from './ModelLibrary.module.css'

interface ModelLibraryProps {
  gatewayOnline: boolean
  gatewayReachable: boolean
  gatewayLoading: boolean
  inferenceEnabled: boolean
  requireResidentModel: boolean
  models: GatewayModel[]
  providers: GatewayProviderStatus[]
  modelProviders: GatewayModelProviderStatus[]
  selectedModel: string
  onSelectModel: (modelId: string) => void
  onRefresh: () => void
  catalogue: GatewayCatalogueModel[]
}

type StateFilter = 'all' | ModelLoadState

export function ModelLibrary({
  gatewayOnline,
  gatewayReachable,
  gatewayLoading,
  inferenceEnabled,
  requireResidentModel,
  models,
  providers,
  modelProviders,
  selectedModel,
  onSelectModel,
  onRefresh,
  catalogue,
}: ModelLibraryProps) {
  const { t, language } = useLanguage()
  const [query, setQuery] = useState('')
  const [providerFilter, setProviderFilter] = useState('all')
  const [stateFilter, setStateFilter] = useState<StateFilter>('all')
  const [eligibleOnly, setEligibleOnly] = useState(false)
  const [expandedModelId, setExpandedModelId] = useState<string | null>(null)

  const providerOptions = useMemo(() => {
    const ids = new Set<string>()
    for (const model of models) ids.add(model.provider)
    for (const provider of providers) ids.add(provider.id)
    for (const provider of modelProviders) ids.add(provider.id)
    return [...ids].sort((a, b) => providerLabel(a).localeCompare(providerLabel(b)))
  }, [models, providers, modelProviders])

  const filtered = useMemo(
    () =>
      filterModels(
        models,
        { provider: providerFilter, state: stateFilter, eligibleOnly, query },
        isEligibleModel,
      ),
    [models, providerFilter, stateFilter, eligibleOnly, query],
  )
  const groups = useMemo(
    () => groupModelsByProvider(filtered, modelProviders),
    [filtered, modelProviders],
  )
  const selectedInfo = findEligibleModel(models, selectedModel)

  const loadedCount = models.filter((model) => describeModelState(model).state === 'loaded').length
  const unknownCount = models.filter((model) => describeModelState(model).state === 'unknown').length
  const eligibleCount = models.filter((model) => isEligibleModel(model)).length
  const hasActiveFilters =
    query.trim() !== '' || providerFilter !== 'all' || stateFilter !== 'all' || eligibleOnly
  const refreshing = gatewayLoading

  const clearFilters = () => {
    setQuery('')
    setProviderFilter('all')
    setStateFilter('all')
    setEligibleOnly(false)
  }

  return (
    <section className={kit.workspace} aria-labelledby="models-title">
      <header className={kit.pageHead}>
        <p className={kit.eyebrow}>{t.common.explore}</p>
        <div className={kit.titleRow}>
          <h1 id="models-title" className={kit.title}>
            {t.pages.models}
          </h1>
          <Badge tone="local">{t.models.readOnly}</Badge>
          {!gatewayOnline && !gatewayReachable && <Badge tone="locked">{t.common.offline}</Badge>}
        </div>
        <p className={kit.subtitle}>
          {t.models.intro}
        </p>
      </header>

      <section className={kit.card} aria-labelledby="models-selection-title">
        <header className={kit.cardHeader}>
          <h2 id="models-selection-title" className={kit.cardTitle}>
            <CheckIcon size={16} />
            {t.models.selection}
          </h2>
          <Badge tone={selectedInfo !== undefined ? 'local' : 'locked'}>
            {selectedInfo !== undefined ? t.models.selected : t.models.noEligible}
          </Badge>
        </header>
        <div className={kit.cardBody}>
          {selectedInfo !== undefined ? (
            <div className={styles.selectionRow}>
              <div className={styles.selectionText}>
                <span className={kit.keyLabel}>{t.models.selectedFor}</span>
                <span className={`${kit.keyValue} ${kit.mono}`}>{selectedInfo.id}</span>
              </div>
              <div className={styles.selectionLinks}>
                <a className={kit.button} href="#/chat">
                  {t.models.openChat}
                  <ArrowUpRightIcon size={14} />
                </a>
                <a className={kit.button} href="#/lab">
                  {t.models.openLab}
                  <ArrowUpRightIcon size={14} />
                </a>
              </div>
            </div>
          ) : (
            <p className={kit.emptyState}>
              {t.models.emptySelection}
            </p>
          )}
          <p className={kit.hint}>
            {inferenceEnabled ? t.models.enabled : t.models.disabled}
            {requireResidentModel
              ? t.models.required
              : t.models.optional}{' '}
            {t.models.selectionHint}
          </p>
        </div>
      </section>

      <section className={kit.card} aria-labelledby="models-discovery-title">
        <header className={kit.cardHeader}>
          <h2 id="models-discovery-title" className={kit.cardTitle}>
            <LibraryIcon size={16} />
            {t.models.discovered}
          </h2>
          <div className={kit.badgeRow}>
            <Badge tone="neutral">
              {t.models.summary(models.length, loadedCount, eligibleCount)}
            </Badge>
            <button
              type="button"
              id="models-refresh"
              className={kit.button}
              onClick={onRefresh}
              disabled={refreshing}
            >
              <ResetIcon size={14} />
              {refreshing ? t.common.refreshing : t.models.refresh}
            </button>
          </div>
        </header>
        <div className={kit.cardBody}>
          {unknownCount > 0 && (
            <p className={kit.warningText}>
              {t.models.unknownWarning(unknownCount)}
            </p>
          )}

          {refreshing && models.length === 0 && (
            <p className={kit.emptyState} role="status">
              {t.models.loading}
            </p>
          )}

          {!refreshing && !gatewayReachable && (
            <div className={kit.emptyState} role="status">
              {t.settings.noConnection}
            </div>
          )}

          {gatewayReachable && !gatewayOnline && (
            <div
              className={inferenceEnabled ? kit.warningBox : kit.infoBox}
              role="status"
              data-tone={inferenceEnabled ? 'warning' : 'info'}
            >
              <InfoIcon size={16} />
              <span>
                {inferenceEnabled ? t.models.unreachable : t.models.disabledNotice}
              </span>
            </div>
          )}

          {gatewayOnline && (
            <>
              <div className={kit.controls} role="search" aria-label={t.models.filters}>
                <div className={kit.control}>
                  <label htmlFor="model-search" className={kit.controlLabel}>
                    {t.models.search}
                  </label>
                  <input
                    id="model-search"
                    type="search"
                    className={kit.input}
                    placeholder={t.models.placeholder}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </div>
                <div className={kit.control}>
                  <label htmlFor="model-provider-filter" className={kit.controlLabel}>
                    {t.common.provider}
                  </label>
                  <select
                    id="model-provider-filter"
                    className={kit.select}
                    value={providerFilter}
                    onChange={(event) => setProviderFilter(event.target.value)}
                  >
                    <option value="all">{t.models.providers}</option>
                    {providerOptions.map((provider) => (
                      <option key={provider} value={provider}>
                        {providerLabel(provider)}
                      </option>
                    ))}
                  </select>
                </div>
                <div className={kit.control}>
                  <label htmlFor="model-state-filter" className={kit.controlLabel}>
                    {t.models.state}
                  </label>
                  <select
                    id="model-state-filter"
                    className={kit.select}
                    value={stateFilter}
                    onChange={(event) => setStateFilter(event.target.value as StateFilter)}
                  >
                    <option value="all">{t.models.states}</option>
                    <option value="loaded">{t.models.loaded}</option>
                    <option value="not-loaded">{t.models.notLoaded}</option>
                    <option value="unknown">{t.models.unknown}</option>
                  </select>
                </div>
                <label className={styles.checkLabel}>
                  <input
                    id="model-eligible-only"
                    type="checkbox"
                    className={kit.checkbox}
                    checked={eligibleOnly}
                    onChange={(event) => setEligibleOnly(event.target.checked)}
                  />
                  <span>{t.models.chatOnly}</span>
                </label>
                {hasActiveFilters && (
                  <button type="button" className={kit.button} onClick={clearFilters}>
                    {t.models.clear}
                  </button>
                )}
              </div>

              <p className={kit.hint} role="status">
                {t.models.shown(filtered.length, models.length)}
              </p>

              {models.length === 0 ? (
                <p className={kit.emptyState}>
                  {t.models.empty}
                </p>
              ) : filtered.length === 0 ? (
                <p className={kit.emptyState}>{t.models.noMatch}</p>
              ) : (
                <div className={styles.providerGroups}>
                  {groups.map((group) => (
                    <section
                      key={group.provider}
                      className={styles.providerGroup}
                      aria-labelledby={`provider-group-${group.provider}`}
                    >
                      <header className={styles.providerHead}>
                        <h3 id={`provider-group-${group.provider}`} className={styles.providerTitle}>
                          {group.label}
                          <span className={kit.mono}>{group.provider}</span>
                        </h3>
                        <div className={kit.badgeRow}>
                          <span
                            className={`${kit.status} ${
                              group.status?.status === 'ok' ? kit.statusOk : kit.statusMuted
                            }`}
                            title={group.status?.error ?? undefined}
                          >
                            {providerStatusLabel(group.status, language)}
                          </span>
                          <span className={kit.hint}>
                            {t.models.providerCount(group.models.length)}
                          </span>
                        </div>
                      </header>
                      {group.models.length === 0 ? (
                        <p className={kit.hint}>
                          {t.models.noProviderMatch}
                        </p>
                      ) : (
                        <ul className={styles.modelList}>
                          {group.models.map((model) => {
                            const state = describeModelState(model, language)
                            const eligible = isEligibleModel(model)
                            const selected = selectedInfo?.id === model.id
                            const expanded = expandedModelId === model.id
                            const detailId = `model-details-${model.id.replace(/[^A-Za-z0-9_-]/g, '-')}`
                            return (
                              <li key={model.id} className={styles.modelCard}>
                                <div className={styles.modelTop}>
                                  <div className={styles.modelIdentity}>
                                    <div className={kit.badgeRow}>
                                      <span className={`${kit.status} ${state.state === 'loaded' ? kit.statusOk : state.state === 'unknown' ? kit.statusWarn : kit.statusMuted}`}>
                                        {state.label}
                                      </span>
                                      <span className={`${kit.status} ${eligible ? kit.statusInfo : kit.statusMuted}`}>
                                        {eligible ? t.models.eligible : t.models.ineligible}
                                      </span>
                                      {selected && (
                                        <span className={`${kit.status} ${kit.statusInfo}`}>{t.models.selected}</span>
                                      )}
                                    </div>
                                    <h4 className={`${styles.modelName} ${kit.mono}`}>{model.label}</h4>
                                    <p className={`${styles.modelId} ${kit.mono}`}>{model.id}</p>
                                  </div>
                                  <div className={styles.modelActions}>
                                    <button
                                      type="button"
                                      className={eligible && !selected ? kit.buttonPrimary : kit.button}
                                      onClick={() => onSelectModel(model.id)}
                                      disabled={!eligible || selected}
                                      aria-label={t.models.select(model.id)}
                                      data-model-select={model.id}
                                      title={
                                        eligible
                                          ? t.models.selectHint
                                          : t.models.ineligibleHint
                                      }
                                    >
                                      {selected ? t.models.active : eligible ? t.models.use : t.models.notEligible}
                                    </button>
                                    <button
                                      type="button"
                                      className={kit.detailsButton}
                                      aria-expanded={expanded}
                                      aria-controls={detailId}
                                      onClick={() => setExpandedModelId(expanded ? null : model.id)}
                                    >
                                      {expanded ? t.models.hide : t.models.show}
                                    </button>
                                  </div>
                                </div>
                                <p className={kit.hint}>{state.detail}</p>
                                {expanded && (
                                  <div id={detailId} className={styles.modelDetails}>
                                    <div className={kit.keyGrid}>
                                      <div className={kit.keyItem}>
                                        <span className={kit.keyLabel}>{t.common.provider}</span>
                                        <span className={kit.keyValue}>
                                          {providerLabel(model.provider)} ({model.provider})
                                        </span>
                                      </div>
                                      <div className={kit.keyItem}>
                                        <span className={kit.keyLabel}>{t.models.availability}</span>
                                        <span className={kit.keyValue}>
                                          {availabilityLabel(model.availability, language)}
                                        </span>
                                      </div>
                                      <div className={kit.keyItem}>
                                        <span className={kit.keyLabel}>{t.models.context}</span>
                                        <span className={kit.keyValue}>
                                          {metadataNumber(model.loadedContextLength, language)}
                                        </span>
                                      </div>
                                      <div className={kit.keyItem}>
                                        <span className={kit.keyLabel}>{t.models.maxContext}</span>
                                        <span className={kit.keyValue}>
                                          {metadataNumber(model.maxContextLength ?? model.capabilities.contextWindow, language)}
                                        </span>
                                      </div>
                                      <div className={kit.keyItem}>
                                        <span className={kit.keyLabel}>{t.models.quantisation}</span>
                                        <span className={kit.keyValue}>
                                          {metadataText(model.quantisation, language)}
                                        </span>
                                      </div>
                                      <div className={kit.keyItem}>
                                        <span className={kit.keyLabel}>{t.models.engine}</span>
                                        <span className={kit.keyValue}>{metadataText(model.engine, language)}</span>
                                      </div>
                                      <div className={kit.keyItem}>
                                        <span className={kit.keyLabel}>{t.models.version}</span>
                                        <span className={kit.keyValue}>
                                          {metadataText(model.providerVersion, language)}
                                        </span>
                                      </div>
                                      <div className={kit.keyItem}>
                                        <span className={kit.keyLabel}>{t.models.reasoning}</span>
                                        <span className={kit.keyValue}>
                                          {model.reasoning === null || model.reasoning === undefined
                                            ? t.models.notReported
                                            : t.models.reasoningOptions(
                                                model.reasoning.allowedOptions.map((value) => reasoningLabel(value, language)).join(', '),
                                                model.reasoning.default === null
                                                  ? t.models.notReported.toLowerCase()
                                                  : reasoningLabel(model.reasoning.default, language),
                                              )}
                                        </span>
                                      </div>
                                      <div className={kit.keyItem}>
                                        <span className={kit.keyLabel}>{t.models.capabilities}</span>
                                        <span className={kit.keyValue}>
                                          {t.models.features(
                                            yesNoUnknown(model.capabilities.chat, language),
                                            yesNoUnknown(model.capabilities.textCompletion, language),
                                            yesNoUnknown(model.capabilities.streaming, language),
                                            yesNoUnknown(model.capabilities.vision, language),
                                            yesNoUnknown(model.capabilities.tools, language),
                                          )}
                                        </span>
                                      </div>
                                    </div>
                                    <p className={kit.hint}>
                                      {t.models.metadataHint}
                                    </p>
                                  </div>
                                )}
                              </li>
                            )
                          })}
                        </ul>
                      )}
                    </section>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
        <footer className={kit.cardFooter}>
          <span>
            <CpuIcon size={13} /> {t.models.getOnly}
          </span>
          <span>{t.models.sources}</span>
        </footer>
      </section>

      {catalogue.length > 0 && (
        <section className={kit.card} aria-labelledby="models-catalogue-title">
          <header className={kit.cardHeader}>
            <h2 id="models-catalogue-title" className={kit.cardTitle}>
              <LibraryIcon size={16} />
              {t.textCompletion.catalogueTitle}
            </h2>
            <Badge tone="locked">{t.textCompletion.catalogueStatus}</Badge>
          </header>
          <div className={kit.cardBody}>
            {catalogue.map((entry) => (
              <div key={entry.id} className={styles.selectionRow}>
                <div className={styles.selectionText}>
                  <span className={kit.keyLabel}>
                    {entry.label} · <code>{entry.id}</code>
                  </span>
                  <span className={kit.hint}>
                    {t.textCompletion.catalogueBase} · {t.textCompletion.catalogueTask}
                  </span>
                  <span className={kit.hint}>{t.textCompletion.catalogueHint(entry.id)}</span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </section>
  )
}
