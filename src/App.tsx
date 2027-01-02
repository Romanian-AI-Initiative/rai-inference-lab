import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import styles from './App.module.css'
import { AdvancedLab } from './components/AdvancedLab'
import { BenchmarkWorkspace } from './components/BenchmarkWorkspace'
import { ChatWorkspace } from './components/ChatWorkspace'
import { CompletionWorkspace } from './components/CompletionWorkspace'
import { ModelLibrary } from './components/ModelLibrary'
import { ReportsWorkspace } from './components/ReportsWorkspace'
import { ResultsWorkspace } from './components/ResultsWorkspace'
import { SettingsWorkspace } from './components/SettingsWorkspace'
import { Sidebar } from './components/Sidebar'
import { ToolGuardWorkspace } from './components/ToolGuardWorkspace'
import { TopHeader } from './components/TopHeader'
import { findEligibleModel, resolveLabMaxTokensValue, resolveLabTokenLimits } from './lib/gateway'
import { DEFAULT_LAB_PARAMS, type LabParams } from './lib/lab'
import {
  DEFAULT_COMPLETION_PARAMS,
  completionMaxNewTokensLimit,
  completionParamsAreDefault,
  parseCompletionSeed,
  resolveCompletionSelection,
  type CompletionParams,
} from './lib/completion'
import { resolveTokenPresets } from './lib/tokenPresets'
import { useChatSession } from './lib/useChatSession'
import { useCompletionRun } from './lib/useCompletionRun'
import { useGatewayConnection } from './lib/useGatewayConnection'
import { useHashWorkspace } from './lib/useHashWorkspace'
import { useLabRun } from './lib/useLabRun'
import { useRunHistory } from './lib/useRunHistory'
import { useLanguage } from './i18n/useLanguage'

function App() {
  const { t, language } = useLanguage()
  const mode = useHashWorkspace()
  const mainRef = useRef<HTMLElement>(null)
  const gateway = useGatewayConnection()
  const chatSession = useChatSession()
  const labRun = useLabRun()
  const completionRun = useCompletionRun()
  const gatewayOnline = gateway.status === 'online'
  const gatewayReachable = gateway.gatewayReachable
  const runHistory = useRunHistory(mode === 'results' || mode === 'reports', gateway.gatewayReachable)

  const [chatDraft, setChatDraft] = useState('')
  const [labParams, setLabParams] = useState<LabParams>(DEFAULT_LAB_PARAMS)
  const [labMaxTokensTouched, setLabMaxTokensTouched] = useState(false)
  const [labPrompt, setLabPrompt] = useState('')
  const [selectedModel, setSelectedModel] = useState('')
  const [completionDraft, setCompletionDraft] = useState('')
  const [completionParams, setCompletionParams] = useState<CompletionParams>(DEFAULT_COMPLETION_PARAMS)
  const [selectedCompletionModel, setSelectedCompletionModel] = useState('')

 // Derived, not synchronised: if the chosen model disappears, fall back to the
 // first discovered model without a state-updating effect.
  const effectiveSelectedModel = gateway.models.some((model) => model.id === selectedModel)
    ? selectedModel
    : (gateway.models[0]?.id ?? '')
  const selectedModelInfo = findEligibleModel(gateway.models, effectiveSelectedModel)

  const completionSelection = resolveCompletionSelection(
    gateway.models,
    selectedCompletionModel,
    gateway.defaultCompletionModel,
  )
  const effectiveCompletionModel = completionSelection.requestedModel
  const selectedCompletionInfo = completionSelection.selectedModel

 // Approval gate: authorisation is server-derived only. inferenceEnabled comes
 // exclusively from the gateway's /api/health response — never from URL
 // parameters, local storage or any other client-controlled value.
  const executionAllowed =
    gatewayOnline && gateway.inferenceEnabled && selectedModelInfo !== undefined
  const completionExecutionAllowed =
    gatewayOnline && gateway.inferenceEnabled && selectedCompletionInfo !== undefined

 // Server-authoritative limits (from /api/health) clamp the Advanced Lab
 // token slider and default. When the gateway is offline or predates limits,
 // the approved client defaults remain in effect.
  const labTokenLimits = resolveLabTokenLimits(gateway.limits)
  const tokenPresets = resolveTokenPresets(gateway.limits, selectedModelInfo, language)
  const completionTokenPresets = resolveTokenPresets(
    gateway.limits,
    selectedCompletionInfo,
    language,
  )
  const completionLimit = completionMaxNewTokensLimit(gateway.limits)
  const effectiveCompletionParams: CompletionParams = {
    ...completionParams,
    maxNewTokens: Math.min(Math.max(1, completionParams.maxNewTokens), completionLimit),
  }
  const completionSeedParsed = parseCompletionSeed(completionParams.seed)
  const completionSeedInvalid = completionSeedParsed === null
  const effectiveLabParams: LabParams = {
    ...labParams,
    maxTokens: resolveLabMaxTokensValue(
      labParams.maxTokens,
      gateway.limits,
      labMaxTokensTouched,
    ),
  }
  const labParamsAreDefault =
    labParams.temperature === DEFAULT_LAB_PARAMS.temperature &&
    labParams.topP === DEFAULT_LAB_PARAMS.topP &&
    (!labMaxTokensTouched || effectiveLabParams.maxTokens === labTokenLimits.default)

  useEffect(() => {
    document.documentElement.lang = language
    document.title = `${t.pages[mode]} · RAI Inference Lab`
    document.querySelector('meta[name="description"]')?.setAttribute('content', t.common.description)
  }, [mode, language, t])

  const handleParamChange = (key: keyof LabParams, value: number) => {
    if (key === 'maxTokens') setLabMaxTokensTouched(true)
    setLabParams((current) => ({ ...current, [key]: value }))
  }

  const handleResetParams = () => {
    setLabParams(DEFAULT_LAB_PARAMS)
    setLabMaxTokensTouched(false)
  }

  const handleSkipLink = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    mainRef.current?.focus()
  }

  const handleSend = () => {
    if (!executionAllowed || chatSession.status === 'streaming' || selectedModelInfo === undefined) {
      return
    }
    const text = chatDraft.trim()
    if (text === '') return
    setChatDraft('')
    chatSession.send(text, selectedModelInfo.id)
  }

  const handleLabRun = () => {
    if (!executionAllowed || labRun.status === 'streaming' || selectedModelInfo === undefined) {
      return
    }
    const promptText = labPrompt.trim()
    if (promptText === '') return
    labRun.run({ model: selectedModelInfo.id, prompt: promptText, params: effectiveLabParams })
  }

  const handleCompletionParamChange = (
    key: 'temperature' | 'topP' | 'maxNewTokens',
    value: number,
  ) => {
    setCompletionParams((current) => ({ ...current, [key]: value }))
  }

  const handleCompletionRun = () => {
    if (
      !completionExecutionAllowed ||
      completionRun.status === 'streaming' ||
      selectedCompletionInfo === undefined ||
      completionSeedInvalid
    ) {
      return
    }
    if (completionDraft.trim() === '') return
    completionRun.run({
      model: selectedCompletionInfo.id,
      prompt: completionDraft,
      params: effectiveCompletionParams,
    })
  }

  let workspace: ReactNode
  switch (mode) {
    case 'chat':
      workspace = (
        <ChatWorkspace
          draft={chatDraft}
          onDraftChange={setChatDraft}
          gatewayOnline={gatewayOnline}
          gatewayReachable={gatewayReachable}
          inferenceEnabled={gateway.inferenceEnabled}
          executionAllowed={executionAllowed}
          models={gateway.models}
          selectedModel={effectiveSelectedModel}
          onSelectedModelChange={setSelectedModel}
          messages={chatSession.messages}
          runStatus={chatSession.status}
          onSend={handleSend}
          onStop={chatSession.stop}
          onClearConversation={chatSession.clear}
        />
      )
      break
    case 'completion':
      workspace = (
        <CompletionWorkspace
          params={effectiveCompletionParams}
          maxNewTokensLimit={completionLimit}
          maxPrefixBytes={gateway.limits?.maxPrefixBytes}
          tokenPresets={completionTokenPresets}
          paramsAreDefault={completionParamsAreDefault(completionParams)}
          seedInvalid={completionSeedInvalid}
          prompt={completionDraft}
          onParamChange={handleCompletionParamChange}
          onSeedChange={(value) =>
            setCompletionParams((current) => ({ ...current, seed: value }))
          }
          onResetParams={() => setCompletionParams(DEFAULT_COMPLETION_PARAMS)}
          onPromptChange={setCompletionDraft}
          onClearPrompt={() => setCompletionDraft('')}
          gatewayOnline={gatewayOnline}
          gatewayReachable={gatewayReachable}
          inferenceEnabled={gateway.inferenceEnabled}
          executionAllowed={completionExecutionAllowed}
          models={gateway.models}
          selectedModel={effectiveCompletionModel}
          onSelectedModelChange={setSelectedCompletionModel}
          catalogue={gateway.catalogue}
          completionRun={completionRun}
          onRun={handleCompletionRun}
          onStop={completionRun.stop}
          onClearResult={completionRun.clear}
        />
      )
      break
    case 'lab':
      workspace = (
        <AdvancedLab
          params={effectiveLabParams}
          maxTokensLimit={labTokenLimits.max}
          maxTokensStep={labTokenLimits.step}
          tokenPresets={tokenPresets}
          paramsAreDefault={labParamsAreDefault}
          prompt={labPrompt}
          onParamChange={handleParamChange}
          onResetParams={handleResetParams}
          onPromptChange={setLabPrompt}
          gatewayOnline={gatewayOnline}
          gatewayReachable={gatewayReachable}
          inferenceEnabled={gateway.inferenceEnabled}
          executionAllowed={executionAllowed}
          models={gateway.models}
          selectedModel={effectiveSelectedModel}
          onSelectedModelChange={setSelectedModel}
          selectedModelLabel={selectedModelInfo?.label ?? null}
          labRun={labRun}
          onRun={handleLabRun}
          onStop={labRun.stop}
          onClearResult={labRun.clear}
        />
      )
      break
    case 'toolGuard':
      workspace = (
        <ToolGuardWorkspace
          models={gateway.models}
          gatewayReachable={gatewayReachable}
          inferenceEnabled={gateway.inferenceEnabled}
        />
      )
      break
    case 'models':
      workspace = (
        <ModelLibrary
          gatewayOnline={gatewayOnline}
          gatewayReachable={gatewayReachable}
          gatewayLoading={gateway.loading}
          inferenceEnabled={gateway.inferenceEnabled}
          requireResidentModel={gateway.requireResidentModel}
          models={gateway.models}
          providers={gateway.providers}
          modelProviders={gateway.modelProviders}
          selectedModel={effectiveSelectedModel}
          onSelectModel={setSelectedModel}
          onRefresh={gateway.refresh}
          catalogue={gateway.catalogue}
        />
      )
      break
    case 'benchmark':
      workspace = (
        <BenchmarkWorkspace
          gatewayOnline={gateway.gatewayReachable}
          gatewayLoading={gateway.loading}
          models={gateway.models}
          selectedModel={effectiveSelectedModel}
          onSelectedModelChange={setSelectedModel}
          inferenceEnabled={gateway.inferenceEnabled}
          requireResidentModel={gateway.requireResidentModel}
        />
      )
      break
    case 'reports':
      workspace = <ReportsWorkspace gatewayOnline={gateway.gatewayReachable} history={runHistory} />
      break
    case 'settings':
      workspace = (
        <SettingsWorkspace
          hasModels={gateway.models.length > 0}
          gatewayOnline={gateway.gatewayReachable}
          gatewayLoading={gateway.loading}
          gatewayCheckedAt={gateway.checkedAt}
          onRefreshGateway={gateway.refresh}
        />
      )
      break
    default:
      workspace = <ResultsWorkspace gatewayOnline={gateway.gatewayReachable} history={runHistory} />
      break
  }

  return (
    <div className={styles.app}>
      <a className={styles.skipLink} href="#workspace-main" onClick={handleSkipLink}>
        {t.common.skip}
      </a>

      <Sidebar activeMode={mode} />

      <div className={styles.main}>
        <TopHeader
          mode={mode}
          gatewayReachable={gatewayReachable}
          inferenceEnabled={gateway.inferenceEnabled}
          providersReachable={gateway.providersReachable}
          modelCount={gateway.models.length}
        />
        <main id="workspace-main" ref={mainRef} className={styles.content} tabIndex={-1}>
          {workspace}
        </main>
      </div>
    </div>
  )
}

export default App
