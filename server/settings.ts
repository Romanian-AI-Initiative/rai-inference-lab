import { MAX_PREFIX_BYTES, RAI_150M_MODEL_REF, REQUESTS_PER_MINUTE } from './privateOllamaPolicy.ts'
import { CORPUS_VERSION } from '../benchmarks/lib/caseSchema.ts'
import { GATEWAY_VERSION, type GatewayConfig, type ProviderId } from './config.ts'
import { findPdfBrowser } from './export.ts'

export interface SettingsProviderHealth {
  id: string
  reachable: boolean
  latencyMs?: number
  error?: string
  generationAllowed?: boolean
  modelAvailable?: boolean
  revision?: string | null
}

export interface SettingsPayloadOptions {
  admin?: boolean
  checkedAt?: string
  nodeVersion?: string
  pdfBrowserAvailable?: boolean
}

const PROVIDER_ORDER: readonly ProviderId[] = ['ollama', 'lmstudio']
const PROVIDER_LABELS: Record<ProviderId, string> = {
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
}
const PROVIDER_ENV: Record<ProviderId, string> = {
  ollama: 'RAI_GATEWAY_OLLAMA_URL',
  lmstudio: 'RAI_GATEWAY_LMSTUDIO_URL',
}

/**
 * Read-only, non-sensitive gateway diagnostics for the Settings workspace.
 * Never includes secrets, prompt text, filesystem paths or mutable controls.
 * Every value is derived from validated startup configuration and the
 * read-only provider health probes already used by /api/health.
 */
export function buildSettingsPayload(
  config: GatewayConfig,
  health: readonly SettingsProviderHealth[],
  options: SettingsPayloadOptions = {},
): Record<string, unknown> {
  const healthById = new Map(health.map((entry) => [entry.id, entry]))
  const cpu = healthById.get('cpu')
  const privateProbe = healthById.get('ollama')
  const enabled = config.inferenceEnabled && (!config.privateOllama || privateProbe?.generationAllowed === true)
  const adminModel = config.allowedModels?.find((ref) => ref === RAI_150M_MODEL_REF) ??
    config.allowedModels?.[0] ?? RAI_150M_MODEL_REF
  const providers = config.privateOllama ? [{
    id: 'ollama', label: 'Ollama', envVar: 'RAI_GATEWAY_PRIVATE_OLLAMA', configured: true, baseUrl: null,
    reachable: privateProbe?.reachable ?? false, latencyMs: privateProbe?.latencyMs ?? null, error: privateProbe?.error ?? null,
  }] : config.cpuEnabled ? [{
    id: 'cpu', label: 'Transformers CPU', envVar: 'RAI_GATEWAY_CPU', configured: true, baseUrl: null,
    reachable: cpu?.reachable ?? false, latencyMs: cpu?.latencyMs ?? null, error: cpu?.error ?? null,
  }] : PROVIDER_ORDER.map((id) => {
    const configured = config.providers.find((provider) => provider.id === id)
    const probe = healthById.get(id)
    return {
      id,
      label: PROVIDER_LABELS[id],
      envVar: PROVIDER_ENV[id],
      configured: configured !== undefined,
      baseUrl: null,
      reachable: configured === undefined ? null : (probe?.reachable ?? false),
      latencyMs: configured === undefined || probe?.latencyMs === undefined ? null : probe.latencyMs,
      error: configured === undefined ? null : (probe?.error ?? null),
    }
  })

  return {
    schemaVersion: 'settings-v1',
    checkedAt: options.checkedAt ?? new Date().toISOString(),
    gateway: {
      version: GATEWAY_VERSION,
      host: '127.0.0.1',
      port: config.port,
      nodeVersion: options.nodeVersion ?? process.version,
      loopbackOnly: true,
      authenticationEnabled: config.authMode !== 'basic',
      allowedOrigins: [...config.allowedOrigins],
    },
    inference: {
      enabled,
      authorization: enabled ? 'enabled-by-environment' : 'disabled-by-default',
      requireResidentModel: config.requireResidentModel,
      envVar: 'RAI_GATEWAY_ENABLE_INFERENCE',
    },
    providers,
    ...(config.privateOllama ? {
      modelAvailable: privateProbe?.modelAvailable === true,
      ...(options.admin ? { adminPolicy: {
        model: adminModel, revision: privateProbe?.revision ?? null, relayEnabled: privateProbe?.generationAllowed === true,
      } } : {}),
    } : {}),
    limits: {
      maxOutputTokens: config.maxOutputTokens,
      defaultMaxTokens: config.defaultMaxTokens,
      maxBodyBytes: config.maxBodyBytes,
      ...(config.privateOllama ? { maxPrefixBytes: MAX_PREFIX_BYTES, requestsPerMinute: REQUESTS_PER_MINUTE } : {}),
      maxConcurrentRuns: config.maxConcurrentRuns,
      discoveryTimeoutMs: config.discoveryTimeoutMs,
      firstTokenTimeoutMs: config.firstTokenTimeoutMs,
      idleTimeoutMs: config.idleTimeoutMs,
      totalTimeoutMs: config.totalTimeoutMs,
      allowedModels: config.allowedModels === null ? null : [...config.allowedModels],
    },
    privacy: {
      recordRuns: config.recordRuns,
      recordPrompts: config.includePromptsInRecords,
      promptPolicy: config.includePromptsInRecords ? 'included-when-stored' : 'redacted',
      reasoningTextStored: false,
      gpuMemorySamplerEnabled: config.gpuMemorySamplerEnabled,
      runDataDirectory: config.runDataDir === null ? 'default' : 'custom-configured',
      runDataEnvVar: 'RAI_GATEWAY_DATA_DIR',
    },
    benchmark: {
      trustedCorpusVersion: CORPUS_VERSION,
      browserExecutionAvailable: false,
      liveExecutionRequires: ['RAI_BENCHMARK_ALLOW_LIVE=true', '--confirm-live'],
    },
    reports: {
      pdfGenerationAvailable:
        options.pdfBrowserAvailable ?? findPdfBrowser() !== null,
      defaultPromptPolicy: 'redacted',
      defaultPathsRedacted: true,
      reasoningExcluded: true,
    },
  }
}
