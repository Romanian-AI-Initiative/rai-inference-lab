# Authentication — GitHub OAuth (implemented, not deployed)

> **Status: implemented on the `feature/github-oauth` branch for founder
> review — not pushed, not deployed.** The default deployment remains the
> existing shared **HTTP Basic Auth** fallback. GitHub OAuth becomes active
> only when `RAI_AUTH_MODE` is explicitly set to `github` or `github-basic`.
> No real GitHub credentials were requested, no live OAuth was performed and
> no GitHub organisation settings were changed.

## Goals and access model

- Individual sign-in through a **GitHub OAuth App** using the standard
  server-side **authorization-code flow** (`read:org` scope).
- Access is granted only to GitHub accounts whose **authenticated GitHub API
  membership** in the configured organisation (default
  `Romanian-AI-Initiative`) is `state: active` with role `member` or `admin`.
  Public profile data, user-supplied organisation names and proxy headers are
  never trusted.
- The OAuth access token stays **server-side in memory**; it is never sent to
  the browser, written to logs, baked into the image or persisted. The browser
  only receives an opaque HttpOnly session cookie and a session-bound CSRF
  token.
- The loopback-only gateway, disabled inference, `off` providers and all
  existing Docker hardening (non-root, read-only rootfs, dropped capabilities,
  memory/CPU/PID limits, no published host ports) are unchanged.

## Authentication modes

| `RAI_AUTH_MODE` | Behaviour |
| --- | --- |
| `basic` *(default)* | Unchanged deployment: nginx HTTP Basic Auth on static and `/api/*` routes; no OAuth routes and no session requirement in the gateway. **Fallback.** |
| `github-basic` | Staged rollout: nginx Basic Auth **and** a valid GitHub OAuth session (static via `auth_request`, API via gateway middleware). Login page/callback require Basic Auth first. |
| `github` | GitHub OAuth only: no shared Basic prompt; static content is gated by nginx `auth_request`, every `/api/*` route is gated by the gateway's session middleware. |

The mode is selected by `RAI_AUTH_MODE` (case-insensitive) and rendered into
nginx by the container entrypoint from `deploy/nginx-auth/*.conf`.

## Architecture

```text
Browser ── HTTPS ──▶ Coolify Traefik (TLS) ──▶ nginx :8080 (container)
                                                │
   GET / , /assets/*, /index.html, …            │  static locations
     └─ include github-static.conf              │
          auth_request /_rai_auth ──────────────┼──▶ gateway GET /api/auth/verify
            200 → serve static                 │      (validates __Host-rai_session cookie,
            401 → 302 /api/auth/login?error=…   │       expiry, GitHub membership TTL)
            403 → 302 /api/auth/login?error=…   │
                                                │
   GET /api/auth/login                          │  served by gateway (unauthenticated,
   GET /api/auth/github/start                   │  CSP/security headers, no scripts)
   GET /api/auth/github/callback                │
   GET /api/auth/session                        │
   POST /api/auth/logout  (session + CSRF)      │
                                                │
   /api/* (everything else) ────────────────────┼──▶ gateway 127.0.0.1:8787
                                                  1. Host header must be loopback
                                                  2. Origin allowlist (public origin)
                                                  3. authService.authenticateRequest():
                                                     session cookie, expiry, membership
                                                     revalidation, Origin + X-RAI-CSRF
                                                     on unsafe methods
                                                  4. existing route handling (inference
                                                     gate, limits, timeouts, records)
```

The gateway enforces the session itself on every non-auth API route in both
`github` and `github-basic` modes. nginx `auth_request` only gates static
frontend files for browser navigations. There is therefore **no bypass** by
calling `/api/*` directly: the request still passes the gateway's session,
Origin and CSRF checks. `X-Forwarded-User`, `X-Auth-Request-User`,
`X-Forwarded-Email` and similar headers are ignored; only the signed opaque
session ID in the `__Host-rai_session` cookie is used.

### OAuth login flow

1. `GET /api/auth/login` renders a script-free sign-in page (error messages,
   organisation name, "Sign in with GitHub" link).
2. `GET /api/auth/github/start` creates a random 192-bit state value with an
   issue timestamp, stores it in the HttpOnly `__Host-rai_oauth_state` cookie
   (`Secure; SameSite=Lax; Path=/; Max-Age=600`) and redirects to
   `https://github.com/login/oauth/authorize` with `client_id`,
   `redirect_uri=https://<RAI_PUBLIC_ORIGIN>/api/auth/github/callback`,
   `scope=read:org`, `state` and `allow_signup=false`.
3. `GET /api/auth/github/callback` clears the single-use state cookie and
   requires the query `state` to equal the cookie state (timing-safe compare)
   and to be at most 10 minutes old (plus 60 s clock skew). The authorization
   code is exchanged server-side at `https://github.com/login/oauth/access_token`
   with the client secret.
4. The gateway calls `GET https://api.github.com/user` with the token to
   establish the GitHub user id/login, then
   `GET https://api.github.com/user/memberships/orgs/{RAI_AUTH_GITHUB_ORG}` to
   verify active membership and role. Every non-active or unknown result is
   denied.
5. On success, a random 256-bit session id and CSRF token are generated and
   stored in memory. The browser receives:
   - `__Host-rai_session=<id>; Path=/; Max-Age=<session TTL>; Secure; HttpOnly; SameSite=Lax`
   - `__Host-rai_csrf=<token>; Path=/; Max-Age=<session TTL>; Secure; SameSite=Lax` (readable by same-origin JS)
   and is redirected to `/`.
6. `POST /api/auth/logout` requires the exact public `Origin` header and
   `X-RAI-CSRF: <token>`, deletes the session, clears both cookies and returns
   `{"loggedOut":true}`. The SPA's "Sign out" button calls this endpoint.
7. `GET /api/auth/session` returns authenticated account metadata
   (`login`, `expiresAt`, `csrfToken`) for same-origin UI state; it never
   returns the GitHub access token.

### Membership verification and failure handling

- Scope: `read:org` only (minimum needed to read private organisation
  membership). No `repo`, `user:email` or other scopes are requested.
- Membership source: `GET /user/memberships/orgs/{org}` authenticated with the
  user's OAuth token. User-controllable profile fields or organisation names in
  requests are never consulted. `RAI_AUTH_GITHUB_ORG` is a validated
  operator-configured env value (default `Romanian-AI-Initiative`).
- `state: active` + role `member`/`admin` → allowed.
- `state: pending`, any other state, unexpected role, HTTP 404 → denied
  (`membership_required`), session not created / destroyed.
- HTTP 401 from GitHub (revoked/expired token) → session destroyed, user must
  sign in again (`unauthenticated`).
- HTTP 403/429, 5xx, timeout, network error, malformed JSON → **fail closed**:
  API requests receive `503 auth_unavailable`; nginx `auth_request` receives
  `403` with `X-RAI-Auth-Error: auth_unavailable` and redirects the browser to
  the sign-in page with an "unavailable" message. The session is kept so the
  next request retries, but access is never granted during the outage.
- Membership is re-verified when `now - lastVerifiedAt >= RAI_AUTH_MEMBERSHIP_TTL_SECONDS`
  (default 300 s, bounds 30–3600). Revoked or pending membership therefore
  removes access within that window (and immediately on the next request after
  the TTL). Session absolute lifetime is `RAI_AUTH_SESSION_TTL_SECONDS`
  (default 28800 s / 8 h, bounds 300–86400); expired sessions are rejected and
  cookies cleared.

### CSRF and request-origin protection

- Cookies are `SameSite=Lax`, `Secure`, `Path=/`, no `Domain`, with the
  `__Host-` prefix.
- Every state-changing API request (`POST`/`PUT`/`PATCH`/`DELETE`) requires:
  1. `Origin` exactly equal to the configured public origin (missing or
     different origins are rejected with `403 forbidden_origin`), and
  2. `X-RAI-CSRF` exactly equal to the session-bound token (timing-safe
     compare; rejected with `403 csrf_invalid`).
- The existing gateway Origin allowlist, Host-header loopback check, JSON
  content-type guard, body-size limit, inference gate and timeouts remain in
  force. CORS preflights never carry session data.
- Logout uses the same Origin + CSRF checks when a session exists.

### Logging, secrets and browser exposure

- GitHub client ID, client secret and OAuth tokens come only from Coolify
  runtime environment variables. The client secret is never returned in error
  messages, logs, HTML or JSON; the access token is stored only in the
  gateway's in-memory session store.
- Gateway logs record only safe event names and reason codes
  (`auth_callback_ok`, `auth_callback_denied reason=…`, `auth_logout`, …).
  nginx access logs use a `rai_safe` format that logs `$uri` **without query
  strings**, so OAuth codes and state values never appear in logs.
- The browser receives only `login`, expiry and CSRF token through
  `/api/auth/session`; no token, code or secret is placed in JavaScript, HTML
  or the static build. The sign-in page is static HTML with no scripts and the
  same CSP/security headers as the frontend.
- Public exposure of internal endpoints is blocked at nginx:
  `/api/internal/health` and `/api/auth/verify` return 404 publicly (used only
  by loopback/internal nginx locations).

## GitHub OAuth App setup (founder action — not performed)

Perform this only after approving the OAuth rollout. Do not modify
organisation-wide authentication settings.

1. As an owner of the `Romanian-AI-Initiative` GitHub organisation, open
   **Organisation Settings → Developer settings → OAuth Apps → New OAuth App**
   (an organisation-owned app is recommended; a personal OAuth App works but
   is tied to one maintainer).
2. Fill in:
   - **Application name:** `RAI Inference Lab`
   - **Homepage URL:** `https://<your-domain>`
   - **Authorization callback URL:** `https://<your-domain>/api/auth/github/callback`
     — this must match `RAI_PUBLIC_ORIGIN` + `/api/auth/github/callback` exactly
     (scheme, host, port, no trailing slash).
3. Register the application, copy the **Client ID**, and generate a **Client
   secret**.
4. If the organisation has "OAuth App access restrictions" enabled, an
   organisation owner must approve the new OAuth App for the organisation so
   members can authorise it. This is an organisation action and was not done
   here.
5. Store **Client ID** and **Client secret** in Coolify only (see below). Never
   commit them. The OAuth App requests only the `read:org` scope.

## Coolify configuration

Keep the current Basic Auth deployment running until GitHub OAuth is
independently verified and explicitly approved.

### Staged rollout (`github-basic`)

1. Add environment variables to the existing Coolify resource (Docker Compose
   resource, same repository/resource, no new infrastructure):
   - `RAI_AUTH_MODE=github-basic`
   - `RAI_AUTH_GITHUB_CLIENT_ID=<client id>`
   - `RAI_AUTH_GITHUB_CLIENT_SECRET=<client secret>` — mark as secret
   - `RAI_AUTH_GITHUB_ORG=Romanian-AI-Initiative` (optional, default)
   - keep `RAI_PUBLIC_ORIGIN=https://<your-domain>` unchanged (must match the
     callback URL origin)
   - keep `RAI_BASIC_AUTH_USER` / `RAI_BASIC_AUTH_PASSWORD` set
   - optional: `RAI_AUTH_SESSION_TTL_SECONDS` (default 28800),
     `RAI_AUTH_MEMBERSHIP_TTL_SECONDS` (default 300)
2. Deploy. Both the shared Basic credential and a per-user GitHub session are
   now required. If the container starts with missing credentials it exits
   fail-closed.
3. Verify: sign-in page loads after Basic Auth; `Sign in with GitHub` completes
   and shows "Signed in as <login>"; non-members receive the access-denied
   message; sign-out returns to the sign-in page; API calls without a session
   return 401.

### Switch to OAuth-only (`github`) — after approval

1. Set `RAI_AUTH_MODE=github` in Coolify. `RAI_BASIC_AUTH_USER` and
   `RAI_BASIC_AUTH_PASSWORD` are no longer required and may be removed.
2. Keep `RAI_PUBLIC_ORIGIN`, GitHub client credentials and org unchanged.
3. Redeploy and re-verify. Inference, providers, resource limits, networks and
   the read-only filesystem remain unchanged (`compose.yaml` pins them).

### Environment variables (auth)

| Variable | Required | Notes |
| --- | --- | --- |
| `RAI_AUTH_MODE` | No (default `basic`) | `basic`, `github` or `github-basic`. |
| `RAI_BASIC_AUTH_USER` / `RAI_BASIC_AUTH_PASSWORD` | `basic` and `github-basic` | Existing Basic Auth credentials; password ≥ 16 chars. |
| `RAI_AUTH_GITHUB_CLIENT_ID` | `github` and `github-basic` | OAuth App Client ID (not secret). |
| `RAI_AUTH_GITHUB_CLIENT_SECRET` | `github` and `github-basic` | OAuth App Client secret — Coolify secret, ≥ 16 visible ASCII chars, never in Git. |
| `RAI_AUTH_GITHUB_ORG` | No (default `Romanian-AI-Initiative`) | Validated GitHub organisation login. |
| `RAI_AUTH_SESSION_TTL_SECONDS` | No (default `28800`) | 300–86400. |
| `RAI_AUTH_MEMBERSHIP_TTL_SECONDS` | No (default `300`) | 30–3600. |
| `RAI_PUBLIC_ORIGIN` | Yes | Exact public HTTPS origin; also the OAuth callback origin. |

## Rollback procedure

- **Fast rollback (no code change):** in Coolify set `RAI_AUTH_MODE=basic`
  (ensure `RAI_BASIC_AUTH_USER` / `RAI_BASIC_AUTH_PASSWORD` are present) and
  redeploy. The entrypoint regenerates the Basic Auth htpasswd, nginx selects
  `basic-server.conf`, the gateway disables OAuth routes/session enforcement,
  and the previous Basic Auth deployment is restored. Existing sessions are
  discarded when the container restarts.
- **Full rollback:** redeploy the last verified `main` commit
  (`9064c1672fd32e18975f50464f0dbcae4c71ea4c`, before this feature branch).
  There are no database migrations, persistent volumes or stored sessions to
  revert.
- **Credential compromise:** delete/regenerate the OAuth App client secret in
  GitHub, update the Coolify secret and redeploy, restart the container to
  discard all in-memory sessions, and rotate the Basic Auth password if
  `github-basic` is in use.

## Error codes and user-facing messages

| Situation | API response | Browser page |
| --- | --- | --- |
| No / expired session | `401 unauthenticated` (JSON) | redirect `/api/auth/login?error=session_required` |
| Not an active org member (or pending) | `403 membership_required` | `?error=membership_required` |
| GitHub token revoked/expired | `401 unauthenticated` (session destroyed) | `?error=session_required` |
| GitHub API outage/rate limit/misconfigured scope | `503 auth_unavailable` (retryable) | `?error=auth_unavailable` |
| Invalid/expired/replayed OAuth state | callback redirects to login | `?error=invalid_state` |
| Token exchange/user lookup failure | callback redirects to login | `?error=oauth_failed` / `?error=auth_unavailable` |
| User denied GitHub authorisation | callback redirects to login | `?error=access_denied` |
| Missing/incorrect CSRF token | `403 csrf_invalid` (JSON) | — |
| Missing/wrong Origin on unsafe request | `403 forbidden_origin` (JSON) | — |

The sign-in page maps these codes to fixed English messages; it never reflects
arbitrary query input into HTML.

## Tests

- `tests/auth.test.ts` (15 tests): config validation, cookie/session helpers,
  sign-in page escaping/CSP parity, OAuth start URL and state cookie, state
  validation (missing/mismatch/expired/provider error), successful login with
  secure cookies and no token leakage in body/logs/settings, protected API +
  internal health, Host/Origin/proxy-header spoofing negatives, CSRF/Origin
  enforcement, logout, membership denials (pending/missing/unknown role/401/
  503), membership revalidation revocation + outage fail-closed/recovery +
  token rejection, session expiry and `/api/auth/verify` nginx contract,
  methods/unknown routes, and unchanged Basic-mode behaviour.
- `tests/authClient.test.ts` (5 tests): session payload parsing, CSRF token
  recall/cookie fallback, `fetchAuthSession` success/404/malformed/network
  failure, `logoutAuth` CSRF header and failure handling.
- `tests/deploymentConfig.test.ts`: nginx auth-mode snippets, `auth_request`
  wiring, safe access-log format, blocked internal endpoints, Compose auth env
  pass-through, entrypoint fail-closed checks and Dockerfile runtime contents.
- `scripts/browser-e2e.mjs`: new browser scenario verifies the signed-in
  header label, sign-out button, CSRF header on logout, origin header and
  post-logout state, plus the base-model Text Completion workspace (24/24 scenarios total).
- Container smoke (local Docker): basic fallback, `github` and `github-basic`
  modes start healthy; unauthenticated static routes redirect to sign-in;
  unauthenticated API routes return 401; internal endpoints are blocked
  publicly; only `127.0.0.1:8787` and `0.0.0.0:8080` listen; no secrets or OAuth
  codes appear in logs; missing credentials/mode/inference-approval exit 1.

## Residual limitations

- Sessions are in-memory only: a container restart/deploy signs everyone out;
  the deployment assumes a single replica (as today).
- No per-user audit log, application-level rate limiting or additional MFA
  beyond GitHub's own controls; protect Coolify admin access and who can
  approve the OAuth App.
- Membership revocation is enforced on login and every revalidation TTL
  (default 5 minutes), not instantly on an already-open request.
- Availability depends on GitHub's API; outages fail closed (503/redirect with
  clear message) rather than granting access.
- The sign-in/error page is English-only; the main UI remains Romanian/English.
- OAuth App client secret is a long-lived credential held in Coolify; rotate
  per policy. No refresh tokens or token persistence exist.
