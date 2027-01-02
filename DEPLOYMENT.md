# Deployment — CPU-only Coolify preparation

> **Status: prepared for founder deployment review — not deployed.**
> This repository now includes an optional, inference-disabled container
> deployment recipe for a single existing CPU-only VPS managed by Coolify.
> Nothing has been pushed, deployed or provisioned. Live inference stays
> disabled and no model provider is configured.

## Proposed architecture

```text
Internet (HTTPS)
   │
   ▼
Coolify reverse proxy (Traefik) ── TLS termination, Let's Encrypt certificate
   │  private per-resource Docker network (no shared app network)
   ▼
Single application container (non-root, read-only root filesystem)
   ├─ nginx :8080  ── public-facing ingress
   │    • serves the built static frontend (dist/)
   │    • HTTP Basic Auth on every route except /healthz and the
   │      loopback-only internal gateway health probe
   │    • CSP + security headers (parity with vite.headers.ts)
   │    • proxies /api/* to 127.0.0.1:8787 with Host rewritten to loopback
   │    • no access to other NovaTech applications
   │
   └─ Node gateway 127.0.0.1:8787  ── loopback only, never publicly exposed
        • private host relay discovery only via read-only /run/rai-ollama socket
        • generation disabled (pinned in compose.yaml and on the host relay)
        • direct HTTP providers off: RAI_GATEWAY_OLLAMA_URL=off, RAI_GATEWAY_LMSTUDIO_URL=off
        • no connection to Bestia, no external provider URLs, no model weights
```

- **Production frontend serving:** the Vite development server is not used in
  production. `npm run build` produces the static bundle; nginx serves it with
  the documented security headers.
- **Private gateway networking:** the gateway keeps its fixed `127.0.0.1`
  loopback binding inside the container and is reachable only through nginx in
  the same container. No host port or Docker network exposes port 8787.
- **HTTPS termination:** Coolify's Traefik proxy terminates TLS and forwards to
  the container's only exposed port, 8080.
- **Isolation:** one Coolify resource, one compose project, one dedicated bridge
  network (`rai-lab-internal`). Nothing is attached to existing NovaTech
  applications or networks. No paid infrastructure is introduced.

## Files added or changed

| File | Purpose |
| --- | --- |
| `Dockerfile` | Multi-stage build: `npm ci && npm run build`, then a minimal non-root runtime with nginx + Node (no runtime npm dependencies). Only port 8080 is exposed. |
| `compose.yaml` | Coolify/Docker Compose recipe: no published host ports, `expose: 8080`, read-only rootfs, tmpfs `/tmp`, `cap_drop: ALL`, `no-new-privileges`, 256 MB / 0.5 CPU / 128 PID limits, health check, dedicated network, discovery-only private host relay socket (`/run/rai-ollama` read-only, `create_host_path:false`, required `RAI_RELAY_CLIENT_GID`), generation and direct providers pinned off. |
| `deploy/nginx.conf` | Production ingress: Basic Auth, static serving, `/api/` proxy to `127.0.0.1:8787`, Host rewrite, Origin pass-through, streaming-safe proxy settings, `/healthz`, loopback-only `/internal/gateway-health`. |
| `deploy/security-headers.conf` | CSP and security headers, parity-tested against `vite.headers.ts`. |
| `deploy/docker-entrypoint.sh` | Fail-closed startup: validates `RAI_PUBLIC_ORIGIN` (canonical https origin), Basic Auth credentials, second inference approval gate; generates htpasswd and runtime deployment config on tmpfs; supervises gateway + nginx and forwards signals. |
| `deploy/healthcheck.sh` | Container health check (nginx liveness + gateway readiness via loopback-only probe). |
| `deploy/env.example` | Placeholder environment reference for Coolify (no real credentials). |
| `.dockerignore`, `.gitattributes` | Build-context hygiene and LF line endings for Linux container files. |
| `src/lib/networkBoundary.ts`, `src/lib/directTransport.ts` | Opt-in deployment-origin support (see below). Default local behaviour unchanged. |
| `public/rai-deploy-config.js`, `index.html` | Runtime deployment config script; ships with deployment mode disabled (`null`). |
| `server/config.ts` | New optional `RAI_GATEWAY_PUBLIC_ORIGIN` (exact https origin); when set, replaces the default loopback origin list and is validated strictly. |
| `tests/deploymentConfig.test.ts` | Regression tests for deployment origin, runtime config, gateway origin handling and static deployment hardening. |
| `AUTHENTICATION.md` | GitHub OAuth authentication design, OAuth App setup, Coolify rollout/rollback and security model. |
| `COOLIFY-PRIVATE-SOCKET.md` | Founder-review runbook for the discovery-only private relay socket Compose integration, Coolify variables, verification and rollback. |
| `server/auth/*`, `server/config.ts`, `server/gateway.ts`, `server/errors.ts` | Optional GitHub OAuth authorization-code flow, session store, membership verification, CSRF/Origin enforcement and login page. |
| `deploy/nginx-auth/*`, `deploy/nginx.conf`, `deploy/docker-entrypoint.sh` | Mode-selected authentication snippets (`basic` default, `github`, `github-basic`), `auth_request` static gating and safe access logs. |
| `src/lib/authClient.ts`, `src/lib/useAuthSession.ts`, `src/components/TopHeader.tsx` | Same-origin session status, CSRF header on state-changing requests, signed-in label and sign-out control. |
| `tests/auth.test.ts`, `tests/authClient.test.ts`, `tests/deploymentConfig.test.ts` | OAuth/session/negative-security tests and deployment hardening tests. |
| `DEPLOYMENT.md`, `AUTHENTICATION.md`, `README.md`, `LIMITATIONS.md`, `SECURITY.md`, `ARCHITECTURE.md`, `.env.example`, `deploy/env.example` | Documentation and environment reference updates. |

## Security model and the opt-in deployment origin

The original application is deliberately loopback-only: the gateway rejects any
non-loopback `Host`/`Origin`, provider URLs must be loopback, and the browser
client refuses to call `/api/*` unless the document origin is a loopback
`http://…` origin. A browser visiting a public HTTPS domain can therefore never
use the API without an explicit deployment bridge. That is why the deployment
adds a narrowly scoped, **opt-in** same-origin deployment mode:

- **Client:** `public/rai-deploy-config.js` ships with
  `globalThis.__RAI_DEPLOYMENT_CONFIG__ = null` (deployment mode disabled, exact
  previous loopback-only behaviour). The container entrypoint replaces it on
  tmpfs with the single validated canonical `https://` origin from
  `RAI_PUBLIC_ORIGIN`. In deployment mode the client accepts only relative API
  paths on the allowed route list, resolved against the exact configured
  public origin. Absolute URLs, other origins, plain `http://` origins, paths,
  queries and credentials are rejected. Invalid/missing config fails closed.
- **Gateway:** `RAI_GATEWAY_PUBLIC_ORIGIN` accepts one canonical `https://`
  origin (validated with the same rules). When set and
  `RAI_GATEWAY_ALLOWED_ORIGINS` is unset, the default loopback origin list is
  **replaced** by that single public origin. When both are set, explicit
  loopback origins are added (used only for local container smoke tests).
  The gateway still binds `127.0.0.1` and still requires a loopback `Host`
  header; nginx rewrites `Host` to `127.0.0.1:8787` and passes the browser
  `Origin` header unchanged so the gateway's Origin allowlist remains enforced.
- **Transport:** the browser direct-transport helper accepts a configured
  deployment-origin `https://` URL only in browser runtimes; Node runtimes stay
  strictly loopback-only.
- **Default local use is unchanged:** no runtime config and no
  `RAI_GATEWAY_PUBLIC_ORIGIN` means the previous loopback-only rules apply
  exactly. Existing 398 tests still pass unchanged; 6 new tests cover the
  deployment mode.

This source change is a deliberate, reviewable widening of the network boundary
for deployment and requires founder approval as part of this review.

### Ingress and authentication

Two authentication modes are available; **the default is the existing Basic
Auth fallback**, and GitHub OAuth is opt-in and not yet approved for
deployment (full design, GitHub OAuth App setup, rollout and rollback in
[AUTHENTICATION.md](AUTHENTICATION.md)):

- `RAI_AUTH_MODE=basic` *(default, unchanged)* — all frontend files and
  `/api/*` routes require HTTP Basic Auth (`RAI_BASIC_AUTH_USER` /
  `RAI_BASIC_AUTH_PASSWORD`).
- `RAI_AUTH_MODE=github` — GitHub OAuth authorization-code flow restricted to
  verified active members of `Romanian-AI-Initiative`; static content is gated
  by nginx `auth_request` and every `/api/*` route is enforced by the gateway's
  session middleware. Per-user sessions, secure `__Host-` HttpOnly cookies,
  CSRF tokens, Origin checks, session expiry and periodic GitHub membership
  revalidation apply.
- `RAI_AUTH_MODE=github-basic` — staged verification mode requiring both Basic
  Auth and a GitHub OAuth session.

All modes share the following:

- `/healthz` is unauthenticated and returns only `ok` (liveness).
- `/internal/gateway-health` is unauthenticated but allowed only from
  `127.0.0.1` inside the container; requests through the proxy receive 403.
  Public requests to `/api/internal/health` and `/api/auth/verify` receive 404.
- The `Authorization` header is stripped before proxying to the gateway.
- Credentials (Basic Auth password and GitHub OAuth client secret) are provided
  only through Coolify environment variables, marked as secrets, and never
  stored in Git or the image. OAuth access tokens stay in gateway memory and
  are never sent to the browser or logs.
- The gateway's Settings payload reports `authenticationEnabled: true` in
  OAuth modes (false remains the Basic-mode value). Do not remove the ingress
  auth layer.

### Inference and providers

- `compose.yaml` enables **private host relay discovery only** through a
  read-only `/run/rai-ollama` socket bind (`bind.create_host_path:false`) and a
  required `RAI_RELAY_CLIENT_GID` supplemental group (verified host value `986`).
  It pins `RAI_GATEWAY_PRIVATE_OLLAMA=true`, the explicit approved allowlist
  `ollama:rai-150m-base:latest,ollama:rai-robaselm-125m-q5:latest`, bounded private limits/timeouts,
  `RAI_GATEWAY_ENABLE_INFERENCE=true`, `RAI_DEPLOY_ALLOW_INFERENCE=true`,
  direct provider URLs `off` and recording `false`. See
  [COOLIFY-PRIVATE-SOCKET.md](COOLIFY-PRIVATE-SOCKET.md).
- The entrypoint additionally refuses a truthy `RAI_GATEWAY_ENABLE_INFERENCE`
  unless `RAI_DEPLOY_ALLOW_INFERENCE=true` is also set (explicit approval gate).
- Private mode requires GitHub OAuth (`RAI_AUTH_MODE=github` or
  `github-basic`), organisation `Romanian-AI-Initiative` and a matching host
  GID. It fails closed otherwise.
- Even with the environment gate enabled, generation activation requires the
  separate host relay approval (`RAI_RELAY_ALLOW_GENERATION=true`), the
  generation-approval overlay, measured CPU/RAM sizing and a renewed security
  review — none of which is done here. `compose.ollama-review.yaml` is not part
  of production.
- There is no connection to Bestia, no provider container, no model weights and
  no outbound network dependency at runtime.

## Required Coolify settings

### Recommended: Docker Compose resource (limits are declarative)

1. **Resource type:** Docker Compose (Git repository
   `https://github.com/Romanian-AI-Initiative/rai-inference-lab`, branch `main`,
   compose file `/compose.yaml`, base directory `/`). Create it as a separate
   resource/project; do not attach it to existing NovaTech networks or apps.
2. **Domain:** assign the public HTTPS domain (for example
   `https://rai.example.com`) to the `app` service, port `8080`. The compose
   file declares Coolify's `SERVICE_FQDN_APP_8080` magic variable so Coolify
   wires its Traefik proxy to that port. Keep Coolify's HTTPS/Let's Encrypt
   enabled and force HTTPS redirects.
3. **Environment variables:** set the required variables below in Coolify and
   mark the password/secret as secrets (default mode `basic` needs
   `RAI_PUBLIC_ORIGIN`, `RAI_BASIC_AUTH_USER`, `RAI_BASIC_AUTH_PASSWORD`; GitHub
   OAuth variables are opt-in only — see [AUTHENTICATION.md](AUTHENTICATION.md)).
   Do not add build-time variables or credentials to the repository.
4. **Health check:** the compose health check is
   `/app/deploy/healthcheck.sh`. If Coolify asks for an HTTP health path, use
   `/healthz` on port `8080`.
5. **Resource limits:** already declared in `compose.yaml` (0.5 CPU, 256 MB,
   128 PIDs, read-only root filesystem, `cap_drop: ALL`,
   `no-new-privileges:true`). Keep them. The built image is ~253 MB.
6. **Storage:** no writable volume is needed while run recording is disabled.
   The reviewed `compose.yaml` declares one read-only bind mount of
   `/run/rai-ollama` for the host relay socket with `create_host_path:false`;
   do not add a Coolify UI persistent volume, mount the Docker socket or mount
   other host paths. Set `RAI_RELAY_CLIENT_GID=986` after confirming the host
   group mapping.
7. **Ports:** do not add host port mappings or a public port for 8787. The only
   container port is 8080, reached only by Coolify's proxy on the private
   network. If Coolify asks for "Ports Exposes", enter `8080`.
8. **Deploy**, then check the logs for `[rai-entrypoint] starting gateway`,
   `listening on http://127.0.0.1:8787` and `starting nginx ingress` without
   errors, and confirm the resource is healthy.

### Alternative: Dockerfile application

Coolify "Application" resource, Build Pack **Dockerfile** (`/Dockerfile`, base
directory `/`), Ports Exposes `8080`, domain set to the same HTTPS origin, health
check path `/healthz` port `8080`. Use the same environment variables. If the
platform does not apply compose resource limits, configure equivalent limits in
Coolify or prefer the Compose resource so the declared limits apply.

## Environment variables

| Variable | Required | Value / notes |
| --- | --- | --- |
| `RAI_PUBLIC_ORIGIN` | **Yes** | Exact canonical public HTTPS origin, e.g. `https://rai.example.com` (no path/query/credentials). Must match the Coolify domain. Drives the browser runtime config and gateway Origin allowlist. |
| `RAI_BASIC_AUTH_USER` | **Yes** for `basic` (default) and `github-basic` | 1–64 chars from `[A-Za-z0-9._-]`. Not required for OAuth-only `github` mode. |
| `RAI_BASIC_AUTH_PASSWORD` | **Yes** for `basic` (default) and `github-basic` | At least 16 characters; use a random secret, e.g. `openssl rand -base64 24`. Mark as secret in Coolify. |
| `RAI_AUTH_MODE` | **Yes for current private discovery** | Must be `github` (or existing `github-basic`) for private relay mode; private mode fails closed for `basic`. `basic` remains the legacy fallback only without private mode. See [AUTHENTICATION.md](AUTHENTICATION.md). |
| `RAI_RELAY_CLIENT_GID` | **Yes for current compose.yaml** | Verified host `rai-ollama-client` GID, `986` on the current VPS; confirms the read-only relay socket supplemental group. Never use GID `0` or a shared group; stop if Docker user namespace remapping differs. |
| `RAI_AUTH_GITHUB_CLIENT_ID` | `github` / `github-basic` only | GitHub OAuth App Client ID. |
| `RAI_AUTH_GITHUB_CLIENT_SECRET` | `github` / `github-basic` only | GitHub OAuth App Client secret; mark as secret in Coolify. |
| `RAI_AUTH_GITHUB_ORG` | No (default `Romanian-AI-Initiative`) | Verified organisation login; membership is checked through GitHub's authenticated API. |
| `RAI_AUTH_SESSION_TTL_SECONDS` | No (default `28800`) | Session lifetime, 300–86400 s. |
| `RAI_AUTH_MEMBERSHIP_TTL_SECONDS` | No (default `300`) | Membership revalidation interval, 30–3600 s. |
| `RAI_GATEWAY_ENABLE_INFERENCE`, `RAI_DEPLOY_ALLOW_INFERENCE` | Set by compose (`false`) | Do not override until explicitly approved; generation requires separate host relay and overlay approval. |
| `RAI_GATEWAY_OLLAMA_URL`, `RAI_GATEWAY_LMSTUDIO_URL` | Set by compose (`off`) | Direct HTTP providers stay off; private discovery uses only the read-only relay socket. |
| `RAI_GATEWAY_PRIVATE_OLLAMA`, `RAI_GATEWAY_ALLOWED_MODELS` and private limits | Set by compose | Fixed literals: private discovery on, explicit two-model allowlist (RAI 150M default + RoBaseLM), bounded private limits; do not override with UI variables. |
| `RAI_GATEWAY_RECORD_RUNS`, `RAI_GATEWAY_RECORD_PROMPTS` | Set by compose (`false`) | Leave off (no writable/persistent volume; only the read-only relay socket bind is mounted). |
| `RAI_DEPLOY_ALLOW_INFERENCE` | Not set (`false`) | Second gate; only with explicit founder approval. |
| `RAI_GATEWAY_PUBLIC_ORIGIN`, `RAI_GATEWAY_PORT`, `NODE_ENV` | Derived in container | Entrypoint sets `RAI_GATEWAY_PUBLIC_ORIGIN=$RAI_PUBLIC_ORIGIN`, `RAI_GATEWAY_PORT=8787`, `NODE_ENV=production`. Do not override. |

`deploy/env.example` contains placeholders only.

The container refuses to start when `RAI_PUBLIC_ORIGIN` is missing or malformed,
when Basic Auth credentials are missing/weak/malformed in `basic` or
`github-basic` modes, when GitHub OAuth credentials are missing in `github` or
`github-basic` modes, when `RAI_AUTH_MODE` is invalid, or when inference is
requested without the second approval gate.

## Local verification

**Windows:** Run these commands in Git Bash or WSL, not CMD. The `export` and
`openssl` command substitution syntax used below does not work in CMD.

```bash
npm install

# 1. Static checks
npm run typecheck
npm run lint
npm test
npm run build
npm run test:browser

# 2. Compose and image validation
export RAI_PUBLIC_ORIGIN=https://rai.example.test
export RAI_BASIC_AUTH_USER=rai-operator
export RAI_BASIC_AUTH_PASSWORD="$(openssl rand -base64 24)"
export RAI_RELAY_CLIENT_GID=986
docker compose config --quiet
docker build -t rai-inference-lab:local .

# 3. Hardened local smoke run (loopback-only published port)
docker run --rm -d --name rai-smoke \
  --read-only --tmpfs /tmp:size=32m --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --memory 256m --cpus 0.5 --pids-limit 128 \
  -p 127.0.0.1:18080:8080 \
  -e RAI_PUBLIC_ORIGIN="$RAI_PUBLIC_ORIGIN" \
  -e RAI_BASIC_AUTH_USER="$RAI_BASIC_AUTH_USER" \
  -e RAI_BASIC_AUTH_PASSWORD="$RAI_BASIC_AUTH_PASSWORD" \
  -e RAI_GATEWAY_ALLOWED_ORIGINS=http://localhost:18080 \
  rai-inference-lab:local

# 4. Checks
curl -i http://127.0.0.1:18080/healthz                  # 200 "ok", no auth
curl -i http://127.0.0.1:18080/                         # 401 without auth
curl -u "$RAI_BASIC_AUTH_USER:$RAI_BASIC_AUTH_PASSWORD" \
  http://127.0.0.1:18080/api/health                     # inferenceEnabled false, providers []
curl -i http://127.0.0.1:18080/internal/gateway-health  # 403 from outside the container
docker inspect --format '{{.State.Health.Status}}' rai-smoke   # healthy
docker rm -f rai-smoke
```

At runtime inside the container only two sockets listen: `127.0.0.1:8787`
(gateway) and `0.0.0.0:8080` (nginx). On the VPS no host port is published by
`compose.yaml`; Coolify's proxy reaches 8080 on the private network.

## Operations

- **Rotate Basic Auth:** update `RAI_BASIC_AUTH_PASSWORD` in Coolify and deploy
  (the hash is generated at container start; nothing is persisted).
- **Authentication mode / rollback:** keep `RAI_AUTH_MODE=basic` (default) as
  the fallback. To roll back from an OAuth trial, set `RAI_AUTH_MODE=basic`, keep
  the Basic Auth variables set and redeploy; or redeploy the previous verified
  commit. See [AUTHENTICATION.md](AUTHENTICATION.md).
- **Change domain:** update the domain in Coolify and `RAI_PUBLIC_ORIGIN`
  together, then redeploy; otherwise the old origin is rejected.
- **Logs:** gateway and nginx log to stdout/stderr; view them in Coolify.
- **Behind the deployed gateway:** generation remains locked. With the host
  relay socket available, discovery shows only the approved completion model;
  if the relay is unavailable, the provider is reported disconnected and no
  models are shown. PDF report export returns a clean error because no Chromium
  is installed; run recording is off so Results is empty. Benchmark catalogue
  browsing and dry-run planning, Settings diagnostics and the UI work.
- **Updates:** redeploy from the reviewed `main` branch. No auto-deploy hook is
  configured by this preparation.
- **Do not** attach this resource to other NovaTech apps, shared networks,
  databases, the Docker socket or host paths other than the reviewed read-only
  `/run/rai-ollama` relay socket mount declared in `compose.yaml`.

### Enabling inference later (not approved, not implemented)

Requires: explicit founder approval; for the existing private relay, host
`RAI_RELAY_ALLOW_GENERATION=true` and the separately approved generation overlay
(`compose.ollama-review.yaml`) with both application gates set explicitly, or
for Rai-150M-Base a completed CPU provider behind the gateway adapter boundary
with reviewed Compose/entrypoint/nginx changes; measured CPU/RAM sizing; and a
renewed security review (including rate limiting and stronger access control).

## CPU feasibility — Rai-150M-Base on a CPU-only VPS (read-only assessment)

Rai-150M-Base has a truthful catalogue entry and a prepared completion adapter
contract/route, but **no weights, tokeniser, real adapter instance,
configuration or serving code are present in this repository**. No weights were
downloaded and no inference was enabled. The following are planning estimates for a ~150M
parameter decoder-only transformer, not measured results; exact values depend
on the final architecture, quantisation and VPS CPU.

**Assumptions:** a typical 2–4 vCPU x86-64 VPS with AVX2, 2–4 GB RAM, SSD.

| Resource | Estimate |
| --- | --- |
| **Model weights on disk** | FP16/BF16 ≈ 300 MB; Q8_0 ≈ 160 MB; Q4_K_M ≈ 90–120 MB; plus tokeniser/metadata (~few MB). Plan **0.5–1 GB** disk for a model container/image and logs; current web image is ~253 MB. |
| **RAM (inference process)** | Weights (≈0.1–0.3 GB) + KV cache for 4k context (≈0.05–0.2 GB in FP16, roughly half quantised) + runtime buffers/threads (≈0.05–0.15 GB) ⇒ **≈0.25–0.7 GB** steady at 4k context; more at 8k+. |
| **RAM (whole VPS)** | Web container (limited to 256 MB, actual ~80–120 MB) + OS/Docker/Coolify/Traefik (~0.5–1 GB) + model (~0.5–0.8 GB) ⇒ **≥ 2 GB minimum**, **4 GB recommended** for 4k context and headroom. |
| **CPU** | **≥ 2 vCPU minimum; 4 vCPU recommended.** Generation is memory-bandwidth-bound and scales with threads; prefill uses cores in parallel. |
| **Cold start** | Container start + loading 0.1–0.3 GB weights from SSD: approx. **1–10 s**; first-request warm-up and page-cache population add ~1–5 s. Keep the model warm (health checks must not run inference). |
| **Performance (rough)** | Decode ≈ **10–40 tokens/s** single user on 2–4 modern vCPUs with a 4-bit 150M model (lower on shared/older vCPUs); prompt prefill ≈ 100–400 tokens/s, so first token for short prompts ≈ 0.5–3 s and several seconds for long prompts. At low decode speeds the gateway's default 180 s total timeout can cut off long answers (1024 tokens at 10 tok/s ≈ 102 s; 4096 tokens would exceed it). |
| **Concurrent users** | **1 concurrent generation** is realistic (gateway default `RAI_GATEWAY_MAX_CONCURRENT_RUNS=1`). Two concurrent users approximately halve per-user speed; more than 2–3 will queue/timeout on 2–4 vCPU. Not suitable for public multi-user traffic without a GPU. |

**Separate model container?** Not at this stage. The gateway only permits
provider URLs on `127.0.0.1`, so a separate model container cannot be reached
without changing the provider allowlist/network boundary — an architecture
change requiring approval. Options when inference is approved:

1. **Separate model service** (recommended long-term): own container on the same
   isolated network, no published ports, resource limits, with an explicitly
   reviewed gateway change to allow one fixed private provider URL. Keeps web
   and model lifecycles/resources independent.
2. **Same-container sidecar provider** on loopback: preserves the loopback rule
   but couples model lifecycle to the web container and needs a mounted model
   volume; not recommended for production.

**Conclusion:** a 150M 4-bit model is technically runnable on a modest CPU-only
VPS (≈0.5–0.8 GB extra RAM, 2–4 vCPU) for single-user, latency-tolerant use, but
it is not implemented, not approved and not enabled here. Keep inference OFF
and keep the existing web deployment in its inference-disabled state.

## Text Completion / base-model provider (not enabled)

**Rai-150M-Base:** The optional CPU worker and gateway adapter are prepared and tested only with synthetic fixtures. No Rai weights or live backend are connected. Public Compose remains inference-disabled. See [G5 CPU review](G5-CPU-REVIEW.md) for metadata, tests and approval gates. See [completion](COMPLETION.md).

## Security risks and residual limitations

1. **Shared Basic Auth credential (default fallback)** — one credential for all
   users; no per-user accounts, audit trail or MFA. Use a strong random
   password, restrict who has it, rotate via redeploy, and protect Coolify
   admin access. GitHub OAuth mode (opt-in, not yet approved/deployed) replaces
   this with per-user GitHub sessions restricted to verified organisation
   members, with secure cookies, CSRF tokens, session expiry and periodic
   membership revalidation; its residual risks (in-memory sessions, GitHub
   availability fail-closed, revalidation delay, no rate limiting) are
   documented in [AUTHENTICATION.md](AUTHENTICATION.md).
2. **No application-level rate limiting** — authenticated users can poll API
   endpoints; resource limits (0.5 CPU, 256 MB, 128 PIDs) bound the impact.
   Consider Coolify/Traefik rate limiting in a future review.
3. **Deployment-origin source change** — widens the client/gateway network
   boundary only when explicitly configured; defaults remain loopback-only.
   Requires founder review/approval (see above).
4. **Settings panel does not display ingress Basic Auth** — it reports the
   gateway's own lack of authentication; the ingress layer is what protects the
   public surface.
5. **State-changing POST endpoints remain reachable behind auth** —
   `/api/runs/clear`, `/api/reports/export`, `/api/benchmarks/plan`. Run
   recording is disabled, so no records exist to clear/export; the gateway's
   Origin allowlist and JSON content-type checks remain enforced. No
   unauthenticated administrative or privileged endpoint is exposed.
6. **Image supply chain** — base tag `node:24-alpine` is not digest-pinned; no
   SBOM/signing. Pin digests in CI for production hardening.
7. **No model backend currently deployable** — Rai-150M-Base is catalogue-only
   (no weights/runtime/verified provider connected); no Bestia or other provider
   connection is configured.

## Recommendation

- **GO (conditional)** for deploying this inference-disabled,
  Basic-Auth-protected, HTTPS-only demonstration resource in Coolify after the
  founder reviews and approves the opt-in deployment-origin change and the
  required environment settings above.
- **NO-GO (pending approval)** for enabling GitHub OAuth in Coolify. The
  implementation, tests and rollback procedure are ready for review in
  [AUTHENTICATION.md](AUTHENTICATION.md); it requires a founder-created GitHub
  OAuth App, an approved callback URL and independent verification in
  `github-basic` mode before switching to `github` mode.
- **NO-GO** for enabling inference, adding a model/provider container, or
  exposing the service as a public multi-user API until provider integration,
  access control and capacity are separately approved and reviewed.
