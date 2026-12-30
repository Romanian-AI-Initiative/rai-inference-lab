import { projectRun, publicRunId, exportTime } from './publicRun.ts'
import { matchRecordedGrade } from './gradingBinding.ts'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { RunRecord } from './runRecord.ts'
import { validateGradingOutcomes, type GradingOutcomeLike } from '../benchmarks/lib/gradingPolicy.ts'

export const EXPORT_SCHEMA_VERSION = 'runs-export-v2' as const
export const DEFAULT_GENERATOR = 'rai-inference-lab-export-cli-v2'

export interface ExportOptions {
 /** Include stored prompt text when present. Default false (prompts redacted). */
  includePrompts?: boolean
 /** False is a private opt-out: raw model fields and error text may contain secrets. */
  redactPaths?: boolean
 /** Explicit timestamp for reproducible exports. */
  generatedAt?: string
  generator?: string
 /** Optional grading outcomes to include in reports. */
  grading?: ExportGradingOutcome[]
}

export interface ExportGradingOutcome {
  runId?: string | null
  model?: string | null
  provider?: string | null
  caseId: string
  caseVersion?: number
  language?: string
  category?: string
  gradingMode?: string
  corpusVersion?: string
  caseDigest?: string
  status: string
  rationale?: string
  provenance?: string
  trusted?: boolean
  promptDigest?: string | null
  technicalStatus?: string
  finishReason?: string | null
  truncated?: boolean
  errorCode?: string | null
  output?: string | null
}

/**
 * Sanitized public grading record. Raw model output,
 * prompts, arbitrary rationales, error text and finish-reason text never enter
 * distributable artifacts; output is represented only by SHA-256 and length.
 */
export interface PublicGradingOutcome {
  caseId: string
  caseVersion: number
  language: string
  category: string
  gradingMode: string
  corpusVersion: string
  caseDigest: string
  status: string
  provenance: 'trusted-repository'
  definitionTrusted: true
  execution: 'unverified' | 'record-matched-unauthenticated'
  runId: string | null
  promptDigest: string
  technicalStatus: string
  finishReason: string | null
  truncated: boolean
  errorCode: string | null
  outputSha256: string | null
  outputCharacters: number | null
  rationale: string
}

export interface ExportManifestFile {
  name: string
  mediaType: string
  sha256: string
  bytes: number
}

export interface ExportManifest {
  schemaVersion: typeof EXPORT_SCHEMA_VERSION
  generatedAt: string
  generator: string
  recordCount: number
  runIds: string[]
  redaction: {
    prompts: 'redacted' | 'included-when-stored'
    pathsRedacted: boolean
    reasoningExcluded: true
  }
  files: ExportManifestFile[]
}

export interface RunsExportDocument {
  schemaVersion: typeof EXPORT_SCHEMA_VERSION
  generatedAt: string
  generator: string
  redaction: {
    prompts: 'redacted' | 'included-when-stored'
    pathsRedacted: boolean
    reasoningExcluded: true
  }
  recordCount: number
  records: RunRecord[]
}

export const CSV_COLUMNS = [
  'runId',
  'schemaVersion',
  'recordedAt',
  'startedAt',
  'completedAt',
  'kind',
  'status',
  'finishReason',
  'truncated',
  'outcome',
  'providerId',
  'providerVersion',
  'modelId',
  'modelRawId',
  'modelProvider',
  'quantisation',
  'loadedContextLength',
  'maxContextLength',
  'engine',
  'modelProviderVersion',
  'resident',
  'temperature',
  'topP',
  'maxTokens',
  'seed',
  'reasoning',
  'maxOutputTokens',
  'defaultMaxTokens',
  'requireResidentModel',
  'promptRedacted',
  'promptSha256',
  'promptCharacters',
  'outputSha256',
  'outputCharacters',
  'errorCode',
  'errorMessage',
  'errorRetryable',
  'timeToFirstTokenMs',
  'timeToFirstTokenMsProvenance',
  'totalLatencyMs',
  'totalLatencyMsProvenance',
  'outputTokens',
  'outputTokensProvenance',
  'tokensPerSecond',
  'tokensPerSecondProvenance',
  'gpuMemoryMb',
  'gpuMemoryMbProvenance',
  'gpuAdapterBaselineMb',
  'gpuAdapterPeakMb',
  'gpuAdapterPostMb',
  'gpuAdapterProvenance',
  'hardwarePlatform',
  'hardwareRelease',
  'hardwareArch',
  'hardwareCpuModel',
  'hardwareTotalMemoryBytes',
  'gatewayVersion',
  'nodeVersion',
  'gitCommit',
] as const

export function sha256HexOf(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Best effort only for explicit private prompt inclusion. Never used as
 * the default publication boundary. */
export function redactText(value: string): string {
  return value
    .replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s"']+/gi, '<redacted-path>')
    .replace(/[A-Za-z]:[\\/]Documents and Settings[\\/][^\\/\s"']+/gi, '<redacted-path>')
    .replace(/\/home\/[^/\s"']+/g, '<redacted-path>')
    .replace(/\/Users\/[^/\s"']+/g, '<redacted-path>')
    .replace(/(?:api[_ -]?key|password|passwd|secret)\s*[:=]\s*\S+/gi, '<redacted-credential>')
    .replace(/\bsk-[A-Za-z0-9]{8,}\b/g, '<redacted-credential>')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, '<redacted-credential>')
}

/** Idempotent: standalone serializers also enforce projection on direct calls. */
export function prepareRecordsForExport(
  records: readonly RunRecord[], options: ExportOptions = {},
): RunRecord[] {
  const ids = new Set<string>()
  return records.map(source => {
    const prompt = options.includePrompts === true ? source.prompt?.text : undefined
    const privateMetadata = options.redactPaths === false
    const record = projectRun(source, prompt && !privateMetadata ? redactText(prompt) : prompt, privateMetadata)
    if (ids.has(record.runId)) throw new Error('Duplicate exported run identity.')
    ids.add(record.runId)
    return record
  }).sort((a, b) => a.recordedAt === b.recordedAt
    ? a.runId.localeCompare(b.runId) : a.recordedAt < b.recordedAt ? -1 : 1)
}

function generatorLabel(options: ExportOptions): string {
  if (options.generator === undefined || options.generator === DEFAULT_GENERATOR) return DEFAULT_GENERATOR
  return `custom-${sha256HexOf(options.generator)}`
}

function redactionDescriptor(options: ExportOptions): RunsExportDocument['redaction'] {
  return {
    prompts: options.includePrompts === true ? 'included-when-stored' : 'redacted',
    pathsRedacted: options.redactPaths !== false && options.includePrompts !== true,
    reasoningExcluded: true,
  }
}

export function serialiseRunsJson(prepared: readonly RunRecord[], options: ExportOptions = {}): string {
  const document: RunsExportDocument = {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    generatedAt: exportTime(options.generatedAt ?? new Date().toISOString()),
    generator: generatorLabel(options),
    redaction: redactionDescriptor(options),
    recordCount: prepared.length,
    records: prepareRecordsForExport(prepared, options),
  }
  return `${JSON.stringify(document, null, 2)}\n`
}

/** RFC 4180-style CSV escaping. Null/undefined become an explicit empty field. */
export function escapeCsvField(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return ''
  const text = typeof value === 'string' && /^\s*[=+@-]/.test(value) ? `'${value}` : String(value)
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`
  }
  return text
}

function recordCsvValues(record: RunRecord): Array<string | number | boolean | null | undefined> {
  const t = record.telemetry
  return [
    record.runId,
    record.schemaVersion,
    record.recordedAt,
    record.startedAt,
    record.completedAt,
    record.kind,
    record.status,
    record.finishReason,
    record.truncated,
    record.outcome,
    record.provider.id,
    record.provider.version,
    record.model.id,
    record.model.rawId,
    record.model.provider,
    record.model.quantisation,
    record.model.loadedContextLength,
    record.model.maxContextLength,
    record.model.engine,
    record.model.providerVersion,
    record.model.resident,
    record.generation.temperature,
    record.generation.topP,
    record.generation.maxTokens,
    record.generation.seed,
    record.generation.reasoning,
    record.limits.maxOutputTokens,
    record.limits.defaultMaxTokens,
    record.limits.requireResidentModel,
    record.prompt.redacted,
    record.prompt.sha256,
    record.prompt.characters,
    record.output.sha256,
    record.output.characters,
    record.error?.code,
    record.error?.message,
    record.error?.retryable,
    t?.timeToFirstTokenMs.value,
    t?.timeToFirstTokenMs.provenance,
    t?.totalLatencyMs.value,
    t?.totalLatencyMs.provenance,
    t?.outputTokens.value,
    t?.outputTokens.provenance,
    t?.tokensPerSecond.value,
    t?.tokensPerSecond.provenance,
    t?.gpuMemoryMb.value,
    t?.gpuMemoryMb.provenance,
    t?.gpuAdapterMemory.baselineMb,
    t?.gpuAdapterMemory.peakMb,
    t?.gpuAdapterMemory.postMb,
    t?.gpuAdapterMemory.provenance,
    record.hardware.platform,
    record.hardware.release,
    record.hardware.arch,
    record.hardware.cpuModel,
    record.hardware.totalMemoryBytes,
    record.software.gatewayVersion,
    record.software.nodeVersion,
    record.software.gitCommit,
  ]
}

export function serialiseRunsCsv(records: readonly RunRecord[], options: ExportOptions = {}): string {
  const prepared = prepareRecordsForExport(records, options)
  const lines: string[] = [CSV_COLUMNS.join(',')]
  for (const record of prepared) {
    const values = recordCsvValues(record)
    if (values.length !== CSV_COLUMNS.length) {
      throw new Error('CSV column/value mismatch while exporting run records.')
    }
    lines.push(values.map((value) => escapeCsvField(value)).join(','))
  }
  return `${lines.join('\r\n')}\r\n`
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatMetricCell(value: number | null, unit: string): string {
  if (value === null || !Number.isFinite(value)) return 'Unavailable'
  return `${value.toLocaleString('en-GB', { maximumFractionDigits: 2 })} ${unit}`
}

function provenanceLabel(provenance: string): string {
  switch (provenance) {
    case 'measured':
      return 'Measured'
    case 'provider-reported':
      return 'Provider-reported'
    case 'gateway-derived':
      return 'Gateway-derived'
    case 'gateway-observed':
      return 'System counter'
    default:
      return 'Unavailable'
  }
}

const SAFE_PUBLIC_FINISH_REASONS = new Set([
  'stop',
  'length',
  'other',
  'content_filter',
  'tool_calls',
])

const PUBLIC_GRADING_RATIONALES: Record<string, string> = {
  PASS: 'Deterministic grading passed for the supplied output against the pinned definition.',
  FAIL: 'Deterministic grading failed for the supplied output against the pinned definition.',
  INCOMPLETE: 'Execution was incomplete; deterministic grading was not applied.',
  ERROR: 'Execution failed or was cancelled; no automatic correctness verdict was recorded.',
  NEEDS_REVIEW: 'Manual review required for the supplied output against the pinned definition.',
  NOT_RUN: 'Case was not run.',
}


const PUBLIC_GRADING_KEYS = new Set([
  'caseId',
  'caseVersion',
  'language',
  'category',
  'gradingMode',
  'corpusVersion',
  'caseDigest',
  'status',
  'provenance',
  'definitionTrusted',
  'execution',
  'runId',
  'promptDigest',
  'technicalStatus',
  'finishReason',
  'truncated',
  'errorCode',
  'outputSha256',
  'outputCharacters',
  'rationale',
])

function publicRationaleForStatus(status: string): string {
  const rationale = PUBLIC_GRADING_RATIONALES[status]
  if (rationale === undefined) {
    throw new Error('Unable to produce a safe public grading rationale.')
  }
  return rationale
}

/**
 * Projects one internally validated, execution-bound grading outcome into the
 * sanitized public representation. Raw output is hashed and measured only;
 * prompts, arbitrary rationales, arbitrary finish reasons and error codes are
 * never copied into the public object.
 */
export function toPublicGradingOutcome(input: GradingOutcomeLike): PublicGradingOutcome {
  const checked = validateGradingOutcomes([input])
  if (!checked.ok) throw new Error('Invalid grading outcome.')
  return projectGrade(checked.values[0], null)
}

function projectGrade(outcome: GradingOutcomeLike, runId: string | null): PublicGradingOutcome {
  if (outcome.provenance !== 'trusted-repository' || outcome.trusted !== true) {
    throw new Error('Refusing to export unbound grading evidence.')
  }
  if (outcome.output !== null && typeof outcome.output !== 'string') {
    throw new Error('Refusing to export grading evidence with an invalid output value.')
  }
  const output = outcome.output
  const publicOutcome: PublicGradingOutcome = {
    caseId: outcome.caseId,
    caseVersion: outcome.caseVersion,
    language: outcome.language,
    category: outcome.category,
    gradingMode: outcome.gradingMode,
    corpusVersion: outcome.corpusVersion,
    caseDigest: outcome.caseDigest,
    status: outcome.status,
    provenance: 'trusted-repository',
    definitionTrusted: true,
    execution: runId ? 'record-matched-unauthenticated' : 'unverified',
    runId: runId === null ? null : publicRunId(runId),
    promptDigest: outcome.promptDigest,
    technicalStatus: outcome.technicalStatus,
    finishReason:
      outcome.finishReason === null
        ? null
        : SAFE_PUBLIC_FINISH_REASONS.has(outcome.finishReason)
          ? outcome.finishReason
          : 'redacted',
    truncated: outcome.truncated,
    errorCode: outcome.errorCode === null ? null : 'redacted',
    outputSha256: output === null ? null : sha256HexOf(output),
    outputCharacters: output === null ? null : output.length,
    rationale: publicRationaleForStatus(outcome.status),
  }
  assertPublicGradingOutcomeSafe(publicOutcome)
  return publicOutcome
}

function assertPublicGradingOutcomeSafe(outcome: PublicGradingOutcome): void {
  for (const key of Object.keys(outcome)) {
    if (!PUBLIC_GRADING_KEYS.has(key)) {
      throw new Error('Unsafe field in public grading outcome.')
    }
  }
  if (outcome.provenance !== 'trusted-repository' || outcome.definitionTrusted !== true) {
    throw new Error('Public grading outcome lacks a trusted definition.')
  }
  if (outcome.rationale !== publicRationaleForStatus(outcome.status)) {
    throw new Error('Public grading rationale is not canonicalized.')
  }
  if (
    outcome.finishReason !== null &&
    outcome.finishReason !== 'redacted' &&
    !SAFE_PUBLIC_FINISH_REASONS.has(outcome.finishReason)
  ) {
    throw new Error('Unsafe finish reason in public grading outcome.')
  }
  if (outcome.errorCode !== null && outcome.errorCode !== 'redacted') {
    throw new Error('Unsafe error code in public grading outcome.')
  }
  if (outcome.outputSha256 !== null && !/^[0-9a-f]{64}$/.test(outcome.outputSha256)) {
    throw new Error('Invalid public output digest.')
  }
  if (
    outcome.outputCharacters !== null &&
    (!Number.isInteger(outcome.outputCharacters) || outcome.outputCharacters < 0)
  ) {
    throw new Error('Invalid public output character count.')
  }
}

function validatedInternalGradingEvidence(
  grading: readonly ExportGradingOutcome[] | undefined,
  context: string,
): GradingOutcomeLike[] | undefined {
  if (grading === undefined) return undefined
  const validation = validateGradingOutcomes(grading)
  if (!validation.ok) {
    throw new Error(`Incompatible or invalid grading evidence (${context}): ${validation.errors.join(' ')}`)
  }
  return validation.values
}

function publicGradingFromValidated(
  rawGrading: readonly GradingOutcomeLike[], records: readonly RunRecord[],
): PublicGradingOutcome[] {
  return rawGrading.map(row => projectGrade(row, matchRecordedGrade(row, records)))
}

export interface ReportHtmlOptions extends ExportOptions {
 /** SHA-256 hashes of already-built evidence files to embed in the report. */
  evidenceHashes?: Array<{ name: string; sha256: string }>
}

/**
 * Builds a standalone British-English HTML report with print stylesheet
 * (for browser Save as PDF / headless print-to-PDF). No external resources.
 */
function renderReportHtml(
  prepared: readonly RunRecord[],
  grading: readonly PublicGradingOutcome[],
  options: ReportHtmlOptions,
): string {
  const generatedAt = exportTime(options.generatedAt ?? new Date().toISOString())
  const generator = generatorLabel(options)
  const statusCounts = new Map<string, number>()
  for (const record of prepared) {
    statusCounts.set(record.status, (statusCounts.get(record.status) ?? 0) + 1)
  }
  const summaryRows = [...statusCounts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([status, count]) => `<li><strong>${escapeHtml(status)}</strong>: ${count}</li>`)
    .join('')

  const configurationRows = prepared
    .map(
      (record) => `<tr>
        <td class="mono">${escapeHtml(record.runId)}</td>
        <td>${escapeHtml(record.recordedAt)}</td>
        <td>${escapeHtml(record.provider.id)}</td>
        <td>${escapeHtml(record.model.id)}</td>
        <td>${escapeHtml(record.model.quantisation ?? 'Unknown')}</td>
        <td>${escapeHtml(record.model.loadedContextLength === null ? 'Unknown' : String(record.model.loadedContextLength))}</td>
        <td>${escapeHtml(record.model.engine ?? 'Unknown')}</td>
        <td>${escapeHtml(`${record.generation.temperature} / ${record.generation.topP} / ${record.generation.maxTokens}${record.generation.seed === null ? '' : ` / seed ${record.generation.seed}`} / ${record.generation.reasoning}`)}</td>
        <td>${escapeHtml(record.status)}</td>
        <td>${escapeHtml(record.finishReason ?? '—')}${record.truncated ? ' (truncated)' : ''}</td>
        <td>${escapeHtml(record.error === null ? '—' : `${record.error.code}: ${record.error.message}`)}</td>
      </tr>`,
    )
    .join('\n')

  const metricDefinitions: Array<{ key: 'timeToFirstTokenMs' | 'totalLatencyMs' | 'outputTokens' | 'tokensPerSecond' | 'gpuMemoryMb'; label: string }> = [
    { key: 'timeToFirstTokenMs', label: 'Time to first token' },
    { key: 'totalLatencyMs', label: 'Total latency' },
    { key: 'outputTokens', label: 'Output tokens' },
    { key: 'tokensPerSecond', label: 'Throughput' },
    { key: 'gpuMemoryMb', label: 'Provider GPU memory' },
  ]
  const measurementRows = prepared
    .map((record) => {
      const cells: string[] = []
      for (const definition of metricDefinitions) {
        const entry = record.telemetry?.[definition.key]
        const value = entry ? formatMetricCell(entry.value, entry.unit) : 'Unavailable'
        const provenance = entry ? provenanceLabel(entry.provenance) : 'Unavailable'
        cells.push(`<td>${escapeHtml(value)}<span class="prov">${escapeHtml(provenance)}</span></td>`)
      }
      const memory = record.telemetry?.gpuAdapterMemory
      const peak = memory ? formatMetricCell(memory.peakMb, 'MB') : 'Unavailable'
      const memoryProv = memory ? provenanceLabel(memory.provenance) : 'Unavailable'
      cells.push(`<td>${escapeHtml(peak)}<span class="prov">${escapeHtml(memoryProv)}</span></td>`)
      return `<tr><td class="mono">${escapeHtml(record.runId)}</td>${cells.join('')}</tr>`
    })
    .join('\n')

  const gradingSection =
    grading.length === 0
      ? '<p>No grading outcomes are included in this export. Grading results are never inferred or fabricated.</p>'
      : `<p>Only case definitions are trusted. Grades are recalculated from supplied answers; execution is not authenticated. Grading exports include output SHA-256/character count; raw model answers, prompts and arbitrary rationale text are never included.</p>
        <table>
          <thead><tr><th>Case</th><th>Language</th><th>Category</th><th>Status</th><th>Provenance</th><th>Output SHA-256 / chars</th><th>Rationale</th></tr></thead>
          <tbody>
            ${grading
              .map(
                (entry) => `<tr>
                  <td class="mono">${escapeHtml(`${entry.caseId}${entry.caseVersion !== undefined ? `@${entry.caseVersion}` : ''}`)}</td>
                  <td>${escapeHtml(entry.language ?? '—')}</td>
                  <td>${escapeHtml(entry.category ?? '—')}</td>
                  <td>${escapeHtml(entry.status)}</td>
                  <td>Trusted repository definition; ${entry.runId ? `record ${escapeHtml(entry.runId)} matched (unauthenticated)` : 'execution unverified'}; ${escapeHtml(entry.technicalStatus)}</td>
                  <td class="mono">${escapeHtml(entry.outputSha256 === null ? '—' : `${entry.outputSha256} / ${entry.outputCharacters} chars`)}</td>
                  <td>${escapeHtml(entry.rationale)}</td>
                </tr>`,
              )
              .join('\n')}
          </tbody>
        </table>`

  for (const hash of options.evidenceHashes ?? []) {
    if (!['runs.json', 'runs.csv', 'grading.json'].includes(hash.name) ||
        typeof hash.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(hash.sha256)) {
      throw new Error('Invalid evidence hash or file name.')
    }
  }
  const hashSection =
    options.evidenceHashes !== undefined && options.evidenceHashes.length > 0
      ? `<ul>${options.evidenceHashes
          .map((entry) => `<li><span class="mono">${escapeHtml(entry.name)}</span>: <span class="mono">${escapeHtml(entry.sha256)}</span></li>`)
          .join('')}</ul>`
      : '<p>File hashes are recorded in the accompanying <span class="mono">manifest.json</span>.</p>'

  const promptPolicy =
    options.includePrompts === true
      ? 'Prompt text is included only where it was stored with explicit opt-in; otherwise prompts remain redacted to a SHA-256 hash and character count.'
      : 'Prompts are redacted: only a SHA-256 hash and character count are recorded.'

  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RAI Inference Lab — Run Evidence Report</title>
<style>
  @page { size: A4; margin: 16mm; }
 * { box-sizing: border-box; }
  body { font-family: "Segoe UI", Arial, sans-serif; color: #111827; background: #ffffff; margin: 0; padding: 24px; font-size: 11pt; line-height: 1.45; }
  h1 { font-size: 20pt; margin: 0 0 4px; }
  h2 { font-size: 13pt; margin: 22px 0 8px; border-bottom: 1px solid #d1d5db; padding-bottom: 4px; }
  h3 { font-size: 11.5pt; margin: 14px 0 6px; }
  p, li { max-width: 180mm; }
  table { width: 100%; border-collapse: collapse; margin: 8px 0 12px; font-size: 9pt; }
  th, td { border: 1px solid #d1d5db; padding: 5px 6px; text-align: left; vertical-align: top; word-break: break-word; }
  th { background: #f3f4f6; font-weight: 600; }
  .meta { color: #4b5563; font-size: 9.5pt; }
  .mono { font-family: Consolas, "Courier New", monospace; font-size: 8.5pt; }
  .prov { display: block; color: #6b7280; font-size: 7.5pt; }
  .notice { background: #f9fafb; border: 1px solid #e5e7eb; padding: 8px 10px; border-radius: 4px; }
  .page-break { page-break-before: always; }
  @media print { body { padding: 0; } h2 { page-break-after: avoid; } table { page-break-inside: auto; } tr { page-break-inside: avoid; } }
</style>
</head>
<body>
<header>
  <h1>RAI Inference Lab — Run Evidence Report</h1>
  <p class="meta">Generated: ${escapeHtml(generatedAt)} · Generator: ${escapeHtml(generator)} · Export schema: ${escapeHtml(EXPORT_SCHEMA_VERSION)} · Records: ${prepared.length}</p>
</header>

<section>
  <h2>1. Summary</h2>
  ${prepared.length === 0 ? '<p class="notice">No run records were included in this export.</p>' : `<ul>${summaryRows}</ul>`}
  <p class="notice">Run records and submitted answers are unauthenticated. Model identifiers are pseudonyms. Digests and lengths permit linking and guessing short inputs and answers. A pinned case definition or matching local record is not proof of execution. It is generated in British English for local review and must not be presented as an official RAI release or as benchmark rankings without maintainer review.</p>
</section>

<section>
  <h2>2. Methodology and provenance</h2>
  <ul>
    <li><strong>Measured</strong> values are timed by the local gateway (time to first visible content token and total latency).</li>
    <li><strong>Provider-reported</strong> values come directly from the model server (output tokens, throughput where reported).</li>
    <li><strong>Gateway-derived</strong> throughput is calculated only when the provider reports output tokens and the gateway measured a positive decode window.</li>
    <li><strong>System counter</strong> GPU memory is whole-adapter dedicated memory observed on Windows via system performance counters; it includes all GPU consumers and is not model-specific VRAM.</li>
    <li><strong>Unavailable</strong> means the value was not reported or measured. Missing values are never estimated, back-filled or shown as zero.</li>
    <li>${escapeHtml(promptPolicy)} Reasoning text is never stored, exported or displayed.</li>
  </ul>
</section>

<section>
  <h2>3. Run configurations</h2>
  ${prepared.length === 0 ? '<p>No runs to show.</p>' : `<table>
    <thead><tr><th>Run</th><th>Recorded (UTC)</th><th>Provider</th><th>Model</th><th>Quantisation</th><th>Loaded context</th><th>Engine</th><th>Parameters (temp / top-p / max / seed / reasoning)</th><th>Status</th><th>Finish</th><th>Error</th></tr></thead>
    <tbody>
${configurationRows}
    </tbody>
  </table>`}
</section>

<section class="page-break">
  <h2>4. Measurements and provenance</h2>
  ${prepared.length === 0 ? '<p>No measurements to show.</p>' : `<table>
    <thead><tr><th>Run</th><th>Time to first token</th><th>Total latency</th><th>Output tokens</th><th>Throughput</th><th>Provider GPU memory</th><th>GPU adapter memory peak</th></tr></thead>
    <tbody>
${measurementRows}
    </tbody>
  </table>`}
</section>

<section>
  <h2>5. Grading outcomes</h2>
  ${gradingSection}
</section>

<section>
  <h2>6. Limitations</h2>
  <ul>
    <li>Local models are sampled non-deterministically in general; a fixed seed does not guarantee identical outputs across providers or hardware.</li>
    <li>Time to first token measures the first visible content token and excludes any reasoning phase; reasoning text is never retained.</li>
    <li>Whole-adapter GPU memory includes every GPU consumer, is sampled at intervals and is not model-specific VRAM; offload splits are unknown unless the provider reports them.</li>
    <li>Provider-side logs (for example LM Studio server logs) may retain prompt content outside the gateway privacy boundary; benchmark and sensitive prompts require a separate operator decision on provider logging.</li>
    <li>Comparisons between runs with different models, quantisation, context, engine, generation parameters, hardware or incomplete/truncated status are not directly comparable.</li>
  </ul>
</section>

<section>
  <h2>7. Evidence integrity</h2>
  ${hashSection}
  <p class="meta">Redaction policy: prompts ${options.includePrompts === true ? 'included only when stored' : 'redacted (SHA-256 hash and character count)'}; local user paths ${redactionDescriptor(options).pathsRedacted ? 'excluded' : 'not guaranteed redacted (private export)'}; reasoning text excluded.</p>
</section>
</body>
</html>
`
}

/**
 * Builds the standalone report from prepared records and sanitized public
 * grading evidence. Raw grading outputs/rationales never enter the HTML.
 */
export function buildReportHtml(
  prepared: readonly RunRecord[],
  options: ReportHtmlOptions = {},
): string {
  const safePrepared = prepareRecordsForExport(prepared, options)
  const raw = validatedInternalGradingEvidence(options.grading, 'report')
  const grading = publicGradingFromValidated(raw ?? [], prepared)
  return renderReportHtml(safePrepared, grading, options)
}

export function findPdfBrowser(env: Record<string, string | undefined> = process.env): string | null {
  const candidates: string[] = []
  const override = env.RAI_BROWSER_PATH?.trim()
  if (override !== undefined && override !== '') candidates.push(override)
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    )
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    )
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser')
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

export interface PdfCommand {
  command: string
  args: string[]
}

export function buildPdfCommand(
  browserPath: string,
  htmlPath: string,
  pdfPath: string,
  userDataDir: string,
): PdfCommand {
  return {
    command: browserPath,
    args: [
      '--headless=new',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--metrics-recording-only',
      '--no-first-run',
      '--no-pdf-header-footer',
      `--user-data-dir=${userDataDir}`,
      `--print-to-pdf=${pdfPath}`,
      pathToFileURL(htmlPath).href,
    ],
  }
}

export function isPdfBuffer(bytes: Buffer): boolean {
  return bytes.length > 4 && bytes.subarray(0, 5).toString('latin1') === '%PDF-'
}

export interface PdfGenerationResult {
  browserPath: string
  pdfPath: string
  bytes: number
}

/**
 * Renders a local HTML report to PDF using an installed Chromium-based browser
 * in headless mode. Purely local: no network upload and no new dependency.
 */
export function generatePdfFromHtml(
  htmlPath: string,
  pdfPath: string,
  env: Record<string, string | undefined> = process.env,
): PdfGenerationResult {
  const browserPath = findPdfBrowser(env)
  if (browserPath === null) {
    throw new Error(
      'No local Chromium-based browser was found for PDF generation. Set RAI_BROWSER_PATH or use the HTML report print workflow.',
    )
  }
  const userDataDir = mkdtempSync(join(tmpdir(), 'rai-pdf-profile-'))
  try {
    const pdfBuild = buildPdfCommand(browserPath, resolve(htmlPath), resolve(pdfPath), userDataDir)
    execFileSync(pdfBuild.command, pdfBuild.args, {
      timeout: 45000,
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    const bytes = readFileSync(pdfPath)
    if (!isPdfBuffer(bytes)) {
      throw new Error('PDF generation did not produce a valid PDF file.')
    }
    return { browserPath, pdfPath, bytes: bytes.length }
  } finally {
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}

export interface ExportBundleOptions extends ReportHtmlOptions {
  outDir: string
 /** Generate report.pdf using the local headless browser. Default true. */
  generatePdf?: boolean
}

export interface ExportBundleResult {
  outDir: string
  manifest: ExportManifest
  files: string[]
}

/**
 * Writes a complete local evidence bundle: runs.json, runs.csv, report.html,
 * optional report.pdf and sanitized grading.json (when outcomes were supplied),
 * plus manifest.json with SHA-256 hashes. No network/upload calls. Raw grading
 * outputs/prompts/rationales are never written; only digest/length and safe
 * metadata are exported. Unsafe artifacts fail closed before the output
 * directory is created.
 */
export function writeExportsBundle(
  records: readonly RunRecord[],
  options: ExportBundleOptions,
): ExportBundleResult {
  const generatedAt = exportTime(options.generatedAt ?? new Date().toISOString())
  const generator = generatorLabel(options)
  const effectiveOptions: ExportOptions = {
    includePrompts: options.includePrompts,
    redactPaths: options.redactPaths,
    generatedAt,
    generator: options.generator,
    grading: options.grading,
  }
  const rawGrading = validatedInternalGradingEvidence(options.grading, 'export bundle')
  const publicGrading =
    rawGrading === undefined ? undefined : publicGradingFromValidated(rawGrading, records)
  const prepared = prepareRecordsForExport(records, effectiveOptions)

  const json = serialiseRunsJson(prepared, effectiveOptions)
  const csv = serialiseRunsCsv(prepared, effectiveOptions)
  const gradingJson =
    publicGrading === undefined
      ? undefined
      : `${JSON.stringify({ schemaVersion: EXPORT_SCHEMA_VERSION, generatedAt, grading: publicGrading }, null, 2)}\n`
  const prebuiltHashes = [
    { name: 'runs.json', sha256: sha256HexOf(json) },
    { name: 'runs.csv', sha256: sha256HexOf(csv) },
    ...(gradingJson !== undefined
      ? [{ name: 'grading.json', sha256: sha256HexOf(gradingJson) }]
      : []),
  ]
  const html = renderReportHtml(prepared, publicGrading ?? [], {
    ...effectiveOptions,
    evidenceHashes: prebuiltHashes,
  })

 // Refuse replacement, including legacy bundles: the destination may contain
 // untracked private files. Publish a new sibling only after all steps succeed.
  const outDir = resolve(options.outDir)
  if (existsSync(outDir)) throw new Error('Choose a new, non-existing export directory.')
  const parent = dirname(outDir)
  mkdirSync(parent, { recursive: true })
  const staging = mkdtempSync(join(parent, '.rai-export-'))
  try {
    const files: string[] = []
    const manifestFiles: ExportManifestFile[] = []
    const addFile = (name: string, mediaType: string, content: string | Buffer): void => {
      const buffer = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
      const filePath = join(staging, name)
      writeFileSync(filePath, buffer)
      files.push(join(outDir, name))
      manifestFiles.push({
        name,
        mediaType,
        sha256: sha256HexOf(buffer),
        bytes: buffer.length,
      })
    }

    addFile('runs.json', 'application/json', json)
    addFile('runs.csv', 'text/csv', csv)
    if (gradingJson !== undefined) addFile('grading.json', 'application/json', gradingJson)
    addFile('report.html', 'text/html', html)

    if (options.generatePdf !== false) {
      const htmlPath = join(staging, 'report.html')
      const pdfPath = join(staging, 'report.pdf')
      const result = generatePdfFromHtml(htmlPath, pdfPath)
      const pdfBytes = readFileSync(pdfPath)
      files.push(join(outDir, 'report.pdf'))
      manifestFiles.push({
        name: 'report.pdf',
        mediaType: 'application/pdf',
        sha256: sha256HexOf(pdfBytes),
        bytes: result.bytes,
      })
    }

    const manifest: ExportManifest = {
      schemaVersion: EXPORT_SCHEMA_VERSION,
      generatedAt,
      generator,
      recordCount: prepared.length,
      runIds: prepared.map((record) => record.runId),
      redaction: redactionDescriptor(effectiveOptions),
      files: manifestFiles,
    }
    const manifestPath = join(staging, 'manifest.json')
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    files.push(join(outDir, 'manifest.json'))
    renameSync(staging, outDir)
    return { outDir, manifest, files }
  } catch (error) {
    rmSync(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    throw error
  }
}
