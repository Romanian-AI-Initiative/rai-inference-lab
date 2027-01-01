import { parseEvidenceJson, readEvidenceText } from './evidenceJson.ts'
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { safeTypeLabel } from './safeDescribe.ts'
import { TRUSTED_CASE_INVENTORY } from './trustedCorpus.ts'

export const CASE_SCHEMA_VERSION = '1' as const
export const CORPUS_VERSION = '0.1' as const
export const SUPPORTED_SCHEMA_VERSIONS = [CASE_SCHEMA_VERSION] as const

export const BENCHMARK_LANGUAGES = ['ro', 'en'] as const
export const BENCHMARK_CATEGORIES = [
  'logic',
  'mathematics',
  'instruction_following',
  'coding',
  'factuality',
  'uncertainty_handling',
] as const
export const CASE_TOKEN_BUDGETS = [128, 256, 512, 1024] as const
export const DIFFICULTIES = ['easy', 'medium', 'hard'] as const
export const REVIEW_STATUSES = ['draft_review', 'approved'] as const

export type BenchmarkLanguage = (typeof BENCHMARK_LANGUAGES)[number]
export type BenchmarkCategory = (typeof BENCHMARK_CATEGORIES)[number]
export type CaseTokenBudget = (typeof CASE_TOKEN_BUDGETS)[number]
export type BenchmarkDifficulty = (typeof DIFFICULTIES)[number]
export type BenchmarkReviewStatus = (typeof REVIEW_STATUSES)[number]
export type BenchmarkGradingMode = 'deterministic' | 'human'

export type GraderSpec =
  | { type: 'exact'; expected: string; caseSensitive?: boolean }
  | {
      type: 'normalized_text'
      acceptedAnswers: string[]
      caseInsensitive?: boolean
      stripDiacritics?: boolean
    }
  | { type: 'numeric'; expected: number; tolerance: number; numberLocale?: 'ro' | 'en' }
  | { type: 'must_include_all'; phrases: string[]; ordered?: boolean; caseInsensitive?: boolean }
  | { type: 'json'; expected: unknown }

export interface RubricCriterion {
  id: string
  description: string
}

export interface BenchmarkRubric {
  criteria: RubricCriterion[]
  instructions: string
}

export interface BenchmarkCaseParameters {
  temperature: number
  topP: number
  seed?: number
}

export interface BenchmarkCase {
  schemaVersion: typeof CASE_SCHEMA_VERSION
  corpusVersion: typeof CORPUS_VERSION
  caseId: string
  caseVersion: number
  language: BenchmarkLanguage
  category: BenchmarkCategory
  title: string
  prompt: string
  maxOutputTokens: CaseTokenBudget
  parameters: BenchmarkCaseParameters
  gradingMode: BenchmarkGradingMode
  grader?: GraderSpec
  rubric?: BenchmarkRubric
  notes?: string
  tags: string[]
  difficulty: BenchmarkDifficulty
  author: string
  license: string
  reviewStatus: BenchmarkReviewStatus
  createdAt: string
  updatedAt: string
}

export type CaseValidationResult =
  | { ok: true; value: BenchmarkCase }
  | { ok: false; errors: string[] }

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const SECRET_PATTERN = /(?:api[_ -]?key|password|passwd|secret)\s*[:=]\s*\S+/i
const KEY_PATTERN = /sk-[A-Za-z0-9]{8,}/
const MAX_PROMPT_CHARS = 8000

const CASE_KEYS = new Set([
  'schemaVersion',
  'corpusVersion',
  'caseId',
  'caseVersion',
  'language',
  'category',
  'title',
  'prompt',
  'maxOutputTokens',
  'parameters',
  'gradingMode',
  'grader',
  'rubric',
  'notes',
  'tags',
  'difficulty',
  'author',
  'license',
  'reviewStatus',
  'createdAt',
  'updatedAt',
])

const PARAMETER_KEYS = new Set(['temperature', 'topP', 'seed'])
const RESULT_KEYS = ['score', 'scores', 'result', 'results', 'outcome', 'telemetry', 'answer']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function includes<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value)
}

function includesNumber<T extends number>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'number' && (list as readonly number[]).includes(value)
}

function checkNoSecrets(label: string, value: string, errors: string[]): void {
  if (SECRET_PATTERN.test(value) || KEY_PATTERN.test(value)) {
    errors.push(`${label} contains a secret-like marker; benchmark cases must not contain secrets.`)
  }
}

function validateGrader(grader: unknown, errors: string[]): void {
  if (!isRecord(grader)) {
    errors.push('grader must be an object.')
    return
  }
  const type = grader.type
  if (typeof type !== 'string') {
    errors.push(`grader.type must be a string (received ${safeTypeLabel(type)}).`)
    return
  }
  switch (type) {
    case 'exact': {
      if (!isNonEmptyString(grader.expected)) errors.push('grader.expected must be a non-empty string.')
      if (grader.caseSensitive !== undefined && typeof grader.caseSensitive !== 'boolean') {
        errors.push('grader.caseSensitive must be a boolean when present.')
      }
      break
    }
    case 'normalized_text': {
      if (
        !Array.isArray(grader.acceptedAnswers) ||
        grader.acceptedAnswers.length === 0 ||
        !grader.acceptedAnswers.every((answer) => isNonEmptyString(answer))
      ) {
        errors.push('grader.acceptedAnswers must be a non-empty array of non-empty strings.')
      }
      for (const flag of ['caseInsensitive', 'stripDiacritics'] as const) {
        if (grader[flag] !== undefined && typeof grader[flag] !== 'boolean') {
          errors.push(`grader.${flag} must be a boolean when present.`)
        }
      }
      break
    }
    case 'numeric': {
      if (grader.numberLocale !== undefined && grader.numberLocale !== 'ro' && grader.numberLocale !== 'en') {
        errors.push('grader.numberLocale must be ro or en when present.')
      }
      if (typeof grader.expected !== 'number' || !Number.isFinite(grader.expected)) {
        errors.push('grader.expected must be a finite number.')
      }
      if (
        typeof grader.tolerance !== 'number' ||
        !Number.isFinite(grader.tolerance) ||
        grader.tolerance < 0
      ) {
        errors.push('grader.tolerance must be a finite number >= 0.')
      }
      break
    }
    case 'must_include_all': {
      if (
        !Array.isArray(grader.phrases) ||
        grader.phrases.length === 0 ||
        !grader.phrases.every((phrase) => isNonEmptyString(phrase))
      ) {
        errors.push('grader.phrases must be a non-empty array of non-empty strings.')
      }
      for (const flag of ['ordered', 'caseInsensitive'] as const) {
        if (grader[flag] !== undefined && typeof grader[flag] !== 'boolean') {
          errors.push(`grader.${flag} must be a boolean when present.`)
        }
      }
      break
    }
    case 'json': {
      if (!('expected' in grader)) errors.push('grader.expected is required for json graders.')
      break
    }
    case 'javascript_function': {
 // remediation: automatic execution of generated JavaScript is disabled.
      errors.push(
        'javascript_function graders are disabled: automatic execution of generated JavaScript is not permitted; coding cases must use human review.',
      )
      break
    }
    default:
      errors.push(`Unsupported grader type: ${type}.`)
  }
}

function validateRubric(rubric: unknown, errors: string[]): void {
  if (!isRecord(rubric)) {
    errors.push('rubric must be an object for human-reviewed cases.')
    return
  }
  if (!isNonEmptyString(rubric.instructions)) {
    errors.push('rubric.instructions must be a non-empty string.')
  }
  if (!Array.isArray(rubric.criteria) || rubric.criteria.length === 0) {
    errors.push('rubric.criteria must be a non-empty array.')
    return
  }
  const ids = new Set<string>()
  for (const criterion of rubric.criteria) {
    if (!isRecord(criterion)) {
      errors.push('Each rubric criterion must be an object.')
      continue
    }
    if (!isNonEmptyString(criterion.id) || !SLUG_PATTERN.test(criterion.id)) {
      errors.push('rubric criterion id must be a lowercase slug.')
    } else if (ids.has(criterion.id)) {
      errors.push(`Duplicate rubric criterion id: ${criterion.id}.`)
    } else {
      ids.add(criterion.id)
    }
    if (!isNonEmptyString(criterion.description)) {
      errors.push('rubric criterion description must be a non-empty string.')
    }
  }
}

function canonicaliseCaseValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicaliseCaseValue)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = Object.create(null)
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicaliseCaseValue(record[key])
    }
    return sorted
  }
  return value
}

/** Stable SHA-256 digest of a complete case definition (key order independent). */
export function computeCaseDigest(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicaliseCaseValue(value)), 'utf8')
    .digest('hex')
}

export interface TrustedCaseDefinition {
  caseId: string
  caseVersion: number
  caseDigest: string
  category: BenchmarkCategory
  gradingMode: BenchmarkGradingMode
  language: BenchmarkLanguage
  corpusVersion: string
  prompt: string
}

export type TrustedCaseRegistry = ReadonlyMap<string, TrustedCaseDefinition>

export class TrustedRegistryError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'TrustedRegistryError'
    this.code = code
  }
}

interface TrustedRegistryReady {
  status: 'ready'
  byKey: Map<string, TrustedCaseDefinition>
  fullByKey: Map<string, BenchmarkCase>
  view: TrustedCaseRegistry
}

interface TrustedRegistryFailed {
  status: 'failed'
  code: string
  message: string
}

type TrustedRegistryState = TrustedRegistryReady | TrustedRegistryFailed

let trustedRegistryCache: TrustedRegistryState | null = null

function trustedRegistryPath(): string {
  return fileURLToPath(new URL('../cases/v0.1', import.meta.url))
}

function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (typeof value !== 'object' || value === null) return value
  const object = value as object
  if (seen.has(object)) return value
  seen.add(object)
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen)
  } else {
    const record = value as Record<string, unknown>
    for (const key of Object.keys(record)) deepFreeze(record[key], seen)
  }
  return Object.freeze(value)
}

/** Stable SHA-256 digest of a benchmark prompt (execution binding). */
export function computePromptDigest(prompt: string): string {
  return createHash('sha256').update(prompt, 'utf8').digest('hex')
}

function collectAllTrustedFiles(root: string): string[] {
  const files: string[] = []
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relativePath = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), relativePath)
      } else if (entry.isFile()) {
        files.push(relativePath)
      } else {
        throw new TrustedRegistryError(
          'unexpected_entry',
          `Trusted benchmark registry initialization failed: unexpected non-regular entry ${JSON.stringify(relativePath)} in trusted corpus.`,
        )
      }
    }
  }
  walk(root, '')
  return files.sort()
}

function createTrustedRegistryView(byKey: Map<string, TrustedCaseDefinition>): TrustedCaseRegistry {
  let view: TrustedCaseRegistry
  view = Object.freeze({
    get size(): number {
      return byKey.size
    },
    get(key: string): TrustedCaseDefinition | undefined {
      return byKey.get(key)
    },
    has(key: string): boolean {
      return byKey.has(key)
    },
    entries(): IterableIterator<[string, TrustedCaseDefinition]> {
      return byKey.entries()
    },
    keys(): IterableIterator<string> {
      return byKey.keys()
    },
    values(): IterableIterator<TrustedCaseDefinition> {
      return byKey.values()
    },
    forEach(
      callbackfn: (
        value: TrustedCaseDefinition,
        key: string,
        map: ReadonlyMap<string, TrustedCaseDefinition>,
      ) => void,
      thisArg?: unknown,
    ): void {
      byKey.forEach((value, key) => callbackfn.call(thisArg, value, key, view))
    },
    [Symbol.iterator](): IterableIterator<[string, TrustedCaseDefinition]> {
      return byKey.entries()
    },
  }) as TrustedCaseRegistry
  return view
}

function failure(code: string, message: string): TrustedRegistryFailed {
  return { status: 'failed', code, message }
}

function buildTrustedRegistry(): TrustedRegistryState {
  try {
    const root = trustedRegistryPath()
    const actualPaths = collectAllTrustedFiles(root)
    const expectedByPath = new Map<string, (typeof TRUSTED_CASE_INVENTORY)[number]>()
    const expectedKeys = new Set<string>()
    for (const entry of TRUSTED_CASE_INVENTORY) {
      if (expectedByPath.has(entry.relativePath)) {
        return failure(
          'invalid_inventory',
          'Trusted benchmark registry initialization failed: pinned corpus inventory contains a duplicate path.',
        )
      }
      const key = `${entry.caseId}@${entry.caseVersion}`
      if (expectedKeys.has(key)) {
        return failure(
          'invalid_inventory',
          `Trusted benchmark registry initialization failed: pinned corpus inventory contains duplicate case identity ${key}.`,
        )
      }
      expectedByPath.set(entry.relativePath, entry)
      expectedKeys.add(key)
    }

    const actualSet = new Set(actualPaths)
    const missing = TRUSTED_CASE_INVENTORY.map((entry) => entry.relativePath).filter(
      (path) => !actualSet.has(path),
    )
    if (missing.length > 0) {
      return failure(
        'incomplete_corpus',
        `Trusted benchmark registry initialization failed: trusted corpus is incomplete; missing file(s): ${missing
          .map((path) => JSON.stringify(path))
          .join(', ')}.`,
      )
    }

 // Parse every actual file and inspect identities across the whole tree first
 // so duplicate/conflicting IDs or versions are always reported explicitly.
    const parsedByPath = new Map<string, unknown>()
    const seenKeys = new Set<string>()
    const unexpected: string[] = []
    for (const relativePath of actualPaths) {
      const expectedEntry = expectedByPath.get(relativePath)
      if (expectedEntry === undefined) unexpected.push(relativePath)
      let text: string
      try {
        text = readEvidenceText(join(root, ...relativePath.split('/')))
      } catch {
        if (expectedEntry !== undefined) {
          return failure(
            'read_error',
            `Trusted benchmark registry initialization failed: trusted corpus file could not be read (${JSON.stringify(relativePath)}).`,
          )
        }
        continue
      }
      let parsed: unknown
      try {
        parsed = parseEvidenceJson(text)
      } catch {
        if (expectedEntry !== undefined) {
          return failure(
            'invalid_json',
            `Trusted benchmark registry initialization failed: invalid JSON in trusted corpus file ${JSON.stringify(relativePath)}.`,
          )
        }
        continue
      }
      if (isRecord(parsed)) {
        const caseId = parsed.caseId
        const caseVersion = parsed.caseVersion
        if (
          typeof caseId === 'string' &&
          caseId.trim() !== '' &&
          typeof caseVersion === 'number' &&
          Number.isInteger(caseVersion) &&
          caseVersion >= 1
        ) {
          const key = `${caseId}@${caseVersion}`
          if (seenKeys.has(key)) {
            return failure(
              'duplicate_identity',
              `Trusted benchmark registry initialization failed: duplicate or conflicting case identity ${key} in trusted corpus.`,
            )
          }
          seenKeys.add(key)
        }
      }
      parsedByPath.set(relativePath, parsed)
    }

    if (unexpected.length > 0) {
      return failure(
        'unexpected_file',
        `Trusted benchmark registry initialization failed: unexpected file(s) in trusted corpus: ${unexpected
          .map((path) => JSON.stringify(path))
          .join(', ')}.`,
      )
    }

    const byKey = new Map<string, TrustedCaseDefinition>()
    const fullByKey = new Map<string, BenchmarkCase>()
    for (const entry of TRUSTED_CASE_INVENTORY) {
      const parsed = parsedByPath.get(entry.relativePath)
      if (!isRecord(parsed)) {
        return failure(
          'invalid_definition',
          `Trusted benchmark registry initialization failed: trusted corpus file ${JSON.stringify(entry.relativePath)} is not a JSON object.`,
        )
      }
      const caseId = parsed.caseId
      const caseVersion = parsed.caseVersion
      if (
        typeof caseId !== 'string' ||
        typeof caseVersion !== 'number' ||
        !Number.isInteger(caseVersion) ||
        caseVersion < 1
      ) {
        return failure(
          'invalid_definition',
          `Trusted benchmark registry initialization failed: trusted corpus file ${JSON.stringify(entry.relativePath)} has invalid identity fields.`,
        )
      }
      if (caseId !== entry.caseId || caseVersion !== entry.caseVersion) {
        return failure(
          'identity_mismatch',
          `Trusted benchmark registry initialization failed: trusted corpus file ${JSON.stringify(entry.relativePath)} does not match its pinned case identity.`,
        )
      }
      const key = `${caseId}@${caseVersion}`
      if (byKey.has(key)) {
        return failure(
          'duplicate_identity',
          `Trusted benchmark registry initialization failed: duplicate or conflicting case identity ${key} in trusted corpus.`,
        )
      }
      let digest: string
      try {
        digest = computeCaseDigest(parsed)
      } catch {
        return failure(
          'invalid_definition',
          `Trusted benchmark registry initialization failed: trusted corpus file ${JSON.stringify(entry.relativePath)} could not be canonicalised.`,
        )
      }
      if (digest !== entry.caseDigest) {
        return failure(
          'digest_mismatch',
          `Trusted benchmark registry initialization failed: case definition digest does not match the pinned trusted inventory for ${key}.`,
        )
      }
      const category = parsed.category
      const gradingMode = parsed.gradingMode
      const language = parsed.language
      const corpusVersion = parsed.corpusVersion
      const prompt = parsed.prompt
      if (
        typeof category !== 'string' ||
        typeof gradingMode !== 'string' ||
        typeof language !== 'string' ||
        typeof corpusVersion !== 'string' ||
        typeof prompt !== 'string'
      ) {
        return failure(
          'invalid_definition',
          `Trusted benchmark registry initialization failed: trusted corpus file ${JSON.stringify(entry.relativePath)} has malformed metadata fields.`,
        )
      }
      const definition = deepFreeze<TrustedCaseDefinition>({
        caseId,
        caseVersion,
        caseDigest: digest,
        category: category as BenchmarkCategory,
        gradingMode: gradingMode as BenchmarkGradingMode,
        language: language as BenchmarkLanguage,
        corpusVersion,
        prompt,
      })
      const fullCase = deepFreeze(parsed as unknown as BenchmarkCase)
      byKey.set(key, definition)
      fullByKey.set(key, fullCase)
    }
    return {
      status: 'ready',
      byKey,
      fullByKey,
      view: createTrustedRegistryView(byKey),
    }
  } catch (error) {
    if (error instanceof TrustedRegistryError) {
      return failure(error.code, error.message)
    }
    return failure(
      'initialization_error',
      'Trusted benchmark registry initialization failed: trusted corpus could not be initialized.',
    )
  }
}

function getTrustedRegistryState(): TrustedRegistryState {
  if (trustedRegistryCache === null) trustedRegistryCache = buildTrustedRegistry()
  return trustedRegistryCache
}

function requireReadyTrustedRegistry(): TrustedRegistryReady {
  const state = getTrustedRegistryState()
  if (state.status === 'failed') throw new TrustedRegistryError(state.code, state.message)
  return state
}

/**
 * Immutable identity registry for the pinned trusted repository corpus (v0.1).
 * Initialization is atomic and fail-closed: duplicate, conflicting, missing,
 * unexpected, malformed or altered trusted files reject the entire registry.
 * The returned ReadonlyMap is frozen and its definitions are frozen; no mutable
 * internal Map reference is exposed.
 */
export function getTrustedCaseRegistry(): TrustedCaseRegistry {
  return requireReadyTrustedRegistry().view
}

export function getTrustedCaseDefinition(
  caseId: string,
  caseVersion: number,
): TrustedCaseDefinition | undefined {
  return requireReadyTrustedRegistry().byKey.get(`${caseId}@${caseVersion}`)
}

/** Frozen full trusted case definition for execution-bound evidence checks. */
export function getTrustedBenchmarkCaseDefinition(
  caseId: string,
  caseVersion: number,
): BenchmarkCase | undefined {
  return requireReadyTrustedRegistry().fullByKey.get(`${caseId}@${caseVersion}`)
}

function validateBenchmarkCaseCore(input: unknown): CaseValidationResult {
  const errors: string[] = []
  if (!isRecord(input)) return { ok: false, errors: ['Case must be a JSON object.'] }

  for (const key of Object.keys(input)) {
    if (!CASE_KEYS.has(key)) errors.push(`Unknown case field: ${key}.`)
  }
  for (const forbidden of RESULT_KEYS) {
    if (forbidden in input) errors.push(`Case files must not contain result/score field: ${forbidden}.`)
  }
  if (input.schemaVersion !== CASE_SCHEMA_VERSION) {
    errors.push(
      `Unsupported schemaVersion: ${safeTypeLabel(input.schemaVersion)} (expected "${CASE_SCHEMA_VERSION}").`,
    )
  }
  if (input.corpusVersion !== CORPUS_VERSION) {
    errors.push(
      `Unsupported corpusVersion: ${safeTypeLabel(input.corpusVersion)} (expected "${CORPUS_VERSION}").`,
    )
  }
  if (!isNonEmptyString(input.caseId) || input.caseId.length > 80 || !SLUG_PATTERN.test(input.caseId)) {
    errors.push('caseId must be a lowercase slug of at most 80 characters.')
  }
  if (!Number.isInteger(input.caseVersion) || (input.caseVersion as number) < 1) {
    errors.push('caseVersion must be a positive integer.')
  }
  if (!includes(BENCHMARK_LANGUAGES, input.language)) {
    errors.push(`language must be one of: ${BENCHMARK_LANGUAGES.join(', ')}.`)
  }
  if (!includes(BENCHMARK_CATEGORIES, input.category)) {
    errors.push(`category must be one of: ${BENCHMARK_CATEGORIES.join(', ')}.`)
  }
  if (!isNonEmptyString(input.title) || input.title.length > 200) {
    errors.push('title must be a non-empty string of at most 200 characters.')
  }
  if (!isNonEmptyString(input.prompt) || input.prompt.length > MAX_PROMPT_CHARS) {
    errors.push(`prompt must be a non-empty string of at most ${MAX_PROMPT_CHARS} characters.`)
  } else {
    checkNoSecrets('prompt', input.prompt, errors)
  }
  if (!includesNumber(CASE_TOKEN_BUDGETS, input.maxOutputTokens)) {
    errors.push(`maxOutputTokens must be one of: ${CASE_TOKEN_BUDGETS.join(', ')}.`)
  }

  if (!isRecord(input.parameters)) {
    errors.push('parameters must be an object.')
  } else {
    for (const key of Object.keys(input.parameters)) {
      if (!PARAMETER_KEYS.has(key)) errors.push(`Unknown parameters field: ${key}.`)
    }
    const { temperature, topP, seed } = input.parameters
    if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
      errors.push('parameters.temperature must be between 0 and 2.')
    }
    if (typeof topP !== 'number' || !Number.isFinite(topP) || topP < 0 || topP > 1) {
      errors.push('parameters.topP must be between 0 and 1.')
    }
    if (
      seed !== undefined &&
      (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > 2147483647)
    ) {
      errors.push('parameters.seed must be an integer between 0 and 2147483647 when present.')
    }
  }

  if (input.gradingMode !== 'deterministic' && input.gradingMode !== 'human') {
    errors.push('gradingMode must be "deterministic" or "human".')
  } else if (input.gradingMode === 'deterministic') {
    if (input.grader === undefined) errors.push('Deterministic cases require a grader.')
    else validateGrader(input.grader, errors)
    if (input.rubric !== undefined) errors.push('Deterministic cases must not define a human rubric.')
  } else {
    if (input.rubric === undefined) errors.push('Human-reviewed cases require a rubric.')
    else validateRubric(input.rubric, errors)
    if (input.grader !== undefined) errors.push('Human-reviewed cases must not define a deterministic grader.')
  }
 // every coding-category case (including custom corpora) is manual review only.
  if (input.category === 'coding') {
    if (input.gradingMode !== 'human' || input.rubric === undefined) {
      errors.push(
        'Coding-category cases must use gradingMode "human" with a rubric; automatic correctness grading (PASS/FAIL) is not permitted for coding submissions.',
      )
    }
    if (input.grader !== undefined) {
      errors.push(
        'Coding-category cases must not define a deterministic grader; manual review (NEEDS_REVIEW) is required.',
      )
    }
  }

  if (input.notes !== undefined && typeof input.notes !== 'string') {
    errors.push('notes must be a string when present.')
  }
  if (typeof input.title === 'string') checkNoSecrets('title', input.title, errors)
  if (
    !Array.isArray(input.tags) ||
    input.tags.length === 0 ||
    !input.tags.every((tag) => isNonEmptyString(tag))
  ) {
    errors.push('tags must be a non-empty array of non-empty strings.')
  }
  if (!includes(DIFFICULTIES, input.difficulty)) {
    errors.push(`difficulty must be one of: ${DIFFICULTIES.join(', ')}.`)
  }
  if (!isNonEmptyString(input.author)) errors.push('author must be a non-empty string.')
  if (!isNonEmptyString(input.license)) errors.push('license must be a non-empty string.')
  if (!includes(REVIEW_STATUSES, input.reviewStatus)) {
    errors.push(`reviewStatus must be one of: ${REVIEW_STATUSES.join(', ')}.`)
  }
  for (const field of ['createdAt', 'updatedAt'] as const) {
    const value = input[field]
    if (typeof value !== 'string' || !DATE_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
      errors.push(`${field} must be an ISO date (YYYY-MM-DD).`)
    }
  }

 // trusted shipped case identities are immutable; relabelling prompt,
 // category, grading mode or content for the same caseId@caseVersion is rejected.
  if (typeof input.caseId === 'string' && typeof input.caseVersion === 'number') {
    try {
      const trusted = getTrustedCaseDefinition(input.caseId, input.caseVersion)
      if (trusted !== undefined) {
        if (computeCaseDigest(input) !== trusted.caseDigest) {
          errors.push(
            `Case ${trusted.caseId}@${trusted.caseVersion} conflicts with the trusted repository corpus definition; case identity/version is immutable (prompt, category, grading mode and content must match).`,
          )
        }
      }
    } catch (error) {
      if (error instanceof TrustedRegistryError) {
        errors.push(error.message)
      } else {
        errors.push('Case definition could not be canonicalised for identity verification.')
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: input as unknown as BenchmarkCase }
}

/** Validates a single benchmark case against schema version 1 without throwing. */
export function validateBenchmarkCase(input: unknown): CaseValidationResult {
  try {
    return validateBenchmarkCaseCore(input)
  } catch (error) {
    if (error instanceof TrustedRegistryError) return { ok: false, errors: [error.message] }
    return {
      ok: false,
      errors: ['Case definition could not be validated safely.'],
    }
  }
}

/** Checks cross-case integrity (duplicate ids/versions) and returns error strings. */
export function validateCorpus(cases: readonly BenchmarkCase[]): string[] {
  const errors: string[] = []
  const seen = new Set<string>()
  for (const benchmarkCase of cases) {
    try {
      const key = `${benchmarkCase.caseId}@${benchmarkCase.caseVersion}`
      if (seen.has(key)) errors.push(`Duplicate caseId+caseVersion: ${key}.`)
      seen.add(key)
    } catch {
      errors.push('Case entry could not be read safely.')
    }
  }
  return errors
}

export interface CorpusCoverage {
  languages: Record<string, number>
  categories: Record<string, Record<string, number>>
  missing: string[]
}

export function corpusCoverage(cases: readonly BenchmarkCase[]): CorpusCoverage {
  const languages: Record<string, number> = {}
  const categories: Record<string, Record<string, number>> = {}
  const missing: string[] = []
  for (const language of BENCHMARK_LANGUAGES) {
    languages[language] = cases.filter((benchmarkCase) => benchmarkCase.language === language).length
    for (const category of BENCHMARK_CATEGORIES) {
      const count = cases.filter(
        (benchmarkCase) =>
          benchmarkCase.language === language && benchmarkCase.category === category,
      ).length
      if (categories[language] === undefined) categories[language] = {}
      categories[language][category] = count
      if (count === 0) missing.push(`${language}:${category}`)
    }
  }
  return { languages, categories, missing }
}

export interface LoadedCorpus {
  cases: BenchmarkCase[]
  errors: string[]
  files: string[]
}

function collectJsonFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...collectJsonFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.json')) files.push(full)
  }
  return files.sort()
}

/**
 * Loads every .json case under a corpus directory. Unknown schema versions and
 * invalid cases are reported in errors (never silently accepted).
 */
export function loadCorpusDirectory(dir: string): LoadedCorpus {
  let files: string[]
  try {
    files = collectJsonFiles(dir)
  } catch {
    return { cases: [], errors: ['Corpus directory could not be read.'], files: [] }
  }
  const cases: BenchmarkCase[] = []
  const errors: string[] = []
  for (const file of files) {
    let parsed: unknown
    try {
      parsed = parseEvidenceJson(readEvidenceText(file))
    } catch {
      errors.push(`${file}: invalid JSON (parse error).`)
      continue
    }
    const result = validateBenchmarkCase(parsed)
    if (!result.ok) {
      errors.push(...result.errors.map((message) => `${file}: ${message}`))
      continue
    }
    cases.push(result.value)
  }
  errors.push(...validateCorpus(cases))
  return { cases, errors, files }
}
