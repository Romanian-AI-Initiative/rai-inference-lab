# VPS Integration Readiness Checklist — Rai-150M-Base CPU completion

> **VPS deployment not executed.** [G5 CPU review](G5-CPU-REVIEW.md) supersedes the initial planning assumptions below; deployment checks are still pending.
> No VPS, Coolify, DNS, firewall, model download, inference service, network port or spending change was performed by this task. This checklist is for Founder review before any future approved integration. The current public deployment must remain inference-disabled and provider-disabled.

## 0. Current state (verified)

- [x] Repository has a truthful catalogue entry for `rai-llm/rai-150m-base` (`base`, `chat: false`, `textCompletion: true`, `catalogue-only`, `connected: false`).
- [x] Text Completion UI and `POST /api/completion` contract implemented and verified locally with mocked providers only.
- [x] Provider adapter contract (`streamCompletion`, capability metadata, optional revision) prepared; optional CPU implementation verified with synthetic fixtures.
- [x] Public deployment remains inference-disabled/provider-disabled; authentication boundary preserved.
- [ ] Real Rai-150M-Base backend implemented and connected (not in this task).
- [ ] Real model inference/performance verified (not in this task).

## 1. CPU / RAM / disk requirements (verify before approval)

Use actual measurements once the real model artefact and tokeniser are inspected; do not assume numbers from the model name.

- [ ] Confirm exact parameter count, dtype/quantisation, context window and tokeniser files from the pinned model artefact (published metadata in G5 review; actual files pending).
- [ ] Measure process RAM: weights + KV cache at target context length + runtime buffers/threads. Plan headroom (e.g. ≥ 1.5× measured peak) plus OS/web/gateway overhead.
- [ ] Measure CPU thread performance and latency for target `max_new_tokens` with realistic Romanian prefixes.
- [ ] Confirm disk space for model weights, tokeniser, Python/Transformers runtime and image layers; ensure read-only application filesystem is not used for mutable model caches.
- [ ] Document minimum and recommended VPS vCPU/RAM/disk before purchase or resize; no new spending without Founder approval.
- [ ] Verify cold-start time and whether the inference process must stay warm; health probes must not run generation.

## 2. Model download and pinned revision

- [ ] Verify the authoritative source of `rai-llm/rai-150m-base` and pin an immutable revision/commit/checksum.
- [ ] Verify tokeniser and configuration files are from the same pinned revision.
- [ ] Verify SHA-256 digests and record them in deployment evidence.
- [ ] Download only on the approved target after Founder approval; use a separately mounted/controlled cache outside the repository and never commit weights to Git.
- [ ] Confirm no model auto-download/pull occurs at request time or from the browser.

## 3. Model licence verification

- [ ] Locate and read the model licence/card for the exact pinned artefact.
- [ ] Confirm licence permits intended use, redistribution/processing on the VPS and any Romanian/English evaluation.
- [ ] Record licence name, URL/digest and any attribution obligations; catalogue reflects publisher declaration; Founder acceptance pending.
- [ ] Escalate any unclear/restrictive terms to Founder before download or deployment.

## 4. Isolated inference service

- [ ] Implement a separate local completion service (e.g. Python/Transformers) behind the gateway provider-adapter contract; do not embed model runtime in the public-facing container by default.
- [ ] Run as a non-root user, read-only root filesystem where practical, dedicated temp/cache volume, bounded memory/CPU/PIDs and restart policy.
- [ ] Bind the service to loopback only (`127.0.0.1:<port>`) or an internal-only container network; never publish a public host port.
- [ ] Keep provider credentials/API keys absent (local service only); no external AI API calls.
- [ ] Ensure health/discovery endpoints are read-only and never trigger inference or model lifecycle actions.
- [ ] Verify startup fails closed if model files/revision/checksum are missing or malformed.

## 5. Internal-only networking and gateway wiring

- [ ] Decide deployment shape: same-container loopback sidecar or dedicated internal Docker network with an approved adapter URL policy extension. The current gateway validator accepts only canonical loopback `http://127.0.0.1:<port>` provider URLs; any network-policy change requires separate security review.
- [ ] Keep the public ingress (nginx/Coolify Traefik) talking only to the app container; internal inference service is never routable from the internet.
- [ ] Keep Docker network isolation, read-only rootfs, dropped capabilities, `no-new-privileges`, memory/CPU/PID limits and no-published-ports invariants.
- [ ] Confirm firewall/DNS/tailnet changes are none or Founder-approved only.

## 6. Authentication, authorisation and request limits

- [ ] Preserve existing GitHub OAuth/Basic Auth boundary; no anonymous inference route or direct public gateway exposure.
- [ ] `POST /api/completion` remains behind gateway session/auth middleware and Origin + `X-RAI-CSRF` checks on unsafe methods.
- [ ] Keep `RAI_AUTH_MODE` default/fallback (`basic`) and existing rollback procedure; do not weaken `github`/`github-basic` settings.
- [ ] Keep `RAI_GATEWAY_ENABLE_INFERENCE=false` in `compose.yaml` until explicit Founder approval for a live session; enabling requires an explicit operator environment change and restart.
- [ ] Confirm request bounds: prompt ≤ 8,000 characters, `max_new_tokens` ≤ min(4,096, server max), temperature 0–2, top-p 0–1, seed 0–2,147,483,647, body ≤ 64 KiB default, concurrency ≥ 1, first-token/idle/total timeouts configured.
- [ ] Confirm logging redaction: no raw prompts/continuations/tokens in default logs; opt-in run records keep prompts redacted unless explicitly enabled.
- [ ] Add/maintain per-request rate limiting or abuse controls if the service will serve multiple concurrent users; default concurrency remains shared and bounded.

## 7. Performance measurement (real measurements only)

- [ ] Record hardware (vCPU model/count, RAM, storage type), service version, model revision, quantisation, context length and thread settings.
- [ ] Measure time-to-first-token, total generation duration, output tokens and tokens/second from actual gateway telemetry; label provenance truthfully.
- [ ] Measure memory/CPU during idle and generation; verify limiter headroom and no OOM restarts.
- [ ] Run a small local Romanian/English qualitative evaluation through the real UI; do not fabricate benchmark scores or reports.
- [ ] Compare against acceptance thresholds approved by Founder; document failure cases and limitations.

## 8. Rollback plan

- [ ] Keep `RAI_GATEWAY_ENABLE_INFERENCE=false` and provider URLs `off` as the default rollback state; disable inference first.
- [ ] Keep existing Basic Auth fallback (`RAI_AUTH_MODE=basic`) if OAuth verification must be rolled back.
- [ ] Stop/remove the isolated inference service and its internal route; public app remains available without completion.
- [ ] Redeploy the last verified commit/image; restarting clears in-memory OAuth sessions and run state (no database migration).
- [ ] Rotate any credentials if compromised; verify no secrets in logs/artefacts.
- [ ] Record exact rollback commands and owner in the change record.

## 9. No new spending / Founder gates

- [ ] No paid API, hosted inference, model purchase, cloud GPU or new infrastructure is activated by this task.
- [ ] Any VPS resize, model download/storage, paid service or external provider requires explicit Founder approval with estimated cost.
- [ ] Founder acceptance required for: model licence, pinned revision, deployment topology, auth configuration, inference enablement, real-traffic exposure and rollback readiness.
- [ ] Until all checklist items are approved and verified, keep production inference OFF and report VPS integration as **NOT READY / NOT EXECUTED**.

## 10. Verification evidence to attach after future integration

- [ ] Pinned artefact digests and licence record.
- [ ] Service/container hardening diff and network/port scan from public and internal perspectives.
- [ ] Auth/CSRF/Origin and inference-disabled checks against the deployed ingress.
- [ ] Real completion request/response sample (redacted) and measured telemetry.
- [ ] Rollback drill result.
