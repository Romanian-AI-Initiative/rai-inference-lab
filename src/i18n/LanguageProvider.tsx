import { useState, type ReactNode } from 'react'
import { readLanguage, writeLanguage, type Language } from '../lib/uiPreferences'
import { LanguageContext } from './useLanguage'

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setCurrent] = useState(readLanguage)
  const setLanguage = (next: Language) => {
    setCurrent(next)
    writeLanguage(next)
  }
  return (
    <LanguageContext.Provider value={{ language, setLanguage }}>
      {children}
    </LanguageContext.Provider>
  )
}
