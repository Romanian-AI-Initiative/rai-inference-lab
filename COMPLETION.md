# Text Completion — base-model UI, API and provider contract

> **Status:** The optional CPU worker and gateway adapter are prepared and tested only with synthetic fixtures. No Rai weights or live backend are connected. Public Compose remains inference-disabled. See [G5 CPU review](G5-CPU-REVIEW.md) for metadata, tests and approval gates.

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
  "revision": "9f8cf0dc50568a07ee6d65f01e64c20fe9cd6a6a",
  "contextWindow": 4096,
  "licence": "apache-2.0",
  "notes": "Pretrained base language model for raw text completion only (not a chat or instruction-tuned assistant). Catalogue entry only: no local inference backend is connected or verified..."
}
```

Truthfulness rules:

- `rai-llm/rai-150m-base` is classified as a **base language model**, not a chatbot/instruction-tuned assistant (`chat: false`, `instructionTuned: false`).
- It is **not connected**, **not discovered**, **not resident**, and never appears as an operational provider model.
- Published metadata does not establish residency. The catalogue provider stays null.
- The model selector in Text Completion lists only discovered completion-eligible provider models; the catalogue entry is displayed separately with a **Catalogue only · not connected** badge and cannot be selected for generation.
- Only verified discovery of `cpu:rai-llm/rai-150m-base` replaces this disconnected card with an eligible CPU model.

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
- Public deployment (`compose.yaml`) enables application inference for authenticated RAI contributors via the private relay only after approved redeploy, keeps `RAI_GATEWAY_OLLAMA_URL=off` and `RAI_GATEWAY_LMSTUDIO_URL=off`, and requires the host relay generation gate to be approved separately.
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

### Optional CPU / Transformers backend

The optional CPU worker and gateway adapter are prepared and tested only with synthetic fixtures. No Rai weights or live backend are connected. Public Compose remains inference-disabled. See [G5 CPU review](G5-CPU-REVIEW.md) for metadata, tests and approval gates.

`RAI_GATEWAY_CPU` selects the fixed Unix socket adapter only with approved deployment, GitHub authentication, strict residency, single model and slot, no HTTP providers or recording. Worker token limits are 512 input and 128 new tokens. See the review for additional guards.
