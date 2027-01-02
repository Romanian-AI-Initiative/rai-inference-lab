# RAI Inference Lab

RAI Inference Lab is a local-first interface for Romanian and English AI chat, base-model text completion, advanced inference controls, model discovery, evaluation and browser-local evidence reports. It combines a React, TypeScript and Vite front end with a small, loopback-only Node.js gateway that talks to local model providers such as LM Studio and Ollama.

> **Attribution:** Originally created by Andrei Cosma as an independent contribution to the Romanian AI Initiative (RAI).

> **Project status:** This repository is a local research and engineering preview. Live inference is disabled by default and must be explicitly enabled by the operator on their own machine. This repository does not provide a public inference service, hosted API or cloud infrastructure; an optional, inference-disabled Coolify container deployment recipe is included for founder review only (not deployed) — see [DEPLOYMENT.md](DEPLOYMENT.md). **Rai-150M-Base has a truthful catalogue entry and a prepared text-completion interface/contract, but no weights or connected backend are included in this release** — see [COMPLETION.md](COMPLETION.md) and [LIMITATIONS.md](LIMITATIONS.md).

## What it does today

- **Romanian-first interface with English switching.** The interface defaults to Romanian and can be switched to English at any time; the choice is stored only in the browser.
- **Local inference gateway.** A zero-runtime-dependency Node.js gateway exposes a normalised contract for provider discovery, chat, base-model text completion, lab runs, benchmarks, run records, comparison and report export.
- **Local providers.** Read-only discovery and normalised streaming adapters for Ollama and OpenAI-compatible servers such as LM Studio. Provider addresses are validated loopback URLs.
- **Honest status.** Unavailable metrics, unconfirmed model residency and incomplete responses are reported explicitly; nothing is fabricated or padded with placeholder results.
- **Privacy-aware records and exports.** Run records are opt-in and stored locally outside the repository by default; prompts are redacted to a SHA-256 digest and character count unless explicitly opted in; reasoning text is never stored, exported or displayed.
- **Automated verification.** Unit/integration tests use mocked providers, and a dependency-free Chrome DevTools Protocol (CDP) browser suite exercises the built interface against a mocked gateway.

## Workspaces

| Workspace | Purpose |
| --- | --- |
| **AI Chat** | Conversation interface with streamed responses, cancellation, completion status, error reporting and measured telemetry. |
| **Completare text / Text Completion** | Base-model continuation experience for raw text prefixes: separate prompt/continuation areas, progressive advanced parameters, Stop, Copy/Clear, truthful metadata and a catalogue-only Rai-150M-Base entry. No chat template is injected when inference is enabled. |
| **Advanced Lab** | Parameter controls (temperature, top-p, output-token budget), streaming output, cancellation and provenance-labelled telemetry. |
| **Benchmark Engine** | Browse the pinned Romanian/English synthetic seed corpus and create verified dry-run plans. Live benchmark execution is not available from the browser. |
| **Results** | Inspect opt-in local run records, filter them, and compare 2–8 runs with explicit comparability warnings. |
| **Reports** | Generate sanitised evidence reports (JSON, CSV, HTML, PDF) from real recorded runs; nothing is uploaded. |
| **Model Library** | Read-only model discovery, filtering and metadata inspection; select a chat-capable model shared with AI Chat and Advanced Lab. |
| **Settings** | Read-only gateway diagnostics, provider status, privacy/recording status, server limits and local UI preferences. |

## Architecture

```text
Browser (http://localhost:5173 or http://localhost:4173)
   │  same-origin /api/health, /api/models, /api/chat, /api/completion, /api/lab/run, ...
   ▼
Vite dev/preview proxy  →  http://127.0.0.1:8787
   ▼
Local gateway (server/, Node.js native TypeScript, loopback only)
   ├── Host/Origin checks, CSP-compatible responses, body limits, redirect refusal
   ├── Provider adapters: Ollama (native API) and OpenAI-compatible (LM Studio), chat and raw completion
   ├── Streaming runs, cancellation, timeouts and one-run concurrency by default
   ├── Trusted benchmark registry, dry-run planning and export/report pipeline
   └── Opt-in local run records, comparison and preflight diagnostics
   ▼
Local model providers (127.0.0.1 loopback only)
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for the detailed component and data-flow overview.

## Requirements

- **Node.js ≥ 22.18** (native TypeScript type stripping; validated with Node.js 24.22.1 and npm 11.x) and npm.
- A modern browser for the interface.
- Optional local model providers: **LM Studio** (OpenAI-compatible server on `127.0.0.1:1234`) and/or **Ollama** (`127.0.0.1:11434`).
- Optional local Chrome or Edge for browser E2E tests and PDF report export (override with `RAI_BROWSER_PATH`).
- No model weights, API keys or paid services are included or required for the default test suite.

## Quick start

```bash
npm ci                 # install from the committed lockfile (no new dependency resolutions)
npm run gateway        # terminal 1: local gateway on http://127.0.0.1:8787 (inference disabled)
npm run dev            # terminal 2: UI on http://localhost:5173 (proxies /api to the gateway)
```

Open `http://localhost:5173`. The UI is fully usable for discovery, model inspection, benchmark dry-run planning and settings diagnostics while inference remains disabled. Sending messages and running inference stay locked until live inference is explicitly enabled in the gateway environment and an eligible model is selected.

For the optional Tool Guard diagnostic panel (`#/tool-guard`), start the Python validator PDP in another terminal with `npm run tool-guard:pdp`, then start the gateway with `RAI_GATEWAY_ENABLE_INFERENCE=true` (PowerShell: `$env:RAI_GATEWAY_ENABLE_INFERENCE='true'`). The panel can validate crafted calls and probe a local tool-capable Ollama model; it is shadow evaluation only and does not execute tools. See [`tools/tool_call_validator/README.md`](tools/tool_call_validator/README.md#live-tool-guard-diagnostic-optional) for details.

For a production build served locally with CSP headers:

```bash
npm run build
npm run preview        # http://localhost:4173 (proxies /api to 127.0.0.1:8787)
```

## Deployment (prepared, not deployed)

An optional CPU-only Coolify container deployment is documented in [DEPLOYMENT.md](DEPLOYMENT.md): a single non-root container serves the production bundle through nginx with HTTP Basic Auth and forwards `/api` to the loopback-only gateway; HTTPS is terminated by Coolify, and inference and model providers stay disabled by default. Optional per-user GitHub OAuth authentication (restricted to verified `Romanian-AI-Initiative` organisation members) is documented in [AUTHENTICATION.md](AUTHENTICATION.md); Basic Auth remains the default fallback until OAuth is explicitly approved. Local development and preview are unchanged and remain loopback-only.

## Configuration

The gateway reads its configuration from the **process environment** at startup; it does not automatically load `.env` files. [`.env.example`](.env.example) is a reference template — export the variables in your shell or service manager before starting the gateway. Never commit a real `.env` file.

Key variables (see `.env.example` for the full list and defaults):

| Variable | Default | Purpose |
| --- | --- | --- |
| `RAI_GATEWAY_PORT` | `8787` | Loopback port (host is fixed to `127.0.0.1`). |
| `RAI_GATEWAY_ENABLE_INFERENCE` | `false` | Explicit opt-in for `POST /api/chat`, `POST /api/completion` and `POST /api/lab/run`. |
| `RAI_GATEWAY_REQUIRE_RESIDENT_MODEL` | `false` | Fail-closed residency gate using provider metadata. |
| `RAI_GATEWAY_OLLAMA_URL` | `http://127.0.0.1:11434` | Validated loopback provider URL, or `off`. |
| `RAI_GATEWAY_LMSTUDIO_URL` | `http://127.0.0.1:1234/v1` | Validated loopback provider URL, or `off`. |
| `RAI_GATEWAY_TOOL_GUARD_PDP_URL` | `http://127.0.0.1:8799` | Loopback Python validator PDP URL, or `off`; diagnostic Tool Guard routes only. |
| `RAI_GATEWAY_ALLOWED_MODELS` | unset | Optional comma-separated `provider:model` allowlist. |
| `RAI_GATEWAY_MAX_OUTPUT_TOKENS` / `RAI_GATEWAY_DEFAULT_MAX_TOKENS` | `4096` / `1024` | Server-authoritative output limits. |
| `RAI_GATEWAY_MAX_CONCURRENT_RUNS` | `1` | Shared Chat/Lab concurrency limit. |
| `RAI_GATEWAY_RECORD_RUNS` / `RAI_GATEWAY_RECORD_PROMPTS` | `false` | Opt-in local JSONL records; prompts remain redacted unless enabled. |
| `RAI_BENCHMARK_ALLOW_LIVE` | unset | CLI live benchmark gate; also requires `--confirm-live` (not available in the browser). |

Enabling inference is an operator decision for an approved **local** session. Confirm that both providers are bound to loopback and firewall-scoped before enabling it.

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Start the Vite development server with `/api` proxy. |
| `npm run gateway` | Start the loopback-only gateway (inference disabled by default). |
| `npm run build` | Run typechecking and build the production bundle into `dist/`. |
| `npm run preview` | Serve the production build locally with CSP/security headers. |
| `npm run typecheck` | Type-check the application, server, tests and scripts. |
| `npm run lint` | Run Oxlint. |
| `npm test` | Run the mocked-provider unit/integration suite (no live inference). |
| `npm run test:python` | Run the Python validator/PDP suite through the cross-platform Python launcher. |
| `npm run tool-guard:pdp` | Start the optional loopback Python validator PDP for the Tool Guard panel. |
| `npm run test:browser` | Run the CDP browser E2E suite against `dist/` with a mocked gateway. |
| `node scripts/preflight.ts` | Read-only preflight/doctor for the local gateway, providers, memory and GPU. |
| `node benchmarks/cli.ts plan --model <provider:model>` | Offline benchmark dry-run plan. |
| `npm run export:runs -- --out <dir>` | Export a local evidence bundle from recorded runs. |

## Testing and verification

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
npm run test:browser      # requires a local Chrome or Edge (or RAI_BROWSER_PATH)
node scripts/preflight.ts # optional read-only local environment check
```

The default test suite uses mocked providers and a mocked gateway. It does not perform live inference, contact external services or require model downloads. No live model results are included in this repository.

## Security and privacy

- The gateway binds **127.0.0.1 only**, validates Host/Origin headers and provider URLs, refuses redirects on local requests, enforces JSON content-type and body limits, and defaults inference to **disabled**.
- The gateway has **no user authentication of its own** because the local design assumes loopback-only use. Never expose the gateway, preview server or providers directly to a public network, proxy or tunnel. The only supported public shape is the optional container deployment in [DEPLOYMENT.md](DEPLOYMENT.md), which fronts the loopback gateway with an authenticated HTTPS ingress (nginx HTTP Basic Auth by default, optionally GitHub OAuth for verified organisation members per [AUTHENTICATION.md](AUTHENTICATION.md) — gateway-enforced sessions, CSRF and session expiry) and keeps inference disabled.
- Provider processes (LM Studio, Ollama) are external and unauthenticated; the operator is responsible for binding them to loopback and firewall-scoping them. Their server logs may retain prompt content outside the gateway privacy boundary.
- Run records and exports redact prompts, local paths and credential-like markers by default; reasoning text is never retained.
- Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Implemented and planned

**Implemented and verified in this release**

- Romanian/English interface switching across all workspaces.
- Loopback-only gateway with Ollama and OpenAI-compatible (LM Studio) adapters, discovery, metadata/residency reporting, streaming, cancellation and timeouts.
- Base-model text completion (`POST /api/completion`) with capability-based model selection, raw-prefix handling, strict validation, streaming/cancellation, truthful metadata and a catalogue-only Rai-150M-Base entry (no backend/weights included).
- AI Chat, Text Completion, Advanced Lab, Model Library, Settings, Results, Reports and Benchmark Engine workspaces.
- Trusted benchmark corpus validation, deterministic/manual grading policies and dry-run planning (mocked tests only).
- Opt-in local run records, comparison warnings, sanitised JSON/CSV/HTML/PDF exports and read-only preflight.
- Automated typecheck, lint, unit/integration tests, production build and browser E2E verification.
- Optional inference-disabled Coolify container deployment recipe for review (see [DEPLOYMENT.md](DEPLOYMENT.md)).
- Optional GitHub OAuth deployment authentication with organisation-membership verification, session/CSRF protection and Basic Auth fallback (see [AUTHENTICATION.md](AUTHENTICATION.md)).

**Planned or not included**

- **Rai-150M-Base:** The optional CPU worker and gateway adapter are prepared and tested only with synthetic fixtures. No Rai weights or live backend are connected. Public Compose remains inference-disabled. See [Text Completion](COMPLETION.md) for model metadata, testing and deployment prerequisites.
- Public or hosted inference services, automated VPS/Coolify provisioning, external cloud providers and paid APIs (only an inference-disabled Coolify deployment recipe is provided).
- Browser-side live benchmark execution (currently dry-run planning only).
- Model download, pull, load or unload controls; user accounts or authentication.

See [LIMITATIONS.md](LIMITATIONS.md) for the complete list.

## Project structure

```text
server/       Loopback-only gateway, provider adapters, validation, records, exports
src/          React UI, workspaces, i18n catalogs and client helpers
benchmarks/   Versioned benchmark schema, synthetic seed corpus, graders and CLI
scripts/      Preflight, local export CLI and browser E2E suite
tests/        Node.js unit/integration tests (mocked providers)
public/       Static icon asset and default deployment runtime config
deploy/       Container ingress, entrypoint, security headers and env reference
```

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening an issue or pull request. Security issues must be reported privately via [SECURITY.md](SECURITY.md), not in public issues.

## Licence and attribution

This project is released under the [MIT License](LICENSE).

Copyright (c) 2026 Andrei Cosma.

Originally created by Andrei Cosma as an independent contribution to the Romanian AI Initiative (RAI). Publication under the Romanian AI Initiative GitHub organisation does not constitute a copyright assignment or transfer of ownership.

Third-party dependency licences and notices are recorded in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
