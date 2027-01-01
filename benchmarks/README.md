# RAI Inference Lab — Benchmark Engine

Local, versioned evaluation assets for Romanian and English prompts across six categories:
logic, mathematics, instruction following, coding, factuality and uncertainty handling.

**The seed corpus is draft content for maintainer and native-Romanian review. It is not approved
benchmark material, results are never fabricated, and benchmark cases are never shown as
production demo data.**

## Layout

```
benchmarks/
  schema/case-v1.md        Human-readable schema documentation
  lib/caseSchema.ts        Types, validator, corpus loader, immutable trusted registry, coverage helper
  lib/trustedCorpus.ts     Pinned trusted v0.1 inventory (paths, caseId@version, definition digests)
  lib/graders.ts           Deterministic graders + human-review queue marker
  lib/runner.ts            Sequential runner core, dry-run plan, bounded queue, gateway preconditions
  cli.ts                   Local CLI: `plan` (offline dry-run) and double-gated `run`
  cases/v0.1/ro/*.json     Romanian seed cases (6 categories)
  cases/v0.1/en/*.json     English seed cases (6 categories)
tests/
  benchmarkCases.test.ts   Schema + corpus integrity tests
  benchmarkGrader.test.ts  Grader tests (normalisation, numeric tolerance, JSON, coding non-execution)
  benchmarkRunner.test.ts  Runner/plan/cancel/bounds/CLI-guard tests with mocked executor
```

## Corpus status (v0.1)

- 15 original, non-sensitive cases: one per category per language, plus three Romanian-specific
  cases (thousands separator, diacritics restoration, ambiguity without diacritics) with no
  English counterpart.
- 10 deterministic cases (logic, mathematics, instruction following, factuality in RO and EN) and
  5 human-reviewed cases (coding in RO/EN and uncertainty handling in RO/EN). Coding cases are
  `caseVersion: 2`, `gradingMode: "human"` with rubrics because automatic JavaScript execution
  is disabled.
- Every case is `reviewStatus: "draft_review"`.
- No results, scores, telemetry or demo data are stored in case files.

## Grading modes and statuses

Deterministic graders: `exact`, `normalized_text`, `numeric`, `must_include_all`, `json`.
Human-reviewed cases return `NEEDS_REVIEW` and are never auto-graded.

**No generated-code execution / coding category invariant:** model-generated
JavaScript is never executed in the benchmark process. `node:vm` is not a security sandbox and
was removed; `javascript_function` grader specs are rejected by the validator. Every
coding-category case — including custom corpora — must be `gradingMode: "human"` with a rubric
and no deterministic grader; the validator/loader/CLI reject any other coding case. Runtime
grading returns `NEEDS_REVIEW` for coding submissions regardless of grading mode or any forged
grader, unknown grader types return a safe `NEEDS_REVIEW`, and hostile grader discriminators are
rejected safely without throwing or coercion. **Immutable trusted registry:** the
trusted v0.1 corpus is pinned in `benchmarks/lib/trustedCorpus.ts` (exact files, identities and
SHA-256 definition digests). Registry initialization is atomic and fail-closed: duplicate or
conflicting identities, missing/unexpected/extra files, malformed JSON, identity mismatches or
changed digests reject the entire registry rather than selecting a first matching definition;
initialization failures are surfaced and cannot silently fall back to custom cases. The
registry is an immutable frozen lookup over frozen definitions/full cases. Runner results carry
validated identity, `corpusVersion`, `caseDigest`, `promptDigest`, provenance
(`trusted-repository`, `custom-untrusted` or `invalid`) and `trusted: boolean`; summaries carry
overall trusted/custom/invalid provenance counts and a trusted flag. Batch identity is validated
before dispatch/cancellation: duplicate/conflicting case keys reject the whole batch with zero
executor calls; malformed/hostile cases yield controlled per-case `ERROR` results instead of
uncaught exceptions. Legitimate custom non-coding cases run locally with deterministic
PASS/FAIL but remain clearly `custom-untrusted` and are quarantined by export. Import/report/
bundle grading evidence requires explicit `trusted-repository` provenance and execution
completion fields (prompt digest, technical status, finish reason, truncated, errorCode,
output); status is re-derived with the trusted case grader against the recorded output and
technical outcome. Forged prompts/outputs/statuses, technical failures claimed as PASS, coding
PASS/FAIL, duplicate/conflicting results and unbound custom evidence are rejected. Automatic
coding grading stays disabled until an independently reviewed isolated execution system exists
(no Docker/external execution service/new dependency was added).
Run statuses: `NOT_RUN` (plan/dry-run), `PASS`, `FAIL`, `INCOMPLETE` (truncated/no final
answer), `ERROR` (provider/transport failure or cancellation), `NEEDS_REVIEW`.

## CLI guard rails

- `plan` validates the corpus and prints the plan as JSON (all entries `NOT_RUN`, `dryRun: true`);
  it performs **no network calls and no inference**.
- `run` is refused unless **both** `RAI_BENCHMARK_ALLOW_LIVE=true` is set in the environment and
  `--confirm-live` is passed. It additionally verifies read-only gateway health
  (`inferenceEnabled=true`), model discovery/eligibility and (when the gateway enforces residency)
  `resident === true` (requiring structurally valid, positively matched loaded-instance
  evidence; this cannot prevent provider auto-loading in every runtime) before sending any
  inference request. No automatic retries; Ctrl+C aborts.
- `--mode` selects how `run` sends prompts. `chat` (used when the flag is omitted) sends each
  prompt as one user message through `/api/lab/run`. `completion` sends it unchanged through
  `/api/completion`, without a chat template, and requires the model to advertise
  `textCompletion` and streaming. Use it for base models, including local ones that the provider
  also lists as chat-capable. Both modes keep every live-run gate.
- The runner never loads, unloads or switches models and never fabricates results.
- The `--gateway` override must be an explicit loopback `http://` base URL with no path, query,
  fragment or credentials, using canonical raw syntax. Gateway health/model checks are
  read-only GETs; redirects are disabled and treated as failures, never followed. Node-side
  requests use the direct `node:http` transport via `process.getBuiltinModule`
  (`src/lib/directTransport.ts`) and fail closed if unavailable, so environment proxy settings
  (`HTTP_PROXY`/`ALL_PROXY`, `NODE_USE_ENV_PROXY`, quoted `NODE_OPTIONS`, `NO_PROXY` host:port
  rules) cannot redirect validated loopback traffic.

## Running

```bash
# Dry-run plan — reads the corpus and prints the effective configuration; sends NO inference.
node benchmarks/cli.ts plan --corpus benchmarks/cases/v0.1 --gateway http://127.0.0.1:8787 --model lmstudio:qwen/qwen3-14b

# Live benchmark execution is NOT authorised by default. It requires an explicit operator
# approval and an explicitly enabled gateway; see benchmarks/lib/runner.ts guard rails.
```

The runner core enforces: strict sequential execution (one active case at a time), bounded queue
(default max 100 cases, configurable), cancellation via AbortSignal (remaining cases stay
`NOT_RUN`), per-case failure isolation, fail-closed residency/capability checks when the gateway
reports `requireResidentModel`, and no automatic retries. Automated tests use mocked executors
and a mocked gateway only — no live inference has been executed.

## Versioning

See `schema/case-v1.md`. Released cases are immutable; edits require a `caseVersion` bump and a
new corpus version. Unknown schema versions are refused by the loader.

## Privacy

- Prompts are stored locally in this repository as original synthetic content; no secrets or
  personal data are permitted.
- Provider-side logging (for example LM Studio server logs) is outside the gateway privacy
  boundary; see the security documentation before using sensitive prompts.
- No uploads, external calls or cloud services are used by the benchmark tooling.
