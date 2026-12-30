#!/usr/bin/env node
import { parseEvidenceJson, readEvidenceText } from '../benchmarks/lib/evidenceJson.ts'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_GENERATOR,
  findPdfBrowser,
  toPublicGradingOutcome,
  writeExportsBundle,
  type ExportGradingOutcome,
  type PublicGradingOutcome,
} from '../server/export.ts'
import type { RunRecord } from '../server/runRecord.ts'
import {
  checkSummaryEnvelope,
  validateGradingOutcomes,
  type GradingOutcomeLike,
} from '../benchmarks/lib/gradingPolicy.ts'
import { resolveDefaultRunDataDir, RunRecordStore } from '../server/runStore.ts'

const USAGE = `RAI Inference Lab — local evidence export CLI

Usage:
  node scripts/export-runs.ts --out <directory> [options]

Options:
  --out <dir>                Required. New directory only; existing destinations are never overwritten.
  --data-dir <dir>           Run record directory (default: RAI_GATEWAY_DATA_DIR or ~/.rai-inference-lab).
  --ids <id,id>              Export only the selected run IDs.
  --include-prompts          Private opt-in: stored prompts may expose secrets or paths.
  --benchmark-results <file> Include grading outcomes from a benchmark CLI JSON summary.
  --generated-at <iso>       Explicit timestamp for reproducible output.
  --no-pdf                   Skip headless PDF generation (writes report.html only).
  --help                     Show this help.

Writes runs.json, runs.csv, report.html, optional report.pdf, optional grading.json and manifest.json.
Digests, aliases and UTF-16 lengths can link runs and reveal short answers or prompts.
Pinned definitions and matching local records do not authenticate executions.
Everything stays local: no uploads, no external calls, no email.`

interface CliOptions {
  out: string | null
  dataDir: string
  ids: string[] | null
  includePrompts: boolean
  benchmarkResults: string | null
  generatedAt: string | null
  noPdf: boolean
  help: boolean
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    out: null,
    dataDir: resolveDefaultRunDataDir(),
    ids: null,
    includePrompts: false,
    benchmarkResults: null,
    generatedAt: null,
    noPdf: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = (): string => {
      index += 1
      const value = argv[index]
      if (value === undefined) throw new Error(`Missing value for ${arg}.`)
      return value
    }
    switch (arg) {
      case '--out':
        options.out = next()
        break
      case '--data-dir':
        options.dataDir = next()
        break
      case '--ids':
        options.ids = next()
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry !== '')
        break
      case '--include-prompts':
        options.includePrompts = true
        break
      case '--benchmark-results':
        options.benchmarkResults = next()
        break
      case '--generated-at':
        options.generatedAt = next()
        break
      case '--no-pdf':
        options.noPdf = true
        break
      case '--help':
      case '-h':
        options.help = true
        break
      default:
        throw new Error(`Unknown argument: ${arg}.`)
    }
  }
  return options
}

function readValidatedGradingResults(filePath: string): GradingOutcomeLike[] {
  let parsed: unknown
  try {
    parsed = parseEvidenceJson(readEvidenceText(filePath))
  } catch (error) {
    throw new Error(
      `Could not read benchmark results file: ${error instanceof Error ? error.message : 'invalid JSON'}.`,
    )
  }
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { results?: unknown }).results)) {
    throw new Error('Benchmark results file does not contain a results array.')
  }
  const results = (parsed as { results: unknown[] }).results
  const validation = validateGradingOutcomes(results)
  if (!validation.ok) {
    throw new Error(
      `Incompatible or invalid benchmark grading evidence: ${validation.errors.join(' ')}`,
    )
  }
  checkSummaryEnvelope(parsed, validation.values)
  return validation.values
}

/**
 * Validates and binds grading evidence internally, then returns only the
 * sanitized public representation (no raw output/prompt/rationale/error text).
 */
export function loadGradingOutcomes(filePath: string): PublicGradingOutcome[] {
  return readValidatedGradingResults(filePath).map(toPublicGradingOutcome)
}

async function main(): Promise<void> {
  let options: CliOptions
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[export] ${error instanceof Error ? error.message : 'Invalid arguments.'}`)
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log(USAGE)
    return
  }
  if (options.out === null || options.out.trim() === '') {
    console.error('[export] --out <directory> is required.')
    process.exitCode = 2
    return
  }
  if (options.generatedAt !== null && Number.isNaN(Date.parse(options.generatedAt))) {
    console.error('[export] --generated-at must be an ISO timestamp.')
    process.exitCode = 2
    return
  }

  const store = new RunRecordStore(options.dataDir)
  let records: RunRecord[]
  try {
    const result = await store.readAll()
    if (result.errors.length > 0) {
      throw new Error('Cannot export unreadable stored records.')
    }
    records = result.records
  } catch (error) {
    console.error(`[export] could not read run records: ${error instanceof Error ? error.message : 'unknown error'}`)
    process.exitCode = 1
    return
  }
  if (options.ids !== null) {
    const wanted = new Set(options.ids)
    records = records.filter((record) => wanted.has(record.runId))
    if (wanted.size !== options.ids.length || records.length !== wanted.size) {
      console.error('[export] Missing or duplicate selected run identity.')
      process.exitCode = 1
      return
    }
  }
  if (records.length === 0) {
    console.error('[export] No matching run records were found. Nothing was exported; no data is fabricated.')
    process.exitCode = 1
    return
  }

  let grading: ExportGradingOutcome[] | undefined
  if (options.benchmarkResults !== null) {
    try {
      grading = readValidatedGradingResults(options.benchmarkResults)
    } catch (error) {
      console.error(`[export] ${error instanceof Error ? error.message : 'Invalid benchmark results.'}`)
      process.exitCode = 1
      return
    }
  }

  try {
    const result = writeExportsBundle(records, {
      outDir: resolve(options.out),
      includePrompts: options.includePrompts,
      generatedAt: options.generatedAt ?? undefined,
      generator: DEFAULT_GENERATOR,
      grading,
      generatePdf: !options.noPdf,
    })
    console.log(JSON.stringify(result.manifest, null, 2))
    if (!options.noPdf && findPdfBrowser() === null) {
      console.error('[export] warning: no local browser was found; report.pdf was not generated.')
    }
  } catch (error) {
    console.error(`[export] export failed: ${error instanceof Error ? error.message : 'unknown error'}`)
    process.exitCode = 1
  }
}

const isMain =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (isMain) {
  void main()
}
