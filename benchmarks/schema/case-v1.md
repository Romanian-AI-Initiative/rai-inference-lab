# Benchmark case schema — version 1

A benchmark case is a single self-contained JSON file validated by
`benchmarks/lib/caseSchema.ts`. Schema version `1` is paired with corpus version `0.1` in this
corpus. Released corpus files are immutable: any content change requires a new `caseVersion`
(or a new corpus version).

## Fields

| Field | Type | Rules |
| --- | --- | --- |
| `schemaVersion` | string | Must be `"1"`. Unknown versions are rejected by the validator and loader. |
| `corpusVersion` | string | Must be `"0.1"` for this corpus. |
| `caseId` | string | Lowercase slug (`a-z0-9` with single hyphens), ≤ 80 chars; unique together with `caseVersion`. |
| `caseVersion` | integer | ≥ 1. |
| `language` | enum | `ro` or `en`. |
| `category` | enum | `logic`, `mathematics`, `instruction_following`, `coding`, `factuality`, `uncertainty_handling`. |
| `title` | string | Non-empty, ≤ 200 chars. |
| `prompt` | string | Non-empty, ≤ 8,000 chars (server message limit). No secrets. |
| `maxOutputTokens` | integer | One of `128`, `256`, `512`, `1024` (the approved token presets). |
| `parameters` | object | `temperature` 0–2, `topP` 0–1, optional `seed` integer 0–2147483647. |
| `gradingMode` | enum | `deterministic` (requires `grader`, no `rubric`) or `human` (requires `rubric`, no `grader`). |
| `grader` | object | See grader types below. |
| `rubric` | object | `{ criteria: [{ id, description }], instructions }` for human review. |
| `notes` | string | Optional author notes. |
| `tags` | string[] | Non-empty array of non-empty strings. |
| `difficulty` | enum | `easy`, `medium`, `hard`. |
| `author` | string | Non-empty. |
| `license` | string | Non-empty; all seed content is original. |
| `reviewStatus` | enum | `draft_review` (seed corpus) or `approved`. |
| `createdAt` / `updatedAt` | string | ISO date `YYYY-MM-DD`. |

Result/score fields (`score`, `scores`, `result`, `results`, `outcome`, `telemetry`, `answer`)
are rejected: cases contain no measured results, and results are never fabricated.

## Deterministic grader types

- `exact` — `{ expected, caseSensitive? }`: trimmed exact comparison.
- `normalized_text` — `{ acceptedAnswers: string[], caseInsensitive?, stripDiacritics? }`.
- `numeric` — `{ expected: number, tolerance: number >= 0, numberLocale?: "ro" | "en" }`: compares the number found in the
  answer within tolerance. The optional locale controls decimal and thousands separators.
  Romanian accepts a decimal comma and groups of three separated by dots or a consistent
  space (regular, non-breaking or narrow non-breaking). English accepts a decimal dot
  and comma grouping. Cases without a locale keep accepting either decimal separator.
- `must_include_all` — `{ phrases: string[], ordered?, caseInsensitive? }`.
- `json` — `{ expected }`: parses the answer as JSON (or a fenced JSON block) and deep-compares.

**Automatic code execution is disabled:** submitted JavaScript is never executed in the
benchmark process. `node:vm` is not a security boundary; legacy `javascript_function` grader
specs are rejected by the validator, and coding cases must use `gradingMode: "human"` with a
rubric (resolving to `NEEDS_REVIEW`). Automatic coding grading requires an independently reviewed
isolated execution system (disposable least-privilege boundary, denied network, no host
secrets/mounts, resource limits, hard termination, bounded data-only results).

## Coding-category invariant

Every case with `category: "coding"` (including custom corpora) must use
`gradingMode: "human"`, provide a `rubric`, and must not define a `grader`. Validation and
loading reject deterministic coding cases; runtime grading resolves coding submissions to
`NEEDS_REVIEW` (never `PASS`/`FAIL`); and imported/report grading evidence with coding
`PASS`/`FAIL` is rejected as incompatible.

**Immutable trusted identity:** cases shipped in the trusted repository corpus (v0.1) are pinned
in `benchmarks/lib/trustedCorpus.ts` as an exact inventory of file paths,
`caseId@caseVersion` identities and SHA-256 definition digests. Registry initialization is
atomic and fail-closed: duplicate or conflicting identities, missing/unexpected files,
malformed JSON, pinned identity mismatches or changed definition digests reject the entire
registry (no partial map, no first-match selection, no silent fallback to custom cases). The
registry exposes only a frozen `ReadonlyMap`-style lookup and deeply frozen definitions; caller
mutation attempts cannot change validation, grading, runner or export decisions. A custom
corpus cannot relabel or alter a trusted case (prompt, category, grading mode, corpus
provenance, language or any definition field): validation rejects digest conflicts.

## Result provenance and execution binding

Runner results bind the validated case identity, `corpusVersion`, `caseDigest`, prompt digest
(`promptDigest`), technical execution outcome (`technicalStatus`, `finishReason`,
`truncated`, `errorCode`, `output`) and explicit provenance: `provenance` is
`"trusted-repository"`, `"custom-untrusted"` or `"invalid"`, with a matching `trusted` boolean.
Summaries include per-case trusted/custom/invalid counts and an overall trusted flag. Batch
identity is validated before dispatch or cancellation; duplicate/conflicting case keys reject
the whole batch with zero executor calls. Legitimate custom non-coding cases execute locally
with deterministic PASS/FAIL but remain `custom-untrusted`.

Imported/report/export grading evidence must match the pinned trusted definition and carry
explicit trusted binding (`provenance: "trusted-repository"`, `trusted: true`, matching
`promptDigest` and no conflicting `prompt` text) plus complete execution fields. Status is
re-derived against the trusted case grader and recorded output/technical completion; forged
outputs/statuses, technical failures claimed as PASS, coding PASS/FAIL, duplicate/conflicting
results and unbound custom evidence are rejected/quarantined. Legacy metadata-only grading
summaries are not accepted as trusted evidence.

### Public export sanitization

Internal validation/re-grading uses the raw `output` from imported benchmark summaries, but
public grading exports never serialize it. `grading.json`, HTML/PDF reports, CSV and manifest
metadata contain only safe trusted metadata/status/provenance, `promptDigest`, a canonical
status-derived rationale, sanitized/`redacted` finish-reason and error-code text, and
`outputSha256` plus `outputCharacters`. Raw model answers, prompts, arbitrary rationale text,
local user paths and credentials are omitted. Unsafe artifacts fail closed before the bundle
directory is created, and `manifest.json` declares `pathsRedacted: true` only after complete
artifact containment checks pass.

## Human-review cases

Human-reviewed cases carry a rubric with slug-identified criteria and instructions. Coding cases
in the seed corpus are human-reviewed because generated-code execution is disabled. Runs of these
cases always resolve to `NEEDS_REVIEW` (never PASS/FAIL) until a human records a review.

## Grading statuses

`NOT_RUN`, `PASS`, `FAIL`, `INCOMPLETE`, `ERROR`, `NEEDS_REVIEW`:

- `NOT_RUN` — planned or dry-run only; no output exists.
- `INCOMPLETE` — output was truncated (length limit) or finished without a final answer.
- `ERROR` — transport/provider error or cancellation.
- `PASS` / `FAIL` — deterministic grader outcome for a completed output, with rationale/evidence.
- `NEEDS_REVIEW` — completed output for a human-reviewed case.

## Versioning policy

1. `schemaVersion` changes only for breaking schema changes.
2. Editing a released case requires incrementing `caseVersion`; edits to released corpus versions
   are not allowed in place.
3. A new corpus is created as `benchmarks/cases/vX.Y/` and referenced by `corpusVersion`.
4. `reviewStatus` starts as `draft_review`; only a maintainer (or a named delegate) marks
   a case `approved` after native-language review.
