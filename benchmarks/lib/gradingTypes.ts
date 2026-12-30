/**
 * Shared grading policy primitives (kept dependency-free so graders and
 * gradingPolicy can share them without an import cycle).
 */

export const GRADING_STATUSES = [
  'NOT_RUN',
  'PASS',
  'FAIL',
  'INCOMPLETE',
  'ERROR',
  'NEEDS_REVIEW',
] as const

export type GradingStatus = (typeof GRADING_STATUSES)[number]

export const GRADING_CATEGORIES = [
  'logic',
  'mathematics',
  'instruction_following',
  'coding',
  'factuality',
  'uncertainty_handling',
] as const

export type GradingCategory = (typeof GRADING_CATEGORIES)[number]

export type GradingModeValue = 'deterministic' | 'human'

/** Technical execution states carried by benchmark results . */
export const EXECUTION_STATUSES = [
  'completed',
  'incomplete',
  'truncated',
  'no-final-answer',
  'cancelled',
  'failed',
  'not-run',
] as const

export type ExecutionStatusValue = (typeof EXECUTION_STATUSES)[number]

const AUTOMATIC_VERDICT_STATUSES: readonly string[] = ['PASS', 'FAIL']

export function isCodingCategory(category: unknown): boolean {
  return category === 'coding'
}

export function isAutomaticVerdictStatus(status: unknown): boolean {
  return typeof status === 'string' && AUTOMATIC_VERDICT_STATUSES.includes(status)
}

/** True when a grading record attempts an automatic correctness verdict for coding. */
export function isIncompatibleCodingVerdict(category: unknown, status: unknown): boolean {
  return isCodingCategory(category) && isAutomaticVerdictStatus(status)
}

export const CODING_MANUAL_REVIEW_ERROR =
  'Coding-category cases must use gradingMode "human" with a rubric; automatic correctness grading (PASS/FAIL) is not permitted for coding submissions.'
