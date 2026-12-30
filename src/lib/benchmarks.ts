import { getCsrfHeaders } from './authClient.ts'
import { knownGatewayError } from './gatewayErrors.ts'
import {
  isRedirectResponse,
  LOCAL_FETCH_REDIRECT,
  REDIRECT_BLOCKED_MESSAGE,
  validateGatewayRequestTarget,
} from './networkBoundary.ts'

export interface BenchmarkCaseDetail {
  caseId: string
  caseVersion: number
  caseDigest: string
  corpusVersion: string
  language: string
  category: string
  title: string
  prompt: string
  maxOutputTokens: number
  parameters: { temperature: number; topP: number; seed?: number }
  gradingMode: string
  graderType: string | null
  manualReviewRequired: boolean
  reviewStatus: string
  difficulty: string
  tags: string[]
  author: string
  license: string
  notes: string | null
  rubric: { instructions: string; criteria: Array<{ id: string; description: string }> } | null
  createdAt: string
  updatedAt: string
}

export interface BenchmarkSuite {
  schemaVersion: 'benchmark-suite-v1'
  suiteId: string
  corpusVersion: string
  provenance: 'trusted-repository'
  trusted: true
  dryRunOnly: true
  caseCount: number
  reviewSummary: { draft_review: number; approved: number }
  coverage: {
    languages: Record<string, number>
    categories: Record<string, Record<string, number>>
    missing: string[]
  }
  categories: string[]
  languages: string[]
  cases: BenchmarkCaseDetail[]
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

export interface BenchmarkPlanEligibility {
  executionAvailable: false
  executionMode: 'dry-run-only'
  reason: string
  requiredCliGates: string[]
  gatewayInferenceEnabled: boolean
  requireResidentModel: boolean
  note: string
}

export interface BenchmarkPlanResponse {
  schemaVersion: 'benchmark-plan-response-v1'
  plan: BenchmarkPlan
  manualReviewCases: number
  deterministicCases: number
  eligibility: BenchmarkPlanEligibility
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

function parseParameters(value: unknown): { temperature: number; topP: number; seed?: number } | null {
  if (!isRecord(value)) return null
  if (typeof value.temperature !== 'number' || typeof value.topP !== 'number') return null
  if (value.seed !== undefined && typeof value.seed !== 'number') return null
  return {
    temperature: value.temperature,
    topP: value.topP,
    ...(typeof value.seed === 'number' ? { seed: value.seed } : {}),
  }
}

function parseCase(value: unknown): BenchmarkCaseDetail | null {
  if (!isRecord(value)) return null
  const parameters = parseParameters(value.parameters)
  const rubric =
    value.rubric === null
      ? null
      : isRecord(value.rubric) &&
          typeof value.rubric.instructions === 'string' &&
          Array.isArray(value.rubric.criteria) &&
          value.rubric.criteria.every(
            (criterion) =>
              isRecord(criterion) &&
              typeof criterion.id === 'string' &&
              typeof criterion.description === 'string',
          )
        ? {
            instructions: value.rubric.instructions,
            criteria: value.rubric.criteria.map((criterion) => ({
              id: (criterion as Record<string, unknown>).id as string,
              description: (criterion as Record<string, unknown>).description as string,
            })),
          }
        : undefined
  if (
    typeof value.caseId !== 'string' ||
    typeof value.caseVersion !== 'number' ||
    typeof value.caseDigest !== 'string' ||
    typeof value.corpusVersion !== 'string' ||
    typeof value.language !== 'string' ||
    typeof value.category !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.prompt !== 'string' ||
    typeof value.maxOutputTokens !== 'number' ||
    parameters === null ||
    typeof value.gradingMode !== 'string' ||
    (value.graderType !== null && typeof value.graderType !== 'string') ||
    typeof value.manualReviewRequired !== 'boolean' ||
    typeof value.reviewStatus !== 'string' ||
    typeof value.difficulty !== 'string' ||
    !isStringArray(value.tags) ||
    typeof value.author !== 'string' ||
    typeof value.license !== 'string' ||
    (value.notes !== null && typeof value.notes !== 'string') ||
    rubric === undefined ||
    typeof value.createdAt !== 'string' ||
    typeof value.updatedAt !== 'string'
  ) {
    return null
  }
  return {
    caseId: value.caseId,
    caseVersion: value.caseVersion,
    caseDigest: value.caseDigest,
    corpusVersion: value.corpusVersion,
    language: value.language,
    category: value.category,
    title: value.title,
    prompt: value.prompt,
    maxOutputTokens: value.maxOutputTokens,
    parameters,
    gradingMode: value.gradingMode,
    graderType: value.graderType,
    manualReviewRequired: value.manualReviewRequired,
    reviewStatus: value.reviewStatus,
    difficulty: value.difficulty,
    tags: value.tags,
    author: value.author,
    license: value.license,
    notes: value.notes,
    rubric,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  }
}

/** Strictly parses the trusted benchmark suite payload; malformed data is rejected. */
export function parseBenchmarkSuite(payload: unknown): BenchmarkSuite | null {
  if (!isRecord(payload) || payload.schemaVersion !== 'benchmark-suite-v1') return null
  if (
    typeof payload.suiteId !== 'string' ||
    typeof payload.corpusVersion !== 'string' ||
    payload.provenance !== 'trusted-repository' ||
    payload.trusted !== true ||
    payload.dryRunOnly !== true ||
    typeof payload.caseCount !== 'number' ||
    !isRecord(payload.reviewSummary) ||
    typeof payload.reviewSummary.draft_review !== 'number' ||
    typeof payload.reviewSummary.approved !== 'number' ||
    !isRecord(payload.coverage) ||
    !isRecord(payload.coverage.languages) ||
    !isRecord(payload.coverage.categories) ||
    !isStringArray(payload.coverage.missing) ||
    !isStringArray(payload.categories) ||
    !isStringArray(payload.languages) ||
    !Array.isArray(payload.cases)
  ) {
    return null
  }
  const cases: BenchmarkCaseDetail[] = []
  for (const entry of payload.cases) {
    const parsed = parseCase(entry)
    if (parsed === null) return null
    cases.push(parsed)
  }
  if (cases.length !== payload.caseCount) return null
  return {
    schemaVersion: 'benchmark-suite-v1',
    suiteId: payload.suiteId,
    corpusVersion: payload.corpusVersion,
    provenance: 'trusted-repository',
    trusted: true,
    dryRunOnly: true,
    caseCount: payload.caseCount,
    reviewSummary: {
      draft_review: payload.reviewSummary.draft_review,
      approved: payload.reviewSummary.approved,
    },
    coverage: payload.coverage as BenchmarkSuite['coverage'],
    categories: payload.categories,
    languages: payload.languages,
    cases,
  }
}

function parsePlanEntry(value: unknown): BenchmarkPlanEntry | null {
  if (!isRecord(value)) return null
  const parameters = parseParameters(value.parameters)
  if (
    typeof value.caseId !== 'string' ||
    typeof value.caseVersion !== 'number' ||
    typeof value.caseDigest !== 'string' ||
    typeof value.language !== 'string' ||
    typeof value.category !== 'string' ||
    typeof value.gradingMode !== 'string' ||
    typeof value.maxOutputTokens !== 'number' ||
    parameters === null ||
    value.status !== 'NOT_RUN'
  ) {
    return null
  }
  return {
    caseId: value.caseId,
    caseVersion: value.caseVersion,
    caseDigest: value.caseDigest,
    language: value.language,
    category: value.category,
    gradingMode: value.gradingMode,
    maxOutputTokens: value.maxOutputTokens,
    parameters,
    status: 'NOT_RUN',
  }
}

/** Strictly parses the dry-run plan response. Only dry-run/NOT_RUN payloads are accepted. */
export function parseBenchmarkPlanResponse(payload: unknown): BenchmarkPlanResponse | null {
  if (!isRecord(payload) || payload.schemaVersion !== 'benchmark-plan-response-v1') return null
  const plan = isRecord(payload.plan) ? payload.plan : null
  const eligibility = isRecord(payload.eligibility) ? payload.eligibility : null
  if (plan === null || eligibility === null) return null
  if (
    plan.schemaVersion !== 'benchmark-plan-v1' ||
    typeof plan.corpusVersion !== 'string' ||
    typeof plan.model !== 'string' ||
    plan.dryRun !== true ||
    typeof plan.totalCases !== 'number' ||
    !Array.isArray(plan.entries) ||
    typeof plan.generatedAt !== 'string' ||
    typeof payload.manualReviewCases !== 'number' ||
    typeof payload.deterministicCases !== 'number' ||
    eligibility.executionAvailable !== false ||
    eligibility.executionMode !== 'dry-run-only' ||
    typeof eligibility.reason !== 'string' ||
    !isStringArray(eligibility.requiredCliGates) ||
    typeof eligibility.gatewayInferenceEnabled !== 'boolean' ||
    typeof eligibility.requireResidentModel !== 'boolean' ||
    typeof eligibility.note !== 'string'
  ) {
    return null
  }
  const entries: BenchmarkPlanEntry[] = []
  for (const entry of plan.entries) {
    const parsed = parsePlanEntry(entry)
    if (parsed === null) return null
    entries.push(parsed)
  }
  if (entries.length !== plan.totalCases) return null
  return {
    schemaVersion: 'benchmark-plan-response-v1',
    plan: {
      schemaVersion: 'benchmark-plan-v1',
      corpusVersion: plan.corpusVersion,
      model: plan.model,
      dryRun: true,
      totalCases: plan.totalCases,
      entries,
      generatedAt: plan.generatedAt,
    },
    manualReviewCases: payload.manualReviewCases,
    deterministicCases: payload.deterministicCases,
    eligibility: {
      executionAvailable: false,
      executionMode: 'dry-run-only',
      reason: eligibility.reason,
      requiredCliGates: eligibility.requiredCliGates,
      gatewayInferenceEnabled: eligibility.gatewayInferenceEnabled,
      requireResidentModel: eligibility.requireResidentModel,
      note: eligibility.note,
    },
  }
}

function errorMessageFromPayload(payload: unknown, status: number): string {
  if (isRecord(payload) && isRecord(payload.error) && typeof payload.error.code === 'string') {
    const known = knownGatewayError(payload.error.code)
    if (known !== null) return known.message
    if (typeof payload.error.message === 'string' && payload.error.message !== '') {
      return payload.error.message
    }
  }
  return `Gateway returned HTTP ${status}.`
}

export async function fetchBenchmarkSuite(signal: AbortSignal): Promise<BenchmarkSuite> {
  const target = validateGatewayRequestTarget('/api/benchmarks', ['/api/benchmarks'])
  if (!target.ok) throw new Error(`Blocked gateway request: ${target.reason}`)
  const response = await fetch(target.target, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    signal,
    redirect: LOCAL_FETCH_REDIRECT,
  })
  if (isRedirectResponse(response)) {
    await response.body?.cancel().catch(() => {})
    throw new Error(REDIRECT_BLOCKED_MESSAGE)
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    throw new Error(errorMessageFromPayload(payload, response.status))
  }
  const parsed = parseBenchmarkSuite((await response.json()) as unknown)
  if (parsed === null) throw new Error('The gateway returned unreadable benchmark suite data.')
  return parsed
}

export async function createBenchmarkPlan(
  input: { model: string; caseIds?: readonly string[] },
  signal: AbortSignal,
): Promise<BenchmarkPlanResponse> {
  const target = validateGatewayRequestTarget('/api/benchmarks/plan', ['/api/benchmarks/plan'])
  if (!target.ok) throw new Error(`Blocked gateway request: ${target.reason}`)
  const body = {
    model: input.model,
    ...(input.caseIds !== undefined ? { caseIds: [...input.caseIds] } : {}),
  }
  const response = await fetch(target.target, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...getCsrfHeaders() },
    body: JSON.stringify(body),
    cache: 'no-store',
    signal,
    redirect: LOCAL_FETCH_REDIRECT,
  })
  if (isRedirectResponse(response)) {
    await response.body?.cancel().catch(() => {})
    throw new Error(REDIRECT_BLOCKED_MESSAGE)
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    throw new Error(errorMessageFromPayload(payload, response.status))
  }
  const parsed = parseBenchmarkPlanResponse((await response.json()) as unknown)
  if (parsed === null) throw new Error('The gateway returned an unreadable benchmark plan.')
  return parsed
}
