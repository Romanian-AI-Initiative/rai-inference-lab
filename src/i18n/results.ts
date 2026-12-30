import { statusLabel } from '../lib/runRecords.ts'
import type { Language } from '../lib/uiPreferences.ts'
import { reasoningLabel } from './values.ts'
import { ro } from './ro.ts'

const labels = new Map([
  ['Time to first token', ro.metrics.firstToken], ['Total latency', ro.metrics.latency],
  ['Output tokens', 'Tokeni generați'], ['Throughput', ro.metrics.throughput],
  ['GPU adapter memory peak', ro.metrics.peak],
  ['provider', ro.common.provider], ['model', 'Model'], ['quantisation', ro.models.quantisation],
  ['loadedContextLength', ro.models.context], ['engine', ro.models.engine], ['reasoning', 'Raționament'],
  ['temperature', ro.lab.temperature], ['topP', 'Top-p'], ['maxTokens', ro.lab.maxTokens],
  ['seed', 'Valoare inițială'], ['limits', 'Limitele serverului'], ['hardware', 'Echipament'],
  ['gatewayVersion', 'Versiunea serverului'],
  ['stop', 'finalizare'], ['length', 'limită de lungime'], ['content_filter', 'filtru de conținut'],
  ['tool_calls', 'apeluri de instrumente'], ['other', 'alt motiv'], ['unknown', 'necunoscut'],
  ['chat', 'Conversație'], ['lab', 'Laborator'], ['completion', 'Completare text'], ['benchmark', 'Test comparativ'],
  ['GPU adapter memory sampling is disabled or unavailable.', 'Monitorizarea memoriei plăcii video este dezactivată sau indisponibilă.'],
  ['Whole-adapter dedicated GPU memory observed on Windows via system performance counters; includes all GPU consumers and is not model-specific VRAM.',
    'Memoria dedicată a întregii plăci video, măsurată prin contoarele de performanță Windows. Include toate procesele care folosesc GPU-ul, nu doar memoria video a modelului.'],
])

export function resultLabel(text: string, language: Language) {
  return language === 'ro' ? labels.get(text) ?? text : text
}

export function differenceValue(field: string, value: string, language: Language): string {
  if (language === 'en') return value
  if (value === 'unknown') return 'necunoscut'
  if (field === 'seed' && value === 'unset') return 'nespecificată'
  if (field === 'reasoning') return reasoningLabel(value, language)
  if (field === 'temperature' || field === 'topP') return value.replace('.', ',')
  if (field === 'hardware') return value.replace('/unknown-cpu/', '/procesor necunoscut/')
  return value
}

// The comparison endpoint supplies prose rather than codes. Keep IDs intact and
// preserve unknown warnings rather than silently omitting a comparability issue.
const warnings = new Map([
  ['Select at least two runs to compare.', 'Selectează cel puțin două rulări pentru comparație.'],
  ['Providers differ between runs.', 'Furnizorii diferă între rulări.'],
  ['Models differ between runs.', 'Modelele diferă între rulări.'],
  ['Quantisation differs or is unknown for at least one run.', 'Cuantizarea diferă sau este necunoscută pentru cel puțin o rulare.'],
  ['Loaded context length differs or is unknown for at least one run.', 'Lungimea contextului încărcat diferă sau este necunoscută pentru cel puțin o rulare.'],
  ['Inference engine differs or is unknown for at least one run.', 'Motorul de inferență diferă sau este necunoscut pentru cel puțin o rulare.'],
  ['Reasoning mode differs between runs.', 'Modul de raționament diferă între rulări.'],
  ['Temperature differs between runs.', 'Temperatura diferă între rulări.'],
  ['Top-p differs between runs.', 'Valoarea top-p diferă între rulări.'],
  ['Max output tokens differs between runs.', 'Limita de tokeni pe răspuns diferă între rulări.'],
  ['Seed differs between runs (unset is not equivalent to a fixed seed).', 'Valoarea inițială diferă între rulări (lipsa unei valori nu echivalează cu o valoare fixă).'],
  ['Server token limits differ between runs.', 'Limitele de tokeni impuse de server diferă între rulări.'],
  ['Hardware differs between runs.', 'Configurația echipamentului diferă între rulări.'],
  ['Gateway versions differ between runs.', 'Versiunile serverului local diferă între rulări.'],
])

export function comparisonWarning(text: string, language: Language): string {
  if (language === 'en') return text
  const run = /^Run (\S+) has status "([^"]+)"( \(truncated output\))?; results are not directly comparable\.$/.exec(text)
  if (run) {
    const truncated = run[3] ? ' (răspuns trunchiat)' : ''
    return `Rularea ${run[1]} are starea „${statusLabel(run[2], language)}”${truncated}. Rezultatele nu sunt direct comparabile.`
  }
  const metric = /^Metric "([^"]+)" is unavailable for run\(s\): (.+) but available for other runs\.$/.exec(text)
  if (metric) {
    return `Indicatorul „${resultLabel(metric[1], language)}” lipsește pentru ${metric[2]}, dar este disponibil pentru alte rulări.`
  }
  return warnings.get(text) ?? text
}
