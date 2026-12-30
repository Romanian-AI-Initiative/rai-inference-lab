import {
  BENCHMARK_CATEGORIES,
  BENCHMARK_LANGUAGES,
  CORPUS_VERSION,
  computeCaseDigest,
  corpusCoverage,
  getTrustedBenchmarkCaseDefinition,
  getTrustedCaseRegistry,
  validateBenchmarkCase,
  type BenchmarkCase,
} from '../benchmarks/lib/caseSchema.ts'
import { buildPlan, type BenchmarkPlan } from '../benchmarks/lib/runner.ts'
import { TRUSTED_CASE_INVENTORY } from '../benchmarks/lib/trustedCorpus.ts'

export const BENCHMARK_SUITE_SCHEMA_VERSION = 'benchmark-suite-v1' as const
export const BENCHMARK_PLAN_RESPONSE_SCHEMA_VERSION = 'benchmark-plan-response-v1' as const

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

export interface BenchmarkSuitePayload {
  schemaVersion: typeof BENCHMARK_SUITE_SCHEMA_VERSION
  suiteId: string
  corpusVersion: string
  provenance: 'trusted-repository'
  trusted: true
  dryRunOnly: true
  caseCount: number
  reviewSummary: { draft_review: number; approved: number }
  coverage: { languages: Record<string, number>; categories: Record<string, Record<string, number>>; missing: string[] }
  categories: string[]
  languages: string[]
  cases: BenchmarkCaseDetail[]
}

export interface BenchmarkPlanResponse {
  schemaVersion: typeof BENCHMARK_PLAN_RESPONSE_SCHEMA_VERSION
  plan: BenchmarkPlan
  manualReviewCases: number
  deterministicCases: number
  eligibility: {
    executionAvailable: false
    executionMode: 'dry-run-only'
    reason: string
    requiredCliGates: string[]
    gatewayInferenceEnabled: boolean
    requireResidentModel: boolean
    note: string
  }
}

export class BenchmarkRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BenchmarkRequestError'
  }
}

/** Loads the pinned trusted corpus through the existing fail-closed registry. */
export function loadTrustedBenchmarkCases(): BenchmarkCase[] {
  const registry = getTrustedCaseRegistry()
  const cases: BenchmarkCase[] = []
  for (const entry of TRUSTED_CASE_INVENTORY) {
    const key = `${entry.caseId}@${entry.caseVersion}`
    const definition = registry.get(key)
    const full = getTrustedBenchmarkCaseDefinition(entry.caseId, entry.caseVersion)
    if (definition === undefined || full === undefined) {
      throw new Error(`Trusted benchmark case missing: ${key}`)
    }
    const validated = validateBenchmarkCase(full)
    if (!validated.ok) {
      throw new Error(`Trusted benchmark case invalid: ${key}`)
    }
    if (definition.caseDigest !== entry.caseDigest || computeCaseDigest(validated.value) !== entry.caseDigest) {
      throw new Error(`Trusted benchmark digest mismatch: ${key}`)
    }
    cases.push(validated.value)
  }
  return cases
}

/**
 * Builds the sanitised benchmark suite browser payload. Deterministic grader
 * answer keys are intentionally omitted; only the grader type is exposed.
 */
export function buildBenchmarkSuitePayload(): BenchmarkSuitePayload {
  const cases = loadTrustedBenchmarkCases()
  const reviewSummary = { draft_review: 0, approved: 0 }
  for (const benchmarkCase of cases) {
    reviewSummary[benchmarkCase.reviewStatus] += 1
  }
  return {
    schemaVersion: BENCHMARK_SUITE_SCHEMA_VERSION,
    suiteId: `trusted-v${CORPUS_VERSION}`,
    corpusVersion: CORPUS_VERSION,
    provenance: 'trusted-repository',
    trusted: true,
    dryRunOnly: true,
    caseCount: cases.length,
    reviewSummary,
    coverage: corpusCoverage(cases),
    categories: [...BENCHMARK_CATEGORIES],
    languages: [...BENCHMARK_LANGUAGES],
    cases: cases.map((benchmarkCase) => ({
      caseId: benchmarkCase.caseId,
      caseVersion: benchmarkCase.caseVersion,
      caseDigest: computeCaseDigest(benchmarkCase),
      corpusVersion: benchmarkCase.corpusVersion,
      language: benchmarkCase.language,
      category: benchmarkCase.category,
      title: benchmarkCase.title,
      prompt: benchmarkCase.prompt,
      maxOutputTokens: benchmarkCase.maxOutputTokens,
      parameters: {
        temperature: benchmarkCase.parameters.temperature,
        topP: benchmarkCase.parameters.topP,
        ...(benchmarkCase.parameters.seed !== undefined
          ? { seed: benchmarkCase.parameters.seed }
          : {}),
      },
      gradingMode: benchmarkCase.gradingMode,
      graderType: benchmarkCase.grader?.type ?? null,
      manualReviewRequired:
        benchmarkCase.gradingMode === 'human' || benchmarkCase.category === 'coding',
      reviewStatus: benchmarkCase.reviewStatus,
      difficulty: benchmarkCase.difficulty,
      tags: [...benchmarkCase.tags],
      author: benchmarkCase.author,
      license: benchmarkCase.license,
      notes: typeof benchmarkCase.notes === 'string' ? benchmarkCase.notes : null,
      rubric:
        benchmarkCase.rubric === undefined
          ? null
          : {
              instructions: benchmarkCase.rubric.instructions,
              criteria: benchmarkCase.rubric.criteria.map((criterion) => ({
                id: criterion.id,
                description: criterion.description,
              })),
            },
      createdAt: benchmarkCase.createdAt,
      updatedAt: benchmarkCase.updatedAt,
    })),
  }
}

export interface BenchmarkPlanInput {
  model: string
  caseIds: string[] | null
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Strict validation of the dry-run plan request body (allowlisted keys only). */
export function validateBenchmarkPlanRequest(body: unknown): BenchmarkPlanInput {
  if (!isRecord(body)) throw new BenchmarkRequestError('Request body must be a JSON object.')
  const keys = Object.keys(body)
  for (const key of keys) {
    if (key !== 'model' && key !== 'caseIds') {
      throw new BenchmarkRequestError(`Unknown request field: ${key}.`)
    }
  }
  const { model, caseIds } = body
  if (typeof model !== 'string' || model.trim() === '' || model.length > 200) {
    throw new BenchmarkRequestError('model must be a non-empty provider:model reference of at most 200 characters.')
  }
  if (model !== model.trim() || hasControlChar(model) || !/^[a-z0-9-]+:.+$/.test(model)) {
    throw new BenchmarkRequestError('model must use the namespaced form provider:model.')
  }
  let checkedCaseIds: string[] | null = null
  if (caseIds !== undefined) {
    if (!Array.isArray(caseIds) || caseIds.length === 0 || caseIds.length > 100) {
      throw new BenchmarkRequestError('caseIds must be a non-empty array of at most 100 case IDs when provided.')
    }
    const unique = new Set<string>()
    for (const entry of caseIds) {
      if (
        typeof entry !== 'string' ||
        entry.length < 1 ||
        entry.length > 80 ||
        !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry)
      ) {
        throw new BenchmarkRequestError('caseIds contains an invalid case ID.')
      }
      if (unique.has(entry)) throw new BenchmarkRequestError('caseIds must not contain duplicates.')
      unique.add(entry)
    }
    checkedCaseIds = [...unique]
  }
  return { model, caseIds: checkedCaseIds }
}

/**
 * Builds a verified dry-run plan through the existing benchmark runner helper.
 * This function performs no provider or network calls and never executes cases.
 */
export function buildBenchmarkPlanResponse(
  input: BenchmarkPlanInput,
  options: {
    inferenceEnabled: boolean
    requireResidentModel: boolean
    now?: () => Date
  },
): BenchmarkPlanResponse {
  const cases = loadTrustedBenchmarkCases()
  let selected = cases
  if (input.caseIds !== null) {
    const known = new Set(cases.map((benchmarkCase) => benchmarkCase.caseId))
    const unknown = input.caseIds.filter((caseId) => !known.has(caseId))
    if (unknown.length > 0) {
      throw new BenchmarkRequestError(`Unknown case ID(s): ${unknown.join(', ')}.`)
    }
    const wanted = new Set(input.caseIds)
    selected = cases.filter((benchmarkCase) => wanted.has(benchmarkCase.caseId))
  }
  if (selected.length === 0) throw new BenchmarkRequestError('No benchmark cases matched the selection.')
  const plan = buildPlan(selected, { model: input.model, now: options.now })
  const manualReviewCases = plan.entries.filter((entry) => entry.gradingMode === 'human').length
  return {
    schemaVersion: BENCHMARK_PLAN_RESPONSE_SCHEMA_VERSION,
    plan,
    manualReviewCases,
    deterministicCases: plan.totalCases - manualReviewCases,
    eligibility: {
      executionAvailable: false,
      executionMode: 'dry-run-only',
      reason:
        'Live benchmark execution is not available from the browser UI in this release. Use the double-gated benchmark CLI after separate operator authorisation.',
      requiredCliGates: ['RAI_BENCHMARK_ALLOW_LIVE=true', '--confirm-live'],
      gatewayInferenceEnabled: options.inferenceEnabled,
      requireResidentModel: options.requireResidentModel,
      note: 'This plan is a dry-run. No network request, model call or inference was performed.',
    },
  }
}
