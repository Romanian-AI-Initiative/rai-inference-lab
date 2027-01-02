# Open Questions & Clarifications — Deterministic Tool-Call Validator (#5)

## A. Enforcement and integration

### Q1. Where does the enforcement point live, and in which runtime? 

**Question:** When an agent eventually calls a tool, will the gate run (a) inside a Python agent/tool process, (b) in the Node/TypeScript gateway, or (c) as a separate policy sidecar/service? How does the chosen runtime reach this Python module?

**Context:** The module is Python. The existing gateway and adapters are TypeScript, and the only Python service is the CPU model server. There is no agent loop or tool runtime yet.

**Options / implications:**

- **Python tool runtime (import directly).** Simplest and strongest: `from tools.tool_call_validator import ToolCallValidator` in the same process that executes tools. The object validated is the object executed. Implies the future agent/executor is Python, or Python tools sit behind the existing IPC socket pattern.
- **Node gateway is the gate.** Node cannot import this module directly. Choices are: maintain a **TypeScript port** (duplicated policy, drift risk), shell out / call a Python sidecar per call (latency, process management, a new trust boundary), or run a small Python PDP over the existing loopback socket/IPC. If Node parses JSON first and forwards to Python tools, the cross-runtime integer/parse issues in Q5/Q7 apply.
- **Sidecar PDP (language-neutral).** One Python decision service over loopback HTTP/socket; both Node and Python call it. Adds availability and fail-open/closed questions (Q3), a transport contract, and deployment work (compose/Dockerfile).

**If unanswered:** the module merges as a library MVP, but G5 cannot sign off the “integration point” acceptance criterion because none exists.

**Current default:** none assumed; the module is callable in-process from Python only.

**Suggested:** decide the executor runtime first; prefer validating **in the same runtime/process that executes the tool** (the paper’s safest position), and treat any gateway check as advisory with a mandatory tool-wrapper re-check.

---

### Q2. At which hook position do we validate, and how is “the exact validated call” guaranteed? (single parse / TOCTOU / decision binding)

**Question:** How do we ensure the arguments the policy approves are byte-for-byte the arguments the tool receives — no second parse, no framework coercion (`"250"` → `250`), no key repair, no mutation between check and execution? Do we want a sealed object plus a signed/hashed decision token now?

**Context:** Agent frameworks decode the arguments string, may run a repairing/lenient parser, coerce types, and expose hooks at several stages. The paper found pre-coercion hooks both over-block and disagree with the executed value, and recommends a **single shared parse** or **re-validation at the tool wrapper**. The validator already documents “execute the exact object validated, without mutation or re-parsing,” but nothing enforces that.

**Options / implications:**

- **Tool-wrapper validation (recommended).** Wrap each tool function; parse strictly with `validate_json` (or accept the already-decoded object), validate, then invoke the wrapped function with that same object. Minimises parser/coercion differentials. Requires the wrapper to be the only path to the tool.
- **Framework pre-tool hook.** Easier to attach centrally, but the hook may fire before schema coercion or read a different attribute than the tool receives (the paper’s failure mode). Must verify the hook payload is populated and is the post-coercion object.
- **Gateway-only check.** Centralised but farthest from execution; must re-check at the tool because the gateway’s parse and the executor’s parse can differ (Q5/Q7).
- **Decision binding (F3 from the review).** Return a canonical hash (RFC 8785 JCS) of tool + arguments and a decision token; the executor recomputes and verifies immediately before running. Closes mutation/re-parse/TOCTOU windows and gives an audit correlation id, but adds a small canonicalisation/versioning contract and (if signed) key management.

**If unanswered:** a future integration can accidentally validate a different object than the one executed — the exact “tool-call smuggling” class the issue is meant to prevent.

**Current default:** the validator is pure and does not mutate input; it returns a result but **no token/sealed copy**. Callers must currently honour the contract by convention.

**Suggested:** for the MVP, mandate the tool-wrapper position and pass the validated object through; add the hash/token when the executor is built (track as a follow-up rather than expanding issue #5).

---

### Q3. Fail-open vs fail-closed, missing payloads, and auditability

**Question:** If the validator raises unexpectedly, is unreachable (sidecar down), is misconfigured, or the hook receives **no arguments for a tool that requires them**, should the call be blocked or allowed? What is recorded, and how do we prove the guard actually ran?

**Context:** The module itself was fuzzed with 20k+ random/exotic inputs with zero escapes and converts malformed calls to DENY, but the **PEP/transport** around it can still fail. The paper’s 9 bypasses were an integration that filtered an empty mapping on every call with no error. CONTRIBUTING/SECURITY already emphasise default-disabled and honest reporting.

**Options / implications:**

- **Fail-closed (recommended for a security gate).** Any parse error, validator error, timeout, missing hook attribute, or empty args for a parameterised tool → DENY + audit event. Risk: a gate bug or outage blocks all tool use (availability), which is acceptable for an MVP with no production tools.
- **Fail-open.** Preserves availability but recreates an ungoverned path; should only be chosen explicitly with compensating controls and alerting.
- **Audit event schema.** Decide fields now: timestamp, tool name (sanitised — Q10), decision, code, field path, policy/schema version, call/request id, and a canonical-args hash (never raw secrets). Reuse the repo’s existing telemetry/export conventions (`server/export.ts`, `server/runRecord.ts`) if events flow through the gateway.
- **Guard-invoked health check.** Add a startup self-test and/or a metric/counter of evaluated calls so a mis-wired hook that silently evaluates nothing is visible.

**If unanswered:** integrators may copy a hook that silently no-ops, and an exception in the glue code could default to allowing execution.

**Current default:** the library never raises on malformed input and returns DENY; **the fail-open/closed behaviour of the surrounding PEP is not implemented or specified**.

**Suggested:** document “PEP MUST deny on any error or missing payload,” and include a tiny reference wrapper in a follow-up (not necessarily in this PR).

---

## B. Policy semantics to ratify

### Q5. Large integers and identifier encoding `[P1 · G5 + tool authors]`

**Question:** Will any approved tool argument need an integer beyond JavaScript’s safe range (`> 2^53−1`) — e.g. account IDs, snowflake IDs, microsecond timestamps? Should those be JSON **strings** (I-JSON), or is arbitrary-precision integer acceptable because the path is Python-only?

**Context:** The paper’s only measured strict bypass was JS parse → Python tool integer rounding (`2^54+1 → 2^54`). This repo is a Node gateway plus Python services, so the boundary is plausible. The branch now **denies** integers outside `±(2^53−1)` by default (`max_integer_abs`), with an explicit `None` opt-out, and documents string IDs.

**Options / implications:**

- **Keep the safe-integer default + string IDs.** Cross-language safe; tool schemas type identifiers as `string` (with a pattern if desired). Tool authors must follow the convention; existing schemas must not use big-int IDs.
- **Allow big ints (`max_integer_abs=None`).** Convenient for Python-only tools, but unsafe if the call transits Node/JSON.parse or a browser; the policy could approve one number and the executor receive another.
- **Per-tool/per-field opt-in.** More flexible but requires a schema keyword (e.g. an explicit `big_integer` marker) and careful review; the current global switch is simpler.

**If unanswered:** the secure default ships; a future tool with a 64-bit ID will get `limit_exceeded` and may be “fixed” by someone disabling the cap globally — a risk worth pre-empting with the string-ID convention.

**Suggested:** keep the default; document “identifiers are strings”; only set `None` for a demonstrably Python-only path.

---

### Q6. Reserved prototype keys (`__proto__`, `constructor`, `prototype`) `[P1 · G5 + tool authors]`

**Question:** Does any legitimate tool need an argument **object key** literally named `__proto__`, `constructor`, or `prototype`? Is the execution boundary Node (prototype-pollution gadget) or purely Python (no prototype chain)?

**Context:** Undeclared reserved keys were already rejected as unexpected properties. The branch additionally (a) denies them unconditionally at validation time with code `reserved_key` and a precise path, and (b) rejects schemas that declare them. The paper notes `JSON.parse` creates `__proto__` as an own property safely, but later copy/merge via assignment can trigger the setter.

**Options / implications:**

- **Keep the unconditional ban (current).** Strong default for a Node-adjacent system; negligible false-positive risk for normal tool arguments.
- **Allow when explicitly schema-declared.** Needed only for a tool that legitimately models JS/TS code structure (e.g. a code-analysis tool with a `prototype` field). Would require removing the compile-time rejection and relying on the schema; re-opens the JS merge risk unless the bridge uses safe copying (`Object.create(null)`, `structuredClone`, or explicit maps).
- **Configurable reserved set.** Adds a policy knob; more surface to misconfigure.

**If unanswered:** the ban ships; a future code-analysis/JS tool may file a false-positive request.

**Suggested:** keep the ban for now; if a real use case appears, relax per-tool with a documented safe-copy boundary rather than globally.

---

### Q7. Unicode handling and regex/schema dialect sharing with TypeScript

**Question:** Do downstream tools impose UTF-8 **byte** limits or Unicode **normalisation** (NFC/NFD)? Should the validator enforce NFC and/or a byte-length cap? And will schemas/patterns be shared with a TypeScript validator (Ajv/Zod), requiring a common regex/keyword subset?

**Context:** Romanian text uses ă/â/î/ș/ț, and diacritics have both precomposed and combining (NFD) forms — relevant to this repo’s Romanian benchmark work. The branch rejects only unpaired surrogates, counts **code points** (emoji = 1 cp / 4 bytes; ZWJ family = 5 cp / 18 bytes), and accepts both NFC and NFD. Patterns use **Python `re`** semantics (where `\w` matches `é` and `\d` matches Arabic-Indic digits), which differ from JavaScript’s ASCII `\w`/`\d`. Schema keywords are custom snake_case (`min_length`, `max_items`), not JSON Schema’s `minLength`/`maxItems`.

**Options / implications:**

- **Code-point length, no normalisation (current).** Simple; matches Python strings. A downstream byte-limited API could still reject/truncate, and a normalising downstream could change the string after approval.
- **Add `max_string_bytes` (UTF-8) and/or require NFC.** Closes byte-limit and canonical-equivalence gaps; adds configuration and a normalisation decision (reject non-NFC vs normalise-then-validate — normalising mutates the validated object and must be reflected in what executes).
- **Share schemas with TS.** If yes, either align to **JSON Schema 2020-12** (`minLength`, `maxLength`, `minItems`, `additionalProperties:false`) and restrict regexes to an ECMA-262/Python common subset, or accept dual maintenance and drift. If the gateway enforces the same policy in TS and the tool in Python, parity tests are required (the paper’s core lesson).
- **Keep Python-only schemas.** No cross-language parity burden, but two policy definitions if a TS gate is later added.

**If unanswered:** current Unicode behaviour ships; cross-language schema reuse later may force a breaking keyword/pattern audit.

**Suggested:** keep code-point + surrogate checks for the MVP; add a byte cap only when a concrete downstream limit exists; decide JSON-Schema alignment **before** a second implementation is written.

---

### Q8. Schema source of truth and relationship to model-facing tool definitions

**Question:** Where does the approved tool catalogue live (Python dict in code, JSON/YAML config, or a shared manifest), who reviews changes, and how do validator schemas stay consistent with the function/tool schemas sent to the model?

**Context:** The validator takes a trusted `tools` mapping at construction. The repo currently has no tool definitions (the model is used for completion, not function calling). When tools are introduced, the model will receive a schema (OpenAI/Ollama function format) and the validator will hold another; divergence means the model is told one contract while the gate enforces another.

**Options / implications:**

- **Single manifest → generate both.** Author one JSON Schema–like manifest; generate the model-facing function schema and compile the validator schema from it. Best consistency; requires a small generator and choosing the dialect (Q7).
- **Two hand-maintained schemas.** Simpler now; high drift risk and the exact source of “unexpected property” denials.
- **Validator schema is authoritative; derive model schema from it.** Keeps security policy first; the generator must emit the provider’s expected shape.

**If unanswered:** each new tool will invent its own definition location and review flow.

**Suggested:** when the first real tool is added, introduce one versioned manifest with a `policy_version` (also useful in audit events, Q3).

---

### Q9. Scope of semantic/per-tool safety checks

**Question:** Is issue #5 strictly the **syntactic** allowlist/schema gate, or should it also include semantic checks such as path containment (`../`), URL/SSRF allowlists, shell/command argument safety, SQL statement restrictions, amount/account policy, authorisation, and rate/quota limits?

**Context:** The module README explicitly says an ALLOW does **not** make a tool safe and that tool-specific path/URL/command/permission policy remains the caller’s responsibility. The paper’s reference policy included amount bounds, account allowlists, path containment (`/srv/data`, no `..`, no NUL) and a SQL `readonly`/`DROP` rule — those are semantic and tool-specific.

**Options / implications:**

- **Syntactic gate only (current scope).** Matches the issue text (“strict argument schemas and configurable limits”); semantic controls are separate per-tool validators/review. The README already states this boundary.
- **Add a semantic-rule layer now.** More complete security story, but expands the module substantially, requires knowing the real tools (which don’t exist yet), and risks implying coverage that isn’t there.
- **Provide extension hooks/examples.** Document a per-tool `semantic_check(value) -> Issue` hook and one reference example (e.g. safe path), without building the full rule set.

**If unanswered:** stakeholders may assume the validator blocks path traversal/SQLi/SSRF because it is called a “tool-call validator.”

**Suggested:** keep #5 syntactic; open a follow-up epic for semantic tool policies once the first tools are chosen, and state the boundary explicitly in the PR.

---

### Q10. Logging, privacy, and whether reason codes reach the UI or model

**Question:** Where are `ValidationResult`s sent — server logs, audit export, the React UI, or back to the model as a tool error? Is rejecting non-printable tool names sufficient, or should sinks further escape/hash printable names too, and do user-facing messages need Romanian/English parity?

**Context:** `reason`/`field` never echo argument **values**. Non-printable tool names (newlines, NUL, ANSI escapes, format controls, line/paragraph separators, unpaired surrogates) are now rejected as `invalid_tool_name` and are not echoed; `result.tool` can still contain a printable unknown tool name within the length cap. JSON logging escapes those safely, but plaintext logs or a terminal/UI sink could still be affected by Unicode confusables or rendering issues. CONTRIBUTING requires ro/en parity for user-facing text; the validator’s English reason strings are currently backend-oriented, while the stable `code` is localisable.

**Options / implications:**

- **Logs/audit only (recommended now).** Keep English generic reasons + stable codes; ensure the logging sink is structured JSON; add sink-side truncation/hashing/escaping for `tool` if audit identifiers must be canonicalised. No i18n needed unless shown in the UI.
- **Returned to the model for self-correction.** Codes + a concise safe message are appropriate; avoid echoing the offending value; consider token/context cost.
- **Shown in the React UI.** Then map `code` → ro/en catalog strings (the repo already type-checks catalog key parity) and sanitise before render (React escapes by default, but logs/toasts may not).

**If unanswered:** a future plaintext logger could be spoofed by a malicious tool name, and UI work could hard-code English messages.

**Suggested:** keep the non-printable rejection; document that sinks must escape/truncate printable tool names before plaintext display; treat `code` as the localisation key.

---

## C. Engineering, packaging and acceptance

### Q11. Python test runner, CI, packaging metadata, module location, and supported version

**Question:** Ratify the current Python project defaults: tests run via `npm run test:python` (the cross-platform `scripts/run-python.mjs` launcher around `unittest discover`); CI runs Python 3.12 and Node 22 on Ubuntu, Windows and macOS in `.github/workflows/ci.yml`; the module stays under `tools/tool_call_validator/`; and the root `pyproject.toml` describes distribution `rai-tool-call-validator` `0.1.0` (`>=3.12`, stdlib-only, import path `tools.tool_call_validator`). Should the optional PDP/gateway/UI diagnostic remain a development-only surface, and before any external publication should the import namespace be renamed away from the generic top-level `tools` (e.g. `rai_tool_call_validator`), should CI also build/install the wheel, and should the supported Python range widen beyond 3.12?

**Context:** `cpu/Dockerfile` pins `python:3.12-slim` and runs `python -m unittest` in a `test` stage; the tools suite is stdlib-only and passes on local Python 3.12.10. The code uses `X | None` annotations with `from __future__ import annotations`, but is only tested on 3.12. The Tool Guard PDP is a loopback development adapter; the production image sets its gateway URL to `off` and contains no Python runtime.

**Options / implications:**

- **Current implementation (recommended for the MVP):** keep `tools/tool_call_validator/`, run Python tests via `npm run test:python` or `unittest`, keep the two gateway diagnostic routes + `#/tool-guard` workspace, and use the three-OS CI matrix. Lowest friction; keeps the issue's "small standalone module" while enabling a live local demo. The root `pyproject.toml` is metadata/configuration only until a release process is chosen.
- **Move under `cpu/`.** Co-locates with the only Python service and its Docker test stage, but the validator is not CPU-inference-specific and `cpu/` has its own heavy deps (torch/transformers) that the validator must not inherit.
- **New `server-py/` or `policies/` package.** Cleaner if a production Python PDP/sidecar (Q1) is planned; more structure than the MVP needs.
- **Packaging before publication:** installing the current `pyproject.toml` places a top-level `tools` package in site-packages, which is collision-prone. Rename the import package (and distribution layout) before publishing to PyPI or a shared internal index; until then the repo-root layout is sufficient. The current wheel also bundles the test modules because tests live inside the package directory, so move tests to a top-level `tests/` directory before publishing. Add a wheel build + clean-install test to CI at that point.
- **Version pinning:** test on 3.12 (and optionally 3.11/3.13). Decisions depend on `re` Unicode tables and code-point handling; pinning avoids “passes locally, differs in the container.”

**If unanswered:** the current layout/CI/package metadata remain the working defaults; the main risks are accidental publication of the generic `tools` import package, packaging drift from the tested 3.12 matrix, and treating the shadow UI as an enforcement point.

**Suggested:** ratify `tools/tool_call_validator/` + `npm run test:python` + the three-OS CI matrix for the MVP, keep the PDP/UI explicitly diagnostic, state "tested on Python 3.12 (matches `cpu/Dockerfile`)", and treat renaming/publishing the distribution (`pyproject.toml`) and production PDP deployment as separate decisions before external consumption.

---

### Q12. `validate_json` input type, encoding, and body-size ownership

**Question:** Should `validate_json` accept only `str` (current), or also `bytes` with strict UTF-8 decoding? Who owns the HTTP body-size cap and BOM/encoding handling?

**Context:** Agent frameworks expose `arguments` as a JSON **string**, so `str` matches the domain. HTTP request bodies arrive as bytes; the Node gateway already has body handling, and the Python CPU service reads socket payloads. The module enforces `max_json_length` (characters) before parsing but cannot bound the raw HTTP body.

**Options / implications:**

- **`str` only (current).** Tight contract; the transport decodes bytes (strict UTF-8) and applies the body cap before extracting the arguments string. Callers must not use a lenient decoder.
- **Accept `str | bytes | bytearray`.** More convenient at a socket/HTTP boundary; requires defining whether `max_json_length` counts bytes or code points and handling UTF-8 BOM/decode errors as `invalid_json`. Slightly larger API/test surface.
- **Add a streaming/raw-bytes entry point.** Only worthwhile if very large payloads are expected; current limits target small tool calls.

**If unanswered:** integrators may decode with a permissive codec or skip the body cap.

**Suggested:** keep `str` for the framework path; add bytes support only if the Python PEP ends up reading raw socket/HTTP bodies directly (Q1).

---

### Q13. Limit defaults and regex authorship / ReDoS risk

**Question:** Are the default limits appropriate for the real tool payloads, and who can author schema `pattern` regular expressions — trusted maintainers only, or could model/tenant-supplied patterns reach the compiler?

**Context:** Defaults: depth 8, 32 keys/items, 512-char strings, 256 nodes, 128-char tool names, 1M-char JSON, safe-int cap. Hard ceilings are now enforced. A catastrophic pattern such as `(a+)+b` showed exponential backtracking in testing (~12 ms at 18 `a`s → ~783 ms at 24), and the default 512-char string cap is far above the ~25 chars needed for multi-second backtracking. Patterns are currently trusted source-controlled config.

**Options / implications:**

- **Trusted patterns only (current assumption).** Risk is a bad/typo’d regex in reviewed config; mitigate with a construction-time lint for nested/overlapping quantifiers and conservative length caps.
- **Untrusted/tenant patterns.** Need a linear-time engine (e.g. RE2), execution timeout/worker isolation, or pattern allowlisting; Python’s `re` is backtracking and not safe for adversarial patterns.
- **Tune numeric defaults.** Requires expected payload sizes from the first tools; too-tight limits cause false denials (the paper’s over-blocking), too-loose weaken DoS protection.

**If unanswered:** a future schema author could merge a ReDoS pattern, or legitimate batch tools could hit the 32-item/256-node caps.

**Suggested:** document “patterns are trusted code,” add a regex-complexity lint in review, and revisit numeric defaults when the first real tool schemas land.

---
