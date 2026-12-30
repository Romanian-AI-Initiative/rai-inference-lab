import { messages } from '../i18n/messages.ts'
import type { Language } from './uiPreferences.ts'
import { locales, tokens } from '../i18n/format.ts'
import { knownGatewayError } from './gatewayErrors.ts'
export interface ClientTelemetryValue {
  value: number | null
  unit: string
  provenance: string
  note?: string
}

export interface ClientGpuAdapterMemory {
  baselineMb: number | null
  peakMb: number | null
  postMb: number | null
  provenance: string
  note: string
}

export interface ClientTelemetry {
  timeToFirstTokenMs: ClientTelemetryValue
  totalLatencyMs: ClientTelemetryValue
  outputTokens: ClientTelemetryValue
  tokensPerSecond: ClientTelemetryValue
  gpuMemoryMb: ClientTelemetryValue
  gpuAdapterMemory: ClientGpuAdapterMemory
}

export interface ClientRunRecord {
  schemaVersion: number
  runId: string
  recordedAt: string
  startedAt: string
  completedAt: string
  kind: string
  status: string
  finishReason: string | null
  truncated: boolean
  outcome: string | null
  provider: { id: string; version: string | null }
  model: {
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
  generation: {
    temperature: number
    topP: number
    maxTokens: number
    seed: number | null
    reasoning: string
  }
  limits: { maxOutputTokens: number; defaultMaxTokens: number; requireResidentModel: boolean }
  prompt: { redacted: boolean; sha256: string | null; characters: number }
  output: { sha256: string | null; characters: number }
  telemetry: ClientTelemetry | null
  error: { code: string; message: string; retryable: boolean } | null
  hardware: {
    platform: string
    release: string
    arch: string
    cpuModel: string | null
    totalMemoryBytes: number
  }
  software: { gatewayVersion: string; nodeVersion: string; gitCommit: string | null }
}

export interface RunsResponse {
  schemaVersion: number
  recordingEnabled: boolean
  runs: ClientRunRecord[]
  total: number
  errors: string[]
}

export interface ComparisonMetricValue {
  runId: string
  value: number | null
  provenance: string | null
  note: string | null
}

export interface ComparisonMetric {
  key: string
  label: string
  unit: string
  values: ComparisonMetricValue[]
}

export interface ComparisonDifference {
  field: string
  values: Array<{ runId: string; value: string }>
}

export interface ComparisonView {
  runIds: string[]
  comparable: boolean
  warnings: string[]
  differences: ComparisonDifference[]
  metrics: ComparisonMetric[]
}

export interface RunFilters {
  status?: string
  model?: string
}

export const RUN_STATUS_OPTIONS = [
  'completed',
  'truncated',
  'incomplete',
  'no-answer',
  'cancelled',
  'failed',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function parseTelemetryValue(value: unknown, fallbackUnit: string): ClientTelemetryValue | null {
  if (!isRecord(value)) return null
  if (value.value !== null && (typeof value.value !== 'number' || !Number.isFinite(value.value))) {
    return null
  }
  if (typeof value.provenance !== 'string' || value.provenance === '') return null
  const parsed: ClientTelemetryValue = {
    value: value.value as number | null,
    unit: typeof value.unit === 'string' ? value.unit : fallbackUnit,
    provenance: value.provenance,
  }
  if (typeof value.note === 'string') parsed.note = value.note
  return parsed
}

function parseTelemetry(value: unknown): ClientTelemetry | null {
  if (!isRecord(value)) return null
  const timeToFirstTokenMs = parseTelemetryValue(value.timeToFirstTokenMs, 'ms')
  const totalLatencyMs = parseTelemetryValue(value.totalLatencyMs, 'ms')
  const outputTokens = parseTelemetryValue(value.outputTokens, 'tokens')
  const tokensPerSecond = parseTelemetryValue(value.tokensPerSecond, 'tok/s')
  const gpuMemoryMb = parseTelemetryValue(value.gpuMemoryMb, 'MB')
  const memory = isRecord(value.gpuAdapterMemory) ? value.gpuAdapterMemory : null
  if (
    timeToFirstTokenMs === null ||
    totalLatencyMs === null ||
    outputTokens === null ||
    tokensPerSecond === null ||
    gpuMemoryMb === null ||
    memory === null
  ) {
    return null
  }
  return {
    timeToFirstTokenMs,
    totalLatencyMs,
    outputTokens,
    tokensPerSecond,
    gpuMemoryMb,
    gpuAdapterMemory: {
      baselineMb: numberOrNull(memory.baselineMb),
      peakMb: numberOrNull(memory.peakMb),
      postMb: numberOrNull(memory.postMb),
      provenance: typeof memory.provenance === 'string' ? memory.provenance : 'unavailable',
      note: typeof memory.note === 'string' ? memory.note : '',
    },
  }
}

export function parseRunRecord(value: unknown): ClientRunRecord | null {
  if (!isRecord(value)) return null
  if (typeof value.runId !== 'string' || value.runId === '') return null
  if (typeof value.recordedAt !== 'string' || value.recordedAt === '') return null
  if (typeof value.status !== 'string' || value.status === '') return null
  const modelRecord = isRecord(value.model) ? value.model : null
  if (modelRecord === null || typeof modelRecord.id !== 'string' || modelRecord.id === '') return null
  const modelId = modelRecord.id

  const providerRecord = isRecord(value.provider) ? value.provider : {}
  const generation = isRecord(value.generation) ? value.generation : {}
  const limits = isRecord(value.limits) ? value.limits : {}
  const prompt = isRecord(value.prompt) ? value.prompt : {}
  const output = isRecord(value.output) ? value.output : {}
  const hardware = isRecord(value.hardware) ? value.hardware : {}
  const software = isRecord(value.software) ? value.software : {}
  const error = isRecord(value.error) ? value.error : null

  return {
    schemaVersion: typeof value.schemaVersion === 'number' ? value.schemaVersion : 1,
    runId: value.runId,
    recordedAt: value.recordedAt,
    startedAt: typeof value.startedAt === 'string' ? value.startedAt : value.recordedAt,
    completedAt: typeof value.completedAt === 'string' ? value.completedAt : value.recordedAt,
    kind: typeof value.kind === 'string' ? value.kind : 'unknown',
    status: value.status,
    finishReason: stringOrNull(value.finishReason),
    truncated: value.truncated === true,
    outcome: stringOrNull(value.outcome),
    provider: {
      id: typeof providerRecord.id === 'string' ? providerRecord.id : 'unknown',
      version: stringOrNull(providerRecord.version),
    },
    model: {
      id: modelId,
      rawId: typeof modelRecord.rawId === 'string' ? modelRecord.rawId : modelId,
      provider: typeof modelRecord.provider === 'string' ? modelRecord.provider : 'unknown',
      quantisation: stringOrNull(modelRecord.quantisation),
      loadedContextLength: numberOrNull(modelRecord.loadedContextLength),
      maxContextLength: numberOrNull(modelRecord.maxContextLength),
      engine: stringOrNull(modelRecord.engine),
      providerVersion: stringOrNull(modelRecord.providerVersion),
      resident: booleanOrNull(modelRecord.resident),
    },
    generation: {
      temperature: numberOrNull(generation.temperature) ?? 0,
      topP: numberOrNull(generation.topP) ?? 0,
      maxTokens: numberOrNull(generation.maxTokens) ?? 0,
      seed: numberOrNull(generation.seed),
      reasoning: typeof generation.reasoning === 'string' ? generation.reasoning : 'unknown',
    },
    limits: {
      maxOutputTokens: numberOrNull(limits.maxOutputTokens) ?? 0,
      defaultMaxTokens: numberOrNull(limits.defaultMaxTokens) ?? 0,
      requireResidentModel: limits.requireResidentModel === true,
    },
    prompt: {
      redacted: prompt.redacted !== false,
      sha256: stringOrNull(prompt.sha256),
      characters: numberOrNull(prompt.characters) ?? 0,
    },
    output: {
      sha256: stringOrNull(output.sha256),
      characters: numberOrNull(output.characters) ?? 0,
    },
    telemetry: parseTelemetry(value.telemetry),
    error:
      error !== null && typeof error.code === 'string'
        ? {
            ...(knownGatewayError(error.code) ?? { code: 'unknown', message: 'Run failed.' }),
            retryable: error.retryable === true,
          }
        : null,
    hardware: {
      platform: typeof hardware.platform === 'string' ? hardware.platform : 'unknown',
      release: typeof hardware.release === 'string' ? hardware.release : 'unknown',
      arch: typeof hardware.arch === 'string' ? hardware.arch : 'unknown',
      cpuModel: stringOrNull(hardware.cpuModel),
      totalMemoryBytes: numberOrNull(hardware.totalMemoryBytes) ?? 0,
    },
    software: {
      gatewayVersion: typeof software.gatewayVersion === 'string' ? software.gatewayVersion : 'unknown',
      nodeVersion: typeof software.nodeVersion === 'string' ? software.nodeVersion : 'unknown',
      gitCommit: stringOrNull(software.gitCommit),
    },
  }
}

export function parseRunsResponse(payload: unknown): RunsResponse | null {
  if (!isRecord(payload) || !Array.isArray(payload.runs)) return null
  if (typeof payload.recordingEnabled !== 'boolean') return null
  const runs: ClientRunRecord[] = []
  for (const entry of payload.runs) {
    const parsed = parseRunRecord(entry)
    if (parsed !== null) runs.push(parsed)
  }
  return {
    schemaVersion: typeof payload.schemaVersion === 'number' ? payload.schemaVersion : 1,
    recordingEnabled: payload.recordingEnabled,
    runs,
    total: typeof payload.total === 'number' ? payload.total : runs.length,
    errors: Array.isArray(payload.errors)
      ? payload.errors.filter((entry): entry is string => typeof entry === 'string')
      : [],
  }
}

export function parseComparisonResponse(payload: unknown): ComparisonView | null {
  if (
    !isRecord(payload) ||
    !Array.isArray(payload.metrics) ||
    !Array.isArray(payload.warnings) ||
    !Array.isArray(payload.runIds) ||
    typeof payload.comparable !== 'boolean'
  ) {
    return null
  }
  const metrics: ComparisonMetric[] = []
  for (const metric of payload.metrics) {
    if (!isRecord(metric) || typeof metric.key !== 'string' || typeof metric.label !== 'string') {
      return null
    }
    if (!Array.isArray(metric.values)) return null
    const values: ComparisonMetricValue[] = []
    for (const entry of metric.values) {
      if (!isRecord(entry) || typeof entry.runId !== 'string') return null
      values.push({
        runId: entry.runId,
        value: numberOrNull(entry.value),
        provenance: stringOrNull(entry.provenance),
        note: stringOrNull(entry.note),
      })
    }
    metrics.push({
      key: metric.key,
      label: metric.label,
      unit: typeof metric.unit === 'string' ? metric.unit : '',
      values,
    })
  }
  const differences: ComparisonDifference[] = []
  if (Array.isArray(payload.differences)) {
    for (const difference of payload.differences) {
      if (!isRecord(difference) || typeof difference.field !== 'string' || !Array.isArray(difference.values)) {
        return null
      }
      const values: Array<{ runId: string; value: string }> = []
      for (const entry of difference.values) {
        if (!isRecord(entry) || typeof entry.runId !== 'string') return null
        values.push({ runId: entry.runId, value: typeof entry.value === 'string' ? entry.value : String(entry.value) })
      }
      differences.push({ field: difference.field, values })
    }
  }
  return {
    runIds: payload.runIds.filter((entry): entry is string => typeof entry === 'string'),
    comparable: payload.comparable,
    warnings: payload.warnings.filter((entry): entry is string => typeof entry === 'string'),
    differences,
    metrics,
  }
}

export function filterRuns(runs: readonly ClientRunRecord[], filters: RunFilters): ClientRunRecord[] {
  return runs.filter((run) => {
    if (filters.status !== undefined && run.status !== filters.status) return false
    if (filters.model !== undefined && run.model.id !== filters.model) return false
    return true
  })
}

export function statusLabel(status: string, language: Language = 'en'): string {
  switch (status) {
    case 'completed':
      return messages[language].status.completed
    case 'truncated':
      return messages[language].status.truncated
    case 'incomplete':
      return messages[language].status.incomplete
    case 'no-answer':
      return messages[language].status.noAnswer
    case 'cancelled':
      return messages[language].status.cancelled
    case 'failed':
      return messages[language].status.failed
    default:
      return status
  }
}

export type StatusTone = 'ok' | 'warn' | 'error' | 'muted'

export function statusTone(status: string): StatusTone {
  switch (status) {
    case 'completed':
      return 'ok'
    case 'truncated':
    case 'incomplete':
      return 'warn'
    case 'no-answer':
    case 'cancelled':
      return 'muted'
    case 'failed':
      return 'error'
    default:
      return 'muted'
  }
}

/** Formats a recorded metric honestly: missing values show "Unavailable" (never 0). */
export function formatRunMetric(value: number | null, unit: string, language: Language = 'en'): string {
  if (value === null || !Number.isFinite(value)) return messages[language].common.unavailable
  if (language === 'ro' && unit === 'tokens') return tokens(value, language)
  const number = value.toLocaleString(locales[language], { maximumFractionDigits: 2 })
  return unit === '' ? number : `${number} ${unit}`
}

export { provenanceChipLabel as formatProvenance } from './telemetryDisplay.ts'
