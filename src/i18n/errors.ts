import type { Language } from '../lib/uiPreferences.ts'

// Translate at render time: an error can remain on screen across a language switch.
// Never use a remote error as a translation key with an untrusted fallback in RO.
const errors = new Map<string, string>([
  ['Live inference is disabled.', 'Inferența este dezactivată.'],
  ['The gateway rejected the request parameters.', 'Serverul local a respins parametrii cererii.'],
  ['The request exceeds the gateway size limit.', 'Cererea depășește limita de dimensiune a serverului local.'],
  ['Request limit reached. Try again in one minute.', 'Limita de cereri a fost atinsă. Încearcă din nou peste un minut.'],
  ['The gateway is busy.', 'Serverul local este ocupat.'],
  ['The model is currently busy. Please try again in a few seconds.', 'Modelul este ocupat momentan. Te rugăm să încerci din nou în câteva secunde.'],
  ['The model was not found.', 'Modelul nu a fost găsit.'],
  ['The gateway could not confirm model residency.', 'Serverul local nu a putut confirma că modelul este încărcat în memorie.'],
  ['The selected model does not support this task.', 'Modelul selectat nu acceptă această sarcină.'],
  ['The destination was blocked.', 'Destinația a fost blocată.'],
  ['The gateway blocked a redirect.', 'Serverul local a blocat o redirecționare.'],
  ['The configured provider is unreachable.', 'Furnizorul configurat nu răspunde.'],
  ['Provider failed during generation.', 'A apărut o eroare la furnizor în timpul generării.'],
  ['The provider disconnected before completion.', 'Furnizorul s-a deconectat înainte de finalizare.'],
  ['The provider returned an invalid stream.', 'Furnizorul a transmis un flux de date nevalid.'],
  ['The gateway returned an unexpected response format.', 'Formatul răspunsului primit de la serverul local este neașteptat.'],
  ['The run exceeded the total time limit.', 'S-a depășit durata maximă de execuție.'],
  ['The run was cancelled.', 'Rularea a fost anulată.'],
  ['The gateway encountered an internal error.', 'A apărut o eroare internă pe serverul local.'],
  ['The gateway reported an error.', 'Serverul local a raportat o eroare.'],
  ['Redirects are not permitted on local-only requests.', 'Redirecționările nu sunt permise pentru cererile locale.'],
  ['The gateway sent an unreadable stream frame.', 'Nu s-a putut citi un fragment din fluxul de date.'],
  ['The gateway sent an unreadable reasoning frame.', 'Nu s-a putut citi starea procesului de raționament.'],
  ['The gateway sent an unreadable telemetry frame.', 'Nu s-au putut citi datele de telemetrie.'],
  ['Stream frame too large.', 'Un fragment din fluxul de date este prea mare.'],
  ['The response stream ended before completion.', 'Transmiterea răspunsului s-a întrerupt înainte de finalizare.'],
  ['The gateway response timed out.', 'A expirat timpul de așteptare a răspunsului de la serverul local.'],
  ['Could not reach the local gateway.', 'Conectarea la serverul local a eșuat.'],
  ['Failed to fetch', 'Conectarea la serverul local a eșuat.'],
  ['Could not load gateway settings.', 'Setările serverului local nu au putut fi încărcate.'],
  ['Could not load benchmark suite.', 'Suita de teste nu a putut fi încărcată.'],
  ['Could not load recorded runs.', 'Rulările înregistrate nu au putut fi încărcate.'],
  ['PDF report generation failed. A local Chromium-based browser is required.', 'Generarea raportului PDF a eșuat.'],
  ['Run failed.', 'Rularea a eșuat.'],
  ['Comparison failed.', 'Comparația a eșuat.'],
  ['The gateway returned an unreadable run list.', 'Lista rulărilor primită de la server nu poate fi citită.'],
  ['The gateway returned an unreadable comparison.', 'Comparația primită de la server nu poate fi citită.'],
  ['The gateway returned unreadable settings data.', 'Setările primite de la server nu pot fi citite.'],
  ['The gateway returned unreadable benchmark suite data.', 'Suita de teste primită de la server nu poate fi citită.'],
  ['The gateway returned an unreadable benchmark plan.', 'Planul de testare primit de la server nu poate fi citit.'],
  ['The dry-run plan could not be created.', 'Planul de simulare nu a putut fi creat.'],
  ['Unsupported report format.', 'Format de raport neacceptat.'],
  ['Report generation failed.', 'Generarea raportului a eșuat.'],
])

export function errorText(message: string, language: Language): string {
  if (language === 'en') return message
  const http = /^(?:The g|G)ateway returned HTTP (\d{3})\.$/.exec(message)
  if (http) return `Serverul local a răspuns cu codul HTTP ${http[1]}.`
  if (message.startsWith('Blocked gateway request:')) {
    return 'Cererea a fost blocată. Sunt permise doar adrese locale validate.'
  }
  return errors.get(message) ?? 'Cererea nu a putut fi procesată.'
}

// Provider probes return diagnostic codes, not the generation error messages above.
const probeErrors = new Map([
  ['timeout', 'timp de așteptare depășit'],
  ['backend_unreachable', 'furnizorul nu răspunde'],
  ['upstream_http_error', 'eroare HTTP la furnizor'],
  ['upstream_disconnected', 'conexiune întreruptă'],
  ['malformed_response', 'răspuns nevalid'],
  ['blocked_destination', 'destinație blocată'],
  ['redirect_blocked', 'redirecționare blocată'],
  ['internal_error', 'eroare internă'],
])

export function probeError(code: string, language: Language): string {
  return language === 'ro' ? probeErrors.get(code) ?? code : code
}
