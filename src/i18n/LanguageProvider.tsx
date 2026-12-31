import { useEffect, useState, type ReactNode } from 'react'
import { readLanguage, writeLanguage, type Language } from '../lib/uiPreferences'
import { languageCookie, savedLanguage } from '../lib/languageCookie'
import { LanguageContext } from './useLanguage'

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setCurrent] = useState(() => {
    try {
      return savedLanguage(document.cookie) ?? readLanguage()
    } catch {
      return readLanguage()
    }
  })
  useEffect(() => {
    writeLanguage(language)
    try {
      document.cookie = languageCookie(language)
    } catch {
      // Storage restrictions must not prevent switching the current UI.
    }
  }, [language])
  const setLanguage = (next: Language) => {
    setCurrent(next)
  }
  return (
    <LanguageContext.Provider value={{ language, setLanguage }}>
      {children}
    </LanguageContext.Provider>
  )
}
