import {
  isRedirectResponse,
  LOCAL_FETCH_REDIRECT,
  REDIRECT_BLOCKED_MESSAGE,
  validateGatewayRequestTarget,
} from './networkBoundary.ts'

export interface GatewayModelCapabilities {
  chat: boolean
  textCompletion: boolean
  streaming: boolean
  vision: boolean | null
  tools: boolean | null
  contextWindow: number | null
}

export interface GatewayModelReasoning {
  allowedOptions: string[]
  default: string | null
}

export interface GatewayModel {
  id: string
  label: string
  provider: string
  capabilities: GatewayModelCapabilities
  availability: string
 /** Verified provider metadata (null when unknown; legacy gateways omit these fields). */
  resident?: boolean | null
  loadedContextLength?: number | null
  maxContextLength?: number | null
  quantisation?: string | null
  engine?: string | null
  reasoning?: GatewayModelReasoning | null
  providerVersion?: string | null
  revision?: string | null
}

export interface GatewayCatalogueModelCapabilities {
  chat: boolean
  textCompletion: boolean
}

export interface GatewayCatalogueModel {
  id: string
  label: string
  publisher: string
  modelType: 'base'
  instructionTuned: false
  capabilities: GatewayCatalogueModelCapabilities
  availability: 'catalogue-only'
  connected: false
  provider: null
  revision: string | null
  contextWindow: number | null
  licence: 'unverified' | 'apache-2.0'
  notes: string
}

export interface GatewayLimits {
  maxPrefixBytes?: number
  maxOutputTokens: number
  defaultMaxTokens: number
}

export interface GatewayProviderStatus {
  id: string
  reachable: boolean
  latencyMs: number | null
  error: string | null
}

export interface GatewayModelProviderStatus {
  id: string
  status: 'ok' | 'unavailable'
  error: string | null
}

export interface GatewaySnapshot {
  status: 'online' | 'offline'
  models: GatewayModel[]
  inferenceEnabled: boolean
  providersReachable: number
 /** Server-authoritative inference limits; null when unavailable (offline or legacy gateway). */
  limits: GatewayLimits | null
 /** Server-authoritative default completion model (null = legacy first-eligible fallback). */
  defaultCompletionModel: string | null
 /** True when /api/health answered, even if no provider is reachable. */
  gatewayReachable: boolean
  requireResidentModel: boolean
  providers: GatewayProviderStatus[]
  modelProviders: GatewayModelProviderStatus[]
  catalogue: GatewayCatalogueModel[]
  checkedAt: string | null
}

export const CLIENT_MAX_OUTPUT_TOKENS = 4096
export const CLIENT_DEFAULT_MAX_TOKENS = 1024
const LAB_TOKEN_STEP = 128

export const GATEWAY_REQUEST_TIMEOUT_MS = 3000

export const OFFLINE_SNAPSHOT: GatewaySnapshot = {
  status: 'offline',
  models: [],
  inferenceEnabled: false,
  providersReachable: 0,
  limits: null,
  defaultCompletionModel: null,
  gatewayReachable: false,
  requireResidentModel: false,
  providers: [],
  modelProviders: [],
  catalogue: [],
  checkedAt: null,
}

export function parseGatewayLimits(value: unknown): GatewayLimits | null {
  if (!isRecord(value)) return null
  const max = value.maxOutputTokens
  const def = value.defaultMaxTokens
  if (
    typeof max !== 'number' ||
    !Number.isInteger(max) ||
    max < 1 ||
    max > CLIENT_MAX_OUTPUT_TOKENS
  ) {
    return null
  }
  if (typeof def !== 'number' || !Number.isInteger(def) || def < 1 || def > max) return null
  const bytes = value.maxPrefixBytes
  return { maxOutputTokens: max, defaultMaxTokens: def,
    ...(typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0 ? { maxPrefixBytes: bytes } : {}) }
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a)
  let y = Math.abs(b)
  while (y !== 0) {
    const remainder = x % y
    x = y
    y = remainder
  }
  return x === 0 ? 1 : x
}

export interface LabTokenLimits {
  min: number
  max: number
  step: number
  default: number
}

/**
 * Resolves the Lab max-token slider range from server limits. The slider step
 * is chosen so the exact server ceiling and the aligned server default are
 * both reachable. Smaller valid server ceilings (for example the approved
 * private 32-token cap) are honored exactly with a 1-token step; only
 * malformed limits fall back to the approved client defaults. Server-side
 * enforcement is unchanged.
 */
export function resolveLabTokenLimits(limits: GatewayLimits | null): LabTokenLimits {
  const fallback: LabTokenLimits = {
    min: LAB_TOKEN_STEP,
    max: CLIENT_MAX_OUTPUT_TOKENS,
    step: LAB_TOKEN_STEP,
    default: CLIENT_DEFAULT_MAX_TOKENS,
  }
  if (limits === null) return fallback
  if (!Number.isFinite(limits.maxOutputTokens) || !Number.isFinite(limits.defaultMaxTokens)) {
    return fallback
  }
  const rawMax = Math.floor(limits.maxOutputTokens)
  if (rawMax < 1 || rawMax > CLIENT_MAX_OUTPUT_TOKENS) return fallback
  if (rawMax < LAB_TOKEN_STEP) {
    return {
      min: 1,
      max: rawMax,
      step: 1,
      default: Math.min(Math.max(1, Math.floor(limits.defaultMaxTokens)), rawMax),
    }
  }
  const max = Math.min(CLIENT_MAX_OUTPUT_TOKENS, rawMax)
  const width = max - LAB_TOKEN_STEP
  const step = width === 0 ? LAB_TOKEN_STEP : gcd(LAB_TOKEN_STEP, width)
  const maxIndex = Math.floor(width / step)
  const effectiveMax = LAB_TOKEN_STEP + maxIndex * step
  const clampedDefault = Math.min(
    Math.max(LAB_TOKEN_STEP, Math.floor(limits.defaultMaxTokens)),
    effectiveMax,
  )
  const defaultIndex = Math.min(maxIndex, Math.floor((clampedDefault - LAB_TOKEN_STEP) / step))
  return {
    min: LAB_TOKEN_STEP,
    max: effectiveMax,
    step,
    default: LAB_TOKEN_STEP + defaultIndex * step,
  }
}

/**
 * Effective Lab max-token value. Untouched state uses the server default (when
 * limits are available); touched values are clamped and step-aligned so the
 * browser thumb, displayed value and request stay consistent. Offline/legacy
 * gateways keep the approved client defaults.
 */
export function resolveLabMaxTokensValue(
  value: number,
  limits: GatewayLimits | null,
  touched: boolean,
): number {
  const { min, max, step, default: serverDefault } = resolveLabTokenLimits(limits)
  if (limits === null) {
    const numeric = Number.isFinite(value) ? Math.floor(value) : CLIENT_DEFAULT_MAX_TOKENS
    return Math.min(Math.max(min, numeric), max)
  }
  if (!touched || !Number.isFinite(value)) return serverDefault
  const maxIndex = Math.floor((max - min) / step)
  const index = Math.min(maxIndex, Math.max(0, Math.round((Math.floor(value) - min) / step)))
  return min + index * step
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseGatewayModel(value: unknown): GatewayModel | null {
  if (!isRecord(value)) return null
  if (
    typeof value.id !== 'string' ||
    typeof value.label !== 'string' ||
    typeof value.provider !== 'string'
  ) {
    return null
  }
  const capabilities = isRecord(value.capabilities) ? value.capabilities : {}
  return {
    id: value.id,
    label: value.label,
    provider: value.provider,
    capabilities: {
      chat: capabilities.chat !== false,
      // Capability must be explicitly advertised; legacy gateways never imply it.
      textCompletion: capabilities.textCompletion === true,
      streaming: capabilities.streaming !== false,
      vision: typeof capabilities.vision === 'boolean' ? capabilities.vision : null,
      tools: typeof capabilities.tools === 'boolean' ? capabilities.tools : null,
      contextWindow:
        typeof capabilities.contextWindow === 'number' && Number.isFinite(capabilities.contextWindow)
          ? capabilities.contextWindow
          : null,
    },
    availability: typeof value.availability === 'string' ? value.availability : 'unknown',
    resident: typeof value.resident === 'boolean' ? value.resident : null,
    loadedContextLength: positiveNumberOrNull(value.loadedContextLength),
    maxContextLength: positiveNumberOrNull(value.maxContextLength),
    quantisation: typeof value.quantisation === 'string' && value.quantisation !== '' ? value.quantisation : null,
    engine: typeof value.engine === 'string' && value.engine !== '' ? value.engine : null,
    reasoning: parseModelReasoning(value.reasoning),
    providerVersion: typeof value.providerVersion === 'string' && value.providerVersion !== '' ? value.providerVersion : null,
    revision: typeof value.revision === 'string' && value.revision !== '' ? value.revision : null,
  }
}

function parseCatalogueModel(value: unknown): GatewayCatalogueModel | null {
  if (!isRecord(value)) return null
  if (
    typeof value.id !== 'string' ||
    typeof value.label !== 'string' ||
    typeof value.publisher !== 'string' ||
    typeof value.notes !== 'string'
  ) {
    return null
  }
  if (value.modelType !== 'base' || value.instructionTuned !== false) return null
  if (value.availability !== 'catalogue-only' || value.connected !== false) return null
  if (value.provider !== null) return null
  if (value.revision !== null && (typeof value.revision !== 'string' || !/^[a-f0-9]{40}$/.test(value.revision))) return null
  if (value.contextWindow !== null && value.contextWindow !== 4096) return null
  if (value.licence !== 'unverified' && value.licence !== 'apache-2.0') return null
  const capabilities = isRecord(value.capabilities) ? value.capabilities : null
  if (
    capabilities === null ||
    typeof capabilities.chat !== 'boolean' ||
    typeof capabilities.textCompletion !== 'boolean'
  ) {
    return null
  }
  return {
    id: value.id,
    label: value.label,
    publisher: value.publisher,
    modelType: 'base',
    instructionTuned: false,
    capabilities: { chat: capabilities.chat, textCompletion: capabilities.textCompletion },
    availability: 'catalogue-only',
    connected: false,
    provider: null,
    revision: value.revision,
    contextWindow: value.contextWindow,
    licence: value.licence,
    notes: value.notes,
  }
}

function positiveNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function parseModelReasoning(value: unknown): GatewayModelReasoning | null {
  if (!isRecord(value) || !Array.isArray(value.allowedOptions)) return null
  const allowedOptions: string[] = []
  for (const option of value.allowedOptions) {
    if (typeof option !== 'string' || option === '') return null
    if (!allowedOptions.includes(option)) allowedOptions.push(option)
  }
  return {
    allowedOptions,
    default: typeof value.default === 'string' && value.default !== '' ? value.default : null,
  }
}

async function fetchJson(path: string, signal: AbortSignal, timeoutMs: number): Promise<unknown> {
  const target = validateGatewayRequestTarget(path, ['/api/health', '/api/models'])
  if (!target.ok) throw new Error(`Blocked gateway request: ${target.reason}`)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onAbort = () => controller.abort()
  if (signal.aborted) controller.abort()
  else signal.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetch(target.target, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
      redirect: LOCAL_FETCH_REDIRECT,
    })
    if (isRedirectResponse(response)) {
      try {
        await response.body?.cancel()
      } catch {
 /* body already closed */
      }
      throw new Error(REDIRECT_BLOCKED_MESSAGE)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`Gateway returned HTTP ${response.status}.`)
    }
    return (await response.json()) as unknown
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

function parseGatewayProviderStatus(value: unknown): GatewayProviderStatus | null {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id === '') return null
  if (typeof value.reachable !== 'boolean') return null
  return {
    id: value.id,
    reachable: value.reachable,
    latencyMs:
      typeof value.latencyMs === 'number' && Number.isFinite(value.latencyMs) ? value.latencyMs : null,
    error: typeof value.error === 'string' && value.error !== '' ? value.error : null,
  }
}

function parseGatewayModelProviderStatus(value: unknown): GatewayModelProviderStatus | null {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id === '') return null
  if (value.status !== 'ok' && value.status !== 'unavailable') return null
  return {
    id: value.id,
    status: value.status,
    error: typeof value.error === 'string' && value.error !== '' ? value.error : null,
  }
}

/**
 * Reads connection state and model discovery only. It never calls /api/chat.
 * Any network, timeout or payload failure is reported honestly as offline.
 */
export async function fetchGatewaySnapshot(
  signal: AbortSignal,
  timeoutMs = GATEWAY_REQUEST_TIMEOUT_MS,
): Promise<GatewaySnapshot> {
  try {
    const health = await fetchJson('/api/health', signal, timeoutMs)
    if (!isRecord(health) || health.ok !== true || !Array.isArray(health.providers)) {
      return { ...OFFLINE_SNAPSHOT }
    }
    const inferenceEnabled = health.inferenceEnabled === true
    const providers = health.providers
      .map(parseGatewayProviderStatus)
      .filter((provider): provider is GatewayProviderStatus => provider !== null)
    const providersReachable = providers.filter((provider) => provider.reachable).length
    const base = {
      inferenceEnabled,
      gatewayReachable: true,
      requireResidentModel: health.requireResidentModel === true,
      providers,
      checkedAt: typeof health.checkedAt === 'string' && health.checkedAt !== '' ? health.checkedAt : null,
      limits: parseGatewayLimits(health.limits),
      defaultCompletionModel:
        typeof health.defaultCompletionModel === 'string' &&
        /^[a-z0-9-]+:.+$/.test(health.defaultCompletionModel)
          ? health.defaultCompletionModel
          : null,
    }

    let models: GatewayModel[] = []
    let modelProviders: GatewayModelProviderStatus[] = []
    let catalogue: GatewayCatalogueModel[] = []
    try {
      const payload = await fetchJson('/api/models', signal, timeoutMs)
      if (isRecord(payload) && Array.isArray(payload.models)) {
        models = payload.models
          .map(parseGatewayModel)
          .filter((model): model is GatewayModel => model !== null)
      }
      if (isRecord(payload) && Array.isArray(payload.providers)) {
        modelProviders = payload.providers
          .map(parseGatewayModelProviderStatus)
          .filter((provider): provider is GatewayModelProviderStatus => provider !== null)
      }
      if (isRecord(payload) && Array.isArray(payload.catalogue)) {
        catalogue = payload.catalogue
          .map(parseCatalogueModel)
          .filter((model): model is GatewayCatalogueModel => model !== null)
      }
    } catch {
      models = []
      modelProviders = []
      catalogue = []
    }

    if (providersReachable === 0) {
      return { ...OFFLINE_SNAPSHOT, ...base, providersReachable: 0, catalogue }
    }
    return {
      status: 'online',
      models,
      ...base,
      providersReachable,
      modelProviders,
      catalogue,
    }
  } catch {
    return { ...OFFLINE_SNAPSHOT }
  }
}

/**
 * Eligibility is derived only from server-discovered model metadata.
 * Inference authorisation itself comes solely from the gateway's /api/health
 * response, never from URLs, storage or client-side switches.
 */
export function isEligibleModel(model: GatewayModel | null | undefined): model is GatewayModel {
  return (
    model !== undefined &&
    model !== null &&
    model.capabilities.chat === true &&
    model.capabilities.streaming === true
  )
}

export function findEligibleModel(
  models: GatewayModel[],
  selectedModelId: string,
): GatewayModel | undefined {
  const match = models.find((model) => model.id === selectedModelId)
  return isEligibleModel(match) ? match : undefined
}

/** Completion eligibility is strictly task/capability based and never implies chat capability. */
export function isCompletionEligibleModel(
  model: GatewayModel | null | undefined,
): model is GatewayModel {
  return (
    model !== undefined &&
    model !== null &&
    model.capabilities.textCompletion === true &&
    model.capabilities.streaming === true
  )
}

export function findCompletionEligibleModel(
  models: GatewayModel[],
  selectedModelId: string,
): GatewayModel | undefined {
  const match = models.find((model) => model.id === selectedModelId)
  return isCompletionEligibleModel(match) ? match : undefined
}
