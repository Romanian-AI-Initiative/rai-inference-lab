import { MAX_OUTPUT, MAX_PRIVATE_MODELS, PRIVATE_MIN_OUTPUT } from './privateOllamaPolicy.ts'
import { validateLocalHttpUrl, validateLocalOrigin, validatePublicOrigin } from '../src/lib/networkBoundary.ts'

export const GATEWAY_HOST = '127.0.0.1'
export const DEFAULT_GATEWAY_PORT = 8787
export const GATEWAY_VERSION = '0.1.0'

export type ProviderId = 'ollama' | 'lmstudio'

export interface ProviderConfig {
  id: ProviderId
  baseUrl: string
}

export type AuthMode = 'basic' | 'github' | 'github-basic'

/**
 * GitHub OAuth configuration. Present only when RAI_AUTH_MODE is github or
 * github-basic. The client secret and access tokens are never logged or sent
 * to the browser.
 */
export interface AuthConfig {
  mode: 'github' | 'github-basic'
  githubClientId: string
  githubClientSecret: string
  githubOrg: string
  publicOrigin: string
  sessionTtlSeconds: number
  membershipTtlSeconds: number
}

export interface GatewayConfig {
  port: number
  cpuEnabled?: boolean
  privateOllama?: boolean
  inferenceEnabled: boolean
  maxBodyBytes: number
  maxConcurrentRuns: number
  discoveryTimeoutMs: number
  firstTokenTimeoutMs: number
  idleTimeoutMs: number
  totalTimeoutMs: number
  allowedOrigins: string[]
  providers: ProviderConfig[]
 /** null means every discovered model is permitted; an array restricts to those refs. */
  allowedModels: string[] | null
 /** Hard server-side ceiling for params.maxTokens (1..4096). */
  maxOutputTokens: number
 /** Value applied when params.maxTokens is omitted (1..maxOutputTokens). */
  defaultMaxTokens: number
 /** Opt-in Windows adapter memory sampler (disabled by default). */
  gpuMemorySamplerEnabled: boolean
 /** Exact LM Studio model IDs for which the adapter sends reasoning_effort: "none". Empty = disabled. */
  lmstudioReasoningOffModels: string[]
 /** Default-off fail-closed residency requirement: reject inference unless the provider confirms the model is loaded. */
  requireResidentModel: boolean
 /** Opt-in local persistence of run records (JSONL store outside the repository by default). */
  recordRuns: boolean
 /** Optional explicit local data directory for run records (null = user home default). */
  runDataDir: string | null
 /** Never store prompt text by default; opt-in prompt inclusion for local records. */
  includePromptsInRecords: boolean
 /** Explicit public https deployment origin (null in local mode). */
  publicOrigin: string | null
 /** Authentication mode selected for the deployment ingress/gateway. */
  authMode: AuthMode
 /** GitHub OAuth settings; null unless authMode is github or github-basic. */
  auth: AuthConfig | null
  /** Loopback Python Tool Guard PDP; null disables diagnostic validation. */
  toolGuardPdpUrl?: string | null
}

export const DEFAULT_LIMITS = {
  maxBodyBytes: 64 * 1024,
  maxConcurrentRuns: 1,
  discoveryTimeoutMs: 5000,
  firstTokenTimeoutMs: 90000,
  idleTimeoutMs: 30000,
  totalTimeoutMs: 180000,
  allowedModels: null,
  maxOutputTokens: 4096,
  defaultMaxTokens: 1024,
  gpuMemorySamplerEnabled: false,
  requireResidentModel: false,
  recordRuns: false,
  includePromptsInRecords: false,
} as const

export const DEFAULT_MAX_OUTPUT_TOKENS = 4096
export const DEFAULT_DEFAULT_MAX_TOKENS = 1024

export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434'
export const DEFAULT_LMSTUDIO_URL = 'http://127.0.0.1:1234/v1'
export const DEFAULT_TOOL_GUARD_PDP_URL = 'http://127.0.0.1:8799'
export const DEFAULT_GITHUB_ORG = 'Romanian-AI-Initiative'
export const DEFAULT_AUTH_SESSION_TTL_SECONDS = 28800
export const DEFAULT_AUTH_MEMBERSHIP_TTL_SECONDS = 300

export function defaultAllowedOrigins(port: number): string[] {
  const ports = new Set<number>([5173, 4173, port])
  const origins: string[] = []
  for (const candidate of ports) {
    origins.push(`http://localhost:${candidate}`, `http://127.0.0.1:${candidate}`)
  }
  return origins
}

/**
 * The provider allowlist is enforced at configuration time. Upstream addresses
 * can never be supplied by a request: they must be plain http URLs on
 * 127.0.0.1 with an explicit port and a fixed path per provider.
 */
export function validateProviderBaseUrl(id: ProviderId, rawUrl: string): string {
  const expectedPath = id === 'ollama' ? '/' : '/v1'
  const result = validateLocalHttpUrl(rawUrl, {
    allowedPaths: [expectedPath],
    allowedHostnames: ['127.0.0.1'],
  })
  if (!result.ok) {
    throw new Error(`Provider ${id}: ${result.reason}`)
  }
  return result.normalised
}

function toolGuardPdpUrlFromEnv(raw: string | undefined): string | null {
  const value = raw?.trim()
  if (value === undefined || value === '') {
    const defaultResult = validateLocalHttpUrl(DEFAULT_TOOL_GUARD_PDP_URL, {
      allowedPaths: ['/'],
      allowedHostnames: ['127.0.0.1'],
    })
    if (!defaultResult.ok) throw new Error(`RAI_GATEWAY_TOOL_GUARD_PDP_URL: ${defaultResult.reason}`)
    return defaultResult.normalised
  }
  if (value.toLowerCase() === 'off') return null
  const result = validateLocalHttpUrl(value, {
    allowedPaths: ['/'],
    allowedHostnames: ['127.0.0.1'],
  })
  if (!result.ok) throw new Error(`RAI_GATEWAY_TOOL_GUARD_PDP_URL: ${result.reason}`)
  return result.normalised
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_GATEWAY_PORT
  const value = raw.trim()
  if (!/^\d+$/.test(value)) {
    throw new Error('RAI_GATEWAY_PORT must be an integer between 1024 and 65535.')
  }
  const port = Number(value)
  if (port < 1024 || port > 65535) {
    throw new Error('RAI_GATEWAY_PORT must be between 1024 and 65535.')
  }
  return port
}

function parseBoolean(raw: string | undefined, fallback: boolean, name: string): boolean {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = raw.trim().toLowerCase()
  if (value === '1' || value === 'true' || value === 'yes') return true
  if (value === '0' || value === 'false' || value === 'no') return false
  throw new Error(`${name} must be true or false.`)
}

function parseBoundedInteger(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = raw.trim()
  if (!/^\d+$/.test(value)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`)
  }
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`)
  }
  return parsed
}

function parseReasoningOffModels(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return []
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
  if (entries.length === 0) {
    throw new Error('RAI_GATEWAY_LMSTUDIO_REASONING_OFF_MODELS must list at least one model id.')
  }
  const unique: string[] = []
  for (const entry of entries) {
    if (entry.length > 200 || !/^[A-Za-z0-9._:/-]+$/.test(entry)) {
      throw new Error(
        `RAI_GATEWAY_LMSTUDIO_REASONING_OFF_MODELS contains an invalid model id: ${entry}`,
      )
    }
    if (!unique.includes(entry)) unique.push(entry)
  }
  return unique
}

function parsePublicOrigin(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') return null
  const result = validatePublicOrigin(raw)
  if (!result.ok) {
    throw new Error(
      `RAI_GATEWAY_PUBLIC_ORIGIN must be an explicit https:// origin without path, query, credentials or wildcard: ${result.reason}`,
    )
  }
  return result.origin
}

function parseAuthMode(raw: string | undefined): AuthMode {
  if (raw === undefined || raw.trim() === '') return 'basic'
  const value = raw.trim().toLowerCase()
  if (value === 'basic' || value === 'github' || value === 'github-basic') return value
  throw new Error('RAI_AUTH_MODE must be one of: basic, github, github-basic.')
}

function parseAuthConfig(
  env: Record<string, string | undefined>,
  publicOrigin: string | null,
  authMode: AuthMode,
): AuthConfig | null {
  if (authMode === 'basic') return null
  if (publicOrigin === null) {
    throw new Error('RAI_GATEWAY_PUBLIC_ORIGIN is required when RAI_AUTH_MODE is github or github-basic.')
  }
  const clientId = env.RAI_AUTH_GITHUB_CLIENT_ID?.trim() ?? ''
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(clientId)) {
    throw new Error('RAI_AUTH_GITHUB_CLIENT_ID must be a non-empty GitHub OAuth App client id.')
  }
  const clientSecret = env.RAI_AUTH_GITHUB_CLIENT_SECRET ?? ''
  if (!/^[\x21-\x7e]{16,256}$/.test(clientSecret)) {
    throw new Error('RAI_AUTH_GITHUB_CLIENT_SECRET must be 16-256 visible ASCII characters without whitespace.')
  }
  const orgRaw = env.RAI_AUTH_GITHUB_ORG
  const githubOrg = orgRaw === undefined || orgRaw.trim() === '' ? DEFAULT_GITHUB_ORG : orgRaw.trim()
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(githubOrg)) {
    throw new Error('RAI_AUTH_GITHUB_ORG must be a valid GitHub organisation login (letters, digits and hyphens).')
  }
  const sessionTtlSeconds = parseBoundedInteger(
    env.RAI_AUTH_SESSION_TTL_SECONDS,
    DEFAULT_AUTH_SESSION_TTL_SECONDS,
    300,
    86400,
    'RAI_AUTH_SESSION_TTL_SECONDS',
  )
  const membershipTtlSeconds = parseBoundedInteger(
    env.RAI_AUTH_MEMBERSHIP_TTL_SECONDS,
    DEFAULT_AUTH_MEMBERSHIP_TTL_SECONDS,
    30,
    3600,
    'RAI_AUTH_MEMBERSHIP_TTL_SECONDS',
  )
  return {
    mode: authMode,
    githubClientId: clientId,
    githubClientSecret: clientSecret,
    githubOrg,
    publicOrigin,
    sessionTtlSeconds,
    membershipTtlSeconds,
  }
}

function parseAllowedOrigins(
  raw: string | undefined,
  port: number,
  publicOrigin: string | null,
): string[] {
  if (raw === undefined || raw.trim() === '') {
 // Local mode keeps the loopback defaults. Once an explicit public deployment
 // origin is configured, only that origin is allowed unless the operator also
 // lists explicit loopback origins (for local container smoke testing).
    return publicOrigin === null ? defaultAllowedOrigins(port) : [publicOrigin]
  }
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
  if (entries.length === 0) {
    throw new Error(
      'RAI_GATEWAY_ALLOWED_ORIGINS must list at least one explicit http://localhost or http://127.0.0.1 origin.',
    )
  }
  const unique: string[] = []
  for (const entry of entries) {
    const result = validateLocalOrigin(entry, ['localhost', '127.0.0.1'])
    if (!result.ok) {
      throw new Error(
        `RAI_GATEWAY_ALLOWED_ORIGINS only allows explicit http://localhost:<port> or http://127.0.0.1:<port> origins: ${entry}`,
      )
    }
    if (!unique.includes(result.origin)) unique.push(result.origin)
  }
  if (publicOrigin !== null && !unique.includes(publicOrigin)) unique.push(publicOrigin)
  return unique
}

function parseAllowedModels(raw: string | undefined): string[] | null {
  if (raw === undefined || raw.trim() === '') return null
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
  if (entries.length === 0) {
    throw new Error('RAI_GATEWAY_ALLOWED_MODELS must list at least one provider:model entry.')
  }
  const unique: string[] = []
  for (const entry of entries) {
    if (entry.length > 200 || !/^[a-z0-9-]+:.+$/.test(entry)) {
      throw new Error(`RAI_GATEWAY_ALLOWED_MODELS contains an invalid model reference: ${entry}`)
    }
    if (!unique.includes(entry)) unique.push(entry)
  }
  return unique
}

function providerFromEnv(
  id: ProviderId,
  raw: string | undefined,
  fallbackUrl: string,
  envName: string,
): ProviderConfig | null {
  const value = raw?.trim()
  if (value === undefined || value === '') {
    return { id, baseUrl: validateProviderBaseUrl(id, fallbackUrl) }
  }
  if (value.toLowerCase() === 'off') return null
  try {
    return { id, baseUrl: validateProviderBaseUrl(id, value) }
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'invalid URL'
    throw new Error(`${envName}: ${detail}`)
  }
}

export function loadConfigFromEnv(env: Record<string, string | undefined> = process.env): GatewayConfig {
  const port = parsePort(env.RAI_GATEWAY_PORT)
  const privateOllama = parseBoolean(env.RAI_GATEWAY_PRIVATE_OLLAMA, false, 'RAI_GATEWAY_PRIVATE_OLLAMA')
  const providerCandidates = [
    providerFromEnv('ollama', env.RAI_GATEWAY_OLLAMA_URL, DEFAULT_OLLAMA_URL, 'RAI_GATEWAY_OLLAMA_URL'),
    providerFromEnv('lmstudio', env.RAI_GATEWAY_LMSTUDIO_URL, DEFAULT_LMSTUDIO_URL, 'RAI_GATEWAY_LMSTUDIO_URL'),
  ]
  const providers = providerCandidates.filter((provider): provider is ProviderConfig => provider !== null)
  const maxOutputTokens = parseBoundedInteger(
    env.RAI_GATEWAY_MAX_OUTPUT_TOKENS,
    DEFAULT_MAX_OUTPUT_TOKENS,
    privateOllama ? PRIVATE_MIN_OUTPUT : 128,
    DEFAULT_MAX_OUTPUT_TOKENS,
    'RAI_GATEWAY_MAX_OUTPUT_TOKENS',
  )
  const defaultMaxTokens = parseBoundedInteger(
    env.RAI_GATEWAY_DEFAULT_MAX_TOKENS,
    Math.min(DEFAULT_DEFAULT_MAX_TOKENS, maxOutputTokens),
    1,
    maxOutputTokens,
    'RAI_GATEWAY_DEFAULT_MAX_TOKENS',
  )
  const allowedModels = parseAllowedModels(env.RAI_GATEWAY_ALLOWED_MODELS)
  const maxConcurrentRuns = parseBoundedInteger(
    env.RAI_GATEWAY_MAX_CONCURRENT_RUNS,
    DEFAULT_LIMITS.maxConcurrentRuns,
    1,
    8,
    'RAI_GATEWAY_MAX_CONCURRENT_RUNS',
  )
  const discoveryTimeoutMs = parseBoundedInteger(
    env.RAI_GATEWAY_DISCOVERY_TIMEOUT_MS,
    DEFAULT_LIMITS.discoveryTimeoutMs,
    500,
    30000,
    'RAI_GATEWAY_DISCOVERY_TIMEOUT_MS',
  )
  const firstTokenTimeoutMs = parseBoundedInteger(
    env.RAI_GATEWAY_FIRST_TOKEN_TIMEOUT_MS,
    DEFAULT_LIMITS.firstTokenTimeoutMs,
    1000,
    600000,
    'RAI_GATEWAY_FIRST_TOKEN_TIMEOUT_MS',
  )
  const idleTimeoutMs = parseBoundedInteger(
    env.RAI_GATEWAY_IDLE_TIMEOUT_MS,
    DEFAULT_LIMITS.idleTimeoutMs,
    1000,
    600000,
    'RAI_GATEWAY_IDLE_TIMEOUT_MS',
  )
  const totalTimeoutMs = parseBoundedInteger(
    env.RAI_GATEWAY_TOTAL_TIMEOUT_MS,
    DEFAULT_LIMITS.totalTimeoutMs,
    1000,
    3600000,
    'RAI_GATEWAY_TOTAL_TIMEOUT_MS',
  )
  const publicOrigin = parsePublicOrigin(env.RAI_GATEWAY_PUBLIC_ORIGIN)
  const authMode = parseAuthMode(env.RAI_AUTH_MODE)
  const auth = parseAuthConfig(env, publicOrigin, authMode)
  const inferenceEnabled = parseBoolean(env.RAI_GATEWAY_ENABLE_INFERENCE, false, 'RAI_GATEWAY_ENABLE_INFERENCE')
  const cpuEnabled = parseBoolean(env.RAI_GATEWAY_CPU, false, 'RAI_GATEWAY_CPU')
  const toolGuardPdpUrl = toolGuardPdpUrlFromEnv(env.RAI_GATEWAY_TOOL_GUARD_PDP_URL)
  if (inferenceEnabled && publicOrigin !== null && (auth === null || env.RAI_DEPLOY_ALLOW_INFERENCE !== 'true')) {
    throw new Error('Deployed inference requires GitHub OAuth and explicit approval.')
  }
  if (cpuEnabled && (!inferenceEnabled || auth === null || providers.length !== 0 || maxConcurrentRuns !== 1 ||
    maxOutputTokens !== 128 || allowedModels?.length !== 1 || allowedModels[0] !== 'cpu:rai-llm/rai-150m-base' ||
    !parseBoolean(env.RAI_GATEWAY_REQUIRE_RESIDENT_MODEL, false, 'RAI_GATEWAY_REQUIRE_RESIDENT_MODEL') ||
    parseBoolean(env.RAI_GATEWAY_RECORD_RUNS, false, 'RAI_GATEWAY_RECORD_RUNS') ||
    parseBoolean(env.RAI_GATEWAY_RECORD_PROMPTS, false, 'RAI_GATEWAY_RECORD_PROMPTS') ||
    env.RAI_GATEWAY_ALLOWED_ORIGINS?.trim())) {
    throw new Error('Unsafe or incomplete CPU deployment configuration.')
  }
  const privateAllowedModels = allowedModels !== null && allowedModels.length >= 1 &&
    allowedModels.length <= MAX_PRIVATE_MODELS && allowedModels.every((entry) => entry.startsWith('ollama:'))
  if (privateOllama && (auth === null || auth.githubOrg.toLowerCase() !== DEFAULT_GITHUB_ORG.toLowerCase() ||
    cpuEnabled || providers.length !== 0 || maxConcurrentRuns !== 1 || maxOutputTokens > MAX_OUTPUT ||
    !privateAllowedModels || env.RAI_GATEWAY_ALLOWED_ORIGINS?.trim() ||
    parseBoolean(env.RAI_GATEWAY_REQUIRE_RESIDENT_MODEL, false, 'RAI_GATEWAY_REQUIRE_RESIDENT_MODEL') ||
    parseBoolean(env.RAI_GATEWAY_RECORD_RUNS, false, 'RAI_GATEWAY_RECORD_RUNS') ||
    parseBoolean(env.RAI_GATEWAY_RECORD_PROMPTS, false, 'RAI_GATEWAY_RECORD_PROMPTS') ||
    discoveryTimeoutMs > 5000 || idleTimeoutMs > 30000 || firstTokenTimeoutMs > 60000 || totalTimeoutMs > 120000)) {
    throw new Error('Unsafe or incomplete private Ollama deployment configuration.')
  }
  return {
    port,
    privateOllama,
    cpuEnabled,
    inferenceEnabled,
    ...DEFAULT_LIMITS,
    maxConcurrentRuns,
    discoveryTimeoutMs,
    firstTokenTimeoutMs,
    idleTimeoutMs,
    totalTimeoutMs,
    allowedModels,
    maxOutputTokens,
    defaultMaxTokens,
    gpuMemorySamplerEnabled: parseBoolean(
      env.RAI_GATEWAY_GPU_MEMORY_SAMPLER,
      false,
      'RAI_GATEWAY_GPU_MEMORY_SAMPLER',
    ),
    lmstudioReasoningOffModels: parseReasoningOffModels(
      env.RAI_GATEWAY_LMSTUDIO_REASONING_OFF_MODELS,
    ),
    requireResidentModel: parseBoolean(
      env.RAI_GATEWAY_REQUIRE_RESIDENT_MODEL,
      false,
      'RAI_GATEWAY_REQUIRE_RESIDENT_MODEL',
    ),
    recordRuns: parseBoolean(env.RAI_GATEWAY_RECORD_RUNS, false, 'RAI_GATEWAY_RECORD_RUNS'),
    runDataDir:
      env.RAI_GATEWAY_DATA_DIR !== undefined && env.RAI_GATEWAY_DATA_DIR.trim() !== ''
        ? env.RAI_GATEWAY_DATA_DIR.trim()
        : null,
    includePromptsInRecords: parseBoolean(
      env.RAI_GATEWAY_RECORD_PROMPTS,
      false,
      'RAI_GATEWAY_RECORD_PROMPTS',
    ),
    allowedOrigins: parseAllowedOrigins(env.RAI_GATEWAY_ALLOWED_ORIGINS, port, publicOrigin),
    providers,
    publicOrigin,
    authMode,
    auth,
    toolGuardPdpUrl,
  }
}
