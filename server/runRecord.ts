import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { arch, cpus, platform, release, totalmem } from 'node:os'
import type { TelemetryBundle } from './telemetry.ts'

export const RUN_RECORD_SCHEMA_VERSION = 1 as const

export type RunRecordKind = 'chat' | 'lab' | 'completion' | 'benchmark'
export type RunRecordStatus =
  | 'completed'
  | 'truncated'
  | 'incomplete'
  | 'no-answer'
  | 'cancelled'
  | 'failed'

export interface RunRecordHardware {
  platform: string
  release: string
  arch: string
  cpuModel: string | null
  totalMemoryBytes: number
}

export interface RunRecordModel {
  id: string
  rawId: string
  provider: string
  quantisation: string | null
  loadedContextLength: number | null
  maxContextLength: number | null
  engine: string | null
  providerVersion: string | null
  resident: boolean | null
}

export interface RunRecordGeneration {
  temperature: number
  topP: number
  maxTokens: number
  seed: number | null
  reasoning: 'off' | 'provider-default'
}

export interface RunRecordPrompt {
  redacted: boolean
  sha256: string | null
  characters: number
 /** Present only when prompt inclusion is explicitly enabled. */
  text?: string
}

export interface RunRecordOutput {
  sha256: string | null
  characters: number
}

export interface RunRecordError {
  code: string
  message: string
  retryable: boolean
}

export interface RunRecordBenchmark {
  corpusVersion: string
  caseId: string
  caseVersion: number
  gradingMode: string
}

export interface RunRecord {
  schemaVersion: typeof RUN_RECORD_SCHEMA_VERSION
  runId: string
  recordedAt: string
  startedAt: string
  completedAt: string
  kind: RunRecordKind
  status: RunRecordStatus
  finishReason: string | null
  truncated: boolean
  outcome: 'final-answer' | 'no-final-answer' | null
  provider: { id: string; version: string | null }
  model: RunRecordModel
  generation: RunRecordGeneration
  limits: { maxOutputTokens: number; defaultMaxTokens: number; requireResidentModel: boolean }
  prompt: RunRecordPrompt
  output: RunRecordOutput
  telemetry: TelemetryBundle | null
  error: RunRecordError | null
  hardware: RunRecordHardware
  software: { gatewayVersion: string; nodeVersion: string; gitCommit: string | null }
  benchmark?: RunRecordBenchmark
}

const RUN_STATUSES: readonly RunRecordStatus[] = [
  'completed',
  'truncated',
  'incomplete',
  'no-answer',
  'cancelled',
  'failed',
]
const RUN_KINDS: readonly RunRecordKind[] = ['chat', 'lab', 'completion', 'benchmark']
const FINISH_REASONS = ['stop', 'length', 'content_filter', 'tool_calls', 'other']

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Derives the recorded run status from finish reason, truncation and outcome. */
export function deriveRunStatus(input: {
  error: boolean
  cancelled: boolean
  finishReason: string | null
  truncated: boolean
  outcome: 'final-answer' | 'no-final-answer' | null
}): RunRecordStatus {
  if (input.cancelled) return 'cancelled'
  if (input.error) return 'failed'
  if (input.outcome === 'no-final-answer') return 'no-answer'
  if (input.truncated || input.finishReason === 'length') return 'truncated'
  if (input.finishReason !== 'stop' || input.outcome !== 'final-answer') return 'incomplete'
  return 'completed'
}

/** Prompt metadata redacted by default: SHA-256 hash and character count only. */
export function buildPromptMetadata(text: string, includeText: boolean): RunRecordPrompt {
  return includeText
    ? { redacted: false, sha256: sha256Hex(text), characters: text.length, text }
    : { redacted: true, sha256: sha256Hex(text), characters: text.length }
}

export function buildOutputMetadata(text: string): RunRecordOutput {
  return text === ''
    ? { sha256: null, characters: 0 }
    : { sha256: sha256Hex(text), characters: text.length }
}

export function captureHardwareSnapshot(): RunRecordHardware {
  return {
    platform: platform(),
    release: release(),
    arch: arch(),
    cpuModel: cpus()[0]?.model ?? null,
    totalMemoryBytes: totalmem(),
  }
}

export function detectGitCommit(): string | null {
  try {
    const value = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: process.cwd(),
      timeout: 1000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return /^[0-9a-f]{40}$/.test(value) ? value : null
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

export type RunRecordValidation = { ok: true; value: RunRecord } | { ok: false; errors: string[] }

/**
 * Validates a stored/exported run record. Reasoning text is never a valid field:
 * any record carrying reasoning-like content fields is rejected.
 */
export function validateRunRecord(input: unknown): RunRecordValidation {
  const errors: string[] = []
  if (!isRecord(input)) return { ok: false, errors: ['Run record must be a JSON object.'] }
  const forbidden = ['reasoningText', 'thinking', 'reasoning_content', 'reasoning']
  for (const key of forbidden) {
    if (key in input) errors.push(`Run records must never contain reasoning field: ${key}.`)
  }
  if (input.schemaVersion !== RUN_RECORD_SCHEMA_VERSION) {
    errors.push(`Unsupported run record schemaVersion: ${String(input.schemaVersion)}.`)
  }
  if (!isNonEmptyString(input.runId) || input.runId.length > 128) errors.push('runId must be a non-empty string.')
  for (const field of ['recordedAt', 'startedAt', 'completedAt'] as const) {
    if (!isIsoTimestamp(input[field])) errors.push(`${field} must be an ISO timestamp.`)
  }
  if (!RUN_KINDS.includes(input.kind as RunRecordKind)) errors.push('kind is invalid.')
  if (!RUN_STATUSES.includes(input.status as RunRecordStatus)) errors.push('status is invalid.')
  if (input.finishReason !== null && (typeof input.finishReason !== 'string' || !FINISH_REASONS.includes(input.finishReason))) {
    errors.push('finishReason must be null or one of the documented finish reasons.')
  }
  if (typeof input.truncated !== 'boolean') errors.push('truncated must be a boolean.')
  if (input.outcome !== null && input.outcome !== 'final-answer' && input.outcome !== 'no-final-answer') {
    errors.push('outcome must be final-answer, no-final-answer or null.')
  }

  if (!isRecord(input.provider) || !isNonEmptyString(input.provider.id)) {
    errors.push('provider.id is required.')
  } else if (input.provider.version !== null && typeof input.provider.version !== 'string') {
    errors.push('provider.version must be a string or null.')
  }

  if (!isRecord(input.model)) {
    errors.push('model is required.')
  } else {
    if (!isNonEmptyString(input.model.id) || !isNonEmptyString(input.model.rawId)) errors.push('model.id and model.rawId are required.')
    if (!isNonEmptyString(input.model.provider)) errors.push('model.provider is required.')
    for (const field of ['quantisation', 'engine', 'providerVersion'] as const) {
      if (input.model[field] !== null && typeof input.model[field] !== 'string') errors.push(`model.${field} must be a string or null.`)
    }
    for (const field of ['loadedContextLength', 'maxContextLength'] as const) {
      if (input.model[field] !== null && (typeof input.model[field] !== 'number' || !Number.isFinite(input.model[field]))) {
        errors.push(`model.${field} must be a number or null.`)
      }
    }
    if (input.model.resident !== null && typeof input.model.resident !== 'boolean') errors.push('model.resident must be a boolean or null.')
  }

  if (!isRecord(input.generation)) {
    errors.push('generation is required.')
  } else {
    if (typeof input.generation.temperature !== 'number' || !Number.isFinite(input.generation.temperature)) errors.push('generation.temperature is required.')
    if (typeof input.generation.topP !== 'number' || !Number.isFinite(input.generation.topP)) errors.push('generation.topP is required.')
    if (typeof input.generation.maxTokens !== 'number' || !Number.isInteger(input.generation.maxTokens)) errors.push('generation.maxTokens is required.')
    if (input.generation.seed !== null && (typeof input.generation.seed !== 'number' || !Number.isInteger(input.generation.seed))) errors.push('generation.seed must be an integer or null.')
    if (input.generation.reasoning !== 'off' && input.generation.reasoning !== 'provider-default') errors.push('generation.reasoning is invalid.')
  }

  if (!isRecord(input.limits)) {
    errors.push('limits are required.')
  } else {
    if (typeof input.limits.maxOutputTokens !== 'number' || typeof input.limits.defaultMaxTokens !== 'number') errors.push('limits must include maxOutputTokens and defaultMaxTokens.')
    if (typeof input.limits.requireResidentModel !== 'boolean') errors.push('limits.requireResidentModel must be a boolean.')
  }

  if (!isRecord(input.prompt)) {
    errors.push('prompt metadata is required.')
  } else {
    if (typeof input.prompt.redacted !== 'boolean') errors.push('prompt.redacted must be a boolean.')
    if (input.prompt.sha256 !== null && (typeof input.prompt.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.prompt.sha256))) errors.push('prompt.sha256 must be a SHA-256 hex digest or null.')
    if (typeof input.prompt.characters !== 'number' || !Number.isInteger(input.prompt.characters) || input.prompt.characters < 0) errors.push('prompt.characters must be a non-negative integer.')
    if (input.prompt.redacted === true && 'text' in input.prompt) errors.push('Redacted prompts must not include prompt text.')
    if (input.prompt.redacted === false && !isNonEmptyString(input.prompt.text)) errors.push('Unredacted prompts must include prompt text.')
  }

  if (!isRecord(input.output)) {
    errors.push('output metadata is required.')
  } else {
    if (input.output.sha256 !== null && (typeof input.output.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.output.sha256))) errors.push('output.sha256 must be a SHA-256 hex digest or null.')
    if (typeof input.output.characters !== 'number' || !Number.isInteger(input.output.characters) || input.output.characters < 0) errors.push('output.characters must be a non-negative integer.')
  }

  if (input.telemetry !== null && !isRecord(input.telemetry)) errors.push('telemetry must be an object or null.')
  if (input.error !== null) {
    if (!isRecord(input.error) || !isNonEmptyString(input.error.code) || typeof input.error.message !== 'string' || typeof input.error.retryable !== 'boolean') {
      errors.push('error must be null or { code, message, retryable }.')
    }
  }
  if (!isRecord(input.hardware) || !isNonEmptyString(input.hardware.platform) || !isNonEmptyString(input.hardware.arch) || typeof input.hardware.totalMemoryBytes !== 'number') {
    errors.push('hardware snapshot is incomplete.')
  }
  if (!isRecord(input.software) || !isNonEmptyString(input.software.gatewayVersion) || !isNonEmptyString(input.software.nodeVersion)) {
    errors.push('software snapshot is incomplete.')
  }
  if (input.benchmark !== undefined) {
    if (!isRecord(input.benchmark) || !isNonEmptyString(input.benchmark.corpusVersion) || !isNonEmptyString(input.benchmark.caseId) || typeof input.benchmark.caseVersion !== 'number' || !isNonEmptyString(input.benchmark.gradingMode)) {
      errors.push('benchmark metadata is incomplete.')
    }
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: input as unknown as RunRecord }
}

export interface BuildRunRecordInput {
  runId: string
  recordedAt: string
  startedAt: string
  completedAt: string
  kind: RunRecordKind
  error: RunRecordError | null
  cancelled: boolean
  finishReason: string | null
  truncated: boolean
  outcome: 'final-answer' | 'no-final-answer' | null
  provider: { id: string; version: string | null }
  model: RunRecordModel
  generation: RunRecordGeneration
  limits: { maxOutputTokens: number; defaultMaxTokens: number; requireResidentModel: boolean }
  promptText: string
  outputText: string
  includePromptText: boolean
  telemetry: TelemetryBundle | null
  hardware: RunRecordHardware
  software: { gatewayVersion: string; nodeVersion: string; gitCommit: string | null }
  benchmark?: RunRecordBenchmark
}

export function buildRunRecord(input: BuildRunRecordInput): RunRecord {
  const status = deriveRunStatus({
    error: input.error !== null,
    cancelled: input.cancelled,
    finishReason: input.finishReason,
    truncated: input.truncated,
    outcome: input.outcome,
  })
  return {
    schemaVersion: RUN_RECORD_SCHEMA_VERSION,
    runId: input.runId,
    recordedAt: input.recordedAt,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    kind: input.kind,
    status,
    finishReason: input.finishReason,
    truncated: input.truncated,
    outcome: input.outcome,
    provider: input.provider,
    model: input.model,
    generation: input.generation,
    limits: input.limits,
    prompt: buildPromptMetadata(input.promptText, input.includePromptText),
    output: buildOutputMetadata(input.outputText),
    telemetry: input.telemetry,
    error: input.error,
    hardware: input.hardware,
    software: input.software,
    ...(input.benchmark !== undefined ? { benchmark: input.benchmark } : {}),
  }
}
