import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeExportsBundle } from './export.ts'
import type { RunRecord } from './runRecord.ts'

export const REPORT_FORMATS = ['json', 'csv', 'html', 'pdf'] as const
export type ReportFormat = (typeof REPORT_FORMATS)[number]

export interface ReportArtifact {
  filename: string
  mediaType: string
  content: Buffer
  bytes: number
}

export interface ReportRequest {
  runIds: string[]
  format: ReportFormat
}

const FORMAT_FILE: Record<ReportFormat, { source: string; extension: string; mediaType: string }> = {
  json: { source: 'runs.json', extension: 'json', mediaType: 'application/json; charset=utf-8' },
  csv: { source: 'runs.csv', extension: 'csv', mediaType: 'text/csv; charset=utf-8' },
  html: { source: 'report.html', extension: 'html', mediaType: 'text/html; charset=utf-8' },
  pdf: { source: 'report.pdf', extension: 'pdf', mediaType: 'application/pdf' },
}

export class ReportRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReportRequestError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Strict validation of the report request body (allowlisted keys only). */
export function validateReportRequest(body: unknown): ReportRequest {
  if (!isRecord(body)) throw new ReportRequestError('Request body must be a JSON object.')
  for (const key of Object.keys(body)) {
    if (key !== 'runIds' && key !== 'format') {
      throw new ReportRequestError(`Unknown request field: ${key}.`)
    }
  }
  const { runIds, format } = body
  if (typeof format !== 'string' || !(REPORT_FORMATS as readonly string[]).includes(format)) {
    throw new ReportRequestError('format must be one of: json, csv, html, pdf.')
  }
  if (!Array.isArray(runIds) || runIds.length === 0 || runIds.length > 50) {
    throw new ReportRequestError('runIds must be a non-empty array of at most 50 recorded run IDs.')
  }
  const unique = new Set<string>()
  for (const entry of runIds) {
    if (typeof entry !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(entry)) {
      throw new ReportRequestError('runIds contains an invalid run ID.')
    }
    if (unique.has(entry)) throw new ReportRequestError('runIds must not contain duplicates.')
    unique.add(entry)
  }
  return { runIds: [...unique], format: format as ReportFormat }
}

/**
 * Generates a single a-la-carte report artifact through the existing
 * sanitised export bundle pipeline. Defaults are always used: prompts are
 * redacted, paths/credentials are redacted, reasoning is excluded and raw
 * model answers are never included. Work happens in a private OS temp folder
 * that is deleted before returning.
 */
export function buildReportArtifact(
  records: readonly RunRecord[],
  format: ReportFormat,
  generatedAt: string = new Date().toISOString(),
): ReportArtifact {
  if (records.length === 0) throw new Error('No run records were supplied.')
  const root = mkdtempSync(join(tmpdir(), 'rai-report-ui-'))
  try {
    const outDir = join(root, 'bundle')
    writeExportsBundle(records, {
      outDir,
      generatePdf: format === 'pdf',
      generatedAt,
    })
    const meta = FORMAT_FILE[format]
    const content = readFileSync(join(outDir, meta.source))
    const stamp = generatedAt.slice(0, 10).replace(/[^0-9-]/g, '') || 'export'
    return {
      filename: `rai-inference-lab-runs-${stamp}.${meta.extension}`,
      mediaType: meta.mediaType,
      content,
      bytes: content.length,
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}
