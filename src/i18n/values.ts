import type { Language } from '../lib/uiPreferences.ts'

// Display labels only. Never change provider metadata or values sent to the gateway.
const reasoning = new Map([
  ['off', 'dezactivat'], ['on', 'activat'], ['none', 'fără'], ['auto', 'automat'],
  ['minimal', 'minim'], ['low', 'redus'], ['medium', 'mediu'], ['high', 'ridicat'],
  ['provider-default', 'implicit la furnizor'], ['unknown', 'necunoscut'],
])

export function reasoningLabel(value: string, language: Language) {
  return language === 'ro' ? reasoning.get(value) ?? value : value
}
