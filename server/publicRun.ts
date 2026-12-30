import { knownGatewayError } from '../src/lib/gatewayErrors.ts'
import { sha256Hex, validateRunRecord, type RunRecord } from './runRecord.ts'
import type { TelemetryBundle, TelemetryValue } from './telemetry.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const VERSION = /^v?\d{1,5}\.\d{1,5}\.\d{1,5}$/
const QUANTISATION = /^(?:I?Q[1-8](?:_[01KMSXL]){0,3}|BF16|F16|F32)$/

/** Domain-separated, stable local aliases. Not anonymous: values can be guessed. */
function alias(domain: 'model' | 'provider' | 'run', value: string): string {
  if (value.startsWith(`${domain}-`) && /^[a-f0-9]{64}$/.test(value.slice(domain.length + 1))) return value
  return `${domain}-${sha256Hex(`${domain}:${value}`)}`
}

export function publicRunId(value: string): string {
  return UUID.test(value) ? value : alias('run', value)
}

export function exportTime(value: string): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new Error('Invalid export timestamp.')
  return new Date(value).toISOString()
}

function finite(value: number): number {
  if (!Number.isFinite(value)) throw new Error('Expected a finite export measurement.')
  return value
}

function optional(value: number | null): number | null {
  return value === null ? null : finite(value)
}

function metric(input: TelemetryValue, unit: TelemetryValue['unit']): TelemetryValue {
  const { value, provenance } = input
  if (input.unit !== unit || !['measured', 'provider-reported', 'gateway-observed', 'gateway-derived', 'unavailable'].includes(provenance)) {
    throw new Error('Invalid metric metadata.')
  }
  return { value: optional(value), unit, provenance }
}

function measurements(t: TelemetryBundle): TelemetryBundle {
  const memory = t.gpuAdapterMemory
  if (memory.provenance !== 'gateway-observed' && memory.provenance !== 'unavailable') {
    throw new Error('Invalid memory measurement.')
  }
  return {
    totalLatencyMs: metric(t.totalLatencyMs, 'ms'),
    timeToFirstTokenMs: metric(t.timeToFirstTokenMs, 'ms'),
    tokensPerSecond: metric(t.tokensPerSecond, 'tok/s'),
    outputTokens: metric(t.outputTokens, 'tokens'),
    gpuMemoryMb: metric(t.gpuMemoryMb, 'MB'),
    gpuAdapterMemory: {
      baselineMb: optional(memory.baselineMb), peakMb: optional(memory.peakMb), postMb: optional(memory.postMb),
      provenance: memory.provenance, note: '',
    },
  }
}

function version(value: string | null): string | null {
  return typeof value === 'string' && VERSION.test(value) ? value : null
}

/** Never spread a store object into an export. Store validation intentionally
 * supports extensions and is NOT the public serialization contract. */
export function projectRun(source: RunRecord, promptText: string | undefined, privateMetadata: boolean): RunRecord {
  const checked = validateRunRecord(source)
  if (!checked.ok) throw new Error('Refusing to export invalid run record.')
  const r = checked.value
  const { model, hardware, software, generation, limits, error } = r
  const provider = ['ollama', 'lmstudio'].includes(r.provider.id) ? r.provider.id : alias('provider', r.provider.id)
  const modelId = alias('model', model.id)
  const safeError = knownGatewayError(error?.code)
  const platform = ['darwin', 'linux', 'win32', 'freebsd'].includes(hardware.platform) ? hardware.platform : 'other'
  const arch = ['x64', 'arm64', 'ia32', 'arm'].includes(hardware.arch) ? hardware.arch : 'other'
  const engine = model.engine === 'llama.cpp' || model.engine === 'mlx' ? model.engine : null
  return {
    schemaVersion: 1, runId: publicRunId(r.runId), kind: r.kind, status: r.status,
    recordedAt: exportTime(r.recordedAt), startedAt: exportTime(r.startedAt), completedAt: exportTime(r.completedAt),
    finishReason: r.finishReason, truncated: r.truncated, outcome: r.outcome,
    provider: { id: provider, version: version(r.provider.version) },
    model: {
      id: modelId, provider, rawId: privateMetadata ? model.rawId : modelId,
      quantisation: model.quantisation && QUANTISATION.test(model.quantisation) ? model.quantisation : null,
      loadedContextLength: model.loadedContextLength, maxContextLength: model.maxContextLength,
      resident: model.resident, engine: privateMetadata ? model.engine : engine, providerVersion: version(model.providerVersion),
    },
    generation: {
      temperature: generation.temperature, topP: generation.topP, maxTokens: generation.maxTokens,
      seed: generation.seed, reasoning: generation.reasoning,
    },
    limits: {
      maxOutputTokens: finite(limits.maxOutputTokens), defaultMaxTokens: finite(limits.defaultMaxTokens),
      requireResidentModel: limits.requireResidentModel,
    },
    prompt: {
      redacted: promptText === undefined, sha256: r.prompt.sha256, characters: r.prompt.characters,
      ...(promptText !== undefined ? { text: promptText } : {}),
    },
    output: { sha256: r.output.sha256, characters: r.output.characters },
    telemetry: r.telemetry === null ? null : measurements(r.telemetry),
    error: error === null ? null : {
      code: safeError?.code ?? 'unknown', retryable: error.retryable,
      message: privateMetadata ? error.message : safeError?.message ?? 'Run failed.',
    },
    hardware: { platform, arch, release: 'redacted', cpuModel: null, totalMemoryBytes: finite(hardware.totalMemoryBytes) },
    software: {
      gatewayVersion: version(software.gatewayVersion) ?? 'unknown', nodeVersion: version(software.nodeVersion) ?? 'unknown',
      gitCommit: typeof software.gitCommit === 'string' && /^[a-f0-9]{40}$/.test(software.gitCommit) ? software.gitCommit : null,
    },
  }
}
