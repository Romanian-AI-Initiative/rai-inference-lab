import { knownGatewayError } from './gatewayErrors.ts'
import {
  isRedirectResponse,
  LOCAL_FETCH_REDIRECT,
  REDIRECT_BLOCKED_MESSAGE,
  validateGatewayRequestTarget,
} from './networkBoundary.ts'

export interface SettingsProvider {
  id: string
  label: string
  envVar: string
  configured: boolean
  baseUrl: string | null
  reachable: boolean | null
  latencyMs: number | null
  error: string | null
}

export interface SettingsData {
  schemaVersion: 'settings-v1'
  checkedAt: string
  gateway: {
    version: string
    host: string
    port: number
    nodeVersion: string
    loopbackOnly: boolean
    authenticationEnabled: boolean
    allowedOrigins: string[]
  }
  inference: {
    enabled: boolean
    authorization: string
    requireResidentModel: boolean
    envVar: string
  }
  providers: SettingsProvider[]
  modelAvailable: boolean | null
  adminPolicy: { model: string; revision: string | null; relayEnabled: boolean } | null
  limits: {
    maxOutputTokens: number
    defaultMaxTokens: number
    maxBodyBytes: number
    maxPrefixBytes: number | null
    requestsPerMinute: number | null
    maxConcurrentRuns: number
    discoveryTimeoutMs: number
    firstTokenTimeoutMs: number
    idleTimeoutMs: number
    totalTimeoutMs: number
    allowedModels: string[] | null
  }
  privacy: {
    recordRuns: boolean
    recordPrompts: boolean
    promptPolicy: string
    reasoningTextStored: boolean
    gpuMemorySamplerEnabled: boolean
    runDataDirectory: string
    runDataEnvVar: string
  }
  benchmark: {
    trustedCorpusVersion: string
    browserExecutionAvailable: boolean
    liveExecutionRequires: string[]
  }
  reports: {
    pdfGenerationAvailable: boolean
    defaultPromptPolicy: string
    defaultPathsRedacted: boolean
    reasoningExcluded: boolean
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function bool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) return null
  return value.slice()
}

function parseProvider(value: unknown): SettingsProvider | null {
  if (!isRecord(value)) return null
  const id = str(value.id)
  const label = str(value.label)
  const envVar = str(value.envVar)
  const configured = bool(value.configured)
  if (id === null || label === null || envVar === null || configured === null) return null
  const baseUrl = value.baseUrl === null ? null : str(value.baseUrl)
  const reachable = value.reachable === null ? null : bool(value.reachable)
  const latencyMs = value.latencyMs === null ? null : num(value.latencyMs)
  const error = value.error === null ? null : str(value.error)
  if (value.baseUrl !== null && baseUrl === null) return null
  if (value.reachable !== null && reachable === null) return null
  if (value.latencyMs !== null && latencyMs === null) return null
  if (value.error !== null && error === null) return null
  return { id, label, envVar, configured, baseUrl, reachable, latencyMs, error }
}

/** Strictly parses the read-only /api/settings payload; malformed data is rejected. */
export function parseSettingsResponse(payload: unknown): SettingsData | null {
  if (!isRecord(payload) || payload.schemaVersion !== 'settings-v1') return null
  const checkedAt = str(payload.checkedAt)
  const gateway = isRecord(payload.gateway) ? payload.gateway : null
  const inference = isRecord(payload.inference) ? payload.inference : null
  const limits = isRecord(payload.limits) ? payload.limits : null
  const privacy = isRecord(payload.privacy) ? payload.privacy : null
  const benchmark = isRecord(payload.benchmark) ? payload.benchmark : null
  const reports = isRecord(payload.reports) ? payload.reports : null
  if (
    checkedAt === null ||
    gateway === null ||
    inference === null ||
    limits === null ||
    privacy === null ||
    benchmark === null ||
    reports === null ||
    !Array.isArray(payload.providers)
  ) {
    return null
  }

  const gatewayVersion = str(gateway.version)
  const gatewayHost = str(gateway.host)
  const gatewayPort = num(gateway.port)
  const nodeVersion = str(gateway.nodeVersion)
  const loopbackOnly = bool(gateway.loopbackOnly)
  const authenticationEnabled = bool(gateway.authenticationEnabled)
  const allowedOrigins = stringArray(gateway.allowedOrigins)
  if (
    gatewayVersion === null ||
    gatewayHost === null ||
    gatewayPort === null ||
    nodeVersion === null ||
    loopbackOnly === null ||
    authenticationEnabled === null ||
    allowedOrigins === null
  ) {
    return null
  }

  const inferenceEnabled = bool(inference.enabled)
  const authorization = str(inference.authorization)
  const requireResidentModel = bool(inference.requireResidentModel)
  const inferenceEnvVar = str(inference.envVar)
  if (
    inferenceEnabled === null ||
    authorization === null ||
    requireResidentModel === null ||
    inferenceEnvVar === null
  ) {
    return null
  }

  const providers: SettingsProvider[] = []
  for (const entry of payload.providers) {
    const parsed = parseProvider(entry)
    if (parsed === null) return null
    providers.push(parsed)
  }

  const maxOutputTokens = num(limits.maxOutputTokens)
  const defaultMaxTokens = num(limits.defaultMaxTokens)
  const maxBodyBytes = num(limits.maxBodyBytes)
  const maxConcurrentRuns = num(limits.maxConcurrentRuns)
  const discoveryTimeoutMs = num(limits.discoveryTimeoutMs)
  const firstTokenTimeoutMs = num(limits.firstTokenTimeoutMs)
  const idleTimeoutMs = num(limits.idleTimeoutMs)
  const totalTimeoutMs = num(limits.totalTimeoutMs)
  const allowedModels =
    limits.allowedModels === null ? null : stringArray(limits.allowedModels)
  if (
    maxOutputTokens === null ||
    defaultMaxTokens === null ||
    maxBodyBytes === null ||
    maxConcurrentRuns === null ||
    discoveryTimeoutMs === null ||
    firstTokenTimeoutMs === null ||
    idleTimeoutMs === null ||
    totalTimeoutMs === null ||
    (limits.allowedModels !== null && allowedModels === null)
  ) {
    return null
  }

  const recordRuns = bool(privacy.recordRuns)
  const recordPrompts = bool(privacy.recordPrompts)
  const promptPolicy = str(privacy.promptPolicy)
  const reasoningTextStored = bool(privacy.reasoningTextStored)
  const gpuMemorySamplerEnabled = bool(privacy.gpuMemorySamplerEnabled)
  const runDataDirectory = str(privacy.runDataDirectory)
  const runDataEnvVar = str(privacy.runDataEnvVar)
  if (
    recordRuns === null ||
    recordPrompts === null ||
    promptPolicy === null ||
    reasoningTextStored === null ||
    gpuMemorySamplerEnabled === null ||
    runDataDirectory === null ||
    runDataEnvVar === null
  ) {
    return null
  }

  const trustedCorpusVersion = str(benchmark.trustedCorpusVersion)
  const browserExecutionAvailable = bool(benchmark.browserExecutionAvailable)
  const liveExecutionRequires = stringArray(benchmark.liveExecutionRequires)
  if (
    trustedCorpusVersion === null ||
    browserExecutionAvailable === null ||
    liveExecutionRequires === null
  ) {
    return null
  }

  const pdfGenerationAvailable = bool(reports.pdfGenerationAvailable)
  const defaultPromptPolicy = str(reports.defaultPromptPolicy)
  const defaultPathsRedacted = bool(reports.defaultPathsRedacted)
  const reasoningExcluded = bool(reports.reasoningExcluded)
  if (
    pdfGenerationAvailable === null ||
    defaultPromptPolicy === null ||
    defaultPathsRedacted === null ||
    reasoningExcluded === null
  ) {
    return null
  }

  return {
    schemaVersion: 'settings-v1',
    checkedAt,
    gateway: {
      version: gatewayVersion,
      host: gatewayHost,
      port: gatewayPort,
      nodeVersion,
      loopbackOnly,
      authenticationEnabled,
      allowedOrigins,
    },
    inference: {
      enabled: inferenceEnabled,
      authorization,
      requireResidentModel,
      envVar: inferenceEnvVar,
    },
    providers,
    modelAvailable: bool(payload.modelAvailable),
    adminPolicy: isRecord(payload.adminPolicy) && typeof payload.adminPolicy.model === 'string' ? {
      model: payload.adminPolicy.model, revision: str(payload.adminPolicy.revision), relayEnabled: payload.adminPolicy.relayEnabled === true,
    } : null,
    limits: {
      maxOutputTokens,
      defaultMaxTokens,
      maxBodyBytes,
      maxPrefixBytes: num(limits.maxPrefixBytes),
      requestsPerMinute: num(limits.requestsPerMinute),
      maxConcurrentRuns,
      discoveryTimeoutMs,
      firstTokenTimeoutMs,
      idleTimeoutMs,
      totalTimeoutMs,
      allowedModels,
    },
    privacy: {
      recordRuns,
      recordPrompts,
      promptPolicy,
      reasoningTextStored,
      gpuMemorySamplerEnabled,
      runDataDirectory,
      runDataEnvVar,
    },
    benchmark: {
      trustedCorpusVersion,
      browserExecutionAvailable,
      liveExecutionRequires,
    },
    reports: {
      pdfGenerationAvailable,
      defaultPromptPolicy,
      defaultPathsRedacted,
      reasoningExcluded,
    },
  }
}

function errorMessageFromPayload(payload: unknown, status: number): string {
  if (isRecord(payload) && isRecord(payload.error) && typeof payload.error.code === 'string') {
    const known = knownGatewayError(payload.error.code)
    if (known !== null) return known.message
    if (typeof payload.error.message === 'string' && payload.error.message !== '') {
      return payload.error.message
    }
  }
  return `Gateway returned HTTP ${status}.`
}

/** Fetches read-only gateway diagnostics. Never used to change configuration. */
export async function fetchSettings(signal: AbortSignal): Promise<SettingsData> {
  const target = validateGatewayRequestTarget('/api/settings', ['/api/settings'])
  if (!target.ok) throw new Error(`Blocked gateway request: ${target.reason}`)
  const response = await fetch(target.target, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    signal,
    redirect: LOCAL_FETCH_REDIRECT,
  })
  if (isRedirectResponse(response)) {
    await response.body?.cancel().catch(() => {})
    throw new Error(REDIRECT_BLOCKED_MESSAGE)
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    throw new Error(errorMessageFromPayload(payload, response.status))
  }
  const parsed = parseSettingsResponse((await response.json()) as unknown)
  if (parsed === null) throw new Error('The gateway returned unreadable settings data.')
  return parsed
}
