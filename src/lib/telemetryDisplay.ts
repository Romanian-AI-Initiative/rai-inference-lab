import { locales, tokens } from '../i18n/format.ts'
import { messages } from '../i18n/messages.ts'
import type { Language } from './uiPreferences.ts'
import type {
  GpuAdapterMemoryTelemetry,
  TelemetryBundle,
  TelemetryProvenance,
  TelemetryValue,
} from './inferenceClient.ts'

export type TelemetryTone = 'measured' | 'provider' | 'derived' | 'observed' | 'muted'

export function formatMetricValue(value: number, unit: string, language: Language = 'en'): string {
  if (unit === 'tokens' || unit === 'MB') return Math.round(value).toLocaleString(locales[language])
  const digits = unit === 'tok/s' ? 2 : Number.isInteger(value) ? 0 : 1
  return value.toLocaleString(locales[language], {
    useGrouping: false,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })
}

export function provenanceChipLabel(provenance: string | null, language: Language = 'en'): string {
  const { metrics, common } = messages[language]
  switch (provenance) {
    case 'measured': return metrics.measured
    case 'provider-reported': return metrics.reported
    case 'gateway-derived': return metrics.derived
    case 'gateway-observed': return metrics.observed
    default: return common.unavailable
  }
}

export function provenanceLowerLabel(provenance: TelemetryProvenance, language: Language = 'en'): string {
  return provenanceChipLabel(provenance, language).toLowerCase()
}

export function provenanceTone(provenance: TelemetryProvenance): TelemetryTone {
  switch (provenance) {
    case 'measured': return 'measured'
    case 'provider-reported': return 'provider'
    case 'gateway-derived': return 'derived'
    case 'gateway-observed': return 'observed'
    default: return 'muted'
  }
}

export function formatOutputTokens(bundle: TelemetryBundle, language: Language = 'en'): string | null {
  const output = bundle.outputTokens
  if (output.value === null) return null
  return `${tokens(Math.round(output.value), language)} (${provenanceLowerLabel(output.provenance, language)})`
}

/** Available telemetry items for a completed Chat assistant message. */
export function chatTelemetryItems(bundle: TelemetryBundle, language: Language = 'en'): string[] {
  const { metrics } = messages[language]
  const items: string[] = []
  const output = formatOutputTokens(bundle, language)
  if (output !== null) items.push(output)
  const add = (metric: TelemetryValue, unit: string, prefix = '') => {
    if (metric.value === null) return
    const value = formatMetricValue(metric.value, metric.unit, language)
    items.push(`${prefix}${value} ${unit} (${provenanceLowerLabel(metric.provenance, language)})`)
  }
  add(bundle.tokensPerSecond, 'tok/s')
  add(bundle.timeToFirstTokenMs, 'ms', 'TTFT ')
  add(bundle.totalLatencyMs, 'ms', 'Total ')
  add(bundle.gpuMemoryMb, 'MB', `${metrics.gpu} `)
  const adapter = bundle.gpuAdapterMemory
  if (adapter.provenance === 'gateway-observed' && adapter.peakMb !== null) {
    const peak = formatMetricValue(adapter.peakMb, 'MB', language)
    items.push(`${metrics.peak} ${peak} MB (${provenanceLowerLabel(adapter.provenance, language)}, ${metrics.whole})`)
  }
  return items
}

export interface TelemetryTileModel {
  key: 'tokensPerSecond' | 'timeToFirstTokenMs' | 'totalLatencyMs' | 'memory'
  label: string
  value: string
  unit: string
  chip: string
  tone: TelemetryTone
  ariaLabel: string
}

function memoryValue(value: number | null, language: Language): string {
  return value === null
    ? messages[language].common.unavailable.toLowerCase()
    : `${formatMetricValue(value, 'MB', language)} MB`
}

function adapterMemoryTile(adapter: GpuAdapterMemoryTelemetry, language: Language): TelemetryTileModel {
  const { metrics } = messages[language]
  const peak = formatMetricValue(adapter.peakMb!, 'MB', language)
  return {
    key: 'memory',
    label: metrics.adapter,
    value: peak,
    unit: 'MB',
    chip: metrics.observed,
    tone: 'observed',
    ariaLabel: metrics.memoryLabel(peak, memoryValue(adapter.baselineMb, language), memoryValue(adapter.postMb, language)),
  }
}

export function buildTelemetryTiles(bundle: TelemetryBundle | null, language: Language = 'en'): TelemetryTileModel[] {
  const { metrics, common } = messages[language]
  function tile(
    key: TelemetryTileModel['key'], label: string, fallback: string, metric?: TelemetryValue,
  ): TelemetryTileModel {
    if (metric === undefined || metric.value === null) {
      return {
        key, label, value: '—', unit: fallback, chip: metrics.missing, tone: 'muted',
        ariaLabel: `${label}: ${common.unavailable.toLowerCase()}`,
      }
    }
    const unit = metric.unit || fallback
    const value = formatMetricValue(metric.value, unit, language)
    const chip = provenanceChipLabel(metric.provenance, language)
    return {
      key, label, value, unit, chip,
      tone: provenanceTone(metric.provenance),
      ariaLabel: `${label}: ${value} ${unit}, ${chip.toLowerCase()}`,
    }
  }
  const adapter = bundle?.gpuAdapterMemory
  const memory = bundle !== null && bundle.gpuMemoryMb.value !== null
    ? tile('memory', metrics.memory, 'MB', bundle.gpuMemoryMb)
    : adapter?.provenance === 'gateway-observed' && adapter.peakMb !== null
      ? adapterMemoryTile(adapter, language)
      : tile('memory', metrics.memory, 'GB')
  return [
    tile('tokensPerSecond', metrics.throughput, 'tok/s', bundle?.tokensPerSecond),
    tile('timeToFirstTokenMs', metrics.firstToken, 'ms', bundle?.timeToFirstTokenMs),
    tile('totalLatencyMs', metrics.latency, 'ms', bundle?.totalLatencyMs),
    memory,
  ]
}

export function adapterMemoryDetail(bundle: TelemetryBundle, language: Language = 'en'): string | null {
  const adapter = bundle.gpuAdapterMemory
  if (adapter.provenance !== 'gateway-observed') return null
  return messages[language].metrics.memoryDetail(
    memoryValue(adapter.baselineMb, language),
    memoryValue(adapter.peakMb, language),
    memoryValue(adapter.postMb, language),
  )
}
