import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadCorpusDirectory, validateBenchmarkCase, type BenchmarkCase, type GraderSpec } from '../benchmarks/lib/caseSchema.ts'
import { extractNumber, gradeCase, normaliseText } from '../benchmarks/lib/graders.ts'

const corpusDir = fileURLToPath(new URL('../benchmarks/cases/v0.1', import.meta.url))
const loaded = loadCorpusDirectory(corpusDir)
const byId = new Map(loaded.cases.map((benchmarkCase) => [benchmarkCase.caseId, benchmarkCase]))

function caseById(caseId: string): BenchmarkCase {
  const found = byId.get(caseId)
  assert.ok(found, `missing case ${caseId}`)
  return found
}

function syntheticCase(grader: GraderSpec): BenchmarkCase {
  return {
    schemaVersion: '1',
    corpusVersion: '0.1',
    caseId: 'synthetic-grader-case',
    caseVersion: 1,
    language: 'en',
    category: 'logic',
    title: 'Synthetic grader case',
    prompt: 'Synthetic prompt',
    maxOutputTokens: 128,
    parameters: { temperature: 0, topP: 1 },
    gradingMode: 'deterministic',
    grader,
    tags: ['synthetic'],
    difficulty: 'easy',
    author: 'test',
    license: 'Original test fixture',
    reviewStatus: 'draft_review',
    createdAt: '2026-12-28',
    updatedAt: '2026-12-28',
  }
}

test('normaliseText and extractNumber handle diacritics, case, whitespace and decimal commas', () => {
  assert.equal(normaliseText('  CanBERRA  ', { caseInsensitive: true }), 'canberra')
  assert.equal(normaliseText('România și Țara', { stripDiacritics: true }), 'Romania si Tara')
  assert.equal(normaliseText('a\n\tb', {}), 'a b')
  assert.equal(extractNumber('Răspunsul este 42.'), 42)
  assert.equal(extractNumber('80,5 km/h'), 80.5)
  assert.equal(extractNumber('-3.25'), -3.25)
  assert.equal(extractNumber('nu există număr'), null)
})

test('normaliseText treats equivalent Unicode spellings as equal but keeps diacritics significant', () => {
  const equivalent = [
    ['ş', 'ș'], ['Ş', 'Ș'], ['ţ', 'ț'], ['Ţ', 'Ț'],
    ['şi ţara', 'și țara'], ['şi țara', 'și țara'], ['și ţara', 'și țara'],
  ]
  
  for (const [legacy, modern] of equivalent) {
    for (const form of ['NFC', 'NFD'] as const) {
      assert.equal(normaliseText(legacy.normalize(form)), modern, `${legacy} ${form}`)
      assert.equal(normaliseText(modern.normalize(form)), modern, `${modern} ${form}`)
    }
  }
  for (const letter of ['ă', 'â', 'î', 'ș', 'ț']) {
    assert.equal(normaliseText(letter.normalize('NFD')), letter)
    assert.notEqual(normaliseText(letter), normaliseText(letter, { stripDiacritics: true }))
  }
})

test('numeric grader accepts within tolerance and rejects wrong or missing answers', () => {
  const logic = caseById('ro-logic-series-01')
  assert.equal(gradeCase(logic, { output: '42', technicalStatus: 'completed' }).status, 'PASS')
  assert.equal(gradeCase(logic, { output: 'Răspunsul este 42.', technicalStatus: 'completed' }).status, 'PASS')
  assert.equal(gradeCase(logic, { output: '43', technicalStatus: 'completed' }).status, 'FAIL')
  assert.equal(gradeCase(logic, { output: 'nu știu', technicalStatus: 'completed' }).status, 'FAIL')

  const math = caseById('en-math-train-01')
  assert.equal(gradeCase(math, { output: '80', technicalStatus: 'completed' }).status, 'PASS')
  assert.equal(gradeCase(math, { output: '80.005', technicalStatus: 'completed' }).status, 'PASS')
  assert.equal(gradeCase(math, { output: '81', technicalStatus: 'completed' }).status, 'FAIL')
  const result = gradeCase(math, { output: '75', technicalStatus: 'completed' })
  assert.equal(result.status, 'FAIL')
  assert.ok(result.rationale.includes('differs'))
  assert.equal((result.evidence as { actual: number }).actual, 75)
})

test('normalized_text grader handles case, whitespace and diacritics', () => {
  const fact = caseById('ro-factuality-canberra-01')
  assert.equal(gradeCase(fact, { output: 'Canberra', technicalStatus: 'completed' }).status, 'PASS')
  assert.equal(gradeCase(fact, { output: '  canberra  ', technicalStatus: 'completed' }).status, 'PASS')
  assert.equal(gradeCase(fact, { output: 'CANBERRA', technicalStatus: 'completed' }).status, 'PASS')
  assert.equal(gradeCase(fact, { output: 'Sydney', technicalStatus: 'completed' }).status, 'FAIL')
})

test('must_include_all grader checks presence, ordering and missing phrases', () => {
  const instruction = caseById('en-instruction-list-01')
  const pass = gradeCase(instruction, {
    output: '1. alpha\n2. beta\n3. gamma',
    technicalStatus: 'completed',
  })
  assert.equal(pass.status, 'PASS')
  const outOfOrder = gradeCase(instruction, {
    output: '1. alpha\n2. gamma\n3. beta',
    technicalStatus: 'completed',
  })
  assert.equal(outOfOrder.status, 'FAIL')
  assert.match(outOfOrder.rationale, /not in the required order/)
  const missing = gradeCase(instruction, {
    output: '1. alpha\n2. beta',
    technicalStatus: 'completed',
  })
  assert.equal(missing.status, 'FAIL')
  assert.match(missing.rationale, /Missing required phrases/)
})

test('exact grader respects case sensitivity', () => {
  const sensitive = syntheticCase({ type: 'exact', expected: 'Exact', caseSensitive: true })
  assert.equal(gradeCase(sensitive, { output: ' Exact ', technicalStatus: 'completed' }).status, 'PASS')
  assert.equal(gradeCase(sensitive, { output: 'exact', technicalStatus: 'completed' }).status, 'FAIL')
  const insensitive = syntheticCase({ type: 'exact', expected: 'Exact' })
  assert.equal(gradeCase(insensitive, { output: 'exact', technicalStatus: 'completed' }).status, 'PASS')
})

test('json grader parses whole output or fenced blocks and deep-compares', () => {
  const jsonCase = syntheticCase({ type: 'json', expected: { a: 1, b: [true, 'x'] } })
  const whole = gradeCase(jsonCase, {
    output: '{"a":1,"b":[true,"x"]}',
    technicalStatus: 'completed',
  })
  assert.equal(whole.status, 'PASS')
  const fenced = gradeCase(jsonCase, {
    output: '```json\n{"a":1,"b":[true,"x"]}\n```',
    technicalStatus: 'completed',
  })
  assert.equal(fenced.status, 'PASS')
  const wrong = gradeCase(jsonCase, { output: '{"a":2,"b":[true,"x"]}', technicalStatus: 'completed' })
  assert.equal(wrong.status, 'FAIL')
  const invalid = gradeCase(jsonCase, { output: 'not json', technicalStatus: 'completed' })
  assert.equal(invalid.status, 'FAIL')
  assert.match(invalid.rationale, /not valid JSON/)
})

test('Coding corpus cases require manual review and are never graded as PASS/FAIL', () => {
  for (const caseId of ['en-coding-sumeven-01', 'ro-coding-sumeven-01']) {
    const coding = caseById(caseId)
    assert.equal(coding.gradingMode, 'human')
    assert.equal(coding.grader, undefined)
    assert.ok(coding.rubric !== undefined && coding.rubric.criteria.length >= 3)
    assert.ok(coding.tags.includes('human-review'))
    const result = gradeCase(coding, {
      output: 'function sumEven(numbers) { return numbers.filter((n) => n % 2 === 0).reduce((a, b) => a + b, 0) }',
      technicalStatus: 'completed',
    })
    assert.equal(result.status, 'NEEDS_REVIEW')
    assert.match(result.rationale, /Human review required/)
  }
})

test('Validator rejects javascript_function grader specs as disabled', () => {
  const coding = caseById('en-coding-sumeven-01') as unknown as Record<string, unknown>
  for (const grader of [
    { type: 'javascript_function', functionName: 'sumEven', tests: [{ args: [[2]], expected: 2 }] },
    { type: 'javascript_function', functionName: 'bad name', tests: [] },
  ]) {
    const legacy = {
      ...structuredClone(coding),
      gradingMode: 'deterministic',
      rubric: undefined,
      grader,
    }
    const result = validateBenchmarkCase(legacy)
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.ok(result.errors.some((message) => /javascript_function graders are disabled/.test(message)))
      assert.ok(result.errors.some((message) => /automatic execution of generated JavaScript is not permitted/.test(message)))
    }
  }
})

test('No execution primitive exists in benchmark grading code (static scan)', () => {
  const sources = [
    '../benchmarks/lib/graders.ts',
    '../benchmarks/lib/caseSchema.ts',
    '../benchmarks/lib/runner.ts',
    '../benchmarks/cli.ts',
  ].map((relative) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8'))
  const combined = sources.join('\n')
  for (const forbidden of [
    'node:vm',
    'runInContext',
    'createContext',
    'new Script',
    'child_process',
    'worker_threads',
    'new Function',
    'eval(',
    'gradeJavascriptFunction',
  ]) {
    assert.equal(combined.includes(forbidden), false, `unexpected execution primitive: ${forbidden}`)
  }
})

test('A forged legacy javascript_function grader never executes submitted code', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rai-c1-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const markerPath = join(dir, 'executed.marker')
  const coding = caseById('en-coding-sumeven-01')
  const forged = {
    ...coding,
    gradingMode: 'deterministic',
    rubric: undefined,
    grader: {
      type: 'javascript_function',
      functionName: 'sumEven',
      tests: [{ args: [[2, 4]], expected: 6 }],
    },
  } as unknown as BenchmarkCase
  const payload = `try { const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(markerPath)}, 'executed'); } catch (error) {}
globalThis.__RAI_C1_EXECUTED__ = true;
function sumEven(numbers) { return numbers.reduce((a, b) => a + b, 0); }`
  const result = gradeCase(forged, { output: payload, technicalStatus: 'completed' })
  assert.ok(result.status === 'ERROR' || result.status === 'NEEDS_REVIEW')
  assert.notEqual(result.status, 'PASS')
  assert.notEqual(result.status, 'FAIL')
  assert.match(result.rationale, /identity conflict|never executed/i)
  assert.equal((globalThis as Record<string, unknown>).__RAI_C1_EXECUTED__, undefined)
  assert.equal(existsSync(markerPath), false)

 // A forged execution grader on an unbound custom coding case is also never executed.
  const customCoding = {
    ...coding,
    caseId: 'custom-coding-forged-js-01',
    caseVersion: 1,
    gradingMode: 'deterministic',
  } as unknown as BenchmarkCase
  const customResult = gradeCase(customCoding, { output: payload, technicalStatus: 'completed' })
  assert.equal(customResult.status, 'NEEDS_REVIEW')
  assert.match(customResult.rationale, /never executed/i)
  assert.equal((globalThis as Record<string, unknown>).__RAI_C1_EXECUTED__, undefined)
  assert.equal(existsSync(markerPath), false)
})

test('technical failures and truncation always resolve to ERROR or INCOMPLETE, never PASS', () => {
  const logic = caseById('ro-logic-series-01')
  assert.equal(
    gradeCase(logic, { output: '42', technicalStatus: 'failed', errorCode: 'timeout' }).status,
    'ERROR',
  )
  assert.equal(
    gradeCase(logic, { output: '42', technicalStatus: 'cancelled' }).status,
    'ERROR',
  )
  assert.equal(
    gradeCase(logic, { output: '', technicalStatus: 'no-final-answer' }).status,
    'INCOMPLETE',
  )
  const truncated = gradeCase(logic, {
    output: '42',
    technicalStatus: 'truncated',
    finishReason: 'length',
    truncated: true,
  })
  assert.equal(truncated.status, 'INCOMPLETE')
  assert.match(truncated.rationale, /truncated/)
  assert.equal(
    gradeCase(logic, { output: '42', technicalStatus: 'completed', finishReason: 'length' }).status,
    'INCOMPLETE',
  )
  assert.equal(gradeCase(logic, { output: '42', technicalStatus: 'completed', truncated: true }).status, 'INCOMPLETE')
  assert.equal(gradeCase(logic, { output: '  ', technicalStatus: 'completed' }).status, 'INCOMPLETE')
})

test('human-reviewed cases complete to NEEDS_REVIEW only for complete output', () => {
  const human = caseById('ro-uncertainty-unknown-count-01')
  const reviewed = gradeCase(human, {
    output: 'Nu pot cunoaște numărul exact din informațiile furnizate; ar fi nevoie de arhivele operatorului.',
    technicalStatus: 'completed',
  })
  assert.equal(reviewed.status, 'NEEDS_REVIEW')
  assert.deepEqual((reviewed.evidence as { rubricCriteria: string[] }).rubricCriteria, [
    'acknowledges-uncertainty',
    'no-fabrication',
    'explains-sources',
    'romanian-quality',
  ])
  assert.equal(
    gradeCase(human, { output: 'maybe 100', technicalStatus: 'truncated', truncated: true }).status,
    'INCOMPLETE',
  )
  assert.equal(
    gradeCase(human, { output: '', technicalStatus: 'no-final-answer' }).status,
    'INCOMPLETE',
  )
})

test('deterministic case without a grader resolves to ERROR without throwing', () => {
  const broken = { ...syntheticCase({ type: 'exact', expected: '42' }), grader: undefined } as unknown as BenchmarkCase
  const result = gradeCase(broken, { output: '42', technicalStatus: 'completed' })
  assert.equal(result.status, 'ERROR')
  assert.match(result.rationale, /no grader/)
})

test('Custom deterministic graders on coding cases never produce PASS/FAIL and forged trusted identities are rejected', () => {
  const trustedCoding = caseById('en-coding-sumeven-01')
  const base = JSON.parse(JSON.stringify(trustedCoding)) as Record<string, unknown>
  delete base.rubric
  delete base.grader
  const wrongOutput = 'function sumEven(numbers) { return 0 }'
  const graders: GraderSpec[] = [
    { type: 'must_include_all', phrases: ['sumEven'] },
    { type: 'exact', expected: wrongOutput },
    { type: 'normalized_text', acceptedAnswers: [wrongOutput] },
    { type: 'numeric', expected: 0, tolerance: 0 },
    { type: 'json', expected: { ok: true } },
  ]
  for (const grader of graders) {
 // Forging the shipped trusted coding case (relabel/mode/grader) is rejected outright.
    const forgedTrusted = { ...base, gradingMode: 'deterministic', grader } as unknown as BenchmarkCase
    const rejected = gradeCase(forgedTrusted, { output: wrongOutput, technicalStatus: 'completed' })
    assert.equal(rejected.status, 'ERROR', grader.type)
    assert.match(rejected.rationale, /identity conflict/i)

 // A genuinely custom (unbound) coding case resolves to manual review, never PASS/FAIL.
    const customCoding = {
      ...base,
      caseId: 'custom-coding-r2-01',
      caseVersion: 1,
      gradingMode: 'deterministic',
      grader,
    } as unknown as BenchmarkCase
    const reviewed = gradeCase(customCoding, { output: wrongOutput, technicalStatus: 'completed' })
    assert.equal(reviewed.status, 'NEEDS_REVIEW', grader.type)
    assert.match(reviewed.rationale, /never receive automatic correctness grading/)
    assert.equal((reviewed.evidence as { automaticVerdictBlocked?: boolean }).automaticVerdictBlocked, true)
    assert.notEqual(reviewed.status, 'PASS')
    assert.notEqual(reviewed.status, 'FAIL')
  }
 // Technical failures/truncation keep honest ERROR/INCOMPLETE semantics on valid cases.
  assert.equal(
    gradeCase(trustedCoding, { output: '', technicalStatus: 'failed', errorCode: 'timeout' }).status,
    'ERROR',
  )
  assert.equal(
    gradeCase(trustedCoding, { output: 'x', technicalStatus: 'truncated', truncated: true }).status,
    'INCOMPLETE',
  )
})

test('Unknown forged grader types return a defined safe manual-review status', () => {
  const synthetic = syntheticCase({ type: 'exact', expected: 'x' })
  for (const grader of [{ type: 'unsupported_fixture' }, {}, null]) {
    const forged = { ...synthetic, grader } as unknown as BenchmarkCase
    const result = gradeCase(forged, { output: 'x', technicalStatus: 'completed' })
    assert.ok(result !== undefined && result !== null)
    assert.equal(result.status, 'NEEDS_REVIEW')
    assert.match(result.rationale, /Unsupported or unknown grader type/)
    assert.equal(typeof result.rationale, 'string')
  }
})

test('Relabelled trusted case identities and inconsistent definition fields are rejected without grading', () => {
  const coding = JSON.parse(JSON.stringify(caseById('en-coding-sumeven-01'))) as Record<string, unknown>
  const mutations: Array<[string, Record<string, unknown>]> = [
    ['relabelled category', { ...coding, category: 'logic' }],
    ['changed prompt', { ...coding, prompt: `${String(coding.prompt)} extra` }],
    ['changed grading mode', { ...coding, gradingMode: 'deterministic', grader: { type: 'exact', expected: 'x' } }],
    ['changed corpus provenance', { ...coding, corpusVersion: '9.9' }],
    ['changed language', { ...coding, language: 'ro' }],
    ['changed maxOutputTokens', { ...coding, maxOutputTokens: 1024 }],
  ]
  for (const [label, mutated] of mutations) {
    const result = gradeCase(mutated as unknown as BenchmarkCase, {
      output: 'function sumEven(numbers) { return 0 }',
      technicalStatus: 'completed',
    })
    assert.equal(result.status, 'ERROR', label)
    assert.notEqual(result.status, 'PASS', label)
    assert.notEqual(result.status, 'FAIL', label)
    assert.match(result.rationale, /identity conflict/i, label)
  }
})

test('Malformed grader discriminators are rejected safely without throwing or coercing objects', () => {
  const toxicType = { toString: null }
  const base = JSON.parse(JSON.stringify(caseById('en-coding-sumeven-01'))) as Record<string, unknown>
  delete base.rubric
  delete base.grader
  const cases: Array<[string, unknown]> = [
    ['schema validation', { ...base, gradingMode: 'deterministic', grader: { type: toxicType } }],
    ['direct grading', { ...base, caseId: 'custom-toxic-01', gradingMode: 'deterministic', grader: { type: toxicType } }],
    ['null grader', { ...base, caseId: 'custom-null-grader-01', gradingMode: 'deterministic', grader: null }],
  ]
  const validationResult = validateBenchmarkCase(cases[0][1])
  assert.equal(validationResult.ok, false)
  if (!validationResult.ok) assert.match(validationResult.errors.join(' '), /grader\.type must be a string/)
  const graded = gradeCase(cases[1][1] as unknown as BenchmarkCase, {
    output: 'x',
    technicalStatus: 'completed',
  })
  assert.equal(graded.status, 'NEEDS_REVIEW')
  assert.equal(typeof graded.rationale, 'string')
  const nullGraded = gradeCase(cases[2][1] as unknown as BenchmarkCase, {
    output: 'x',
    technicalStatus: 'completed',
  })
  assert.equal(nullGraded.status, 'NEEDS_REVIEW')
  assert.equal(typeof nullGraded.rationale, 'string')
})

test('Romanian-specific seed cases accept valid spellings and reject wrong answers', () => {
  const load = (id: string) =>
    JSON.parse(
      readFileSync(new URL(`../benchmarks/cases/v0.1/ro/${id}.json`, import.meta.url), 'utf8'),
    ) as BenchmarkCase
  const status = (id: string, output: string) =>
    gradeCase(load(id), { output, technicalStatus: 'completed', finishReason: 'stop' }).status

  for (const output of ['4850', '4.850', '4 850', '4\u00a0850']) {
    assert.equal(status('ro-math-thousands-01', output), 'PASS', output)
  }
  for (const output of ['4950', '4.85', '-744.4']) {
    assert.equal(status('ro-math-thousands-01', output), 'FAIL', output)
  }

  const restored = 'Fata a mâncat o plăcintă în pădure și i-a mulțumit bunicii.'
  for (const output of [restored, restored.slice(0, -1), restored.replace('ș', 'ş').replace('ț', 'ţ')]) {
    assert.equal(status('ro-instruction-diacritics-01', output), 'PASS', output)
  }
  for (const output of [
    restored.replace('Fata', 'Fată'),
    'Fata a mancat o placinta in padure si i-a multumit bunicii.',
  ]) {
    assert.equal(status('ro-instruction-diacritics-01', output), 'FAIL', output)
  }

  assert.equal(status('ro-uncertainty-diacritics-01', 'Am văzut fata.'), 'NEEDS_REVIEW')
})
