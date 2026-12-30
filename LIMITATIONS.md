# Limitations

This document describes the known boundaries of the current public release. The project is an early research/engineering preview; features are described as implemented only when they exist and are covered by the repository's verification suite.

## Current product limitations

- **Local-only operation by default.** The gateway binds `127.0.0.1` and local use runs on a Vite dev/preview server. There is no hosted/public inference API, multi-user service, automatic VPS provisioning or cloud infrastructure in this repository; an optional, inference-disabled container deployment recipe for Coolify is documented in [DEPLOYMENT.md](DEPLOYMENT.md) and has not been deployed. Optional GitHub OAuth deployment authentication is documented in [AUTHENTICATION.md](AUTHENTICATION.md) and has not been deployed or connected to a real GitHub OAuth App.
- **Inference disabled by default.** Live inference requires the operator to set `RAI_GATEWAY_ENABLE_INFERENCE=true` (and, if desired, `RAI_GATEWAY_REQUIRE_RESIDENT_MODEL=true`) and restart the gateway. The default automated test suite does not perform live inference; it uses mocked providers.
- **No gateway-level user accounts in local mode.** Security relies on loopback binding, Host/Origin checks and the operator's network and firewall controls. Never expose the gateway, preview or local providers to untrusted networks. In the optional container deployment, nginx enforces HTTP Basic Auth by default; opt-in GitHub OAuth (verified organisation membership, in-memory sessions, no per-user audit or rate limiting) is available for review but not deployed.
- **Local providers required.** Model discovery and inference require separately installed and running local providers (Ollama and/or an OpenAI-compatible LM Studio server). The gateway does not download, pull, load or unload models.
- **Provider-dependent metadata and telemetry.** Context length, quantisation, residency, engine, reasoning options and tokens-per-second are shown only when the provider reports them; otherwise they remain unavailable. GPU adapter memory sampling is an opt-in Windows-only whole-adapter counter, not model-specific VRAM.
- **In-memory conversation state.** Chat transcripts, completion prompts/continuations, lab outputs and benchmark selections live in browser memory for the current tab; they are not automatically persisted (only opt-in gateway run records are written outside the browser).
- **Benchmark execution scope.** The browser offers catalogue browsing and verified dry-run plans only. Live benchmark execution is restricted to a double-gated CLI (`RAI_BENCHMARK_ALLOW_LIVE=true` and `--confirm-live`) and is not operated from the browser. The v0.1 seed corpus is small (12 synthetic cases in Romanian and English) and draft; coding-category submissions are never executed and require manual review.
- **Run records and reports are local.** Run recording is opt-in and writes local JSONL outside the repository by default; reports are generated locally in JSON, CSV, HTML and PDF (PDF requires a local Chromium-based browser). Nothing is uploaded.
- **Interface scope.** Romanian is the default interface language with English switching; technical identifiers and provider metadata are not translated. Only a dark theme is provided.
- **Platform notes.** The optional GPU memory sampler and local browser discovery are Windows-oriented. The gateway itself requires Node.js ≥ 22.18 for native TypeScript type stripping.

## Planned work — not implemented

- **Rai-150M-Base integration is prepared but not connected.** A truthful catalogue entry (`catalogue-only`, base model, text-completion only, not connected), dedicated Text Completion UI and capability-driven provider-adapter contract are implemented and verified with mocked providers; no Rai-150M-Base weights, tokeniser, CPU/Transformers runtime, real adapter instance, configuration, licence verification or real inference evaluation results are present in this repository. See [COMPLETION.md](COMPLETION.md) and [VPS-INTEGRATION-READINESS.md](VPS-INTEGRATION-READINESS.md).
- Public or hosted inference endpoints and automated VPS/Coolify provisioning are not implemented. Only an inference-disabled, review-only container deployment recipe ([DEPLOYMENT.md](DEPLOYMENT.md)) is included.
- Cloud provider integrations, paid APIs, model download/management, user accounts/authentication and browser-based live benchmark execution are not implemented.

## Verification scope

Automated typechecking, linting, unit/integration tests (441 tests), production build and CDP browser E2E tests (24 scenarios) are run locally against mocked providers and a mocked gateway. They verify behaviour without live inference, external network calls or model downloads. Live model quality and performance depend on the operator's local hardware, provider versions and loaded models and are not claimed here.
