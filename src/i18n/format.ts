import type { Language } from '../lib/uiPreferences.ts'

export const locales = { ro: 'ro-RO', en: 'en-US' }

/** Romanian integer counts use „de” from 20, except endings 01–19 (e.g. 101 modele). */
export function countRo(n: number, singular: string, plural: string): string {
  const de = n >= 20 && (n % 100 === 0 || n % 100 >= 20)
  return `${n.toLocaleString(locales.ro)} ${de ? 'de ' : ''}${n === 1 ? singular : plural}`
}

export function tokens(n: number, language: Language): string {
  return language === 'ro' ? countRo(n, 'token', 'tokeni') : `${n.toLocaleString(locales.en)} tokens`
}

export function formatBytes(bytes: number, language: Language): string {
  const locale = locales[language]
  const size = language === 'ro' ? countRo(bytes, 'octet', 'octeți') : `${bytes.toLocaleString(locale)} bytes`
  if (bytes < 1024) return size
  return `${(bytes / 1024).toLocaleString(locale, { maximumFractionDigits: 1 })} KB (${size})`
}
