# Architecture

RAI Inference Lab supports Romanian and English chat, text completion, evaluation and reports. The React interface runs in the browser. **The Node.js gateway is the backend server.** It checks requests and sends them to the program that runs the model.

## Where everything runs

Read either column from top to bottom. They are two ways to run the same app, not two machines that connect to each other. Matching colours identify the same jobs. **Boxes inside boxes show where programs run. Arrows show communication or access to files.**

[![Local setup on one machine and VPS setup with the browser on a separate machine. The app container holds nginx and the gateway. The gateway uses either two separate host services, the relay and Ollama, or a Python process in a second app-managed container.](assets/architecture.svg)](assets/architecture.svg)

### Machines, containers and programs

- **Local development:** The browser, Vite, gateway and model servers all run directly on the developer's computer. Vite serves the UI and forwards `/api/*` to the gateway. The local CLI tools can call the gateway without going through Vite.
- **VPS deployment:** The browser stays on the user's computer. The VPS is a Linux virtual machine on the hosting provider's physical hardware. Within this diagram, **host** means the VPS operating system that runs Docker. A **host process** is a program running directly on that operating system, outside the containers.
- **Coolify proxy container:** Coolify manages Traefik separately from this application's [Compose file](compose.yaml). Traefik accepts public HTTPS requests and forwards them to port `8080` on the app container.
- **App container:** The [Dockerfile](Dockerfile) builds one image. When Docker starts a container from it, the [startup script](deploy/docker-entrypoint.sh) launches `nginx` and `node /app/server/index.ts` as separate processes. nginx serves the UI files and forwards `/api/*` to the gateway. Neither program runs inside the other.

An **executable** is a file such as `node` or `python`. A **process** is a running instance of a program. A Docker **image** packages files and software; a **container** is the environment Docker creates from that image to run processes. The diagram shows running programs and their locations, not the images used to create them.

### Which program runs the model?

The gateway selects one mode at startup. The two branches below the VPS gateway are alternatives.

1. **Local HTTP:** The gateway calls Ollama, LM Studio or another supported local server over `127.0.0.1`. Local generation is off until `RAI_GATEWAY_ENABLE_INFERENCE=true` and a gateway restart.
2. **Private Ollama (the [Compose configuration](compose.yaml)):** Ollama runs as a separate server process on the VPS host, managed by `ollama.service`. This project does not start an Ollama container. The [relay](deploy/rai-ollama.service) is another host process: systemd starts `/usr/bin/node /opt/rai-ollama/relay.mjs` on demand. The relay checks the model policy and calls Ollama at `127.0.0.1:11434`. It does not start or contain Ollama. This mode supports model discovery and text completion only. Generation also requires the host relay's approval switch.
3. **CPU worker (optional [review configuration](compose.cpu-review.yaml)):** The [worker Dockerfile](cpu/Dockerfile) builds a separate image containing Python, PyTorch, Transformers and [service.py](cpu/service.py). The `cpu` container runs `python service.py`. That Python process is the worker: it loads `rai-llm/rai-150m-base` from the VPS disk mounted read-only at `/model` and generates text on the CPU. It has no network access and uses neither Ollama nor the relay. The base Compose file does not start it.

**Why the two socket paths?** `127.0.0.1` means “here” inside each container or on the host. nginx can reach the gateway at `127.0.0.1:8787` because they share a container. The gateway cannot reach host Ollama that way. Instead, it connects to the relay through `/run/rai-ollama/relay.sock` in a read-only mount of the host directory. In CPU mode, the two containers share `/ipc/rai.sock` through the `cpu-ipc` Docker volume. Both sockets are communication endpoints, not programs.

### What each surface can do

- Discovery, Model Library, Settings, the benchmark catalogue and dry-run plans work while live inference is locked.
- Live generation uses `POST /api/chat`, `POST /api/lab/run` or `POST /api/completion`, subject to the inference gate, model capability, allowlist and concurrency limit.
- Benchmark live execution is a double-gated CLI path (`RAI_BENCHMARK_ALLOW_LIVE=true` and `--confirm-live`). The browser only plans.
- Run records and reports are opt-in and local. Nothing is uploaded.
- Preflight and live benchmarks call the local gateway directly. The export CLI reads recorded runs from disk without a running gateway.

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

Read the sequence diagrams from top to bottom. Each shaded group names **where** the participants run. Solid arrows are requests and dashed arrows carry responses. A process pointing to itself is doing work internally. For example, the code that translates a request for Ollama (the *adapter*) runs inside the Node.js gateway.

The examples show successful requests unless a decision is shown. The browser never calls a model server directly.

### Gateway startup

```mermaid
flowchart TB
  Local["Local machine<br/>npm run gateway"] --> Start["Node.js gateway reads its configuration"]
  App["VPS · app container<br/>Startup script launches Node.js"] --> Start
  Start --> Valid{"Valid config?"}
  Valid -->|No| Stop["Exit without listening"]
  Valid -->|Yes| Mode{"Mode?"}
  Mode -->|Local HTTP| HTTP["Use local Ollama<br/>or LM Studio over HTTP"]
  Mode -->|Private Ollama| Relay["Use the socket to the<br/>Node.js relay on the VPS"]
  Mode -->|CPU worker| CPU["Use the socket to the<br/>Python worker container"]
  HTTP --> Listen["Gateway listens on 127.0.0.1:8787 by default"]
  Relay --> Listen
  CPU --> Listen
  classDef gateway fill:#59401a,stroke:#ffc566,color:#fff
  class Start,Listen gateway
```

`RAI_GATEWAY_PRIVATE_OLLAMA` and `RAI_GATEWAY_CPU` cannot both be on. Selecting a mode tells the gateway how to reach the other programs. It does not launch them.

### Local development: open the app and find models

Vite serves the interface and forwards API calls. The browser first checks `GET /api/health`. If the gateway responds successfully, the browser requests `GET /api/models` separately. The examples below show the main read-only checks for each configured server.

```mermaid
sequenceDiagram
  box rgba(108,204,167,0.10) Local machine
    participant B as Browser
    participant V as Vite
    participant G as Node.js gateway
    participant O as Ollama
    participant L as LM Studio
  end
  B->>V: Open localhost:5173 or :4173
  V-->>B: React interface
  loop First /api/health, then /api/models
    B->>V: GET request
    V->>G: Forward to 127.0.0.1:8787
    opt Ollama configured
      G->>O: GET /api/version<br/>or /api/tags
      O-->>G: Version or installed models
    end
    opt LM Studio configured
      G->>L: GET /v1/models
      L-->>G: Available models
    end
    G-->>V: Health status or model list
    V-->>B: Return this response
  end
```

The gateway can check both servers in parallel. It also requests available metadata, such as whether a model is already loaded. Unknown values stay `null`.

### VPS: open the app and find private Ollama models

This example starts with a signed-in user. Traefik handles HTTPS. nginx asks the gateway to verify the session before serving the interface. Only the relay talks to the Ollama server on the VPS.

```mermaid
sequenceDiagram
  box rgba(108,204,167,0.10) User's machine
    participant B as Browser
  end
  box rgba(137,189,241,0.10) VPS · proxy container
    participant T as Traefik
  end
  box rgba(137,189,241,0.18) VPS · app container
    participant N as nginx
    participant G as Node.js gateway
  end
  box rgba(228,162,202,0.12) VPS host · outside Docker
    participant R as Node.js relay
    participant O as Ollama server
  end
  B->>T: HTTPS GET /
  T->>N: HTTP :8080
  N->>G: GET /api/auth/verify
  G-->>N: Session valid
  N-->>T: UI files
  T-->>B: React interface
  loop First /api/health, then /api/models
    B->>T: HTTPS GET
    T->>N: Forward request
    N->>G: 127.0.0.1:8787
    G->>R: Discover via<br/>relay.sock
    R->>O: GET /api/tags
    O-->>R: Installed models
    R-->>G: Approved entries<br/>and generation switch
    G-->>N: Health status<br/>or allowed models
    N-->>T: JSON
    T-->>B: JSON over HTTPS
  end
```

Discovery works even when generation is disabled. In either setup, `/api/models` keeps catalogue-only entries separate from usable models. For example, seeing Rai-150M-Base in the catalogue does not mean a server can run it.

### Before generation: checks inside the Node.js gateway

These checks apply to `/api/chat`, `/api/lab/run` and `/api/completion`. The gateway checks the model again for each run, even if the browser already listed it.

```mermaid
flowchart TB
  Req["Check origin, session if required,<br/>headers and generation switch"]
  Req -->|Rejected| Deny["Return an error<br/>without generating text"]
  Req -->|Passed| Valid["Validate input, allowed models<br/>and any private limits"]
  Valid -->|Rejected| Deny
  Valid -->|Passed| Verify["Look up the model again<br/>using the configured connection"]
  Verify -->|Unavailable| Deny
  Verify -->|Found| Cap["Check task support and<br/>whether loading is required"]
  Cap -->|Wrong task| Mismatch["capability_mismatch"]
  Cap -->|Required but not loaded| NotReady["model_not_ready"]
  Cap -->|Ready| Slot{"Free slot?"}
  Slot -->|No| Busy["overloaded"]
  Slot -->|Yes| Run["Reserve slot and request generation"]
  classDef gateway fill:#59401a,stroke:#ffc566,color:#fff
  class Req,Run gateway
```

In private Ollama mode, the gateway also requires a signed-in member, a text completion request, a prefix of at most 512 UTF-8 bytes and available member quota. It checks for a busy gateway before discovery as well. The relay independently decides whether generation is allowed.

### Local generation: chat, Advanced Lab and text completion

The three workspaces share the same local route through Vite. **Chat** asks for a reply. **Advanced Lab** turns one instruction into a user message. **Text Completion** asks the model to keep writing from the exact text supplied.

```mermaid
sequenceDiagram
  box rgba(108,204,167,0.10) Local machine
    participant B as Browser
    participant V as Vite
    participant G as Node.js gateway
    participant M as Ollama or LM Studio
  end
  alt AI Chat
    B->>V: POST /api/chat
    V->>G: Conversation messages
  else Advanced Lab
    B->>V: POST /api/lab/run
    V->>G: One instruction
    G->>G: Make one user message
  else Text Completion
    B->>V: POST /api/completion
    V->>G: Starting text, including spaces
  end
  G->>G: Check request
  G->>M: Check available models
  M-->>G: Model details
  G->>G: Check task and slot
  alt Chat or Lab
    G->>M: Send messages
  else Text Completion
    G->>M: Send exact starting text
  end
  loop As text arrives
    M-->>G: Generated text
    G-->>V: Stream text
    V-->>B: Display text
  end
  M-->>G: Finish reason and<br/>available measurements
  G-->>V: Measurements<br/>and final status
  V-->>B: Finish the run
```

For chat and Lab, the gateway calls Ollama's `/api/chat` or LM Studio's `/v1/chat/completions`. For text completion, it calls Ollama's `/api/generate` (`raw: true`) or LM Studio's `/v1/completions`. The browser can show a reasoning indicator during chat, but it never receives reasoning text.

### VPS generation: private Ollama

The gateway uses `/run/rai-ollama/relay.sock` twice: first to look up the model, then to request generation. The **relay** checks the installed version again just before asking Ollama to generate. Both calls to Ollama use HTTP on the VPS host at `127.0.0.1:11434`.

```mermaid
sequenceDiagram
  box rgba(108,204,167,0.10) User's machine
    participant B as Browser
  end
  box rgba(137,189,241,0.10) VPS · proxy container
    participant T as Traefik
  end
  box rgba(137,189,241,0.18) VPS · app container
    participant N as nginx
    participant G as Node.js gateway
  end
  box rgba(228,162,202,0.12) VPS host · outside Docker
    participant R as Node.js relay
    participant O as Ollama server
  end
  B->>T: POST<br/>/api/completion
  T->>N: HTTP :8080
  N->>G: 127.0.0.1:8787
  G->>G: Check request
  G->>R: Discover models
  R->>O: GET /api/tags
  O-->>R: Installed models
  R-->>G: Approved entries
  G->>G: Check task and slot
  G->>R: Send starting text
  R->>R: Check switch<br/>and policy
  R->>O: GET /api/tags
  O-->>R: Installed model details
  R->>R: Verify version
  R->>O: POST /api/generate<br/>with raw text
  loop Until the run ends
    O-->>R: Text or final result
    R-->>G: Checked response
    G-->>N: Stream event
    N-->>T: Forward event
    T-->>B: Deliver over HTTPS
  end
```

### VPS generation: optional CPU worker

The path through the app container stays the same. In this mode the gateway talks directly to the **Python worker** over the shared socket. The worker loads the model once at startup, not on each request. Neither the relay nor Ollama participates.

```mermaid
sequenceDiagram
  box rgba(108,204,167,0.10) User's machine
    participant B as Browser
  end
  box rgba(137,189,241,0.10) VPS · proxy container
    participant T as Traefik
  end
  box rgba(137,189,241,0.18) VPS · app container
    participant N as nginx
    participant G as Node.js gateway
  end
  box rgba(228,162,202,0.12) VPS · CPU container
    participant P as Python worker
  end
  Note over P: At startup, load /model<br/>from the VPS disk
  B->>T: POST<br/>/api/completion
  T->>N: HTTP :8080
  N->>G: 127.0.0.1:8787
  G->>G: Check request
  G->>P: Check readiness<br/>via /ipc/rai.sock
  P-->>G: Ready, model name<br/>and version
  G->>G: Check model and slot
  G->>P: Send starting text<br/>via /ipc/rai.sock
  loop Until the run ends
    P-->>G: Text or final result
    G-->>N: Stream event
    N-->>T: Forward event
    T-->>B: Deliver over HTTPS
  end
```

The same readiness check supplies the CPU model information for `/api/health` and `/api/models`.

In all three generation scenarios, the gateway sends text to the browser as server-sent events (SSE). **Stop** closes the request through the same chain. The gateway cancels the upstream request and releases the slot. First-token, idle and total timeouts apply; there are no automatic retries. The UI distinguishes a complete response from a length limit, another stop reason, no final answer, cancellation or an error.

### Local records, comparison and reports

When `RAI_GATEWAY_RECORD_RUNS` is off, the gateway writes no run record. The supplied VPS configuration keeps recording off. This example shows local recording enabled, with prompt text omitted by default.

```mermaid
sequenceDiagram
  box rgba(108,204,167,0.10) Local machine
    participant B as Browser
    participant V as Vite
    participant G as Node.js gateway
    participant D as Local disk
    participant CLI as Export CLI
  end
  G->>D: Append run to JSONL
  alt Results or Reports in the browser
    B->>V: List, compare<br/>or export runs
    V->>G: Forward the API request
    G->>D: Read stored runs
    D-->>G: Selected records
    G-->>V: Results, comparison<br/>or report file
    V-->>B: Display results<br/>or download report
  else npm run export:runs
    CLI->>D: Read stored runs directly
    D-->>CLI: Run records
    CLI->>D: Write the export bundle
  end
```

The browser uses `GET /api/runs`, `GET /api/runs/compare` and `POST /api/reports/export`. The CLI can write JSON, CSV, HTML and an optional PDF without starting Vite or the gateway. Nothing is uploaded.

## Security boundaries

- **Network:** gateway binding is fixed to `127.0.0.1`; default allowed browser origins are explicit loopback origins; provider URLs must be loopback `http://127.0.0.1:<port>` URLs with fixed paths. Redirects on local requests are refused.
- **Inference:** disabled by default; enabling requires operator configuration and restart. The optional resident-model gate fails closed when residency cannot be confirmed.
- **Input handling:** strict JSON content-type checks, body-size limits, parameter range validation, bounded streaming frames and no dynamic code execution of model output.
- **Preview headers:** the production preview sends CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and a restrictive permissions policy.
- **Privacy:** reasoning text is never stored/exported/displayed; prompts are redacted by default in records and exports. Provider-side logs are outside the gateway boundary and remain the operator's responsibility.

## Deployment and authentication

[Compose](compose.yaml) publishes no host ports. The browser checks that `/rai-deploy-config.js` matches the site's HTTPS origin. The gateway accepts `RAI_GATEWAY_PUBLIC_ORIGIN` in deployment mode; local builds keep the loopback-only rules.

Private Ollama requires GitHub authentication. The gateway checks organisation membership with GitHub, manages the session cookie and checks the origin and CSRF token on requests that change state. nginx checks access to static files through `auth_request`. Basic Auth alone is only a fallback outside private Ollama mode. See [deployment](DEPLOYMENT.md) and [authentication](AUTHENTICATION.md).

## Rai-150M-Base integration status

The [CPU review](G5-CPU-REVIEW.md) covers synthetic tests of the optional Python worker, not a live test of the Rai weights. The private Ollama setup is separate: Compose enables generation on the app side, but the relay must also enable it and verify the model. A catalogue entry alone does not confirm a running model. See [text completion](COMPLETION.md).

## Storage and lifecycle

- No database is required. Run records are optional local JSONL files.
- Browser storage holds only the interface language and preferred report format.
- Locally, npm scripts start the gateway and Vite. In the app container, the startup script starts and supervises the gateway and nginx.
