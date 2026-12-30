# Architecture

RAI Inference Lab is a single-repository, local-only application. It consists of a static React front end, a small Node.js gateway and a set of pure TypeScript libraries shared by the UI, gateway, CLI tools and tests.

## High-level view

```text
┌──────────────────────────────────────────────────────────────────────┐
│ Browser (http://localhost:5173 or http://localhost:4173)              │
│  React 19 · TypeScript · Vite                                       │
│  Workspaces: AI Chat · Text Completion · Advanced Lab · Benchmark ·  │
│              Reports · Model Library · Settings                      │
│  i18n: Romanian (default) / English                                 │
└───────────────────────────┬──────────────────────────────────────────┘
                            │ same-origin /api/* (Vite proxy)
                            ▼
┌──────────────────────────────────────────────────────────────────────┐
│ Local gateway (server/, Node.js ≥ 22.18 native TypeScript)           │
│  HTTP on 127.0.0.1:8787 · Host/Origin validation · body limits       │
│  Discovery · streaming runs · cancellation · timeouts · concurrency  │
│  Trusted benchmark registry · run records · comparison · exports     │
│  Read-only settings diagnostics · preflight checks                   │
└───────────────────────────┬──────────────────────────────────────────┘
                            │ validated loopback URLs only
                            ▼
┌──────────────────────────────────────────────────────────────────────┐
│ Local model providers (unauthenticated, operator-managed)            │
│  Ollama (http://127.0.0.1:11434)                                     │
│  OpenAI-compatible server, e.g. LM Studio (http://127.0.0.1:1234/v1) │
└──────────────────────────────────────────────────────────────────────┘
```

## Components

### Front end (`src/`)

- **Application shell** (`src/App.tsx`, `src/main.tsx`): hash-based workspace navigation (`#/chat`, `#/completion`, `#/lab`, `#/benchmark`, `#/results`, `#/reports`, `#/models`, `#/settings`), shared gateway connection state, shared model selection and parameter state.
- **Workspaces** (`src/components/`): one component per workspace, each consuming shared gateway/client hooks and the localisation context.
- **Gateway client** (`src/lib/gateway.ts`, `inferenceClient.ts`, `directTransport.ts`, `networkBoundary.ts`, `gatewayErrors.ts`): typed fetch/SSE handling, bounded streaming frames, cancellation and safe error mapping.
- **Local state hooks** (`src/lib/use*.ts`): connection polling, model discovery, chat/lab streaming sessions, run history, benchmark suite loading and settings.
- **Internationalisation** (`src/i18n/`): typed English and Romanian message catalogs, a small language provider (default Romanian, persisted in browser local storage), formatting helpers, error mapping and benchmark display labels. Provider metadata and wire values are never translated.
- **UI preferences** (`src/lib/uiPreferences.ts`): only the interface language and preferred report format are stored in browser storage; chat drafts, lab parameters and benchmark selections remain in memory for the tab.

### Gateway (`server/`)

- **Entry point** (`server/index.ts`): loads configuration from the process environment and starts the HTTP server on `127.0.0.1`.
- **Configuration and validation** (`server/config.ts`, `validation.ts`, `http.ts`, `errors.ts`): strict parsing of environment variables, provider URL allowlisting to explicit loopback URLs, request/parameter bounds, JSON content-type guard, body-size limits and structured error codes.
- **Gateway core** (`server/gateway.ts`): request routing, Host/Origin checks, inference gate, concurrency queue, timeouts, cancellation, streaming responses and SSE framing.
- **Provider adapters** (`server/adapters/`): `ollama.ts` (Ollama native API) and `openaiCompatible.ts` (OpenAI-compatible API, used for LM Studio). Adapters normalise discovery metadata, capabilities (including `textCompletion`), optional model revision, residency/quantisation/context fields, streaming deltas, completion reasons, errors and telemetry. Both implement raw `streamCompletion` (Ollama `/api/generate` with `raw: true`; OpenAI-compatible `/completions`) in addition to `streamChat`; the gateway is capability-driven, not hardcoded to one provider. Reasoning text is reduced to a boolean and never forwarded as visible content.
- **Telemetry and GPU sampling** (`server/telemetry.ts`, `gpuMemory.ts`): measured/provider-reported/gateway-derived metrics and an opt-in Windows whole-adapter memory sampler. Unavailable values remain `null` and are never estimated.
- **Benchmark engine** (`server/benchmarkService.ts`, `benchmarks/`): trusted corpus registry validated against pinned relative paths, case IDs, versions and canonical SHA-256 digests. The browser exposes catalogue browsing and dry-run planning only; live execution is a double-gated CLI path (`RAI_BENCHMARK_ALLOW_LIVE=true` and `--confirm-live`).
- **Run records and comparison** (`server/runRecord.ts`, `runStore.ts`, `comparison.ts`, `publicRun.ts`): opt-in local JSONL storage outside the repository by default; redacted prompt metadata; honest telemetry and explicit comparability warnings when providers, models, parameters, hardware or statuses differ.
- **Exports and reports** (`server/export.ts`, `reportService.ts`): closed-schema JSON, CSV, British-English HTML and locally rendered PDF reports with manifest-compatible records and default redaction of prompts, local paths and credential-like markers.
- **Settings and preflight** (`server/settings.ts`, `server/preflight.ts`): read-only effective configuration view and read-only local environment checks. The UI never writes gateway configuration, environment variables or secrets.

### Benchmark library (`benchmarks/`)

- `benchmarks/lib/caseSchema.ts`: schema-v1 validation, canonical case digests and trusted registry initialization.
- `benchmarks/lib/trustedCorpus.ts`: pinned inventory of the 12-case synthetic v0.1 seed corpus (six Romanian, six English) with definition digests.
- `benchmarks/lib/graders.ts`, `gradingPolicy.ts`, `gradingTypes.ts`: deterministic graders for suitable categories and mandatory human review for coding and uncertainty cases. Submitted code is never executed.
- `benchmarks/lib/runner.ts` and `benchmarks/cli.ts`: sequential runner with bounded queueing, cancellation, per-case failure isolation and fail-closed gates.

### Scripts (`scripts/`)

- `preflight.ts`: read-only checks of the gateway, providers, requested model, port bindings, git state, RAM and GPU memory.
- `export-runs.ts`: local evidence bundle export from recorded runs.
- `browser-e2e.mjs`: dependency-free CDP browser suite that serves the built `dist/` bundle with a mocked same-origin gateway and exercises Romanian/English flows, accessibility, responsive layouts and error states.

## Request flows

### Discovery (read-only)

1. The UI calls `/api/health` and `/api/models` on the gateway.
2. The gateway performs read-only provider GET requests to configured loopback URLs and normalises available metadata.
3. Unknown fields remain `null`; residency is reported only when the provider positively confirms it.

### Chat and Advanced Lab runs

1. The UI sends `POST /api/chat` or `POST /api/lab/run` with a selected model and bounded parameters.
2. The gateway rejects the request unless live inference is enabled, the model is eligible, concurrency limits allow it and (if configured) residency is confirmed.
3. The adapter streams normalised frames back to the browser. Stop/cancel aborts the upstream request. The server enforces first-token, idle and total timeouts; no automatic retries occur.
4. Completion labels distinguish complete, truncated (length limit), content-filter/tool-call stops, no final answer, cancellation and errors.

### Base-model text completion runs

1. The UI sends `POST /api/completion` with a namespaced model, raw prompt prefix and bounded `parameters` (`max_new_tokens`, `temperature`, `top_p`, optional `seed`).
2. The gateway validates strictly, enforces the inference gate/allowlist/residency optional gate, and rejects task/model mismatch (`capability_mismatch`) unless the discovered model advertises `textCompletion` and the adapter implements `streamCompletion`.
3. The prompt is forwarded verbatim to the adapter (never converted to chat messages); SSE events stream the continuation, provenance-labelled telemetry and completion status. Stop/cancel aborts the upstream request.
4. `GET /api/models` additionally exposes a separate `catalogue` array with the truthful `rai-llm/rai-150m-base` base-model entry (`catalogue-only`, `connected: false`, `chat: false`, `textCompletion: true`). No catalogue entry is inference-eligible until a real provider discovers/verifies it.

### Records, comparison and reports

1. When `RAI_GATEWAY_RECORD_RUNS=true`, completed runs are appended as JSONL outside the repository by default.
2. The Results workspace lists real recorded runs, shows provenance for each metric and warns when runs are not directly comparable.
3. The Reports workspace or `npm run export:runs` generates a local bundle; nothing is uploaded.

## Security boundaries

- **Network:** gateway binding is fixed to `127.0.0.1`; default allowed browser origins are explicit loopback origins; provider URLs must be loopback `http://127.0.0.1:<port>` URLs with fixed paths. Redirects on local requests are refused.
- **Inference:** disabled by default; enabling requires operator configuration and restart. The optional resident-model gate fails closed when residency cannot be confirmed.
- **Input handling:** strict JSON content-type checks, body-size limits, parameter range validation, bounded streaming frames and no dynamic code execution of model output.
- **Preview headers:** the production preview sends CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and a restrictive permissions policy.
- **Privacy:** reasoning text is never stored/exported/displayed; prompts are redacted by default in records and exports. Provider-side logs are outside the gateway boundary and remain the operator's responsibility.

## Optional container deployment (prepared, not deployed)

An optional inference-disabled Coolify deployment is documented in [DEPLOYMENT.md](DEPLOYMENT.md). One non-root container runs nginx on port 8080 (static frontend, security headers, mode-selected authentication) and the unchanged loopback-only gateway on `127.0.0.1:8787`; Coolify terminates HTTPS and no host ports are published. Deployment mode is opt-in and fail-closed: the browser reads a same-origin runtime config (`/rai-deploy-config.js`, `null` in local builds) that must exactly equal the canonical `https:` document origin, and the gateway accepts one explicit `RAI_GATEWAY_PUBLIC_ORIGIN` in place of the default loopback origins. Without that configuration the original loopback-only rules apply unchanged. Authentication defaults to the Basic Auth fallback; optional GitHub OAuth mode adds a server-side authorization-code flow in the gateway (`server/auth/`), org-membership verification via the GitHub API, HttpOnly `__Host-` session cookies, CSRF/Origin checks on state-changing requests, session expiry, and nginx `auth_request` gating for static content, with gateway-level session enforcement on every API route (see [AUTHENTICATION.md](AUTHENTICATION.md)). Inference and providers remain disabled.

## Rai-150M-Base integration status

Rai-150M-Base now has a truthful catalogue entry, a dedicated base-model Text Completion workspace and a capability-driven provider-adapter contract (`streamCompletion`) documented in [COMPLETION.md](COMPLETION.md). It is still **not connected or operational**: no weights, tokeniser, training scripts, CPU/Transformers service, real adapter instance, configuration or scheduling are present. Any future backend would run separately and integrate behind the adapter boundary while preserving loopback-only security, explicit inference gating, auth/CSRF/origin protections and honest metadata/telemetry reporting. The not-executed VPS checklist is in [VPS-INTEGRATION-READINESS.md](VPS-INTEGRATION-READINESS.md).

## Storage and lifecycle

- No database is required. Run records are optional local JSONL files.
- Browser storage holds only the interface language and preferred report format.
- Gateway and preview processes are started manually with npm scripts; there is no built-in daemon, cloud deployment or service discovery. The optional container deployment (Dockerfile/compose) is documented in [DEPLOYMENT.md](DEPLOYMENT.md).
