import { getCsrfHeaders } from './authClient.ts'
import { knownGatewayError } from './gatewayErrors.ts'
import { isReportFormat, type ReportFormat } from './uiPreferences.ts'
import {
  isRedirectResponse,
  LOCAL_FETCH_REDIRECT,
  REDIRECT_BLOCKED_MESSAGE,
  validateGatewayRequestTarget,
} from './networkBoundary.ts'

export interface ReportExportResult {
  blob: Blob
  filename: string
  mediaType: string
  bytes: number
  format: ReportFormat
}

export const REPORT_FORMAT_INFO: Record<
  ReportFormat,
  { label: string; extension: string }
> = {
  json: {
    label: 'JSON',
    extension: 'json',
  },
  csv: {
    label: 'CSV',
    extension: 'csv',
  },
  html: {
    label: 'HTML',
    extension: 'html',
  },
  pdf: {
    label: 'PDF',
    extension: 'pdf',
  },
}

/** Extracts only a safe basename from Content-Disposition; never trusts arbitrary header text. */
export function sanitiseDownloadFilename(headerValue: string | null, format: ReportFormat): string {
  const fallback = `rai-inference-lab-runs-export.${format}`
  if (typeof headerValue !== 'string') return fallback
  const match = /filename="?([A-Za-z0-9][A-Za-z0-9._-]{0,120})"?/i.exec(headerValue)
  const candidate = match?.[1] ?? ''
  if (
    candidate === '' ||
    !candidate.toLowerCase().endsWith(`.${format}`) ||
    candidate.includes('..')
  ) {
    return fallback
  }
  return candidate
}

function errorMessageFromPayload(payload: unknown, status: number): string {
  if (typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>
    const error = record.error
    if (typeof error === 'object' && error !== null && !Array.isArray(error)) {
      const errorRecord = error as Record<string, unknown>
      if (typeof errorRecord.code === 'string') {
        const known = knownGatewayError(errorRecord.code)
        if (known !== null) return known.message
      }
      if (typeof errorRecord.message === 'string' && errorRecord.message !== '') {
        return errorRecord.message
      }
    }
  }
  return `Gateway returned HTTP ${status}.`
}

/**
 * Requests a sanitised report from the local gateway. Request defaults are
 * fixed server-side: prompts are redacted, paths/credentials are redacted,
 * reasoning is excluded and raw answers are never included.
 */
export async function exportRunsReport(
  runIds: readonly string[],
  format: ReportFormat,
  signal?: AbortSignal,
): Promise<ReportExportResult> {
  if (!isReportFormat(format)) throw new Error('Unsupported report format.')
  const target = validateGatewayRequestTarget('/api/reports/export', ['/api/reports/export'])
  if (!target.ok) throw new Error(`Blocked gateway request: ${target.reason}`)
  const response = await fetch(target.target, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: '*/*', ...getCsrfHeaders() },
    body: JSON.stringify({ runIds: [...runIds], format }),
    cache: 'no-store',
    signal,
    redirect: LOCAL_FETCH_REDIRECT,
  })
  if (isRedirectResponse(response)) {
    await response.body?.cancel().catch(() => {})
    throw new Error(REDIRECT_BLOCKED_MESSAGE)
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    throw new Error(errorMessageFromPayload(payload, response.status))
  }
  const blob = await response.blob()
  const filename = sanitiseDownloadFilename(response.headers.get('content-disposition'), format)
  const mediaType = response.headers.get('content-type') ?? 'application/octet-stream'
  return { blob, filename, mediaType, bytes: blob.size, format }
}

interface DownloadAnchor {
  href: string
  download: string
  rel: string
  style: { display: string }
  click(): void
  remove(): void
}

interface DownloadDocument {
  createElement(tagName: string): DownloadAnchor
  body: { appendChild(node: DownloadAnchor): void }
}

interface DownloadGlobals {
  document?: DownloadDocument
  setTimeout?: (handler: () => void, timeout?: number) => number
  URL?: {
    createObjectURL?: (blob: Blob) => string
    revokeObjectURL?: (url: string) => void
  }
}

/** Browser-only helper: triggers a download from an in-memory Blob using a revocable object URL. */
export function triggerBrowserDownload(blob: Blob, filename: string): void {
  const runtime = globalThis as unknown as DownloadGlobals
  const doc = runtime.document
  const urlApi = runtime.URL
  if (
    doc === undefined ||
    urlApi === undefined ||
    typeof urlApi.createObjectURL !== 'function' ||
    typeof urlApi.revokeObjectURL !== 'function'
  ) {
    return
  }
  const url = urlApi.createObjectURL(blob)
  const anchor = doc.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  doc.body.appendChild(anchor)
  try {
    anchor.click()
  } finally {
    anchor.remove()
    runtime.setTimeout?.(() => urlApi.revokeObjectURL?.(url), 1000)
  }
}
