/**
 * Shared by the gateway and the host relay. No request-controlled provider,
 * path, model identity or digest is ever accepted from the browser.
 *
 * Approved models are configured as data (the relay reads the approved model
 * policy file at startup). The gateway only admits model references listed in
 * RAI_GATEWAY_ALLOWED_MODELS; the relay only exposes and executes entries from
 * its approved policy file.
 */
export const MODEL = 'rai-robaselm-125m-q5:latest'
export const MODEL_DIGEST = 'cf2e8a114c8a95cb36a621339852d1de3f78dc9679369c195c7f6004d00ac783'
export const MODEL_REF = `ollama:${MODEL}`
export const RAI_150M_MODEL = 'rai-150m-base:latest'
export const RAI_150M_DIGEST = '01c3ddc89d83c2df9415b72921e264432b4fe903d3104b080cfe5d388bec8324'
export const RAI_150M_MODEL_REF = `ollama:${RAI_150M_MODEL}`
export const ROBASELM_125M_F16_MODEL = 'rai-robaselm-125m-f16:latest'
export const ROBASELM_125M_F16_DIGEST = 'b21df6bad712cb109dcd24c2d710915d9811bda355a5d2bdf192aa933bf8867e'
export const ROBASELM_125M_F16_MODEL_REF = `ollama:${ROBASELM_125M_F16_MODEL}`
export const ROBASELM_260M_Q5_MODEL = 'rai-robaselm-260m-q5:latest'
export const ROBASELM_260M_Q5_DIGEST = '13c4b5a9e856ae768b335c42a2adc415767580d5d08f8e3f08f83fa8c1ec09b2'
export const ROBASELM_260M_Q5_MODEL_REF = `ollama:${ROBASELM_260M_Q5_MODEL}`
export const ROBASELM_260M_F16_MODEL = 'rai-robaselm-260m-f16:latest'
export const ROBASELM_260M_F16_DIGEST = 'b47296ee160c37453d37531633c5d6039c217064fb5e75b2b2fb42171f8922b8'
export const ROBASELM_260M_F16_MODEL_REF = `ollama:${ROBASELM_260M_F16_MODEL}`
export const APPROVED_MODEL_REFS = [
  RAI_150M_MODEL_REF, MODEL_REF, ROBASELM_125M_F16_MODEL_REF, ROBASELM_260M_Q5_MODEL_REF, ROBASELM_260M_F16_MODEL_REF,
] as const
export const DEFAULT_PRIVATE_MODEL_REF = RAI_150M_MODEL_REF
export const SOCKET = '/run/rai-ollama/relay.sock'
export const PRIVATE_MODELS_FILE = '/etc/rai-ollama.models.json'
export const MAX_PREFIX_BYTES = 512
export const MAX_OUTPUT = 1024
/** Total NDJSON byte ceiling for one bounded private generation stream (1024 tokens). */
export const MAX_PRIVATE_STREAM_BYTES = 2 * 1024 * 1024
/** Minimum configurable private gateway output ceiling (kept for conservative overrides). */
export const PRIVATE_MIN_OUTPUT = 32
export const REQUESTS_PER_MINUTE = 6
export const CONTEXT = 4096
export const MAX_PRIVATE_MODELS = 8

export interface PrivateModelCapabilities {
  chat: boolean
  textCompletion: boolean
}

/** An explicitly approved private model and its bounded runtime policy. */
export interface PrivateModelPolicy {
  /** Exact Ollama model identifier (for example rai-150m-base:latest). */
  model: string
  /** Expected /api/tags digest; a tag change makes the model unavailable. */
  digest: string
  family: string
  quantisation: string
  /** Friendly display label (for example RAI 150M Base — Experimental). */
  label: string
  capabilities: PrivateModelCapabilities
  /** Verified model context length advertised by discovery (tokens). */
  contextWindow: number
  /** Relay-enforced num_ctx for requests to this model. */
  maxContext: number
  /** Relay-enforced maximum num_predict for requests to this model. */
  maxOutput: number
  /** Optional relay-enforced num_thread for this model. */
  numThread?: number
  /** Whether generation is authorised for this approved model. */
  executable: boolean
  /** Marks the default model shown in Raw Completion. */
  default?: boolean
}

/** Discovery entry returned by the relay for every approved model. */
export interface PrivateModelDiscovery {
  model: string
  label: string
  available: boolean
  digest: string | null
  family: string | null
  quantisation: string | null
  capabilities: PrivateModelCapabilities
  contextWindow: number
  maxContext: number
  maxOutput: number
  numThread: number | null
  executable: boolean
  default: boolean
}

/** Compiled defaults used to build the host policy file and for local tests. */
export const PRIVATE_MODEL_POLICIES: readonly PrivateModelPolicy[] = [
  {
    model: RAI_150M_MODEL,
    digest: RAI_150M_DIGEST,
    family: 'qwen3',
    quantisation: 'F16',
    label: 'RAI 150M Base — Experimental',
    capabilities: { chat: false, textCompletion: true },
    contextWindow: 4096,
    maxContext: CONTEXT,
    maxOutput: MAX_OUTPUT,
    numThread: 2,
    executable: true,
    default: true,
  },
  {
    model: MODEL,
    digest: MODEL_DIGEST,
    family: 'llama',
    quantisation: 'Q5_K_M',
    label: 'RoBaseLM 125M Q5',
    capabilities: { chat: false, textCompletion: true },
    contextWindow: 4096,
    maxContext: CONTEXT,
    maxOutput: MAX_OUTPUT,
    numThread: 2,
    executable: true,
    default: false,
  },
  {
    model: ROBASELM_125M_F16_MODEL,
    digest: ROBASELM_125M_F16_DIGEST,
    family: 'llama',
    quantisation: 'F16',
    label: 'RoBaseLM 125M F16',
    capabilities: { chat: false, textCompletion: true },
    contextWindow: 4096,
    maxContext: CONTEXT,
    maxOutput: MAX_OUTPUT,
    numThread: 2,
    executable: true,
    default: false,
  },
  {
    model: ROBASELM_260M_Q5_MODEL,
    digest: ROBASELM_260M_Q5_DIGEST,
    family: 'llama',
    quantisation: 'Q5_K_M',
    label: 'RoBaseLM 260M Q5',
    capabilities: { chat: false, textCompletion: true },
    contextWindow: 4096,
    maxContext: CONTEXT,
    maxOutput: MAX_OUTPUT,
    numThread: 2,
    executable: true,
    default: false,
  },
  {
    model: ROBASELM_260M_F16_MODEL,
    digest: ROBASELM_260M_F16_DIGEST,
    family: 'llama',
    quantisation: 'F16',
    label: 'RoBaseLM 260M F16',
    capabilities: { chat: false, textCompletion: true },
    contextWindow: 4096,
    maxContext: CONTEXT,
    maxOutput: MAX_OUTPUT,
    numThread: 2,
    executable: true,
    default: false,
  },
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

export function validDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

export function validPrefix(text: unknown): text is string {
  return typeof text === 'string' && text.trim() !== '' && !/[\uD800-\uDFFF]/u.test(text) &&
    Buffer.byteLength(text) <= MAX_PREFIX_BYTES
}

function validModelName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]*(?::[A-Za-z0-9._-]+)?$/.test(value)
}

function nonEmptyText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max
}

function validCapabilities(value: unknown): value is PrivateModelCapabilities {
  return isRecord(value) && Object.keys(value).length === 2 && typeof value.chat === 'boolean' &&
    typeof value.textCompletion === 'boolean' && value.chat === false && value.textCompletion === true
}

const POLICY_KEYS = new Set([
  'model', 'digest', 'family', 'quantisation', 'label', 'capabilities', 'contextWindow',
  'maxContext', 'maxOutput', 'numThread', 'executable', 'default',
])

/** Strictly parses the host approved-model policy file or env-provided policy. */
export function parsePrivateModels(value: unknown): PrivateModelPolicy[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PRIVATE_MODELS) {
    throw new Error('Approved model policy must contain between 1 and 8 entries.')
  }
  const result: PrivateModelPolicy[] = []
  const names = new Set<string>()
  let defaults = 0
  for (const raw of value) {
    if (!isRecord(raw) || Object.keys(raw).some((key) => !POLICY_KEYS.has(key))) {
      throw new Error('Approved model policy contains an invalid entry.')
    }
    if (!validModelName(raw.model) || names.has(raw.model)) {
      throw new Error('Approved model policy contains a duplicate or invalid model name.')
    }
    if (!validDigest(raw.digest)) throw new Error('Approved model policy contains an invalid digest.')
    if (!nonEmptyText(raw.family, 64) || !nonEmptyText(raw.quantisation, 64) || !nonEmptyText(raw.label, 120)) {
      throw new Error('Approved model policy contains invalid identity metadata.')
    }
    if (!validCapabilities(raw.capabilities)) {
      throw new Error('Approved model policy must authorise raw text completion only.')
    }
    if (!isIntegerInRange(raw.contextWindow, 128, 131072) || !isIntegerInRange(raw.maxContext, 128, raw.contextWindow) ||
        !isIntegerInRange(raw.maxOutput, 1, MAX_OUTPUT)) {
      throw new Error('Approved model policy contains invalid generation limits.')
    }
    if (raw.numThread !== undefined && !isIntegerInRange(raw.numThread, 1, 64)) {
      throw new Error('Approved model policy contains an invalid num_thread.')
    }
    if (typeof raw.executable !== 'boolean' || (raw.default !== undefined && typeof raw.default !== 'boolean')) {
      throw new Error('Approved model policy contains invalid authorisation flags.')
    }
    if (raw.default === true) defaults += 1
    names.add(raw.model)
    result.push({
      model: raw.model,
      digest: raw.digest,
      family: raw.family,
      quantisation: raw.quantisation,
      label: raw.label,
      capabilities: { chat: false, textCompletion: true },
      contextWindow: raw.contextWindow,
      maxContext: raw.maxContext,
      maxOutput: raw.maxOutput,
      ...(raw.numThread !== undefined ? { numThread: raw.numThread } : {}),
      executable: raw.executable,
      ...(raw.default === true ? { default: true } : {}),
    })
  }
  if (defaults > 1) throw new Error('Approved model policy must not contain multiple defaults.')
  return result
}

export function parsePrivateModelsJson(text: string): PrivateModelPolicy[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('Approved model policy is not valid JSON.')
  }
  return parsePrivateModels(parsed)
}

export function validatePrivateModels(models: readonly PrivateModelPolicy[]): PrivateModelPolicy[] {
  return parsePrivateModels(models)
}

const DISCOVERY_KEYS = new Set([
  'model', 'label', 'available', 'digest', 'family', 'quantisation', 'capabilities',
  'contextWindow', 'maxContext', 'maxOutput', 'numThread', 'executable', 'default',
])

/** Validates one relay discovery entry without trusting request-controlled input. */
export function parsePrivateModelDiscovery(value: unknown): PrivateModelDiscovery | null {
  if (!isRecord(value) || Object.keys(value).some((key) => !DISCOVERY_KEYS.has(key))) return null
  if (!validModelName(value.model) || !nonEmptyText(value.label, 120) || typeof value.available !== 'boolean') return null
  if (!validCapabilities(value.capabilities)) return null
  if (!isIntegerInRange(value.contextWindow, 128, 131072) || !isIntegerInRange(value.maxContext, 128, value.contextWindow) ||
      !isIntegerInRange(value.maxOutput, 1, MAX_OUTPUT)) return null
  if (value.numThread !== null && !isIntegerInRange(value.numThread, 1, 64)) return null
  if (typeof value.executable !== 'boolean' || typeof value.default !== 'boolean') return null
  if (value.available) {
    if (!validDigest(value.digest) || !nonEmptyText(value.family, 64) || !nonEmptyText(value.quantisation, 64)) return null
  } else if (value.digest !== null || value.family !== null || value.quantisation !== null) return null
  return {
    model: value.model,
    label: value.label,
    available: value.available,
    digest: value.digest as string | null,
    family: value.family as string | null,
    quantisation: value.quantisation as string | null,
    capabilities: { chat: false, textCompletion: true },
    contextWindow: value.contextWindow,
    maxContext: value.maxContext,
    maxOutput: value.maxOutput,
    numThread: (value.numThread as number | null),
    executable: value.executable,
    default: value.default,
  }
}
