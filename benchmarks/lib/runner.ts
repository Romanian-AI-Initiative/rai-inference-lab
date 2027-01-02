import {
  computeCaseDigest,
  computePromptDigest,
  getTrustedCaseDefinition,
  validateBenchmarkCase,
  type BenchmarkCase,
} from './caseSchema.ts'
import { safeErrorMessage, safeTypeLabel } from './safeDescribe.ts'
import {
  isRedirectResponse,
  LOCAL_FETCH_REDIRECT,
  REDIRECT_BLOCKED_MESSAGE,
  validateGatewayBaseUrl,
  validateLocalEndpointUrl,
} from '../../src/lib/networkBoundary.ts'
import { directFetch } from '../../src/lib/directTransport.ts'
import {
  gradeCase,
  GRADING_STATUSES,
  type GradeResult,
  type GradingStatus,
  type TechnicalRunStatus,
} from './graders.ts'

export const BENCHMARK_RUN_SCHEMA_VERSION = 'benchmark-run-v1' as const
export const MAX_QUEUE_CASES = 100

export type BenchmarkCaseProvenance = 'trusted-repository' | 'custom-untrusted' | 'invalid'

export interface BenchmarkRunProvenance {
 /** Definition provenance only. No execution is authenticated by this runner. */
  trusted: boolean
  trustedCaseCount: number
  customCaseCount: number
  invalidCaseCount: number
}

export interface BenchmarkPlanEntry {
  caseId: string
  caseVersion: number
  caseDigest: string
  language: string
  category: string
  gradingMode: string
  maxOutputTokens: number
  parameters: { temperature: number; topP: number; seed?: number }
  status: 'NOT_RUN'
}

export interface BenchmarkPlan {
  schemaVersion: 'benchmark-plan-v1'
  corpusVersion: string
  model: string
  dryRun: true
  totalCases: number
  entries: BenchmarkPlanEntry[]
  generatedAt: string
}

export interface BenchmarkExecutionRequest {
  case: BenchmarkCase
  model: string
  params: { temperature: number; topP: number; maxTokens: number; seed?: number }
}

export interface BenchmarkExecutionOutcome {
  runId?: string | null
  output: string
  technicalStatus: TechnicalRunStatus
  finishReason: string | null
  truncated: boolean
  errorCode: string | null
  telemetry?: unknown
  provider?: string | null
  model?: string | null
 /** Revision reported by the run itself; null or absent when unknown. */
  revision?: string | null
  startedAt?: string
  completedAt?: string
}

export interface BenchmarkRunExecutor {
 /** Executes one case. Must not load or unload models. Cancellation via signal. */
  execute(request: BenchmarkExecutionRequest, signal: AbortSignal): Promise<BenchmarkExecutionOutcome>
}

export interface BenchmarkCaseResult extends GradeResult {
  runId?: string | null
  caseId: string
  caseVersion: number
  caseDigest: string
  corpusVersion: string
  language: string
  category: string
  gradingMode: string
  provenance: BenchmarkCaseProvenance
 /** True only for validated trusted repository case definitions. */
  trusted: boolean
 /** SHA-256 digest of the exact prompt bound to this execution, or null for invalid cases. */
  promptDigest: string | null
  technicalStatus: TechnicalRunStatus | 'not-run'
  finishReason: string | null
  truncated: boolean
  errorCode: string | null
  output: string | null
  telemetry: unknown
  provider: string | null
  model: string | null
 /** Revision reported by the run itself, never by discovery; null when unknown. */
  revision: string | null
  startedAt: string | null
  completedAt: string | null
}

export interface BenchmarkRunSummary {
  schemaVersion: typeof BENCHMARK_RUN_SCHEMA_VERSION
  corpusVersion: string
  model: string
  status: 'completed' | 'cancelled' | 'failed'
  startedAt: string
  completedAt: string
  totalCases: number
  counts: Record<GradingStatus, number>
 /** Execution authentication is not provided. See provenance for case trust. */
  trusted: false
  provenance: BenchmarkRunProvenance
  configuration?: Record<string, unknown>
  results: BenchmarkCaseResult[]
}

export interface RunBenchmarkOptions {
  cases: readonly BenchmarkCase[]
  model: string
  executor: BenchmarkRunExecutor
  signal?: AbortSignal
  maxCases?: number
  now?: () => Date
  configuration?: Record<string, unknown>
  onProgress?: (result: BenchmarkCaseResult) => void
}

export function buildPlan(
  cases: readonly BenchmarkCase[],
  options: { model: string; now?: () => Date },
): BenchmarkPlan {
  const now = options.now ?? (() => new Date())
  try {
    if (!Array.isArray(cases)) throw new Error('Cases must be an array.')
    if (typeof options.model !== 'string') throw new Error('Model must be a string.')
    const validated: Array<{ benchmarkCase: BenchmarkCase; caseDigest: string }> = []
    const seen = new Set<string>()
    for (const rawCase of cases) {
      const result = validateBenchmarkCase(rawCase)
      if (!result.ok) throw new Error(`Case rejected by validation: ${result.errors.join(' ')}`)
      const key = `${result.value.caseId}@${result.value.caseVersion}`
      if (seen.has(key)) throw new Error(`Duplicate or conflicting case identity in plan: ${key}.`)
      seen.add(key)
      validated.push({ benchmarkCase: result.value, caseDigest: computeCaseDigest(result.value) })
    }
    const corpusVersions = [
      ...new Set(validated.map((entry) => entry.benchmarkCase.corpusVersion)),
    ]
    return {
      schemaVersion: 'benchmark-plan-v1',
      corpusVersion: corpusVersions.length === 1 ? corpusVersions[0] : corpusVersions.join(','),
      model: options.model,
      dryRun: true,
      totalCases: validated.length,
      entries: validated.map(({ benchmarkCase, caseDigest }) => ({
        caseId: benchmarkCase.caseId,
        caseVersion: benchmarkCase.caseVersion,
        caseDigest,
        language: benchmarkCase.language,
        category: benchmarkCase.category,
        gradingMode: benchmarkCase.gradingMode,
        maxOutputTokens: benchmarkCase.maxOutputTokens,
        parameters: {
          temperature: benchmarkCase.parameters.temperature,
          topP: benchmarkCase.parameters.topP,
          ...(benchmarkCase.parameters.seed !== undefined
            ? { seed: benchmarkCase.parameters.seed }
            : {}),
        },
        status: 'NOT_RUN',
      })),
      generatedAt: now().toISOString(),
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Case rejected')) throw error
    if (error instanceof Error && error.message.startsWith('Duplicate or conflicting')) throw error
    throw new Error(`Plan could not be built safely: ${safeErrorMessage(error)}`)
  }
}

function emptyCounts(): Record<GradingStatus, number> {
  const counts = {} as Record<GradingStatus, number>
  for (const status of GRADING_STATUSES) counts[status] = 0
  return counts
}

function normaliseGradeResult(result: unknown): GradeResult {
  if (result !== null && typeof result === 'object') {
    const candidate = result as { status?: unknown; rationale?: unknown; evidence?: unknown }
    if (
      typeof candidate.status === 'string' &&
      (GRADING_STATUSES as readonly string[]).includes(candidate.status)
    ) {
      return {
        status: candidate.status as GradingStatus,
        rationale:
          typeof candidate.rationale === 'string' && candidate.rationale.trim() !== ''
            ? candidate.rationale
            : 'Graded result recorded.',
        ...(candidate.evidence !== undefined
          ? { evidence: candidate.evidence as Record<string, unknown> }
          : {}),
      }
    }
    return {
      status: 'ERROR',
      rationale: 'Grader returned an invalid or missing status; result rejected.',
      evidence: { invalidStatus: safeTypeLabel(candidate.status) },
    }
  }
  return {
    status: 'ERROR',
    rationale: 'Grader returned no result; result rejected.',
    evidence: { invalidResult: safeTypeLabel(result) },
  }
}

interface BoundCase {
  caseDigest: string
  provenance: 'trusted-repository' | 'custom-untrusted'
  trusted: boolean
  promptDigest: string
}

function notRunResult(benchmarkCase: BenchmarkCase, binding: BoundCase, rationale: string): BenchmarkCaseResult {
  return {
    caseId: benchmarkCase.caseId,
    caseVersion: benchmarkCase.caseVersion,
    caseDigest: binding.caseDigest,
    corpusVersion: benchmarkCase.corpusVersion,
    language: benchmarkCase.language,
    category: benchmarkCase.category,
    gradingMode: benchmarkCase.gradingMode,
    provenance: binding.provenance,
    trusted: binding.trusted,
    promptDigest: binding.promptDigest,
    status: 'NOT_RUN',
    rationale,
    technicalStatus: 'not-run',
    finishReason: null,
    truncated: false,
    errorCode: null,
    output: null,
    telemetry: null,
    provider: null,
    model: null,
    revision: null,
    startedAt: null,
    completedAt: null,
  }
}

type CaseValidation =
  | ({
      ok: true
      value: BenchmarkCase
      caseDigest: string
    } & BoundCase)
  | { ok: false; rationale: string; evidence: Record<string, unknown> }

function validateCaseForExecution(input: unknown): CaseValidation {
  try {
    const result = validateBenchmarkCase(input)
    if (!result.ok) {
      return {
        ok: false,
        rationale: `Case rejected by validation: ${result.errors.join(' ')}`,
        evidence: { validationErrors: result.errors },
      }
    }
    const benchmarkCase = result.value
    const caseDigest = computeCaseDigest(benchmarkCase)
    const promptDigest = computePromptDigest(benchmarkCase.prompt)
    const trusted = getTrustedCaseDefinition(benchmarkCase.caseId, benchmarkCase.caseVersion)
    if (trusted !== undefined) {
      if (trusted.caseDigest !== caseDigest || trusted.prompt !== benchmarkCase.prompt) {
        return {
          ok: false,
          rationale: `Case rejected by validation: trusted case identity conflict for ${trusted.caseId}@${trusted.caseVersion}.`,
          evidence: { trustedIdentityConflict: true },
        }
      }
      return {
        ok: true,
        value: benchmarkCase,
        caseDigest,
        provenance: 'trusted-repository',
        trusted: true,
        promptDigest,
      }
    }
    return {
      ok: true,
      value: benchmarkCase,
      caseDigest,
      provenance: 'custom-untrusted',
      trusted: false,
      promptDigest,
    }
  } catch (error) {
    return {
      ok: false,
      rationale: `Case validation failed unexpectedly: ${safeErrorMessage(error)}`,
      evidence: { error: safeTypeLabel(error) },
    }
  }
}

function safeRawMetadata(raw: unknown): {
  caseId: string
  caseVersion: number
  corpusVersion: string
  language: string
  category: string
  gradingMode: string
} {
  try {
    if (typeof raw !== 'object' || raw === null) {
      return {
        caseId: 'invalid-case',
        caseVersion: 0,
        corpusVersion: 'unknown',
        language: 'unknown',
        category: 'unknown',
        gradingMode: 'unknown',
      }
    }
    const record = raw as Record<string, unknown>
    return {
      caseId: typeof record.caseId === 'string' && record.caseId !== '' ? record.caseId : 'invalid-case',
      caseVersion:
        typeof record.caseVersion === 'number' && Number.isInteger(record.caseVersion)
          ? record.caseVersion
          : 0,
      corpusVersion: typeof record.corpusVersion === 'string' ? record.corpusVersion : 'unknown',
      language: typeof record.language === 'string' ? record.language : 'unknown',
      category: typeof record.category === 'string' ? record.category : 'unknown',
      gradingMode: typeof record.gradingMode === 'string' ? record.gradingMode : 'unknown',
    }
  } catch {
    return {
      caseId: 'invalid-case',
      caseVersion: 0,
      corpusVersion: 'unknown',
      language: 'unknown',
      category: 'unknown',
      gradingMode: 'unknown',
    }
  }
}

function invalidCaseResult(
  raw: unknown,
  rationale: string,
  evidence: Record<string, unknown>,
  errorCode = 'invalid_case',
): BenchmarkCaseResult {
  const meta = safeRawMetadata(raw)
  return {
    ...meta,
    caseDigest: '',
    provenance: 'invalid',
    trusted: false,
    promptDigest: null,
    status: 'ERROR',
    rationale,
    evidence,
    technicalStatus: 'failed',
    finishReason: null,
    truncated: false,
    errorCode,
    output: null,
    telemetry: null,
    provider: null,
    model: null,
    revision: null,
    startedAt: null,
    completedAt: null,
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted
}

function safeRawCaseKey(raw: unknown): string | null {
  try {
    if (typeof raw !== 'object' || raw === null) return null
    const record = raw as Record<string, unknown>
    const caseId = record.caseId
    const caseVersion = record.caseVersion
    if (
      typeof caseId === 'string' &&
      caseId.trim() !== '' &&
      typeof caseVersion === 'number' &&
      Number.isInteger(caseVersion) &&
      caseVersion > 0
    ) {
      return `${caseId}@${caseVersion}`
    }
    return null
  } catch {
    return null
  }
}

function deriveCorpusVersion(prepared: readonly PreparedCase[]): string {
  const versions = new Set<string>()
  for (const item of prepared) {
    if (item.validation.ok) {
      versions.add(item.validation.value.corpusVersion)
    } else {
      try {
        const raw = item.raw
        if (typeof raw === 'object' && raw !== null) {
          const value = (raw as Record<string, unknown>).corpusVersion
          if (typeof value === 'string' && value.trim() !== '') versions.add(value)
        }
      } catch {
 /* ignore hostile raw metadata */
      }
    }
  }
  return versions.size > 0 ? [...versions].join(',') : 'unknown'
}

function summarizeProvenance(results: readonly BenchmarkCaseResult[]): BenchmarkRunProvenance {
  let trustedCaseCount = 0
  let customCaseCount = 0
  let invalidCaseCount = 0
  for (const result of results) {
    if (result.provenance === 'trusted-repository' && result.trusted) trustedCaseCount += 1
    else if (result.provenance === 'custom-untrusted') customCaseCount += 1
    else invalidCaseCount += 1
  }
  return {
    trusted: results.length > 0 && trustedCaseCount === results.length,
    trustedCaseCount,
    customCaseCount,
    invalidCaseCount,
  }
}

interface PreparedCase {
  raw: unknown
  rawKey: string | null
  validation: CaseValidation
}

interface NormalisedExecutionOutcome {
  runId?: string | null
  output: string
  technicalStatus: TechnicalRunStatus
  finishReason: string | null
  truncated: boolean
  errorCode: string | null
  telemetry: unknown
  provider: string | null
  model: string | null
  revision: string | null
  startedAt?: string
  completedAt?: string
}

/** Blank or non-string revisions are unknown, never guessed. */
function normaliseRevision(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function normaliseExecutionOutcome(raw: unknown): NormalisedExecutionOutcome {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Executor returned a malformed outcome.')
  }
  const record = raw as Record<string, unknown>
  const output = record.output
  if (typeof output !== 'string') throw new Error('Executor outcome output must be a string.')
  const technicalStatus = record.technicalStatus
  if (
    technicalStatus !== 'completed' &&
    technicalStatus !== 'incomplete' &&
    technicalStatus !== 'truncated' &&
    technicalStatus !== 'no-final-answer' &&
    technicalStatus !== 'cancelled' &&
    technicalStatus !== 'failed'
  ) {
    throw new Error('Executor outcome technicalStatus is invalid.')
  }
  let finishReason: string | null = null
  if (record.finishReason !== undefined && record.finishReason !== null) {
    if (typeof record.finishReason !== 'string') {
      throw new Error('Executor outcome finishReason must be a string or null.')
    }
    finishReason = record.finishReason
  }
  if (record.truncated !== undefined && typeof record.truncated !== 'boolean') {
    throw new Error('Executor outcome truncated must be a boolean.')
  }
  let errorCode: string | null = null
  if (record.errorCode !== undefined && record.errorCode !== null) {
    if (typeof record.errorCode !== 'string') {
      throw new Error('Executor outcome errorCode must be a string or null.')
    }
    errorCode = record.errorCode
  }
  if (technicalStatus === 'completed' && errorCode !== null) {
    throw new Error('A successful completion cannot carry an error.')
  }
  const provider = typeof record.provider === 'string' ? record.provider : null
  const model = typeof record.model === 'string' ? record.model : null
  const revision = normaliseRevision(record.revision)
  const startedAt = typeof record.startedAt === 'string' ? record.startedAt : undefined
  const completedAt = typeof record.completedAt === 'string' ? record.completedAt : undefined
  return {
    output,
    runId: typeof record.runId === 'string' ? record.runId : null,
    technicalStatus: technicalStatus !== 'completed' ? technicalStatus
      : record.truncated === true || finishReason === 'length' ? 'truncated'
      : !output.trim() ? 'no-final-answer'
      : finishReason !== 'stop' ? 'incomplete' : 'completed',
    finishReason,
    truncated: record.truncated === true || finishReason === 'length',
    errorCode,
    telemetry: record.telemetry,
    provider,
    model,
    revision,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
  }
}

/**
 * Runs cases sequentially (strict concurrency: one active case at a time) with
 * a bounded queue length, cancellation via AbortSignal and no automatic
 * retries. Batch identity is validated (including duplicate/conflicting
 * caseId@caseVersion) before dispatch or cancellation. Failures are isolated
 * per case. Results carry validated identity, digest, prompt digest and
 * trusted/custom/invalid provenance. Never fabricates results.
 */
export async function runBenchmark(options: RunBenchmarkOptions): Promise<BenchmarkRunSummary> {
  const now = options.now ?? (() => new Date())
  const maxCases = options.maxCases ?? MAX_QUEUE_CASES
  if (!Number.isInteger(maxCases) || maxCases < 1) {
    throw new Error('maxCases must be a positive integer.')
  }
  if (!Array.isArray(options.cases)) {
    throw new Error('cases must be an array.')
  }
  if (options.cases.length > maxCases) {
    throw new Error(
      `Benchmark queue exceeds the configured bound (${options.cases.length} > ${maxCases} cases).`,
    )
  }
  if (typeof options.model !== 'string' || options.model.trim() === '' || !/^[a-z0-9-]+:.+$/.test(options.model)) {
    throw new Error('model must be a namespaced provider:model reference.')
  }

  const startedAt = now().toISOString()
  const counts = emptyCounts()
  const results: BenchmarkCaseResult[] = []
  let cancelled = false
  let active = 0

 // Batch preflight: validate every case and detect duplicate/conflicting
 // identities before any dispatch or cancellation handling.
  const prepared: PreparedCase[] = []
  const seenKeys = new Map<string, number>()
  for (const rawCase of options.cases as readonly unknown[]) {
    const rawKey = safeRawCaseKey(rawCase)
    const validation = validateCaseForExecution(rawCase)
    prepared.push({ raw: rawCase, rawKey, validation })
    if (rawKey !== null) seenKeys.set(rawKey, (seenKeys.get(rawKey) ?? 0) + 1)
  }
  const duplicateKeys = [...seenKeys.entries()]
    .filter(([, count]) => count > 1)
    .map(([key]) => key)
    .sort()
  if (duplicateKeys.length > 0) {
    for (const item of prepared) {
      const duplicate = item.rawKey !== null && duplicateKeys.includes(item.rawKey)
      const rationale = duplicate
        ? `Benchmark batch rejected: duplicate or conflicting case identity ${item.rawKey} before execution.`
        : 'Benchmark batch rejected: batch identity validation failed due to duplicate or conflicting case identities before execution.'
      const rejected = invalidCaseResult(
        item.raw,
        rationale,
        { duplicateOrConflictingCaseKeys: duplicateKeys },
        'batch_identity_conflict',
      )
      results.push(rejected)
      counts[rejected.status] += 1
      options.onProgress?.(rejected)
    }
    const provenance = summarizeProvenance(results)
    return {
      schemaVersion: BENCHMARK_RUN_SCHEMA_VERSION,
      corpusVersion: deriveCorpusVersion(prepared),
      model: options.model,
      status: 'failed',
      startedAt,
      completedAt: now().toISOString(),
      totalCases: options.cases.length,
      counts,
      trusted: false,
      provenance,
      ...(options.configuration !== undefined ? { configuration: options.configuration } : {}),
      results,
    }
  }

  for (const item of prepared) {
    const validation = item.validation
    if (!validation.ok) {
      const rejected = invalidCaseResult(item.raw, validation.rationale, validation.evidence)
      results.push(rejected)
      counts[rejected.status] += 1
      options.onProgress?.(rejected)
      continue
    }

    const benchmarkCase = validation.value
    if (cancelled || isSignalAborted(options.signal)) {
      cancelled = true
      const pending = notRunResult(
        benchmarkCase,
        validation,
        'Cancelled before this case was executed.',
      )
      results.push(pending)
      counts.NOT_RUN += 1
      options.onProgress?.(pending)
      continue
    }
    const caseDigest = validation.caseDigest

    const caseStartedAt = now().toISOString()
    let outcome: NormalisedExecutionOutcome
    try {
      active += 1
      if (active > 1) throw new Error('Benchmark concurrency invariant violated.')
      const rawOutcome = await options.executor.execute(
        {
          case: benchmarkCase,
          model: options.model,
          params: {
            temperature: benchmarkCase.parameters.temperature,
            topP: benchmarkCase.parameters.topP,
            maxTokens: benchmarkCase.maxOutputTokens,
            ...(benchmarkCase.parameters.seed !== undefined
              ? { seed: benchmarkCase.parameters.seed }
              : {}),
          },
        },
        options.signal ?? new AbortController().signal,
      )
      outcome = normaliseExecutionOutcome(rawOutcome)
      if (outcome.technicalStatus === 'cancelled') cancelled = true
      if (outcome.model && outcome.model !== options.model) throw new Error('Mismatched model.')
    } catch (error) {
      const aborted = isSignalAborted(options.signal) || isAbortError(error)
      if (aborted) cancelled = true
      outcome = {
        output: '',
        technicalStatus: aborted ? 'cancelled' : 'failed',
        finishReason: null,
        truncated: false,
        errorCode: aborted ? 'cancelled' : 'executor_error',
        telemetry: null,
        provider: null,
        model: null,
        revision: null,
      }
      const graded = normaliseGradeResult(
        gradeCase(benchmarkCase, {
          output: '',
          technicalStatus: outcome.technicalStatus,
          errorCode: outcome.errorCode,
        }),
      )
      const result: BenchmarkCaseResult = {
        caseId: benchmarkCase.caseId,
        caseVersion: benchmarkCase.caseVersion,
        caseDigest,
        corpusVersion: benchmarkCase.corpusVersion,
        language: benchmarkCase.language,
        category: benchmarkCase.category,
        gradingMode: benchmarkCase.gradingMode,
        provenance: validation.provenance,
        trusted: validation.trusted,
        promptDigest: validation.promptDigest,
        ...graded,
        technicalStatus: outcome.technicalStatus,
        finishReason: null,
        truncated: false,
        errorCode: outcome.errorCode,
        output: null,
        telemetry: null,
        provider: null,
        model: options.model,
        revision: null,
        startedAt: caseStartedAt,
        completedAt: now().toISOString(),
      }
      results.push(result)
      counts[result.status] = (counts[result.status] ?? 0) + 1
      options.onProgress?.(result)
      continue
    } finally {
      active -= 1
    }

    const graded = normaliseGradeResult(
      gradeCase(benchmarkCase, {
        output: outcome.output,
        technicalStatus: outcome.technicalStatus,
        finishReason: outcome.finishReason,
        truncated: outcome.truncated,
        errorCode: outcome.errorCode,
      }),
    )
    const result: BenchmarkCaseResult = {
      caseId: benchmarkCase.caseId,
      caseVersion: benchmarkCase.caseVersion,
      caseDigest,
      corpusVersion: benchmarkCase.corpusVersion,
      language: benchmarkCase.language,
      category: benchmarkCase.category,
      gradingMode: benchmarkCase.gradingMode,
      provenance: validation.provenance,
      trusted: validation.trusted,
      promptDigest: validation.promptDigest,
      ...graded,
      runId: outcome.runId ?? null,
      technicalStatus: outcome.technicalStatus,
      finishReason: outcome.finishReason,
      truncated: outcome.truncated,
      errorCode: outcome.errorCode,
      output: outcome.output,
      telemetry: outcome.telemetry ?? null,
      provider: outcome.provider,
      model: outcome.model ?? options.model,
      revision: outcome.revision,
      startedAt: outcome.startedAt ?? caseStartedAt,
      completedAt: outcome.completedAt ?? now().toISOString(),
    }
    results.push(result)
    counts[result.status] = (counts[result.status] ?? 0) + 1
    options.onProgress?.(result)
  }

  if (isSignalAborted(options.signal)) cancelled = true
  const provenance = summarizeProvenance(results)
  return {
    schemaVersion: BENCHMARK_RUN_SCHEMA_VERSION,
    corpusVersion: deriveCorpusVersion(prepared),
    model: options.model,
    status: cancelled ? 'cancelled' : counts.ERROR === results.length ? 'failed' : 'completed',
    startedAt,
    completedAt: now().toISOString(),
    totalCases: options.cases.length,
    counts,
    trusted: false,
    provenance,
    ...(options.configuration !== undefined ? { configuration: options.configuration } : {}),
    results,
  }
}

/** chat uses /api/lab/run; completion sends the raw prompt to /api/completion. */
export type BenchmarkMode = 'chat' | 'completion'

export interface GatewayBenchmarkOptions {
  gatewayUrl: string
  model: string
  mode: BenchmarkMode
}

export interface GatewayHealthSnapshot {
  inferenceEnabled: boolean
  requireResidentModel?: boolean
  limits?: { maxOutputTokens: number; defaultMaxTokens: number }
}

export interface GatewayModelSnapshot {
  id: string
  provider: string
  availability: string
  resident?: boolean | null
  capabilities?: { chat?: boolean; textCompletion?: boolean; streaming?: boolean }
}

/** Read-only GET against the local gateway (loopback only, redirects rejected). */
async function fetchGatewayJson(url: string, signal?: AbortSignal): Promise<unknown> {
  if (!validateLocalEndpointUrl(url, ['/api/health', '/api/models']).ok) {
    throw new Error('Blocked gateway request: only loopback http:// gateway endpoints are allowed.')
  }
  const response = await directFetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: signal ?? null,
    redirect: LOCAL_FETCH_REDIRECT,
  })
  if (isRedirectResponse(response)) {
    try {
      await response.body?.cancel()
    } catch {
 /* body already closed */
    }
    throw new Error(REDIRECT_BLOCKED_MESSAGE)
  }
  if (!response.ok) {
    try {
      await response.body?.cancel()
    } catch {
 /* body already closed */
    }
    throw new Error(`Gateway returned HTTP ${response.status} for ${url}.`)
  }
  return (await response.json()) as unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Fail-closed live preconditions: the gateway must report inference enabled,
 * the model must be discovered and eligible, and (when the gateway enforces
 * residency) the model must be reported resident. Never loads/unloads models.
 */
export async function verifyGatewayModelForBenchmark(
  options: GatewayBenchmarkOptions,
  signal?: AbortSignal,
): Promise<{
  health: GatewayHealthSnapshot
  model: GatewayModelSnapshot
 /** Discovery-time revision, for comparison with each run only; null when unknown. */
  discoveredRevision: string | null
}> {
  const validated = validateGatewayBaseUrl(options.gatewayUrl)
  if (!validated.ok) {
    throw new Error(`Invalid gateway URL: ${validated.reason}`)
  }
  const base = validated.baseUrl
  const healthPayload = await fetchGatewayJson(`${base}/api/health`, signal)
  if (!isRecord(healthPayload) || healthPayload.inferenceEnabled !== true) {
    throw new Error(
      'Gateway reports inference disabled. Live benchmark execution requires explicit operator approval.',
    )
  }
  const modelsPayload = await fetchGatewayJson(`${base}/api/models`, signal)
  const models = isRecord(modelsPayload) && Array.isArray(modelsPayload.models) ? modelsPayload.models : []
  const match = models.find(
    (candidate): candidate is Record<string, unknown> =>
      isRecord(candidate) && candidate.id === options.model,
  )
  if (match === undefined) {
    throw new Error(`Model ${options.model} is not discovered by the gateway.`)
  }
  const capabilities = isRecord(match.capabilities) ? match.capabilities : {}
  const completionMode = options.mode === 'completion'
  if (completionMode) {
    if (capabilities.textCompletion !== true || capabilities.streaming !== true) {
      throw new Error(
        `Model ${options.model} does not advertise text-completion + streaming capabilities.`,
      )
    }
  } else if (capabilities.chat === false || capabilities.streaming === false) {
    throw new Error(`Model ${options.model} does not advertise chat + streaming capabilities.`)
  }
  const requireResident = healthPayload.requireResidentModel === true
  if (requireResident && match.resident !== true) {
    throw new Error(
      `Model ${options.model} is not confirmed resident. Load it in the provider first; the gateway never loads models.`,
    )
  }
  return {
    health: {
      inferenceEnabled: true,
      requireResidentModel: requireResident,
      ...(isRecord(healthPayload.limits)
        ? {
            limits: {
              maxOutputTokens: Number(healthPayload.limits.maxOutputTokens),
              defaultMaxTokens: Number(healthPayload.limits.defaultMaxTokens),
            },
          }
        : {}),
    },
    model: {
      id: options.model,
      provider: String(match.provider ?? ''),
      availability: String(match.availability ?? 'unknown'),
      resident: typeof match.resident === 'boolean' ? match.resident : null,
      capabilities: {
        chat: capabilities.chat !== false,
        ...(completionMode ? { textCompletion: true } : {}),
        streaming: capabilities.streaming !== false,
      },
    },
    discoveredRevision: normaliseRevision(match.revision),
  }
}
