export type TelemetryProvenance =
  | 'measured'
  | 'provider-reported'
  | 'gateway-derived'
  | 'gateway-observed'
  | 'unavailable'

export type TelemetryUnit = 'ms' | 'tokens' | 'tok/s' | 'MB'

export interface TelemetryValue {
  value: number | null
  unit: TelemetryUnit
  provenance: TelemetryProvenance
  note?: string
}

export const GPU_ADAPTER_MEMORY_NOTE =
  'Whole-adapter dedicated GPU memory observed on Windows via system performance counters; includes all GPU consumers and is not model-specific VRAM.'

export const GPU_ADAPTER_MEMORY_UNAVAILABLE_NOTE =
  'GPU adapter memory sampling is disabled or unavailable.'

export interface GpuAdapterMemorySample {
  baselineMb: number | null
  peakMb: number | null
  postMb: number | null
}

export interface GpuAdapterMemoryTelemetry {
  baselineMb: number | null
  peakMb: number | null
  postMb: number | null
  provenance: 'gateway-observed' | 'unavailable'
  note: string
}

export interface TelemetryBundle {
  timeToFirstTokenMs: TelemetryValue
  totalLatencyMs: TelemetryValue
  outputTokens: TelemetryValue
  tokensPerSecond: TelemetryValue
  gpuMemoryMb: TelemetryValue
  gpuAdapterMemory: GpuAdapterMemoryTelemetry
}

/** Values a provider may report; null means "not reported". */
export interface ProviderTelemetry {
  outputTokens: number | null
  tokensPerSecond: number | null
  gpuMemoryMb: number | null
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

export function unavailable(unit: TelemetryUnit, note?: string): TelemetryValue {
  return note === undefined
    ? { value: null, unit, provenance: 'unavailable' }
    : { value: null, unit, provenance: 'unavailable', note }
}

export function measured(value: number, unit: TelemetryUnit, note?: string): TelemetryValue {
  const rounded = round(value, 1)
  return note === undefined
    ? { value: rounded, unit, provenance: 'measured' }
    : { value: rounded, unit, provenance: 'measured', note }
}

export function providerReported(
  value: number | null,
  unit: TelemetryUnit,
  note?: string,
): TelemetryValue {
  if (value === null || !Number.isFinite(value)) return unavailable(unit, note)
  const rounded = round(value, 2)
  return note === undefined
    ? { value: rounded, unit, provenance: 'provider-reported' }
    : { value: rounded, unit, provenance: 'provider-reported', note }
}

export function emptyProviderTelemetry(): ProviderTelemetry {
  return { outputTokens: null, tokensPerSecond: null, gpuMemoryMb: null }
}

/**
 * Gateway-derived throughput is only produced when the provider reported a
 * positive output-token count and the gateway measured a positive decode
 * window (first visible content delta to stream completion). It is never
 * labelled provider-reported.
 */
export function gatewayDerivedThroughput(
  outputTokens: number | null,
  firstDeltaAt: number | null,
  finishedAt: number,
): TelemetryValue {
  if (outputTokens === null || !Number.isFinite(outputTokens) || outputTokens <= 0) {
    return unavailable('tok/s', 'Provider output token count was not reported.')
  }
  if (firstDeltaAt === null) {
    return unavailable('tok/s', 'No content decode window was measured (no content deltas).')
  }
  const decodeMs = finishedAt - firstDeltaAt
  if (!(decodeMs > 0)) {
    return unavailable('tok/s', 'Measured decode window was not positive.')
  }
  return {
    value: round((outputTokens / decodeMs) * 1000, 2),
    unit: 'tok/s',
    provenance: 'gateway-derived',
    note: 'Derived from provider-reported output tokens over the gateway-measured decode window (first content delta to stream completion).',
  }
}

export function buildGpuAdapterMemoryTelemetry(
  sample: GpuAdapterMemorySample | null | undefined,
): GpuAdapterMemoryTelemetry {
  const clean = (value: number | null | undefined): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null
  const baselineMb = clean(sample?.baselineMb)
  const peakMb = clean(sample?.peakMb)
  const postMb = clean(sample?.postMb)
  if (baselineMb === null && peakMb === null && postMb === null) {
    return {
      baselineMb: null,
      peakMb: null,
      postMb: null,
      provenance: 'unavailable',
      note: GPU_ADAPTER_MEMORY_UNAVAILABLE_NOTE,
    }
  }
  return {
    baselineMb,
    peakMb,
    postMb,
    provenance: 'gateway-observed',
    note: GPU_ADAPTER_MEMORY_NOTE,
  }
}

export function buildTelemetry(input: {
  startedAt: number
  firstDeltaAt: number | null
  finishedAt: number
  provider: ProviderTelemetry
  gpuAdapterMemory?: GpuAdapterMemorySample | null
}): TelemetryBundle {
  const timeToFirstTokenMs =
    input.firstDeltaAt === null
      ? unavailable('ms', 'No content delta was received before completion.')
      : measured(input.firstDeltaAt - input.startedAt, 'ms')

  const tokensPerSecond =
    input.provider.tokensPerSecond !== null && Number.isFinite(input.provider.tokensPerSecond)
      ? providerReported(input.provider.tokensPerSecond, 'tok/s')
      : gatewayDerivedThroughput(input.provider.outputTokens, input.firstDeltaAt, input.finishedAt)

  return {
    timeToFirstTokenMs,
    totalLatencyMs: measured(input.finishedAt - input.startedAt, 'ms'),
    outputTokens: providerReported(input.provider.outputTokens, 'tokens'),
    tokensPerSecond,
    gpuMemoryMb: providerReported(input.provider.gpuMemoryMb, 'MB'),
    gpuAdapterMemory: buildGpuAdapterMemoryTelemetry(input.gpuAdapterMemory),
  }
}
