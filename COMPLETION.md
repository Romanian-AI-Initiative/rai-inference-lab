# Text Completion — base-model UI, API and provider contract

> **Status:** Local base-model text-completion support is implemented and verified with mocked providers only. The **Rai-150M-Base** entry is a truthful repository catalogue entry: **no Rai-150M-Base weights, tokeniser, runtime or local inference backend is present, connected or verified in this release.** The public container deployment remains inference-disabled and provider-disabled. See [VPS-INTEGRATION-READINESS.md](VPS-INTEGRATION-READINESS.md) for the separate, not-executed VPS checklist.

## 1. Chat vs base-model text completion

| Experience | Endpoint | Input | Model expectation |
| --- | --- | --- | --- |
| **AI Chat** (existing) | `POST /api/chat` | Conversation `messages` with roles (`user`/`assistant`/`system`) | Chat-capable model (`capabilities.chat: true`) |
| **Advanced Lab** (existing) | `POST /api/lab/run` | Single instruction prompt normalised into one user message | Chat-capable model (`capabilities.chat: true`) |
| **Text Completion** (new) | `POST /api/completion` | Raw `prompt` prefix + generation parameters | Base/raw completion-capable model (`capabilities.textCompletion: true` and adapter `streamCompletion`) |

Completion is intentionally **not** converted into chat messages. The gateway does not add roles, a chat template, system instructions or assistant prefill. The prompt is validated as non-empty text (1–8,000 characters) and forwarded byte-for-byte, including leading/trailing whitespace, because whitespace can be part of a base-model prefix.

Capability metadata is explicit:

- `chat: boolean` — chat conversation capability.
- `textCompletion: boolean` — raw completion capability, advertised only when the adapter/backend supports it.
- `streaming: boolean`, plus provider metadata (`resident`, `quantisation`, `engine`, `providerVersion`, optional `revision`).

The gateway rejects incompatible combinations with `400 capability_mismatch` before calling any provider:

- `/api/chat` and `/api/lab/run` require `capabilities.chat === true`.
- `/api/completion` requires `capabilities.textCompletion === true` and `adapter.streamCompletion(...)`.

## 2. Rai-150M-Base catalogue entry

`server/modelCatalogue.ts` defines `MODEL_CATALOGUE`, exposed by `GET /api/models` as a separate `catalogue` array (never merged into discovered/inference-eligible `models`):

```json
{
  "id": "rai-llm/rai-150m-base",
  "label": "Rai-150M-Base",
  "publisher": "rai-llm",
  "modelType": "base",
  "instructionTuned": false,
  "capabilities": { "chat": false, "textCompletion": true },
  "availability": "catalogue-only",
  "connected": false,
  "provider": null,
  "revision": null,
  "contextWindow": null,
  "licence": "unverified",
  "notes": "Pretrained base language model for raw text completion only (not a chat or instruction-tuned assistant). Catalogue entry only: no local inference backend is connected or verified..."
}
```

Truthfulness rules:

- `rai-llm/rai-150m-base` is classified as a **base language model**, not a chatbot/instruction-tuned assistant (`chat: false`, `instructionTuned: false`).
- It is **not connected**, **not discovered**, **not resident**, and never appears as an operational provider model.
- Unknown fields (`provider`, `revision`, `contextWindow`, licence) are explicitly `null`/`unverified` rather than invented.
- The model selector in Text Completion lists only discovered completion-eligible provider models; the catalogue entry is displayed separately with a **Catalogue only · not connected** badge and cannot be selected for generation.
- A future verified backend may report `rai-llm/rai-150m-base` through a provider adapter (for example `rai-cpu:rai-llm/rai-150m-base`); only then would it become eligible. No such backend exists in this repository.

## 3. User interface

Dedicated workspace **Completare text / Text Completion** (`#/completion`), using the existing RAI Inference Lab layout, colours, typography and Advanced Lab components:

- **Model selector** — only discovered models advertising `textCompletion` + streaming; disabled when no compatible backend is connected.
- **Catalogue panel** — truthful Rai-150M-Base catalogue status.
- **Starting text (prompt prefix)** — separate editor; hint explains raw text/no chat template and preserved whitespace; local clear-prefix button.
- **Advanced parameters** — progressively disclosed in a `<details>` panel: maximum new tokens, temperature, top-p, optional seed (0–2147483647; blank omits), plus reset to defaults. Controls lock while streaming.
- **Generate continuation / Stop** — streamed generation; Stop aborts the request and retains any partial continuation; cancelled state is labelled honestly.
- **Generated continuation** — separate output region distinct from the prompt, with Copy continuation and Clear continuation controls. No automatic persistence of prompts or results (in-memory tab state only).
- **Result metadata** — Model ID, Model revision (`Not reported` when unknown), Provider/backend, Generated tokens, Generation duration, Tokens per second, Execution status and error details. Only measured or provider-reported values are displayed; unavailable fields are never estimated or invented.
- **States** — offline, inference locked, no compatible model, idle, streaming/waiting, complete, truncated/incomplete, stopped, no continuation and error states are explicit and announced through an ARIA live region.
- **Language** — Romanian default with English switching for all labels, hints, errors and metadata headings.

Existing AI Chat and Advanced Lab behaviour is unchanged.

## 4. API contract — `POST /api/completion`

### Request

Canonical JSON body (strict allowlist; unknown fields rejected):

```json
{
  "model": "provider:model",
  "prompt": "Inteligența artificială poate ajuta societatea prin ",
  "parameters": {
    "max_new_tokens": 128,
    "temperature": 0.7,
    "top_p": 0.9,
    "seed": 42
  }
}
```

- `model` — namespaced `provider:model` (1–200 chars), must be discovered through read-only provider listing and allowed by the configured model allowlist.
- `prompt` — non-empty after trim, at most 8,000 characters; original string (including trailing whitespace) is preserved.
- `parameters` (optional object; unknown keys rejected):
  - `max_new_tokens` — integer `1..min(4096, server max output tokens)`; defaults to `min(128, server ceiling)`.
  - `temperature` — finite `0..2`; default `0.7`.
  - `top_p` — finite `0..1`; default `0.9`.
  - `seed` — optional integer `0..2147483647`; omitted by default.
- `Content-Type: application/json` required; body bounded by `RAI_GATEWAY_MAX_BODY_BYTES` (64 KiB default).

### Response — SSE stream (`text/event-stream`)

The existing streaming pipeline is reused. A `200` response is only sent after the provider has accepted the request; no success response is produced when inference has not occurred.

| Event | Data | Meaning |
| --- | --- | --- |
| `start` | `{ runId, kind: "completion", provider, model, revision, startedAt, params: { temperature, topP, maxTokens, seed? }, reasoning }` | Provider/model actually selected; `revision` is `null` when provider metadata does not report one. |
| `delta` | `{ text: string }` | Actual continuation chunk from the provider (never chat content). |
| `telemetry` | `{ telemetry: { timeToFirstTokenMs, totalLatencyMs, outputTokens, tokensPerSecond, gpuMemoryMb, gpuAdapterMemory } }` | Provenance-labelled values; unavailable fields are `null`/`unavailable`. |
| `done` | `{ finishReason, truncated, outcome }` | Terminal frame: `finishReason` in `stop|length|content_filter|tool_calls|other`; `truncated` true for length limit; `outcome` `final-answer` or `no-final-answer`. |
| `error` | `{ error: { code, message, retryable } }` | Mid-stream failure after headers were sent. |

Pre-stream HTTP failures use the existing structured JSON error body `{ error: { code, message, retryable } }`:

- `503 inference_disabled` — inference not approved/enabled.
- `404 model_not_found` — model not discovered/allowed.
- `400 capability_mismatch` — wrong task/model combination or adapter lacks completion streaming.
- `400 invalid_request` / `413 payload_too_large` / `415 unsupported_media_type` — validation/body errors.
- `409 model_not_ready` — optional resident-model gate rejects an unconfirmed model.
- `502 upstream_http_error` / `503 backend_unreachable` / `504 timeout` / etc. — provider/transport failures.

Cancellation is client-driven abort of the HTTP request; the gateway aborts the upstream provider request, releases the concurrency slot and records the run as cancelled when recording is enabled. The same first-token, idle, total-timeout and shared concurrency limits as Chat/Lab apply.

### Authentication, CSRF, origin and privacy

- In local mode the gateway remains loopback-only with Host/Origin validation and no anonymous public exposure.
- In the optional GitHub OAuth deployment, `/api/completion` is under the same gateway session middleware as `/api/chat`: valid session required, unsafe `POST` requires exact `Origin` equal to the public origin and `X-RAI-CSRF` equal to the session-bound token. No authentication or CSRF protection is weakened.
- Public deployment (`compose.yaml`) pins `RAI_GATEWAY_ENABLE_INFERENCE=false`, `RAI_GATEWAY_OLLAMA_URL=off`, `RAI_GATEWAY_LMSTUDIO_URL=off`; `POST /api/completion` returns `503 inference_disabled`.
- Gateway logs record method/path/status/timing and fixed event codes; prompts, continuations, seeds and tokens are never logged by default.
- Opt-in run records accept `kind: "completion"`; prompts remain SHA-256-redacted by default and output is stored only as digest/length in records.

## 5. Provider adapter contract

`server/adapters/types.ts`:

```ts
export interface AdapterCompletionRequest {
  model: string      // provider-native model ID (provider prefix removed by gateway)
  prompt: string     // raw prefix, never converted to chat messages
  params: GenerationParams
}

export interface InferenceAdapter {
  id: AdapterProviderId
  label: string
  health(signal?: AbortSignal): Promise<void>
  listModels(signal?: AbortSignal): Promise<AdapterModelInfo[]>
  streamChat(request: AdapterChatRequest, context: AdapterContext): AsyncIterable<AdapterStreamEvent>
  streamCompletion?(
    request: AdapterCompletionRequest,
    context: AdapterContext,
  ): AsyncIterable<AdapterStreamEvent>
}
```

Adapters advertise `capabilities.textCompletion` and optional per-model `revision` in `AdapterModelInfo`. The gateway is capability-driven and not hardcoded to Ollama.

Implemented adapters:

- **OllamaAdapter** — `streamCompletion` calls `POST /api/generate` with `{ model, prompt, raw: true, stream: true, options: { temperature, top_p, num_predict, seed? } }`, parses NDJSON `response` frames and final `done` frame/telemetry (`eval_count`, `eval_duration`, `done_reason`). It never calls `/api/chat` for completion.
- **OpenAiCompatibleAdapter** — `streamCompletion` calls `POST /completions` (relative to the validated `/v1` base URL) with `{ model, prompt, stream: true, stream_options: { include_usage: true }, temperature, top_p, max_tokens, seed? }`, parses SSE `choices[0].text` deltas and final finish/usage telemetry. It never calls `/chat/completions` for completion.

### Future CPU / Transformers backend (not implemented)

A future Python/Transformers CPU service or other compatible backend should:

1. Run as a **separate process/service** from the public-facing web container, bound to loopback/private networking only; never expose a public port.
2. Implement the adapter contract above (new provider adapter in `server/adapters/`, with validated loopback base URL and explicit provider ID), or implement a completion adapter reusing the same request/response normalisation and truthful metadata rules.
3. Advertise `capabilities.textCompletion: true`, optional `revision` (pinned model commit/hash) and residency/context metadata only when actually known.
4. Keep the gateway inference gate (`RAI_GATEWAY_ENABLE_INFERENCE`), model allowlist, concurrency/timeouts, auth/CSRF/origin enforcement and deployment inference-disabled defaults unchanged.
5. Never fabricate tokens, telemetry or success; if the backend is unavailable, `listModels`/`streamCompletion` must produce structured errors and the UI stays disabled/unavailable.

## 6. Security boundaries and deployment compatibility

- No new environment variables were required; safe defaults are unchanged.
- `compose.yaml`, Dockerfile hardening, nginx ingress, authentication modes and provider-off defaults are unchanged.
- No model download, network port opening, external AI request or spending was performed.
- The completion path reuses the same validation, body limits, concurrency gate, timeout/cancellation, logging redaction and authentication middleware as existing inference routes.

## 7. What remains unimplemented

- No Rai-150M-Base weights, tokeniser, Python/Transformers CPU service, model licence verification or real inference provider are included or connected.
- No verified real-model performance numbers or benchmark results are claimed.
- No automatic prompt/result persistence, model download/load/unload, or public inference service.
- VPS integration is deliberately **not executed**; see [VPS-INTEGRATION-READINESS.md](VPS-INTEGRATION-READINESS.md) for the Founder checklist.
