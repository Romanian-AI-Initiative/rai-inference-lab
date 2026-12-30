import { createContext, useContext } from 'react'
import type { Language } from '../lib/uiPreferences.ts'
import { messages } from './messages.ts'
import { locales } from './format.ts'

export const LanguageContext = createContext<{
  language: Language
  setLanguage: (language: Language) => void
} | null>(null)

export function useLanguage() {
  const context = useContext(LanguageContext)
  if (!context) throw new Error('Missing LanguageContext')
  const { language } = context
  return { ...context, t: messages[language], locale: locales[language] }
}
