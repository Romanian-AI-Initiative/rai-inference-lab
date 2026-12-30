// Non-sensitive display preference shared with the script-free sign-in page.
export type Language = 'ro' | 'en'

export function languageCookie(language: Language): string {
  return `__Host-rai_lang=${language}; Path=/; Max-Age=31536000; Secure; SameSite=Lax`
}

export function savedLanguage(header?: string): Language | undefined {
  const value = header?.match(/(?:^|;\s*)__Host-rai_lang=(ro|en)(?:;|$)/)?.[1]
  return value === 'ro' || value === 'en' ? value : undefined
}
