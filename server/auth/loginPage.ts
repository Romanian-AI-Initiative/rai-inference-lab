import { PREVIEW_SECURITY_HEADERS } from '../../vite.headers.ts'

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

const ERROR_MESSAGES: Record<string, string> = {
  session_required: 'Your session has ended or is missing. Sign in with GitHub to continue.',
  membership_required:
    'Access denied. Your GitHub account is not an active member of the authorised organisation.',
  auth_unavailable:
    'GitHub membership verification is temporarily unavailable. Please try again shortly.',
  invalid_state: 'Sign-in could not be verified because the request expired or was invalid. Please try again.',
  oauth_failed: 'GitHub sign-in could not be completed. Please try again.',
  access_denied: 'Access denied.',
}

export function loginErrorMessage(code: string | null | undefined): string | null {
  if (typeof code !== 'string') return null
  return Object.hasOwn(ERROR_MESSAGES, code) ? (ERROR_MESSAGES[code] ?? null) : null
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function renderLoginPage(errorCode: string | null | undefined, org: string): string {
  const message = loginErrorMessage(errorCode)
  const orgLabel = escapeHtml(org)
  const alert = message === null ? '' : `<p class="alert" role="alert">${escapeHtml(message)}</p>`
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>Sign in · RAI Inference Lab</title>
    <style>
      :root { color-scheme: dark; }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 24px;
        background: #05070f;
        color: #e2e8f0;
        font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
      }
      main {
        width: min(100%, 460px);
        padding: 32px;
        border: 1px solid rgba(148, 163, 184, 0.22);
        border-radius: 16px;
        background: rgba(15, 23, 42, 0.72);
      }
      h1 { margin: 0 0 8px; font-size: 22px; }
      p { margin: 0 0 18px; line-height: 1.55; color: #94a3b8; font-size: 14px; }
      .alert {
        padding: 12px 14px;
        border: 1px solid rgba(251, 191, 36, 0.45);
        border-radius: 10px;
        background: rgba(251, 191, 36, 0.08);
        color: #fde68a;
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
      .signin:focus-visible { outline: 3px solid #a5f3fc; outline-offset: 2px; }
      small { display: block; margin-top: 16px; color: #64748b; font-size: 12px; line-height: 1.5; }
    </style>
  </head>
  <body>
    <main>
      <h1>RAI Inference Lab</h1>
      <p>This preview is restricted to verified members of the <strong>${orgLabel}</strong> GitHub organisation.</p>
      ${alert}
      <a class="signin" href="/api/auth/github/start">Sign in with GitHub</a>
      <small>Sign-in uses GitHub OAuth (read-only organisation membership check). Your GitHub access token is never exposed to the browser.</small>
    </main>
  </body>
</html>
`
}
