import type { RunRecord } from './runRecord.ts'

export type ComparisonMetricKey =
  | 'timeToFirstTokenMs'
  | 'totalLatencyMs'
  | 'outputTokens'
  | 'tokensPerSecond'
  | 'gpuAdapterPeakMb'

export interface RunComparisonMetricValue {
  runId: string
  value: number | null
  provenance: string | null
  note: string | null
}

export interface RunComparisonMetric {
  key: ComparisonMetricKey
  label: string
  unit: string
  values: RunComparisonMetricValue[]
}

export interface RunComparisonDifference {
  field: string
  values: Array<{ runId: string; value: string }>
}

export interface RunComparison {
  runIds: string[]
  comparable: boolean
  warnings: string[]
  differences: RunComparisonDifference[]
  metrics: RunComparisonMetric[]
}

const METRIC_DEFINITIONS: Array<{ key: ComparisonMetricKey; label: string; unit: string }> = [
  { key: 'timeToFirstTokenMs', label: 'Time to first token', unit: 'ms' },
  { key: 'totalLatencyMs', label: 'Total latency', unit: 'ms' },
  { key: 'outputTokens', label: 'Output tokens', unit: 'tokens' },
  { key: 'tokensPerSecond', label: 'Throughput', unit: 'tok/s' },
  { key: 'gpuAdapterPeakMb', label: 'GPU adapter memory peak', unit: 'MB' },
]

function displayValue(value: unknown): string {
  if (value === null || value === undefined) return 'unknown'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

function metricValueFor(record: RunRecord, key: ComparisonMetricKey): RunComparisonMetricValue {
  if (key === 'gpuAdapterPeakMb') {
    const memory = record.telemetry?.gpuAdapterMemory
    if (memory === undefined) {
      return { runId: record.runId, value: null, provenance: null, note: 'No telemetry recorded.' }
    }
    return {
      runId: record.runId,
      value: typeof memory.peakMb === 'number' && Number.isFinite(memory.peakMb) ? memory.peakMb : null,
      provenance: memory.provenance,
      note: memory.note,
    }
  }
  const entry = record.telemetry?.[key]
  if (entry === undefined) {
    return { runId: record.runId, value: null, provenance: null, note: 'No telemetry recorded.' }
  }
  return {
    runId: record.runId,
    value: entry.value,
    provenance: entry.provenance,
    note: entry.note ?? null,
  }
}

function collectDifference(
  records: readonly RunRecord[],
  field: string,
  extract: (record: RunRecord) => unknown,
): RunComparisonDifference | null {
  const values = records.map((record) => ({ runId: record.runId, value: displayValue(extract(record)) }))
  const distinct = new Set(values.map((entry) => entry.value))
  return distinct.size > 1 ? { field, values } : null
}

/**
 * Compares two or more recorded runs. Differences in configuration or
 * unfinished/missing telemetry produce explicit warnings and mark the
 * comparison as not directly comparable. Missing values are never backfilled.
 */
export function compareRuns(records: readonly RunRecord[]): RunComparison {
  const runIds = records.map((record) => record.runId)
  const warnings: string[] = []
  const differences: RunComparisonDifference[] = []
  const metrics: RunComparisonMetric[] = METRIC_DEFINITIONS.map((definition) => ({
    ...definition,
    values: records.map((record) => metricValueFor(record, definition.key)),
  }))

  if (records.length < 2) {
    return {
      runIds,
      comparable: false,
      warnings: ['Select at least two runs to compare.'],
      differences,
      metrics,
    }
  }

  const checks: Array<{ field: string; warning: string; extract: (record: RunRecord) => unknown }> = [
    { field: 'provider', warning: 'Providers differ between runs.', extract: (r) => r.provider.id },
    { field: 'model', warning: 'Models differ between runs.', extract: (r) => r.model.id },
    {
      field: 'quantisation',
      warning: 'Quantisation differs or is unknown for at least one run.',
      extract: (r) => r.model.quantisation ?? 'unknown',
    },
    {
      field: 'loadedContextLength',
      warning: 'Loaded context length differs or is unknown for at least one run.',
      extract: (r) => r.model.loadedContextLength ?? 'unknown',
    },
    {
      field: 'engine',
      warning: 'Inference engine differs or is unknown for at least one run.',
      extract: (r) => r.model.engine ?? 'unknown',
    },
    {
      field: 'reasoning',
      warning: 'Reasoning mode differs between runs.',
      extract: (r) => r.generation.reasoning,
    },
    {
      field: 'temperature',
      warning: 'Temperature differs between runs.',
      extract: (r) => r.generation.temperature,
    },
    { field: 'topP', warning: 'Top-p differs between runs.', extract: (r) => r.generation.topP },
    {
      field: 'maxTokens',
      warning: 'Max output tokens differs between runs.',
      extract: (r) => r.generation.maxTokens,
    },
    {
      field: 'seed',
      warning: 'Seed differs between runs (unset is not equivalent to a fixed seed).',
      extract: (r) => r.generation.seed ?? 'unset',
    },
    {
      field: 'limits',
      warning: 'Server token limits differ between runs.',
      extract: (r) => `${r.limits.maxOutputTokens}/${r.limits.defaultMaxTokens}`,
    },
    {
      field: 'hardware',
      warning: 'Hardware differs between runs.',
      extract: (r) => `${r.hardware.platform}/${r.hardware.arch}/${r.hardware.cpuModel ?? 'unknown-cpu'}/${r.hardware.totalMemoryBytes}`,
    },
    {
      field: 'gatewayVersion',
      warning: 'Gateway versions differ between runs.',
      extract: (r) => r.software.gatewayVersion,
    },
  ]

  for (const check of checks) {
    const difference = collectDifference(records, check.field, check.extract)
    if (difference !== null) {
      differences.push(difference)
      warnings.push(check.warning)
    }
  }

  for (const record of records) {
    if (record.status !== 'completed') {
      warnings.push(
        `Run ${record.runId} has status "${record.status}"${record.truncated ? ' (truncated output)' : ''}; results are not directly comparable.`,
      )
    }
  }

  for (const metric of metrics) {
    const missing = metric.values.filter((entry) => entry.value === null).map((entry) => entry.runId)
 // Warn only when metric availability differs between runs; a metric that is
 // unavailable for every run stays explicitly null/unavailable in the table.
    if (missing.length > 0 && missing.length < records.length) {
      warnings.push(
        `Metric "${metric.label}" is unavailable for run(s): ${missing.join(', ')} but available for other runs.`,
      )
    }
  }

  return {
    runIds,
    comparable: warnings.length === 0,
    warnings,
    differences,
    metrics,
  }
}
