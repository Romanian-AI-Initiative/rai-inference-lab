import { readFileSync } from 'node:fs'
import { languageCookie, savedLanguage, type Language } from '../../src/lib/languageCookie.ts'
import { PREVIEW_SECURITY_HEADERS } from '../../vite.headers.ts'

// The static asset routes require sign-in. Embed local artwork without opening a public route.
const welcome = readFileSync(new URL('../branding/welcome.webp', import.meta.url)).toString('base64')
const welcomeRo = readFileSync(new URL('../branding/welcome-ro.webp', import.meta.url)).toString('base64')
const favicon = readFileSync(new URL('../branding/favicon.png', import.meta.url)).toString('base64')
const appIcon = readFileSync(new URL('../branding/app-icon.png', import.meta.url)).toString('base64')

/**
 * Server-rendered sign-in/error page for the GitHub OAuth deployment mode.
 * Static HTML with no scripts, no external resources and no user-controlled
 * markup: error codes are mapped to fixed strings. CSP and security headers
 * match the frontend preview headers.
 */
export const AUTH_PAGE_HEADERS: Record<string, string> = {
  ...PREVIEW_SECURITY_HEADERS,
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
}

const ERROR_MESSAGES = {
  membership_required:
    'Access denied. Your GitHub account is not an active member of the authorised organisation.',
  auth_unavailable:
    'GitHub membership verification is temporarily unavailable. Please try again shortly.',
  invalid_state: 'Sign-in could not be verified because the request expired or was invalid. Please try again.',
  oauth_failed: 'GitHub sign-in could not be completed. Please try again.',
  access_denied: 'Access denied.',
}

const RO_ERRORS: typeof ERROR_MESSAGES = {
  membership_required: 'Acces refuzat. Contul tău GitHub nu este membru activ al organizației autorizate.',
  auth_unavailable: 'Momentan nu putem verifica apartenența la organizația GitHub. Încearcă din nou în câteva momente.',
  invalid_state: 'Cererea de autentificare a expirat sau nu este validă. Încearcă din nou.',
  oauth_failed: 'Autentificarea cu GitHub nu a putut fi finalizată. Încearcă din nou.',
  access_denied: 'Acces refuzat.',
}

const SESSION_NOTICES = {
  en: 'Your session is no longer active. Sign in again with GitHub to continue.',
  ro: 'Sesiunea ta nu mai este activă. Autentifică-te din nou cu GitHub pentru a continua.',
}

export function loginErrorMessage(code: string | null | undefined, language: Language = 'en'): string | null {
  if (typeof code !== 'string' || !Object.hasOwn(ERROR_MESSAGES, code)) return null
  return (language === 'ro' ? RO_ERRORS : ERROR_MESSAGES)[code as keyof typeof ERROR_MESSAGES]
}

export function loginLanguage(params: URLSearchParams, cookie?: string) {
  const choice = params.get('lang')
  if (choice === 'ro' || choice === 'en') return { language: choice as Language, cookie: languageCookie(choice) }
  return { language: savedLanguage(cookie) ?? 'ro', cookie: undefined }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function renderLoginPage(
  errorCode: string | null | undefined,
  org: string,
  language: Language = 'en',
  staleSession = false,
): string {
  const ro = language === 'ro'
  const message = loginErrorMessage(errorCode, language)
  const sessionNotice = errorCode === 'session_required' && staleSession ? SESSION_NOTICES[language] : null
  const suffix = (message !== null || sessionNotice !== null) && errorCode ? `&amp;error=${encodeURIComponent(errorCode)}` : ''
  const orgLabel = escapeHtml(org)
  const alert =
    sessionNotice !== null
      ? `<p class="notice" role="status">${escapeHtml(sessionNotice)}</p>`
      : message !== null
        ? `<p class="alert" role="alert">${escapeHtml(message)}</p>`
        : ''

  return `<!doctype html>
<html lang="${language}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <link rel="icon" sizes="32x32" type="image/png" href="data:image/png;base64,${favicon}" />
    <link rel="apple-touch-icon" sizes="180x180" href="data:image/png;base64,${appIcon}" />
    <title>${ro ? 'Autentificare · RAI Laborator de Inferență' : 'Sign in · RAI Inference Lab'}</title>
    <style>
      :root { color-scheme: dark; }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        overflow-wrap: anywhere;
        place-items: center;
        padding: 24px;
        background: #05070f;
        color: #e2e8f0;
        font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
      }
      main {
        width: min(100%, 460px);
        padding: clamp(16px, 5vw, 32px);
        border: 1px solid rgba(148, 163, 184, 0.22);
        border-radius: 16px;
        background: #07101f;
      }
      nav { display: flex; justify-content: end; gap: 4px; margin-bottom: 8px; }
      nav a { color: #cbd5e1; padding: 8px 12px; font-size: 13px; font-weight: 600; text-decoration: none; border-radius: 8px; }
      nav a[aria-current] { background: #103347; color: #67e8f9; }
      h1 { margin: 0 0 18px; }
      h1 img { display: block; width: 100%; height: auto; }
      p { margin: 0 0 18px; line-height: 1.55; color: #94a3b8; font-size: 14px; }
      .alert {
        padding: 12px 14px;
        border: 1px solid rgba(251, 191, 36, 0.45);
        border-radius: 10px;
        background: rgba(251, 191, 36, 0.08);
        color: #fde68a;
      }
      .notice {
        padding: 11px 14px;
        border: 1px solid rgba(148, 163, 184, 0.28);
        border-radius: 10px;
        background: rgba(148, 163, 184, 0.07);
        color: #cbd5e1;
        font-size: 13px;
      }
      .signin {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 100%;
        min-height: 44px;
        border-radius: 10px;
        background: #22d3ee;
        color: #041016;
        font-weight: 700;
        font-size: 14px;
        text-decoration: none;
      }
      a:focus-visible { outline: 3px solid #a5f3fc; outline-offset: 2px; }
      small { display: block; margin-top: 16px; color: #94a3b8; font-size: 12px; line-height: 1.5; }
    </style>
  </head>
  <body>
    <main>
      <nav aria-label="${ro ? 'Limbă' : 'Language'}">
        <a lang="ro" aria-label="Română" href="?lang=ro${suffix}"${ro ? ' aria-current="true"' : ''}>RO</a>
        <a lang="en" aria-label="English" href="?lang=en${suffix}"${ro ? '' : ' aria-current="true"'}>EN</a>
      </nav>
      <h1><img src="data:image/webp;base64,${ro ? welcomeRo : welcome}" width="1042" height="816" alt="${ro ? 'RAI — Laborator de Inferență. Inițiativa Română pentru Inteligență Artificială. Testează. Rulează. Evaluează. Construiește.' : 'RAI Inference Lab'}" /></h1>
      <p>${ro
        ? `Această versiune de previzualizare este disponibilă doar membrilor verificați ai organizației <strong>${orgLabel}</strong> de pe GitHub.`
        : `This preview is restricted to verified members of the <strong>${orgLabel}</strong> GitHub organisation.`}</p>
      ${alert}
      <a class="signin" href="/api/auth/github/start">${ro ? 'Autentifică-te cu GitHub' : 'Sign in with GitHub'}</a>
      <small>${ro
        ? 'Autentificarea folosește GitHub OAuth doar pentru a verifica dacă faci parte din organizație. Tokenul tău de acces GitHub nu este transmis niciodată browserului.'
        : 'Sign-in uses GitHub OAuth (read-only organisation membership check). Your GitHub access token is never exposed to the browser.'}</small>
      <small>${ro
        ? 'O contribuție independentă la Inițiativa Română de IA — nu este o versiune oficială.'
        : 'An independent contribution to the Romanian AI Initiative — not an official release.'}</small>
    </main>
  </body>
</html>
`
}
