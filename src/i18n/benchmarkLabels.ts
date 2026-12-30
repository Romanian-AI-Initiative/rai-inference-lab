import type { Language } from '../lib/uiPreferences.ts'

// The bilingual corpus itself (including prompts, rubrics and evidence IDs) is immutable.
// Localise the catalogue display and search terms, not the cases used for planning.
const labels = new Map([
  ['coding', 'Programare'], ['factuality', 'Acuratețe factuală'],
  ['instruction_following', 'Respectarea instrucțiunilor'], ['logic', 'Logică'],
  ['mathematics', 'Matematică'], ['uncertainty_handling', 'Gestionarea incertitudinii'],
  ['easy', 'Ușor'], ['medium', 'Mediu'], ['hard', 'Dificil'],
  ['numeric', 'numeric'], ['normalized_text', 'text normalizat'],
  ['must_include_all', 'toate fragmentele obligatorii'],
  ['human-review', 'evaluare manuală'], ['geography', 'geografie'],
  ['deterministic', 'determinist'], ['sequence', 'șir'], ['arithmetic', 'aritmetică'],
  ['uncertainty', 'incertitudine'], ['calibration', 'calibrare'],
  ['instruction-following', 'respectarea instrucțiunilor'],
  ['sumEven function', 'Funcția sumEven'], ['Capital of Australia', 'Capitala Australiei'],
  ['Exact numbered list', 'Listă numerotată exactă'], ['Logical sequence', 'Serie logică'],
  ['Train average speed', 'Viteza medie a trenului'], ['Unknown passenger count', 'Număr necunoscut de pasageri'],
  ['Original project-local synthetic content (no third-party material)', 'Conținut sintetic original al proiectului (fără materiale terțe)'],
  ['Diacritics restoration', 'Restaurarea diacriticelor'],
  ['Romanian thousands separator', 'Separatorul de mii în română'],
  ['Ambiguity without diacritics', 'Ambiguitate în lipsa diacriticelor'],
  ['diacritics', 'diacritice'], ['number-format', 'format numeric'],
  ['romanian-specific', 'specific limbii române'],
])

const englishLabels = new Map([...labels].map(([english, romanian]) => [romanian, english]))

export function benchmarkLabel(value: string, language: Language): string {
  return (language === 'ro' ? labels : englishLabels).get(value) ?? value
}

export function categoryLabel(category: string, language: Language): string {
  if (language === 'ro' && labels.has(category)) return benchmarkLabel(category, language)
  return category.split('_').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(' ')
}
