import type { Language } from './languageCookie.ts'

export const REPORT_FORMATS = ['json', 'csv', 'html', 'pdf'] as const
export type ReportFormat = (typeof REPORT_FORMATS)[number]

export const PREFERRED_REPORT_FORMAT_KEY = 'rai-inference-lab.preferred-report-format'

export interface PreferenceStorageReader {
  getItem(key: string): string | null
}

export interface PreferenceStorageWriter {
  setItem(key: string, value: string): void
}

interface StorageWindow {
  localStorage?: PreferenceStorageReader & PreferenceStorageWriter
}

export function isReportFormat(value: unknown): value is ReportFormat {
  return typeof value === 'string' && (REPORT_FORMATS as readonly string[]).includes(value)
}

function browserStorage(): (PreferenceStorageReader & PreferenceStorageWriter) | null {
  try {
    const candidate = (globalThis as unknown as StorageWindow).localStorage
    return candidate ?? null
  } catch {
    return null
  }
}

/**
 * Optional local UI preference only (never security or inference state).
 * Storage failures (private mode, disabled storage, quota) fall back safely.
 */
export function readPreferredReportFormat(
  storage: PreferenceStorageReader | null = null,
): ReportFormat {
  try {
    const target = storage ?? browserStorage()
    if (target === null) return 'json'
    const value = target.getItem(PREFERRED_REPORT_FORMAT_KEY)
    return isReportFormat(value) ? value : 'json'
  } catch {
    return 'json'
  }
}

export function writePreferredReportFormat(
  format: ReportFormat,
  storage: PreferenceStorageWriter | null = null,
): boolean {
  if (!isReportFormat(format)) return false
  try {
    const target = storage ?? browserStorage()
    if (target === null) return false
    target.setItem(PREFERRED_REPORT_FORMAT_KEY, format)
    return true
  } catch {
    return false
  }
}

export type { Language }
export const LANGUAGE_KEY = 'rai-inference-lab.language'

export function readLanguage(storage: PreferenceStorageReader | null = browserStorage()): Language {
  try {
    return storage?.getItem(LANGUAGE_KEY) === 'en' ? 'en' : 'ro'
  } catch {
    return 'ro'
  }
}

export function writeLanguage(language: Language, storage: PreferenceStorageWriter | null = browserStorage()) {
  try {
    storage?.setItem(LANGUAGE_KEY, language)
  } catch {
 // The switch still works in memory when browser storage is unavailable.
  }
}
