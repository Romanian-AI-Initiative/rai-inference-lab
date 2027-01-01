import { isDeepStrictEqual } from 'node:util'
import {
  computeCaseDigest,
  getTrustedCaseDefinition,
  type BenchmarkCase,
  type GraderSpec,
} from './caseSchema.ts'
import { isCodingCategory, type GradingStatus } from './gradingTypes.ts'
import { safeErrorMessage, safeTypeLabel } from './safeDescribe.ts'

export { GRADING_STATUSES } from './gradingTypes.ts'
export type { GradingStatus } from './gradingTypes.ts'

export interface GradeResult {
  status: GradingStatus
  rationale: string
  evidence?: Record<string, unknown>
}

export type TechnicalRunStatus = 'completed' | 'incomplete' | 'truncated' | 'no-final-answer' | 'cancelled' | 'failed'

export interface GradeInput {
  output: string
  technicalStatus: TechnicalRunStatus
  finishReason?: string | null
  truncated?: boolean
  errorCode?: string | null
}

export interface NormaliseOptions {
  caseInsensitive?: boolean
  stripDiacritics?: boolean
}

/** Normalises text for deterministic comparison (diacritics, case, whitespace). */
export function normaliseText(value: string, options: NormaliseOptions = {}): string {
  let result = value
  if (options.stripDiacritics === true) {
    result = result.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  }
  if (options.caseInsensitive === true) result = result.toLowerCase()
  return result.replace(/\s+/g, ' ').trim()
}

/** Finds the first numeric token using the case's declared convention, if any. */
export function extractNumber(value: string, locale?: 'ro' | 'en'): number | null {
  if (locale === undefined) {
    const match = /[-+]?\d+(?:[.,]\d+)?/.exec(value)
    if (match === null) return null
    const parsed = Number(match[0].replace(',', '.'))
    return Number.isFinite(parsed) ? parsed : null
  }

  // Read the entire candidate before validating so malformed grouping cannot pass as a prefix.
  const candidate = /[-+]?\d+(?:[., \u00a0\u202f]\d+)*/.exec(value)?.[0]
  if (candidate === undefined) return null
  const format = locale === 'ro'
    ? /^[-+]?(?:\d+|\d{1,3}([. \u00a0\u202f])\d{3}(?:\1\d{3})*)(?:,\d+)?$/
    : /^[-+]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/
  if (!format.test(candidate)) return null

  const normalised = locale === 'ro'
    ? candidate.replace(/[. \u00a0\u202f]/g, '').replace(',', '.')
    : candidate.replace(/,/g, '')
  const parsed = Number(normalised)
  return Number.isFinite(parsed) ? parsed : null
}

function extractJson(output: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const fenced = /```(?:json)?\s*\n?([\s\S]*?)```/i.exec(output)
  const candidates = [output.trim(), ...(fenced !== null ? [fenced[1].trim()] : [])]
  let lastError = 'no JSON content'
  for (const candidate of candidates) {
    if (candidate === '') continue
    try {
      return { ok: true, value: JSON.parse(candidate) as unknown }
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'invalid JSON'
    }
  }
  return { ok: false, error: lastError }
}

const DISABLED_EXECUTION_GRADER_TYPES = new Set(['javascript_function'])

/**
 * remediation: model-generated code is never executed inside the benchmark
 * process. Any legacy/unknown execution grader resolves to manual review
 * (NEEDS_REVIEW) without evaluating the submission by any path.
 */
function disabledExecutionResult(graderType: unknown): GradeResult | null {
  if (typeof graderType === 'string' && DISABLED_EXECUTION_GRADER_TYPES.has(graderType)) {
    return {
      status: 'NEEDS_REVIEW',
      rationale:
        'Manual review required: automatic execution of generated JavaScript is disabled. Coding submissions are never executed by the benchmark.',
      evidence: { disabledGraderType: graderType, executed: false },
    }
  }
  return null
}

function gradeDeterministic(grader: GraderSpec, output: string): GradeResult {
 // Defence in depth: even a cast/legacy grader object is never executed.
  const graderType = (grader as { type?: unknown } | null)?.type
  const disabled = disabledExecutionResult(graderType)
  if (disabled !== null) return disabled
  if (
    graderType !== 'exact' &&
    graderType !== 'normalized_text' &&
    graderType !== 'numeric' &&
    graderType !== 'must_include_all' &&
    graderType !== 'json'
  ) {
    return {
      status: 'NEEDS_REVIEW',
      rationale: 'Unsupported or unknown grader type cannot be graded automatically; manual review required.',
      evidence: { unsupportedGraderType: safeTypeLabel(graderType), executed: false },
    }
  }
  switch (grader.type) {
    case 'exact': {
      const actual = output.trim()
      const matches =
        grader.caseSensitive === true
          ? actual === grader.expected
          : actual.toLowerCase() === grader.expected.toLowerCase()
      return matches
        ? { status: 'PASS', rationale: 'Answer exactly matched the expected text.', evidence: { actual } }
        : {
            status: 'FAIL',
            rationale: 'Answer did not exactly match the expected text.',
            evidence: { expected: grader.expected, actual },
          }
    }
    case 'normalized_text': {
      const options = {
        caseInsensitive: grader.caseInsensitive === true,
        stripDiacritics: grader.stripDiacritics === true,
      }
      const actual = normaliseText(output, options)
      const accepted = grader.acceptedAnswers.map((answer) => normaliseText(answer, options))
      const matched = accepted.includes(actual)
      return matched
        ? {
            status: 'PASS',
            rationale: 'Normalised answer matched an accepted answer.',
            evidence: { actual, matchedAnswer: grader.acceptedAnswers[accepted.indexOf(actual)] },
          }
        : {
            status: 'FAIL',
            rationale: 'Normalised answer did not match any accepted answer.',
            evidence: { actual, accepted },
          }
    }
    case 'numeric': {
      const actual = extractNumber(output, grader.numberLocale)
      if (actual === null) {
        return {
          status: 'FAIL',
          rationale: 'No numeric value was found in the output.',
          evidence: { expected: grader.expected, tolerance: grader.tolerance },
        }
      }
      const difference = Math.abs(actual - grader.expected)
      const matches = difference <= grader.tolerance + 1e-9
      return {
        status: matches ? 'PASS' : 'FAIL',
        rationale: matches
          ? `Numeric answer ${actual} is within tolerance ${grader.tolerance} of ${grader.expected}.`
          : `Numeric answer ${actual} differs from ${grader.expected} by ${difference} (tolerance ${grader.tolerance}).`,
        evidence: { actual, expected: grader.expected, tolerance: grader.tolerance, difference },
      }
    }
    case 'must_include_all': {
      const options = { caseInsensitive: grader.caseInsensitive === true }
      const haystack = normaliseText(output, options)
      const phrases = grader.phrases.map((phrase) => normaliseText(phrase, options))
      let cursor = 0
      let orderViolated = false
      const missing: string[] = []
      for (const phrase of phrases) {
        const foundAt = haystack.indexOf(phrase, grader.ordered === true ? cursor : 0)
        if (foundAt === -1) {
          if (haystack.includes(phrase)) orderViolated = true
          missing.push(phrase)
        } else if (grader.ordered === true) {
          cursor = foundAt + phrase.length
        }
      }
      if (missing.length === 0) {
        return {
          status: 'PASS',
          rationale: grader.ordered === true
            ? 'All required phrases were present in the required order.'
            : 'All required phrases were present.',
          evidence: { phraseCount: phrases.length },
        }
      }
      if (orderViolated) {
        return {
          status: 'FAIL',
          rationale: 'Required phrases were present but not in the required order.',
          evidence: { phrases, orderViolated: true },
        }
      }
      return {
        status: 'FAIL',
        rationale: `Missing required phrases: ${missing.join(', ')}.`,
        evidence: { missing, phrases },
      }
    }
    case 'json': {
      const parsed = extractJson(output)
      if (!parsed.ok) {
        return { status: 'FAIL', rationale: `Output was not valid JSON (${parsed.error}).` }
      }
      const matches = isDeepStrictEqual(parsed.value, grader.expected)
      return matches
        ? { status: 'PASS', rationale: 'Parsed JSON matched the expected value.' }
        : {
            status: 'FAIL',
            rationale: 'Parsed JSON did not match the expected value.',
            evidence: { actual: parsed.value, expected: grader.expected },
          }
    }
    default:
      return {
        status: 'NEEDS_REVIEW',
        rationale: 'Unsupported or unknown grader type cannot be graded automatically; manual review required.',
        evidence: { unsupportedGraderType: safeTypeLabel(graderType), executed: false },
      }
  }
}

function policyViolation(rationale: string, evidence?: Record<string, unknown>): GradeResult {
  return evidence === undefined
    ? { status: 'ERROR', rationale }
    : { status: 'ERROR', rationale, evidence }
}

/**
 * independent identity/policy verification at runtime grading. Trusted
 * shipped case identities are immutable: a relabelled category, grading mode,
 * prompt, corpus provenance or altered content is rejected (never graded).
 */
function validateCaseIdentityForGrading(benchmarkCase: unknown): GradeResult | null {
  if (typeof benchmarkCase !== 'object' || benchmarkCase === null) {
    return policyViolation('Invalid benchmark case definition.')
  }
  const record = benchmarkCase as Record<string, unknown>
  try {
    if (record.gradingMode !== 'human' && record.gradingMode !== 'deterministic') {
      return policyViolation(`Unsupported grading mode: ${safeTypeLabel(record.gradingMode)}.`)
    }
    const caseId = record.caseId
    const caseVersion = record.caseVersion
    if (typeof caseId === 'string' && typeof caseVersion === 'number' && Number.isInteger(caseVersion)) {
      const trusted = getTrustedCaseDefinition(caseId, caseVersion)
      if (trusted !== undefined) {
        if (record.category !== trusted.category) {
          return policyViolation(
            `Case identity conflict for ${caseId}@${caseVersion}: category "${safeTypeLabel(record.category)}" does not match the trusted definition (${trusted.category}).`,
            { caseId, caseVersion, expectedCategory: trusted.category },
          )
        }
        if (record.gradingMode !== trusted.gradingMode) {
          return policyViolation(
            `Case identity conflict for ${caseId}@${caseVersion}: gradingMode "${safeTypeLabel(record.gradingMode)}" does not match the trusted definition (${trusted.gradingMode}).`,
            { caseId, caseVersion, expectedGradingMode: trusted.gradingMode },
          )
        }
        if (typeof record.prompt !== 'string' || record.prompt !== trusted.prompt) {
          return policyViolation(
            `Case identity conflict for ${caseId}@${caseVersion}: prompt does not match the trusted definition.`,
            { caseId, caseVersion },
          )
        }
        if (typeof record.corpusVersion === 'string' && record.corpusVersion !== trusted.corpusVersion) {
          return policyViolation(
            `Case identity conflict for ${caseId}@${caseVersion}: corpusVersion does not match the trusted definition.`,
            { caseId, caseVersion, expectedCorpusVersion: trusted.corpusVersion },
          )
        }
        if (typeof record.language === 'string' && record.language !== trusted.language) {
          return policyViolation(
            `Case identity conflict for ${caseId}@${caseVersion}: language does not match the trusted definition.`,
            { caseId, caseVersion, expectedLanguage: trusted.language },
          )
        }
        if (computeCaseDigest(record) !== trusted.caseDigest) {
          return policyViolation(
            `Case identity conflict for ${caseId}@${caseVersion}: complete definition digest does not match the trusted repository corpus.`,
            { caseId, caseVersion },
          )
        }
      }
    }
  } catch (error) {
    return policyViolation(`Case identity could not be verified: ${safeErrorMessage(error)}.`)
  }
  return null
}

/**
 * Grades one benchmark case outcome. Technical incompleteness always yields
 * INCOMPLETE (never PASS/FAIL/NEEDS_REVIEW) and failures yield ERROR.
 */
function gradeCaseCore(benchmarkCase: BenchmarkCase, input: GradeInput): GradeResult {
  const policyError = validateCaseIdentityForGrading(benchmarkCase)
  if (policyError !== null) return policyError
  if (input.technicalStatus === 'failed' || (input.errorCode != null && input.technicalStatus !== 'cancelled')) {
    return {
      status: 'ERROR',
      rationale: `Run failed${input.errorCode != null ? ` (${input.errorCode})` : ''}.`,
      evidence: { errorCode: input.errorCode ?? null },
    }
  }
  if (input.technicalStatus === 'cancelled') {
    return { status: 'ERROR', rationale: 'Run was cancelled before completion.' }
  }
  if (input.technicalStatus === 'no-final-answer') {
    return {
      status: 'INCOMPLETE',
      rationale: 'The model produced no final answer content.',
      evidence: { finishReason: input.finishReason ?? null },
    }
  }
  const truncated = input.technicalStatus === 'truncated' || input.truncated === true || input.finishReason === 'length'
  if (truncated) {
    return {
      status: 'INCOMPLETE',
      rationale: 'Output was truncated at the length limit; deterministic grading was not applied.',
      evidence: { finishReason: input.finishReason ?? 'length', outputChars: input.output.length },
    }
  }
 // The standalone deterministic grader also accepts plain text exercises
 // (no finish field). Actual runner and imported outcomes always supply it.
  if (input.technicalStatus !== 'completed' || ('finishReason' in input && input.finishReason !== 'stop')) {
    return { status: 'INCOMPLETE', rationale: 'No confirmed normal stop; correctness was not graded.' }
  }
  if (input.output.trim() === '') {
    return { status: 'INCOMPLETE', rationale: 'The model returned empty output.' }
  }
 // coding-category submissions never receive automatic PASS/FAIL,
 // regardless of gradingMode or any supplied grader (including custom cases).
  if (isCodingCategory((benchmarkCase as { category?: unknown }).category)) {
    const graderType = (benchmarkCase.grader as { type?: unknown } | undefined)?.type
    return {
      status: 'NEEDS_REVIEW',
      rationale:
        'Human review required: coding-category submissions never receive automatic correctness grading (PASS/FAIL) and are never executed; review the output by hand against the rubric.',
      evidence: {
        category: 'coding',
        automaticVerdictBlocked: true,
        ...(graderType !== undefined ? { ignoredGraderType: safeTypeLabel(graderType) } : {}),
        executed: false,
      },
    }
  }
  if (benchmarkCase.gradingMode === 'human') {
    return {
      status: 'NEEDS_REVIEW',
      rationale: 'Human review required; completed output awaits rubric evaluation.',
      evidence: {
        rubricCriteria: benchmarkCase.rubric?.criteria.map((criterion) => criterion.id) ?? [],
      },
    }
  }
  const disabledGrader = disabledExecutionResult(
    (benchmarkCase.grader as { type?: unknown } | undefined)?.type,
  )
  if (disabledGrader !== null) return disabledGrader
  if (benchmarkCase.grader === undefined) {
    return { status: 'ERROR', rationale: 'Deterministic case has no grader configured.' }
  }
  try {
    return gradeDeterministic(benchmarkCase.grader, input.output)
  } catch (error) {
    return {
      status: 'ERROR',
      rationale: `Grader threw an error: ${error instanceof Error ? error.message : 'unknown error'}.`,
    }
  }
}

/**
 * Safe grading entry point: malformed/hostile case definitions or unexpected
 * exceptions resolve to a controlled ERROR instead of escaping to callers.
 */
export function gradeCase(benchmarkCase: BenchmarkCase, input: GradeInput): GradeResult {
  try {
    return gradeCaseCore(benchmarkCase, input)
  } catch (error) {
    return {
      status: 'ERROR',
      rationale: 'Grading failed safely because the case or grading input was malformed.',
      evidence: { errorType: safeTypeLabel(error), executed: false },
    }
  }
}
