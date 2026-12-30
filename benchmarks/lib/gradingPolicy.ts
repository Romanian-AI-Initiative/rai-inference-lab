/**
 * Shared grading policy .
 *
 * Invariants:
 * - Coding-category submissions never receive automatic correctness verdicts
 * (PASS/FAIL); they are manual-review only and resolve to NEEDS_REVIEW.
 * - Imported/exported/report grading evidence requires explicit trusted binding
 * (frozen trusted registry identity, digest, category, grading mode, corpus
 * version, language, prompt digest, no conflicting prompt text) plus complete
 * execution binding (technicalStatus, finishReason, truncated, errorCode,
 * output). Status is re-derived against the trusted case definition and
 * execution outcome before acceptance. Custom/unbound evidence is quarantined
 * and rejected; duplicate or conflicting case keys are rejected.
 */

import {
  computePromptDigest,
  getTrustedBenchmarkCaseDefinition,
  getTrustedCaseDefinition,
  TrustedRegistryError,
  type BenchmarkCase,
  type TrustedCaseDefinition,
} from './caseSchema.ts'
import { gradeCase } from './graders.ts'
import {
  EXECUTION_STATUSES,
  GRADING_CATEGORIES,
  GRADING_STATUSES,
  isAutomaticVerdictStatus,
  type ExecutionStatusValue,
  type GradingCategory,
  type GradingModeValue,
  type GradingStatus,
} from './gradingTypes.ts'
import { safeTypeLabel } from './safeDescribe.ts'

export {
  CODING_MANUAL_REVIEW_ERROR,
  EXECUTION_STATUSES,
  GRADING_CATEGORIES,
  GRADING_STATUSES,
  isAutomaticVerdictStatus,
  isCodingCategory,
  isIncompatibleCodingVerdict,
} from './gradingTypes.ts'
export type {
  ExecutionStatusValue,
  GradingCategory,
  GradingModeValue,
  GradingStatus,
} from './gradingTypes.ts'

const SHA256_PATTERN = /^[0-9a-f]{64}$/

export interface GradingOutcomeLike {
  runId?: string | null
  model?: string | null
  provider?: string | null
  caseId: string
  caseVersion: number
  language: 'ro' | 'en'
  category: GradingCategory
  gradingMode: GradingModeValue
  corpusVersion: string
  caseDigest: string
  status: GradingStatus
  rationale?: string
  provenance: 'trusted-repository'
  trusted: true
  promptDigest: string
  technicalStatus: ExecutionStatusValue
  finishReason: string | null
  truncated: boolean
  errorCode: string | null
  output: string | null
}

export type GradingOutcomeValidation =
  | { ok: true; value: GradingOutcomeLike }
  | { ok: false; errors: string[] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validates and binds one grading outcome to the frozen trusted case
 * definition and to a consistent actual execution outcome .
 */
export function validateGradingOutcome(value: unknown): GradingOutcomeValidation {
  if (!isRecord(value)) return { ok: false, errors: ['Grading outcome must be an object.'] }
  const errors: string[] = []

  const caseId = typeof value.caseId === 'string' && value.caseId.trim() !== '' ? value.caseId : null
  if (caseId === null) errors.push(`caseId must be a non-empty string (received ${safeTypeLabel(value.caseId)}).`)

  const caseVersion =
    typeof value.caseVersion === 'number' && Number.isInteger(value.caseVersion) && value.caseVersion > 0
      ? value.caseVersion
      : null
  if (caseVersion === null) errors.push('caseVersion must be a positive integer.')

  const status =
    typeof value.status === 'string' && (GRADING_STATUSES as readonly string[]).includes(value.status)
      ? (value.status as GradingStatus)
      : null
  if (status === null) errors.push(`status must be one of: ${GRADING_STATUSES.join(', ')}.`)

  const category =
    typeof value.category === 'string' && (GRADING_CATEGORIES as readonly string[]).includes(value.category)
      ? (value.category as GradingCategory)
      : null
  if (category === null) errors.push(`category must be one of: ${GRADING_CATEGORIES.join(', ')}.`)

  const gradingMode: GradingModeValue | null =
    value.gradingMode === 'deterministic' || value.gradingMode === 'human' ? value.gradingMode : null
  if (gradingMode === null) errors.push('gradingMode must be "deterministic" or "human".')

  const corpusVersion =
    typeof value.corpusVersion === 'string' && value.corpusVersion.trim() !== '' ? value.corpusVersion : null
  if (corpusVersion === null) errors.push('corpusVersion must be a non-empty string.')

  const caseDigest =
    typeof value.caseDigest === 'string' && SHA256_PATTERN.test(value.caseDigest) ? value.caseDigest : null
  if (caseDigest === null) errors.push('caseDigest must be a 64-character lowercase SHA-256 hex digest.')

  const language: 'ro' | 'en' | null = value.language === 'ro' || value.language === 'en' ? value.language : null
  if (language === null) errors.push('language must be "ro" or "en".')

  if (value.rationale !== undefined && typeof value.rationale !== 'string') {
    errors.push('rationale must be a string when present.')
  }

  const provenance =
    value.provenance === 'trusted-repository' ? ('trusted-repository' as const) : null
  if (provenance === null) {
    errors.push(
      'Explicit trusted binding is required: provenance must be "trusted-repository"; unbound or custom grading evidence cannot be presented as trusted benchmark evidence.',
    )
  }

  const trustedFlag = value.trusted === true ? true : null
  if (trustedFlag === null) {
    errors.push('Explicit trusted binding is required: trusted must be true.')
  }

  const promptDigest =
    typeof value.promptDigest === 'string' && SHA256_PATTERN.test(value.promptDigest)
      ? value.promptDigest
      : null
  if (promptDigest === null) {
    errors.push('promptDigest must be a 64-character lowercase SHA-256 hex digest.')
  }

  const technicalStatus =
    typeof value.technicalStatus === 'string' &&
    (EXECUTION_STATUSES as readonly string[]).includes(value.technicalStatus)
      ? (value.technicalStatus as ExecutionStatusValue)
      : null
  if (technicalStatus === null) {
    errors.push(`technicalStatus must be one of: ${EXECUTION_STATUSES.join(', ')}.`)
  }

  let finishReason: string | null = null
  let finishReasonValid = false
  if (!('finishReason' in value)) {
    errors.push('finishReason is required (string or null).')
  } else if (value.finishReason === null) {
    finishReasonValid = true
  } else if (typeof value.finishReason === 'string') {
    finishReason = value.finishReason
    finishReasonValid = true
  } else {
    errors.push(`finishReason must be a string or null (received ${safeTypeLabel(value.finishReason)}).`)
  }

  const truncated = typeof value.truncated === 'boolean' ? value.truncated : null
  if (truncated === null) {
    errors.push(`truncated must be a boolean (received ${safeTypeLabel(value.truncated)}).`)
  }

  let errorCode: string | null = null
  let errorCodeValid = false
  if (!('errorCode' in value)) {
    errors.push('errorCode is required (string or null).')
  } else if (value.errorCode === null) {
    errorCodeValid = true
  } else if (typeof value.errorCode === 'string') {
    errorCode = value.errorCode
    errorCodeValid = true
  } else {
    errors.push(`errorCode must be a string or null (received ${safeTypeLabel(value.errorCode)}).`)
  }

  let output: string | null = null
  let outputValid = false
  if (!('output' in value)) {
    errors.push('output is required (string or null).')
  } else if (value.output === null) {
    outputValid = true
  } else if (typeof value.output === 'string') {
    output = value.output
    outputValid = true
  } else {
    errors.push(`output must be a string or null (received ${safeTypeLabel(value.output)}).`)
  }

  let trusted: TrustedCaseDefinition | undefined
  let trustedFull: BenchmarkCase | undefined
  let registryLookupFailed = false
  if (caseId !== null && caseVersion !== null) {
    try {
      trusted = getTrustedCaseDefinition(caseId, caseVersion)
      if (trusted !== undefined) {
        trustedFull = getTrustedBenchmarkCaseDefinition(caseId, caseVersion)
      }
    } catch (error) {
      registryLookupFailed = true
      errors.push(
        error instanceof TrustedRegistryError
          ? error.message
          : 'Trusted benchmark registry could not be verified for grading evidence.',
      )
    }
  }
  const keyLabel = caseId !== null && caseVersion !== null ? `${caseId}@${caseVersion}` : 'unknown case'

  if (caseId !== null && caseVersion !== null && !registryLookupFailed) {
    if (trusted === undefined) {
      errors.push(
        `Unbound grading evidence is quarantined: case ${keyLabel} is not part of the trusted repository corpus.`,
      )
    } else {
      if (caseDigest !== null && caseDigest !== trusted.caseDigest) {
        errors.push(
          `Inconsistent case definition digest for trusted case ${keyLabel}: evidence does not match the immutable corpus definition.`,
        )
      }
      if (category !== null && category !== trusted.category) {
        errors.push(
          `Inconsistent category for trusted case ${keyLabel}: expected "${trusted.category}", received "${category}".`,
        )
      }
      if (gradingMode !== null && gradingMode !== trusted.gradingMode) {
        errors.push(
          `Inconsistent grading mode for trusted case ${keyLabel}: expected "${trusted.gradingMode}", received "${gradingMode}".`,
        )
      }
      if (corpusVersion !== null && corpusVersion !== trusted.corpusVersion) {
        errors.push(
          `Inconsistent corpus provenance for trusted case ${keyLabel}: expected "${trusted.corpusVersion}", received "${corpusVersion}".`,
        )
      }
      if (language !== null && language !== trusted.language) {
        errors.push(
          `Inconsistent language for trusted case ${keyLabel}: expected "${trusted.language}", received "${language}".`,
        )
      }
      const expectedPromptDigest = computePromptDigest(trusted.prompt)
      if (promptDigest !== null && promptDigest !== expectedPromptDigest) {
        errors.push(
          `Inconsistent prompt digest for trusted case ${keyLabel}: evidence does not match the trusted case prompt.`,
        )
      }
      if ('prompt' in value) {
        if (typeof value.prompt !== 'string') {
          errors.push('prompt must be a string when present.')
        } else if (value.prompt !== trusted.prompt) {
          errors.push(
            `Inconsistent prompt for trusted case ${keyLabel}: evidence prompt does not match the trusted case prompt.`,
          )
        }
      }

 // Execution binding: status must match the trusted case grader applied to
 // the technical completion and actual output (no fabricated/custom verdicts).
      if (
        technicalStatus === 'completed' ||
        technicalStatus === 'incomplete' ||
        technicalStatus === 'truncated' ||
        technicalStatus === 'no-final-answer'
      ) {
        if (outputValid && output === null) {
          errors.push(
            `Inconsistent output for trusted case ${keyLabel}: technicalStatus "${technicalStatus}" requires a string output.`,
          )
        }
        if (errorCodeValid && errorCode !== null) {
          errors.push(
            `Inconsistent errorCode for trusted case ${keyLabel}: technicalStatus "${technicalStatus}" must have null errorCode.`,
          )
        }
      }
      if (
        trustedFull !== undefined &&
        technicalStatus !== null &&
        status !== null &&
        finishReasonValid &&
        truncated !== null &&
        errorCodeValid &&
        outputValid
      ) {
        try {
          if (technicalStatus === 'not-run') {
            if (status !== 'NOT_RUN') {
              errors.push(
                `Inconsistent grading status for trusted case ${keyLabel}: status "${status}" requires an executed outcome, not technicalStatus "not-run".`,
              )
            }
            if (output !== null) {
              errors.push(`Inconsistent output for trusted case ${keyLabel}: not-run evidence must have null output.`)
            }
            if (finishReason !== null) {
              errors.push(`Inconsistent finishReason for trusted case ${keyLabel}: not-run evidence must have null finishReason.`)
            }
            if (truncated !== false) {
              errors.push(`Inconsistent truncated flag for trusted case ${keyLabel}: not-run evidence must have truncated false.`)
            }
            if (errorCode !== null) {
              errors.push(`Inconsistent errorCode for trusted case ${keyLabel}: not-run evidence must have null errorCode.`)
            }
          } else {
            const expected = gradeCase(trustedFull, {
              output: output ?? '',
              technicalStatus,
              finishReason,
              truncated,
              errorCode,
            })
            if (status !== expected.status) {
              errors.push(
                `Inconsistent grading status for trusted case ${keyLabel}: status "${status}" is not supported by the bound execution outcome (expected "${expected.status}" for technicalStatus "${technicalStatus}").`,
              )
            }
          }
        } catch (error) {
          errors.push(
            error instanceof TrustedRegistryError
              ? error.message
              : 'Grading outcome could not be verified against the trusted case execution definition.',
          )
        }
      } else if (trustedFull === undefined) {
        errors.push(
          `Trusted case definition for ${keyLabel} is unavailable for execution verification.`,
        )
      }
    }
  }

  if (technicalStatus === 'completed' && (finishReason !== 'stop' || truncated || !output?.trim())) {
    errors.push('Inconsistent grading status: completed requires a nonempty final answer and normal stop.')
  }
  if (technicalStatus === 'incomplete' && (truncated || finishReason === 'length' || (finishReason === 'stop' && output?.trim()))) {
    errors.push('Inconsistent incomplete execution evidence.')
  }
  if (technicalStatus === 'truncated' && !truncated) errors.push('Missing truncation flag.')
  if (technicalStatus === 'no-final-answer' && output?.trim()) errors.push('Unexpected final answer.')
  if (value.runId != null && (typeof value.runId !== 'string' || !value.runId || typeof value.model !== 'string' ||
      typeof value.provider !== 'string' || technicalStatus === 'not-run')) {
    errors.push('Incomplete persisted run identity.')
  }
  if ('execution' in value || 'authenticated' in value) errors.push('Execution attestation is not supported.')

  const effectiveCategory = trusted !== undefined ? trusted.category : category
  if (effectiveCategory === 'coding' && status !== null && isAutomaticVerdictStatus(status)) {
    errors.push(
      `Incompatible grading evidence: coding-category case "${caseId ?? 'unknown'}" cannot receive automatic ${status}; manual review (NEEDS_REVIEW) is required.`,
    )
  }

  if (
    errors.length > 0 ||
    caseId === null ||
    caseVersion === null ||
    status === null ||
    category === null ||
    gradingMode === null ||
    corpusVersion === null ||
    caseDigest === null ||
    language === null ||
    provenance === null ||
    trustedFlag === null ||
    promptDigest === null ||
    technicalStatus === null ||
    !finishReasonValid ||
    truncated === null ||
    !errorCodeValid ||
    !outputValid
  ) {
    return { ok: false, errors }
  }

  const outcome: GradingOutcomeLike = {
    runId: typeof value.runId === 'string' ? value.runId : null,
    provider: typeof value.provider === 'string' ? value.provider : null,
    model: typeof value.model === 'string' ? value.model : null,
    caseId,
    caseVersion,
    language,
    category,
    gradingMode,
    corpusVersion,
    caseDigest,
    status,
    provenance,
    trusted: trustedFlag,
    promptDigest,
    technicalStatus,
    finishReason,
    truncated,
    errorCode,
    output,
  }
  if (typeof value.rationale === 'string') outcome.rationale = value.rationale
  return { ok: true, value: outcome }
}

export type GradingOutcomesValidation =
  | { ok: true; values: GradingOutcomeLike[] }
  | { ok: false; errors: string[] }

/**
 * Validates an imported/exported list of grading outcomes. Rejects malformed
 * entries, duplicate/conflicting case keys and inconsistent trusted identities.
 */
export function validateGradingOutcomes(input: unknown): GradingOutcomesValidation {
  if (!Array.isArray(input)) return { ok: false, errors: ['Grading evidence must be an array.'] }
  const values: GradingOutcomeLike[] = []
  const errors: string[] = []
  const seenKeys = new Map<string, number>()
  const seenRuns = new Set<string>()
  input.forEach((entry, index) => {
    let rawKey: string | null = null
    if (isRecord(entry)) {
      const rawId = entry.caseId
      const rawVersion = entry.caseVersion
      if (
        typeof rawId === 'string' &&
        typeof rawVersion === 'number' &&
        Number.isInteger(rawVersion)
      ) {
        rawKey = `${rawId}@${rawVersion}`
      }
    }
    if (rawKey !== null) {
      const previous = seenKeys.get(rawKey)
      if (previous !== undefined) {
        errors.push(
          `entry ${index}: Duplicate or conflicting grading evidence for case key ${rawKey} (already present at entry ${previous}).`,
        )
        return
      }
      seenKeys.set(rawKey, index)
    }
    const result = validateGradingOutcome(entry)
    if (!result.ok) {
      errors.push(...result.errors.map((message) => `entry ${index}: ${message}`))
      return
    }
    if (result.value.runId) {
      if (seenRuns.has(result.value.runId)) errors.push(`entry ${index}: Duplicate run identity.`)
      seenRuns.add(result.value.runId)
    }
    values.push(result.value)
  })
  return errors.length > 0 ? { ok: false, errors } : { ok: true, values }
}

/** A bare results array can be re-graded but does not establish a batch or
 * execution. If a batch is supplied, require the runner's entire envelope. */
export function checkSummaryEnvelope(raw: unknown, rows: readonly GradingOutcomeLike[]): void {
  if (!isRecord(raw)) throw new Error('Invalid benchmark summary.')
  if (Object.keys(raw).length === 1 && Array.isArray(raw.results)) return
  const counts = raw.counts
  const provenance = raw.provenance
  const cancelled = rows.some(r => r.technicalStatus === 'cancelled' || r.status === 'NOT_RUN')
  const expected = cancelled ? 'cancelled' : rows.every(r => r.status === 'ERROR') ? 'failed' : 'completed'
  if (raw.schemaVersion !== 'benchmark-run-v1' || raw.status !== expected || raw.totalCases !== rows.length ||
    raw.trusted !== false || !isRecord(provenance) || provenance.trusted !== (rows.length > 0) ||
    provenance.trustedCaseCount !== rows.length || provenance.invalidCaseCount !== 0 || provenance.customCaseCount !== 0 ||
    !isRecord(counts) || Object.keys(counts).length !== GRADING_STATUSES.length ||
    GRADING_STATUSES.some(status => counts[status] !== rows.filter(row => row.status === status).length) ||
    typeof raw.model !== 'string' || !raw.model || rows.some(r => r.corpusVersion !== raw.corpusVersion ||
      (r.technicalStatus !== 'not-run' && r.model !== raw.model)) ||
    typeof raw.startedAt !== 'string' || typeof raw.completedAt !== 'string' ||
    !(Date.parse(raw.startedAt) <= Date.parse(raw.completedAt)) || 'authenticated' in raw || 'execution' in raw
  ) throw new Error('Inconsistent or unsupported benchmark summary; execution is not authenticated.')
}
