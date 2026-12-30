import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  BENCHMARK_CATEGORIES,
  BENCHMARK_LANGUAGES,
  corpusCoverage,
  loadCorpusDirectory,
  validateBenchmarkCase,
  validateCorpus,
  type BenchmarkCase,
} from '../benchmarks/lib/caseSchema.ts'

const corpusDir = fileURLToPath(new URL('../benchmarks/cases/v0.1', import.meta.url))
const loaded = loadCorpusDirectory(corpusDir)

function validCase(overrides: Record<string, unknown> = {}): Record<string, unknown> {
 // Anchor fixtures to a deterministic case so grader/rubric mutation tests are meaningful.
  const base = loaded.cases.find((benchmarkCase) => benchmarkCase.gradingMode === 'deterministic')
  assert.ok(base, 'corpus should contain deterministic cases')
  return { ...(structuredClone(base) as unknown as Record<string, unknown>), ...overrides }
}

function codingCase(): Record<string, unknown> {
  const found = loaded.cases.find((benchmarkCase) => benchmarkCase.category === 'coding')
  assert.ok(found)
  return found as unknown as Record<string, unknown>
}

function expectErrors(input: unknown, pattern: RegExp): void {
  const result = validateBenchmarkCase(input)
  assert.equal(result.ok, false, `expected validation failure for ${pattern}`)
  if (!result.ok) {
    assert.ok(
      result.errors.some((message) => pattern.test(message)),
      `expected ${pattern} in ${JSON.stringify(result.errors)}`,
    )
  }
}

test('seed corpus v0.1 loads without errors and every case validates', () => {
  assert.deepEqual(loaded.errors, [])
  assert.ok(loaded.files.length >= 12)
  assert.ok(loaded.cases.length >= 12)
  for (const benchmarkCase of loaded.cases) {
    const result = validateBenchmarkCase(benchmarkCase)
    assert.equal(result.ok, true, benchmarkCase.caseId)
  }
})

test('seed corpus covers all six categories in both Romanian and English', () => {
  const coverage = corpusCoverage(loaded.cases)
  assert.deepEqual(coverage.missing, [])
  for (const language of BENCHMARK_LANGUAGES) {
    assert.ok(coverage.languages[language] >= BENCHMARK_CATEGORIES.length, language)
    for (const category of BENCHMARK_CATEGORIES) {
      assert.ok((coverage.categories[language][category] ?? 0) >= 1, `${language}:${category}`)
    }
  }
})

test('seed corpus is unique, draft, original and contains no results or scores', () => {
  assert.deepEqual(validateCorpus(loaded.cases), [])
  const ids = new Set<string>()
  for (const benchmarkCase of loaded.cases) {
    assert.equal(benchmarkCase.reviewStatus, 'draft_review')
    assert.equal(benchmarkCase.schemaVersion, '1')
    assert.equal(benchmarkCase.corpusVersion, '0.1')
    assert.match(benchmarkCase.license, /Original/)
    const key = `${benchmarkCase.caseId}@${benchmarkCase.caseVersion}`
    assert.equal(ids.has(key), false, key)
    ids.add(key)
    const raw = benchmarkCase as unknown as Record<string, unknown>
    for (const forbidden of ['score', 'scores', 'result', 'results', 'outcome', 'telemetry', 'answer']) {
      assert.equal(forbidden in raw, false, `${benchmarkCase.caseId}:${forbidden}`)
    }
  }
})

test('seed corpus uses Romanian diacritics and includes human-reviewed coding and uncertainty cases', () => {
  const romanian = loaded.cases.filter((benchmarkCase) => benchmarkCase.language === 'ro')
  assert.ok(romanian.some((benchmarkCase) => /[ăâîșț]/i.test(benchmarkCase.prompt)))
  const human = loaded.cases.filter((benchmarkCase) => benchmarkCase.gradingMode === 'human')
  assert.ok(human.length >= 4)
  for (const benchmarkCase of human) {
    assert.ok(
      benchmarkCase.category === 'coding' || benchmarkCase.category === 'uncertainty_handling',
      benchmarkCase.caseId,
    )
    assert.ok(benchmarkCase.rubric !== undefined)
    assert.equal(benchmarkCase.grader, undefined)
  }
 // remediation: coding cases in both languages are manual-review only.
  for (const category of ['coding', 'uncertainty_handling'] as const) {
    for (const language of ['ro', 'en'] as const) {
      const found = human.find(
        (benchmarkCase) => benchmarkCase.category === category && benchmarkCase.language === language,
      )
      assert.ok(found, `${language}:${category} must be human-reviewed`)
    }
  }
  const deterministic = loaded.cases.filter((benchmarkCase) => benchmarkCase.gradingMode === 'deterministic')
  assert.ok(deterministic.length >= 8)
  for (const benchmarkCase of deterministic) {
    assert.ok(benchmarkCase.grader !== undefined)
    assert.equal(benchmarkCase.rubric, undefined)
    assert.notEqual(benchmarkCase.category, 'coding')
  }
})

test('validator rejects malformed identity, version, language and category fields', () => {
  expectErrors(null, /JSON object/)
  expectErrors(validCase({ unexpected: true }), /Unknown case field: unexpected/)
  expectErrors(validCase({ schemaVersion: '2' }), /Unsupported schemaVersion/)
  expectErrors(validCase({ corpusVersion: '9.9' }), /Unsupported corpusVersion/)
  expectErrors(validCase({ caseId: 'Bad_ID' }), /caseId must be a lowercase slug/)
  expectErrors(validCase({ caseVersion: 0 }), /caseVersion must be a positive integer/)
  expectErrors(validCase({ caseVersion: 1.5 }), /caseVersion must be a positive integer/)
  expectErrors(validCase({ language: 'fr' }), /language must be one of/)
  expectErrors(validCase({ category: 'other' }), /category must be one of/)
  expectErrors(validCase({ title: '' }), /title must be/)
  expectErrors(validCase({ prompt: '   ' }), /prompt must be/)
  expectErrors(validCase({ prompt: 'x'.repeat(8001) }), /prompt must be/)
})

test('validator rejects invalid token budgets and generation parameters', () => {
  expectErrors(validCase({ maxOutputTokens: 300 }), /maxOutputTokens must be one of/)
  expectErrors(validCase({ maxOutputTokens: 64 }), /maxOutputTokens must be one of/)
  expectErrors(validCase({ parameters: { temperature: 2.5, topP: 0.9 } }), /temperature must be between/)
  expectErrors(validCase({ parameters: { temperature: 0, topP: 1.2 } }), /topP must be between/)
  expectErrors(validCase({ parameters: { temperature: 0, topP: 1, seed: -1 } }), /seed must be an integer/)
  expectErrors(validCase({ parameters: { temperature: 0, topP: 1, seed: 1.5 } }), /seed must be an integer/)
  expectErrors(validCase({ parameters: { temperature: 0, topP: 1, extra: 1 } }), /Unknown parameters field/)
  expectErrors(validCase({ parameters: 'bad' }), /parameters must be an object/)
})

test('validator enforces grading mode consistency', () => {
  expectErrors(validCase({ gradingMode: 'other' }), /gradingMode must be/)
  expectErrors(validCase({ gradingMode: 'deterministic', grader: undefined }), /Deterministic cases require a grader/)
  expectErrors(
    validCase({
      gradingMode: 'deterministic',
      rubric: { criteria: [{ id: 'a', description: 'b' }], instructions: 'x' },
    }),
    /must not define a human rubric/,
  )
  expectErrors(validCase({ gradingMode: 'human', grader: undefined, rubric: undefined }), /Human-reviewed cases require a rubric/)
  expectErrors(
    validCase({
      gradingMode: 'human',
      rubric: { criteria: [{ id: 'a', description: 'b' }], instructions: 'x' },
    }),
    /must not define a deterministic grader/,
  )
})

test('validator rejects malformed grader and rubric specifications', () => {
  expectErrors(validCase({ grader: { type: 'exact', expected: '' } }), /grader.expected/)
  expectErrors(validCase({ grader: { type: 'normalized_text', acceptedAnswers: [] } }), /acceptedAnswers/)
  expectErrors(validCase({ grader: { type: 'numeric', expected: 1, tolerance: -1 } }), /tolerance/)
  expectErrors(validCase({ grader: { type: 'numeric', expected: 'x', tolerance: 0 } }), /expected must be a finite number/)
  expectErrors(validCase({ grader: { type: 'must_include_all', phrases: [] } }), /phrases/)
  expectErrors(validCase({ grader: { type: 'json' } }), /grader.expected is required/)
  expectErrors(
    validCase({ grader: { type: 'javascript_function', functionName: 'bad name', tests: [] } }),
    /javascript_function graders are disabled: automatic execution of generated JavaScript is not permitted/,
  )
  expectErrors(
    validCase({ grader: { type: 'javascript_function', functionName: 'ok', tests: [{ args: [], expected: 1 }] } }),
    /javascript_function graders are disabled/,
  )
  expectErrors(validCase({ grader: { type: 'unknown_grader' } }), /Unsupported grader type/)
  expectErrors(
    validCase({
      gradingMode: 'human',
      grader: undefined,
      rubric: { criteria: [], instructions: 'x' },
    }),
    /criteria must be a non-empty array/,
  )
  expectErrors(
    validCase({
      gradingMode: 'human',
      grader: undefined,
      rubric: { criteria: [{ id: 'Bad Id', description: 'x' }], instructions: 'x' },
    }),
    /criterion id must be a lowercase slug/,
  )
})

test('validator rejects secrets, result fields and malformed metadata', () => {
  expectErrors(validCase({ prompt: 'Use api_key=abc123 to continue' }), /secret-like marker/)
  expectErrors(validCase({ prompt: 'sk-abcdefghijklmnop' }), /secret-like marker/)
  expectErrors(validCase({ score: 1 }), /result\/score field/)
  expectErrors(validCase({ tags: [] }), /tags must be/)
  expectErrors(validCase({ difficulty: 'extreme' }), /difficulty must be/)
  expectErrors(validCase({ reviewStatus: 'published' }), /reviewStatus must be/)
  expectErrors(validCase({ createdAt: '28-12-2026' }), /createdAt must be/)
  expectErrors(validCase({ author: '' }), /author must be/)
  expectErrors(validCase({ license: '' }), /license must be/)
})

test('validateCorpus reports duplicate caseId+caseVersion pairs', () => {
  const duplicate = loaded.cases[0] as BenchmarkCase
  const errors = validateCorpus([duplicate, duplicate])
  assert.ok(errors.some((message) => /Duplicate caseId\+caseVersion/.test(message)))
})

test('loader refuses unknown schema versions and malformed JSON without accepting the case', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rai-corpus-'))
  try {
    const future = validCase({ schemaVersion: '2', caseId: 'future-case-01' })
    writeFileSync(join(dir, 'future.json'), JSON.stringify(future))
    writeFileSync(join(dir, 'broken.json'), '{not json')
    const result = loadCorpusDirectory(dir)
    assert.equal(result.cases.length, 0)
    assert.ok(result.errors.some((message) => /Unsupported schemaVersion/.test(message)))
    assert.ok(result.errors.some((message) => /invalid JSON/.test(message)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Coding-category cases are rejected unless human-reviewed with a rubric and no grader', () => {
  const base = JSON.parse(JSON.stringify(codingCase())) as Record<string, unknown>
  delete base.rubric
  delete base.grader
  for (const grader of [
    { type: 'must_include_all', phrases: ['sumEven'] },
    { type: 'exact', expected: 'function sumEven() { return 0 }' },
  ]) {
    const custom = { ...base, gradingMode: 'deterministic', grader }
    const result = validateBenchmarkCase(custom)
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.ok(result.errors.some((message) => /Coding-category cases must use gradingMode "human"/.test(message)))
      assert.ok(result.errors.some((message) => /Coding-category cases must not define a deterministic grader/.test(message)))
    }
    const humanWithGrader = { ...JSON.parse(JSON.stringify(codingCase())), grader }
    const humanResult = validateBenchmarkCase(humanWithGrader)
    assert.equal(humanResult.ok, false)
  }
  assert.equal(validateBenchmarkCase(codingCase()).ok, true)
})

test('Loader rejects a custom corpus coding case with a deterministic grader', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rai-coding-custom-'))
  try {
    const base = JSON.parse(JSON.stringify(codingCase())) as Record<string, unknown>
    delete base.rubric
    delete base.grader
    const custom = {
      ...base,
      caseId: 'custom-coding-deterministic-01',
      gradingMode: 'deterministic',
      grader: { type: 'must_include_all', phrases: ['sumEven'] },
    }
    writeFileSync(join(dir, 'case.json'), JSON.stringify(custom))
    const result = loadCorpusDirectory(dir)
    assert.equal(result.cases.length, 0)
    assert.ok(result.errors.some((message) => /Coding-category cases must use gradingMode "human"/.test(message)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
