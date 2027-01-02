import { makeConfig, startGateway, startOpenAiMock } from './helpers.ts'
import { createGatewayExecutor } from '../benchmarks/cli.ts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  computeCaseDigest,
  computePromptDigest,
  getTrustedBenchmarkCaseDefinition,
  getTrustedCaseRegistry,
  loadCorpusDirectory,
  validateBenchmarkCase,
  type BenchmarkCase,
} from '../benchmarks/lib/caseSchema.ts'
import { gradeCase } from '../benchmarks/lib/graders.ts'
import { validateGradingOutcomes } from '../benchmarks/lib/gradingPolicy.ts'
import {
  buildPlan,
  runBenchmark,
  type BenchmarkExecutionOutcome,
  type BenchmarkRunExecutor,
} from '../benchmarks/lib/runner.ts'
import { buildReportHtml, writeExportsBundle, type ExportGradingOutcome } from '../server/export.ts'
import { buildRunRecord, captureHardwareSnapshot, type RunRecord } from '../server/runRecord.ts'
import { RunRecordStore } from '../server/runStore.ts'
import { loadGradingOutcomes } from '../scripts/export-runs.ts'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const corpusDir = fileURLToPath(new URL('../benchmarks/cases/v0.1', import.meta.url))
const loaded = loadCorpusDirectory(corpusDir)

function requireCase(caseId: string): BenchmarkCase {
  const found = loaded.cases.find((entry) => entry.caseId === caseId)
  assert.ok(found, `missing corpus case ${caseId}`)
  return found
}

function cloneCase<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function relabelledCodingCase(): Record<string, unknown> {
  const coding = loaded.cases.find((entry) => entry.category === 'coding')
  assert.ok(coding)
  const copy = cloneCase(coding) as unknown as Record<string, unknown>
  delete copy.rubric
  delete copy.grader
  return {
    ...copy,
    category: 'logic',
    gradingMode: 'deterministic',
    grader: { type: 'must_include_all', phrases: ['sumEven'] },
  }
}

function customNonCodingCase(): Record<string, unknown> {
  const logic = requireCase('en-logic-series-01')
  return { ...cloneCase(logic), caseId: 'custom-r3a-logic-01' } as unknown as Record<string, unknown>
}

function customCodingCase(): Record<string, unknown> {
  const coding = loaded.cases.find((entry) => entry.category === 'coding')
  assert.ok(coding)
  return { ...cloneCase(coding), caseId: 'custom-r3a-coding-01' } as unknown as Record<string, unknown>
}

function trustedOutcome(
  caseId: string,
  status: string,
  output: string,
): ExportGradingOutcome {
  const definition = [...getTrustedCaseRegistry().values()].find((entry) => entry.caseId === caseId)
  assert.ok(definition, `missing trusted case ${caseId}`)
  return {
    caseId: definition.caseId,
    caseVersion: definition.caseVersion,
    language: definition.language,
    category: definition.category,
    gradingMode: definition.gradingMode,
    corpusVersion: definition.corpusVersion,
    caseDigest: definition.caseDigest,
    status,
    provenance: 'trusted-repository',
    trusted: true,
    promptDigest: computePromptDigest(definition.prompt),
    technicalStatus: 'completed',
    finishReason: 'stop',
    truncated: false,
    errorCode: null,
    output,
    rationale: 'Synthetic integrity fixture.',
  }
}

function relabelledSummaryOutcome(): ExportGradingOutcome {
  const bad = relabelledCodingCase()
  return {
    caseId: bad.caseId as string,
    caseVersion: bad.caseVersion as number,
    language: bad.language as string,
    category: 'logic',
    gradingMode: 'deterministic',
    corpusVersion: bad.corpusVersion as string,
    caseDigest: computeCaseDigest(bad),
    status: 'PASS',
    provenance: 'trusted-repository',
    trusted: true,
    promptDigest: computePromptDigest(bad.prompt as string),
    technicalStatus: 'completed',
    finishReason: 'stop',
    truncated: false,
    errorCode: null,
    output: 'function sumEven(numbers) { return 0 }',
    rationale: 'Synthetic contaminated registry fixture.',
  }
}

function makeRecord(runId: string): RunRecord {
  return buildRunRecord({
    runId,
    recordedAt: '2026-12-29T00:00:02.000Z',
    startedAt: '2026-12-29T00:00:00.000Z',
    completedAt: '2026-12-29T00:00:02.000Z',
    kind: 'lab',
    error: null,
    cancelled: false,
    finishReason: 'stop',
    truncated: false,
    outcome: 'final-answer',
    provider: { id: 'lmstudio', version: null },
    model: {
      id: 'lmstudio:r3a-mock',
      rawId: 'r3a-mock',
      provider: 'lmstudio',
      quantisation: null,
      loadedContextLength: null,
      maxContextLength: null,
      engine: null,
      providerVersion: null,
      resident: null,
    },
    generation: { temperature: 0.7, topP: 0.9, maxTokens: 128, seed: null, reasoning: 'provider-default' },
    limits: { maxOutputTokens: 4096, defaultMaxTokens: 1024, requireResidentModel: false },
    promptText: 'Synthetic integrity prompt.',
    outputText: 'Synthetic integrity output.',
    includePromptText: false,
    telemetry: null,
    hardware: captureHardwareSnapshot(),
    software: { gatewayVersion: '0.1.0', nodeVersion: process.version, gitCommit: null },
  })
}

function makeDisposableTree(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'rai-r3a-tree-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of ['benchmarks', 'scripts', 'server', 'src']) {
    cpSync(join(repoRoot, dir), join(root, dir), { recursive: true })
  }
  cpSync(join(repoRoot, 'package.json'), join(root, 'package.json'))
  return root
}

async function prepareTreeRun(t: TestContext): Promise<{
  root: string
  dataDir: string
  summaryPath: string
}> {
  const root = makeDisposableTree(t)
  const dataDir = join(root, 'data')
  await new RunRecordStore(dataDir).append(makeRecord('run-r3a-1'))
  const summaryPath = join(root, 'benchmark-summary.json')
  writeFileSync(summaryPath, JSON.stringify({ results: [relabelledSummaryOutcome()] }))
  return { root, dataDir, summaryPath }
}

function runExportCli(root: string, dataDir: string, summaryPath: string, outDir: string) {
  return spawnSync(
    process.execPath,
    [
      'scripts/export-runs.ts',
      '--data-dir',
      dataDir,
      '--out',
      outDir,
      '--no-pdf',
      '--benchmark-results',
      summaryPath,
    ],
    { cwd: root, encoding: 'utf8', timeout: 20000 },
  )
}

test('Fresh-process export CLI rejects clean relabelling and contaminated/duplicate trusted corpus without fallback', async (t) => {
  const { root, dataDir, summaryPath } = await prepareTreeRun(t)

 // Clean positive control: valid execution-bound trusted evidence exports.
  const validSummaryPath = join(root, 'valid-summary.json')
  writeFileSync(
    validSummaryPath,
    JSON.stringify({ results: [trustedOutcome('en-logic-series-01', 'PASS', '42')] }),
  )
  const cleanOut = join(root, 'out-clean')
  const cleanValid = runExportCli(root, dataDir, validSummaryPath, cleanOut)
  assert.equal(cleanValid.status, 0, cleanValid.stderr)
  assert.ok(existsSync(join(cleanOut, 'grading.json')))
  assert.ok(readFileSync(join(cleanOut, 'report.html'), 'utf8').includes('Trusted repository'))
  const exportedGrading = JSON.parse(readFileSync(join(cleanOut, 'grading.json'), 'utf8')) as {
    grading: Array<{ provenance: string; definitionTrusted: boolean; promptDigest: string }>
  }
  assert.equal(exportedGrading.grading[0]?.provenance, 'trusted-repository')
  assert.equal(exportedGrading.grading[0]?.definitionTrusted, true)
  assert.match(exportedGrading.grading[0]?.promptDigest ?? '', /^[0-9a-f]{64}$/)

 // Clean registry rejects the relabelled definition summary (exit 1, no evidence).
  const cleanRelabelledOut = join(root, 'out-clean-relabelled')
  const cleanRelabelled = runExportCli(root, dataDir, summaryPath, cleanRelabelledOut)
  assert.notEqual(cleanRelabelled.status, 0)
  assert.equal(existsSync(cleanRelabelledOut), false)

 // Clean custom corpus plan is a valid positive control.
  const customDir = join(root, 'custom-corpus')
  mkdirSync(customDir)
  writeFileSync(join(customDir, 'case.json'), JSON.stringify(customNonCodingCase()))
  const cleanCustomPlan = spawnSync(
    process.execPath,
    ['benchmarks/cli.ts', 'plan', '--model', 'ollama:mock', '--corpus', customDir],
    { cwd: root, encoding: 'utf8', timeout: 15000 },
  )
  assert.equal(cleanCustomPlan.status, 0, cleanCustomPlan.stderr)

 // Contaminate the disposable trusted tree with a later-sorting duplicate case file.
  const bad = relabelledCodingCase()
  writeFileSync(
    join(root, 'benchmarks', 'cases', 'v0.1', 'zz_duplicate.json'),
    JSON.stringify(bad),
  )

 // Fresh export CLI now rejects the entire contaminated registry (no false PASS evidence).
  const contaminatedOut = join(root, 'out-contaminated')
  const contaminated = runExportCli(root, dataDir, summaryPath, contaminatedOut)
  assert.notEqual(contaminated.status, 0)
  assert.match(
    contaminated.stderr,
    /Trusted benchmark registry initialization failed: duplicate or conflicting case identity en-coding-sumeven-01@2/i,
  )
  assert.equal(existsSync(contaminatedOut), false)

 // Even otherwise-valid trusted evidence is rejected while the registry is contaminated.
  const validContaminatedOut = join(root, 'out-valid-contaminated')
  const validContaminated = runExportCli(root, dataDir, validSummaryPath, validContaminatedOut)
  assert.notEqual(validContaminated.status, 0)
  assert.match(validContaminated.stderr, /Trusted benchmark registry initialization failed/i)
  assert.equal(existsSync(validContaminatedOut), false)

 // Custom corpus plan cannot silently fall back to untrusted cases when trust init fails.
  const customContaminated = spawnSync(
    process.execPath,
    ['benchmarks/cli.ts', 'plan', '--model', 'ollama:mock', '--corpus', customDir],
    { cwd: root, encoding: 'utf8', timeout: 15000 },
  )
  assert.notEqual(customContaminated.status, 0)
  assert.match(customContaminated.stderr, /Corpus validation failed|Trusted benchmark registry initialization failed/i)

 // Direct fresh-process probe confirms the registry throws and custom validation fails closed.
  const probePath = join(root, 'probe.mjs')
  writeFileSync(
    probePath,
    `import { getTrustedCaseRegistry, validateBenchmarkCase } from './benchmarks/lib/caseSchema.ts';
let registryError = '';
try { getTrustedCaseRegistry(); } catch (error) { registryError = error instanceof Error ? error.message : 'error'; }
const custom = ${JSON.stringify(customNonCodingCase())};
const validation = validateBenchmarkCase(custom);
console.log(JSON.stringify({ registryError, customValidationOk: validation.ok }));
`,
  )
  const probe = spawnSync(process.execPath, [probePath], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15000,
  })
  assert.equal(probe.status, 0, probe.stderr)
  const probeResult = JSON.parse(probe.stdout.trim()) as {
    registryError: string
    customValidationOk: boolean
  }
  assert.match(probeResult.registryError, /duplicate or conflicting case identity/i)
  assert.equal(probeResult.customValidationOk, false)
})

test('Fresh-process registry initialization rejects missing, unexpected, altered and malformed trusted corpus files atomically', async (t) => {
  const variants: Array<{ label: string; mutate: (root: string) => void; pattern: RegExp }> = [
    {
      label: 'unexpected unique file',
      mutate: (root) => {
        const extra = { ...customNonCodingCase(), caseId: 'unexpected-extra-case-01' }
        writeFileSync(join(root, 'benchmarks', 'cases', 'v0.1', 'zz_extra.json'), JSON.stringify(extra))
      },
      pattern: /unexpected file\(s\) in trusted corpus/i,
    },
    {
      label: 'altered reviewed definition',
      mutate: (root) => {
        const path = join(root, 'benchmarks', 'cases', 'v0.1', 'en', 'en-logic-series-01.json')
        const definition = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
        definition.prompt = `${String(definition.prompt)} tampered`
        writeFileSync(path, JSON.stringify(definition))
      },
      pattern: /case definition digest does not match the pinned trusted inventory/i,
    },
    {
      label: 'missing trusted file',
      mutate: (root) => {
        unlinkSync(join(root, 'benchmarks', 'cases', 'v0.1', 'en', 'en-logic-series-01.json'))
      },
      pattern: /trusted corpus is incomplete; missing file/i,
    },
    {
      label: 'malformed trusted JSON',
      mutate: (root) => {
        writeFileSync(
          join(root, 'benchmarks', 'cases', 'v0.1', 'en', 'en-logic-series-01.json'),
          '{',
        )
      },
      pattern: /invalid JSON in trusted corpus file/i,
    },
    {
      label: 'pinned identity mismatch',
      mutate: (root) => {
        const path = join(root, 'benchmarks', 'cases', 'v0.1', 'en', 'en-logic-series-01.json')
        const definition = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
        definition.caseId = 'en-logic-series-99'
        writeFileSync(path, JSON.stringify(definition))
      },
      pattern: /does not match its pinned case identity/i,
    },
    {
      label: 'duplicate identity replacing a trusted file',
      mutate: (root) => {
        const source = join(root, 'benchmarks', 'cases', 'v0.1', 'en', 'en-math-train-01.json')
        const target = join(root, 'benchmarks', 'cases', 'v0.1', 'en', 'en-logic-series-01.json')
        cpSync(source, target)
      },
      pattern: /duplicate or conflicting case identity/i,
    },
  ]
  for (const variant of variants) {
    const root = makeDisposableTree(t)
    const dataDir = join(root, 'data')
    await new RunRecordStore(dataDir).append(makeRecord(`run-${variant.label}`))
    const summaryPath = join(root, 'valid-summary.json')
    writeFileSync(
      summaryPath,
      JSON.stringify({ results: [trustedOutcome('en-logic-series-01', 'PASS', '42')] }),
    )
    variant.mutate(root)
    const outDir = join(root, 'out')
    const run = runExportCli(root, dataDir, summaryPath, outDir)
    assert.notEqual(run.status, 0, `${variant.label} should be rejected`)
    assert.match(run.stderr, /Trusted benchmark registry initialization failed/i, variant.label)
    assert.match(run.stderr, variant.pattern, variant.label)
    assert.equal(existsSync(outDir), false, `${variant.label} must not emit evidence`)
  }
})

test('Trusted registry and definitions are frozen; mutation attempts cannot alter grading, runner or export decisions', async (t) => {
  const registry = getTrustedCaseRegistry()
  assert.equal(registry.size, 15)
  assert.equal(Object.isFrozen(registry), true)
  const key = 'en-coding-sumeven-01@2'
  const definition = registry.get(key)
  assert.ok(definition)
  assert.equal(Object.isFrozen(definition), true)
  assert.equal(typeof (registry as unknown as { set?: unknown }).set, 'undefined')
  assert.throws(() => {
    ;(registry as unknown as Map<string, unknown>).set(key, {})
  }, TypeError)
  assert.throws(() => {
    ;(definition as unknown as { caseDigest: string }).caseDigest = '0'.repeat(64)
  }, TypeError)
  assert.throws(() => {
    Object.assign(definition as unknown as Record<string, unknown>, {
      category: 'logic',
      gradingMode: 'deterministic',
      caseDigest: computeCaseDigest(relabelledCodingCase()),
    })
  }, TypeError)

  const copied = { ...definition }
  copied.caseDigest = '0'.repeat(64)
  copied.category = 'logic'
  assert.equal(registry.get(key)?.caseDigest, definition.caseDigest)
  assert.equal(registry.get(key)?.category, 'coding')

  const logicFull = getTrustedBenchmarkCaseDefinition('en-logic-series-01', 1)
  assert.ok(logicFull)
  assert.equal(Object.isFrozen(logicFull), true)
  assert.equal(Object.isFrozen(logicFull.grader), true)
  assert.throws(() => {
    ;(logicFull.grader as unknown as { expected: number }).expected = 0
  }, TypeError)

  const relabelled = relabelledCodingCase()
  const unsafeRelabelled = relabelled as unknown as BenchmarkCase
  const answer = {
    output: 'function sumEven(numbers) { return 0 }',
    technicalStatus: 'completed' as const,
    finishReason: 'stop',
    truncated: false,
    errorCode: null,
  }
  assert.equal(validateBenchmarkCase(relabelled).ok, false)
  assert.equal(gradeCase(unsafeRelabelled, answer).status, 'ERROR')
  let calls = 0
  const executor: BenchmarkRunExecutor = {
    async execute() {
      calls += 1
      return answer
    },
  }
  const summary = await runBenchmark({
    cases: [unsafeRelabelled],
    model: 'ollama:mock',
    executor,
  })
  assert.equal(calls, 0)
  assert.equal(summary.results[0]?.status, 'ERROR')
  assert.equal(summary.results[0]?.provenance, 'invalid')
  assert.equal(summary.results[0]?.caseDigest, '')

  const forged = [relabelledSummaryOutcome()]
  assert.throws(() => buildReportHtml([], { grading: forged }), /Incompatible or invalid grading evidence/)
  const dir = mkdtempSync(join(tmpdir(), 'rai-r3a-bundle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outDir = join(dir, 'rejected')
  assert.throws(
    () => writeExportsBundle([], { outDir, generatePdf: false, grading: forged }),
    /Incompatible or invalid grading evidence/,
  )
  assert.equal(existsSync(outDir), false)
})

test('Runner provenance separates trusted/custom/invalid results and rejects duplicate batches before dispatch or cancellation', async () => {
  const logic = requireCase('en-logic-series-01')
  const customLogic = customNonCodingCase() as unknown as BenchmarkCase
  const customCoding = customCodingCase() as unknown as BenchmarkCase
  assert.equal(validateBenchmarkCase(customLogic).ok, true)
  assert.equal(validateBenchmarkCase(customCoding).ok, true)

  let calls = 0
  const executor: BenchmarkRunExecutor = {
    async execute(request) {
      calls += 1
      return {
        output:
          request.case.category === 'coding'
            ? 'function sumEven(numbers) { return 0 }'
            : '42',
        technicalStatus: 'completed',
        finishReason: 'stop',
        truncated: false,
        errorCode: null,
      }
    },
  }

  const trustedSummary = await runBenchmark({ cases: [logic], model: 'ollama:mock', executor })
  const trustedResult = trustedSummary.results[0]
  assert.ok(trustedResult)
  assert.equal(trustedResult.status, 'PASS')
  assert.equal(trustedResult.provenance, 'trusted-repository')
  assert.equal(trustedResult.trusted, true)
  assert.equal(trustedResult.caseDigest, computeCaseDigest(logic))
  assert.equal(trustedResult.promptDigest, computePromptDigest(logic.prompt))
  assert.equal(trustedResult.corpusVersion, '0.1')
  assert.equal(trustedSummary.trusted, false)
  assert.equal(trustedSummary.provenance.trusted, true)
  assert.equal(trustedSummary.provenance.trustedCaseCount, 1)
  assert.equal(trustedSummary.provenance.customCaseCount, 0)
  assert.equal(trustedSummary.provenance.invalidCaseCount, 0)

  calls = 0
  const customSummary = await runBenchmark({
    cases: [customLogic, customCoding],
    model: 'ollama:mock',
    executor,
  })
  assert.equal(calls, 2)
  const customLogicResult = customSummary.results.find((result) => result.caseId === customLogic.caseId)
  const customCodingResult = customSummary.results.find((result) => result.caseId === customCoding.caseId)
  assert.ok(customLogicResult && customCodingResult)
 // Legitimate custom non-coding local execution keeps deterministic PASS/FAIL with clear untrusted provenance.
  assert.equal(customLogicResult.status, 'PASS')
  assert.equal(customLogicResult.provenance, 'custom-untrusted')
  assert.equal(customLogicResult.trusted, false)
  assert.equal(customCodingResult.status, 'NEEDS_REVIEW')
  assert.equal(customCodingResult.provenance, 'custom-untrusted')
  assert.equal(customCodingResult.trusted, false)
  assert.equal(customSummary.trusted, false)
  assert.equal(customSummary.provenance.trusted, false)
  assert.equal(customSummary.provenance.customCaseCount, 2)
  assert.equal(customSummary.provenance.trustedCaseCount, 0)
  const customValidation = validateGradingOutcomes(customSummary.results)
  assert.equal(customValidation.ok, false)
  if (!customValidation.ok) {
    assert.ok(
      customValidation.errors.some((message) => /Unbound grading evidence is quarantined/.test(message)),
      customValidation.errors.join(' '),
    )
  }
  assert.throws(
    () => buildReportHtml([], { grading: customSummary.results as unknown as ExportGradingOutcome[] }),
    /Incompatible or invalid grading evidence/,
  )

 // Relabelled trusted case: invalid provenance, no dispatch.
  calls = 0
  const invalidSummary = await runBenchmark({
    cases: [relabelledCodingCase() as unknown as BenchmarkCase],
    model: 'ollama:mock',
    executor,
  })
  assert.equal(calls, 0)
  assert.equal(invalidSummary.results[0]?.status, 'ERROR')
  assert.equal(invalidSummary.results[0]?.provenance, 'invalid')
  assert.equal(invalidSummary.results[0]?.trusted, false)
  assert.equal(invalidSummary.results[0]?.promptDigest, null)
  assert.equal(invalidSummary.results[0]?.caseDigest, '')
  assert.equal(invalidSummary.provenance.invalidCaseCount, 1)

 // Duplicate identical cases: batch rejected before dispatch (no throw).
  calls = 0
  const duplicateSummary = await runBenchmark({
    cases: [logic, logic],
    model: 'ollama:mock',
    executor,
  })
  assert.equal(calls, 0)
  assert.equal(duplicateSummary.status, 'failed')
  assert.equal(duplicateSummary.counts.ERROR, 2)
  assert.equal(duplicateSummary.counts.PASS, 0)
  assert.equal(duplicateSummary.trusted, false)
  assert.equal(duplicateSummary.provenance.invalidCaseCount, 2)
  assert.ok(duplicateSummary.results.every((result) => result.provenance === 'invalid'))
  assert.ok(duplicateSummary.results.every((result) => result.trusted === false))
  assert.ok(duplicateSummary.results.every((result) => /duplicate or conflicting case identity/i.test(result.rationale)))
  assert.ok(duplicateSummary.results.every((result) => result.errorCode === 'batch_identity_conflict'))

 // Duplicate/conflicting same identity: batch rejected before dispatch.
  calls = 0
  const conflictingCase = {
    ...customLogic,
    prompt: `${customLogic.prompt} altered`,
  } as BenchmarkCase
  const conflictingSummary = await runBenchmark({
    cases: [customLogic, conflictingCase],
    model: 'ollama:mock',
    executor,
  })
  assert.equal(calls, 0)
  assert.equal(conflictingSummary.status, 'failed')
  assert.equal(conflictingSummary.counts.ERROR, 2)
  assert.ok(conflictingSummary.results.every((result) => /duplicate or conflicting case identity/i.test(result.rationale)))

 // Batch identity validation occurs before cancellation: duplicates remain ERROR, not NOT_RUN.
  calls = 0
  const abortedDuplicate = await runBenchmark({
    cases: [logic, logic],
    model: 'ollama:mock',
    executor,
    signal: AbortSignal.abort(),
  })
  assert.equal(calls, 0)
  assert.equal(abortedDuplicate.status, 'failed')
  assert.equal(abortedDuplicate.counts.ERROR, 2)
  assert.equal(abortedDuplicate.counts.NOT_RUN, 0)

 // counterexample: pre-cancelled raw null must not throw TypeError.
  calls = 0
  const preCancelledNull = await runBenchmark({
    cases: [null as unknown as BenchmarkCase],
    model: 'ollama:mock',
    executor,
    signal: AbortSignal.abort(),
  })
  assert.equal(calls, 0)
  assert.equal(preCancelledNull.results[0]?.status, 'ERROR')
  assert.equal(preCancelledNull.results[0]?.provenance, 'invalid')
  assert.equal(preCancelledNull.counts.ERROR, 1)

 // Hostile case getter is isolated per case; valid sibling still executes.
  const hostileCase = {
    ...customLogic,
    caseId: 'hostile-r3a-case-99',
  } as unknown as Record<string, unknown>
  Object.defineProperty(hostileCase, 'prompt', {
    get() {
      throw new Error('hostile prompt getter')
    },
  })
  calls = 0
  const hostileSummary = await runBenchmark({
    cases: [hostileCase as unknown as BenchmarkCase, customLogic],
    model: 'ollama:mock',
    executor,
  })
  assert.equal(calls, 1)
  assert.equal(hostileSummary.results[0]?.status, 'ERROR')
  assert.equal(hostileSummary.results[0]?.provenance, 'invalid')
  assert.equal(hostileSummary.results[1]?.status, 'PASS')
  assert.equal(hostileSummary.results[1]?.provenance, 'custom-untrusted')
  assert.equal(hostileSummary.provenance.invalidCaseCount, 1)
  assert.equal(hostileSummary.provenance.customCaseCount, 1)

 // Hostile executor outcome is contained as a controlled failed result.
  calls = 0
  const hostileExecutor: BenchmarkRunExecutor = {
    async execute() {
      calls += 1
      return {
        get output(): string {
          throw new Error('hostile outcome getter')
        },
      } as unknown as BenchmarkExecutionOutcome
    },
  }
  const hostileOutcomeSummary = await runBenchmark({
    cases: [logic],
    model: 'ollama:mock',
    executor: hostileExecutor,
  })
  assert.equal(calls, 1)
  assert.equal(hostileOutcomeSummary.results[0]?.status, 'ERROR')
  assert.equal(hostileOutcomeSummary.results[0]?.errorCode, 'executor_error')
  assert.equal(hostileOutcomeSummary.results[0]?.provenance, 'trusted-repository')

 // Plan refuses malformed/hostile cases safely rather than throwing TypeError.
  assert.throws(
    () => buildPlan([null as unknown as BenchmarkCase], { model: 'ollama:mock' }),
    /Case rejected|Plan could not be built safely/,
  )
  assert.throws(
    () => buildPlan([logic, logic], { model: 'ollama:mock' }),
    /Duplicate or conflicting case identity/,
  )
})

test('Import/export/report require execution-bound trusted evidence and reject forged, tampered, custom or duplicate results', async (t) => {
  const logic = requireCase('en-logic-series-01')
  const coding = requireCase('en-coding-sumeven-01')
  const executor: BenchmarkRunExecutor = {
    async execute(request) {
      return {
        output:
          request.case.category === 'coding'
            ? 'function sumEven(numbers) { return 0 }'
            : '42',
        technicalStatus: 'completed',
        finishReason: 'stop',
        truncated: false,
        errorCode: null,
      }
    },
  }
  const summary = await runBenchmark({
    cases: [logic, coding],
    model: 'ollama:mock',
    executor,
  })
  const logicResult = summary.results.find((result) => result.caseId === logic.caseId)
  const codingResult = summary.results.find((result) => result.caseId === coding.caseId)
  assert.ok(logicResult && codingResult)
  assert.equal(logicResult.status, 'PASS')
  assert.equal(codingResult.status, 'NEEDS_REVIEW')

 // Valid runner evidence passes all validation boundaries and is visibly trusted.
  const valid = validateGradingOutcomes(summary.results)
  assert.equal(valid.ok, true)
  if (valid.ok) {
    assert.equal(valid.values.length, 2)
    assert.equal(valid.values[0]?.provenance, 'trusted-repository')
    assert.equal(valid.values[0]?.trusted, true)
    assert.match(valid.values[0]?.promptDigest ?? '', /^[0-9a-f]{64}$/)
  }
  const html = buildReportHtml([], { grading: summary.results })
  assert.ok(html.includes('Trusted repository'))
  assert.ok(html.includes('PASS'))
  assert.ok(html.includes('NEEDS_REVIEW'))

  const dir = mkdtempSync(join(tmpdir(), 'rai-r3a-evidence-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outDir = join(dir, 'bundle')
  const bundle = writeExportsBundle([], {
    outDir,
    generatePdf: false,
    grading: summary.results,
  })
  assert.ok(bundle.files.some((file) => file.endsWith('grading.json')))
  const gradingJson = JSON.parse(readFileSync(join(outDir, 'grading.json'), 'utf8')) as {
    grading: Array<{ provenance: string; definitionTrusted: boolean; technicalStatus: string; promptDigest: string }>
  }
  assert.equal(gradingJson.grading.length, 2)
  assert.equal(gradingJson.grading[0]?.provenance, 'trusted-repository')
  assert.equal(gradingJson.grading[0]?.definitionTrusted, true)
  assert.equal(gradingJson.grading[0]?.technicalStatus, 'completed')

 // Deterministic FAIL remains a valid non-coding verdict when bound to its output.
  const failSummary = await runBenchmark({
    cases: [logic],
    model: 'ollama:mock',
    executor: {
      async execute() {
        return {
          output: '41',
          technicalStatus: 'completed',
          finishReason: 'stop',
          truncated: false,
          errorCode: null,
        }
      },
    },
  })
  assert.equal(failSummary.results[0]?.status, 'FAIL')
  assert.equal(validateGradingOutcomes(failSummary.results).ok, true)

  const summaryPath = join(dir, 'valid-summary.json')
  writeFileSync(summaryPath, JSON.stringify(summary))
  const loadedOutcomes = loadGradingOutcomes(summaryPath)
  assert.equal(loadedOutcomes.length, 2)
  assert.equal(loadedOutcomes[0]?.provenance, 'trusted-repository')
  assert.equal(loadedOutcomes[0]?.definitionTrusted, true)
  assert.match(loadedOutcomes[0]?.promptDigest ?? '', /^[0-9a-f]{64}$/)

  const rejectedVariants: Array<{ label: string; result: unknown; pattern: RegExp }> = [
    {
      label: 'Claimed logic: trusted logic metadata with coding prompt/output and technical failure',
      result: {
        ...logicResult,
        status: 'PASS',
        output: codingResult.output,
        prompt: coding.prompt,
        technicalStatus: 'failed',
      },
      pattern: /Inconsistent prompt|Inconsistent grading status/i,
    },
    {
      label: 'extra prompt text ignored previously',
      result: { ...codingResult, prompt: 'different prompt text' },
      pattern: /Inconsistent prompt for trusted case/i,
    },
    {
      label: 'technical failure claimed as PASS',
      result: { ...logicResult, technicalStatus: 'failed', errorCode: 'timeout' },
      pattern: /Inconsistent grading status/i,
    },
    {
      label: 'tampered output no longer matches PASS',
      result: { ...logicResult, output: '41' },
      pattern: /Inconsistent grading status/i,
    },
    {
      label: 'prompt digest tampered',
      result: { ...logicResult, promptDigest: '0'.repeat(64) },
      pattern: /Inconsistent prompt digest/i,
    },
    {
      label: 'custom provenance cannot masquerade as trusted',
      result: { ...logicResult, provenance: 'custom-untrusted', trusted: false },
      pattern: /Explicit trusted binding is required/i,
    },
    {
      label: 'legacy metadata-only result without execution binding',
      result: {
        caseId: logicResult.caseId,
        caseVersion: logicResult.caseVersion,
        language: logicResult.language,
        category: logicResult.category,
        gradingMode: logicResult.gradingMode,
        corpusVersion: logicResult.corpusVersion,
        caseDigest: logicResult.caseDigest,
        status: 'PASS',
      },
      pattern: /Explicit trusted binding is required|promptDigest must be|technicalStatus must be/i,
    },
    {
      label: 'coding PASS forged on trusted coding definition',
      result: { ...codingResult, status: 'PASS', output: '42' },
      pattern: /coding-category|Inconsistent grading status/i,
    },
    {
      label: 'unbound custom evidence',
      result: { ...logicResult, caseId: 'custom-unbound-01', caseVersion: 1 },
      pattern: /Unbound grading evidence is quarantined/i,
    },
  ]
  for (const variant of rejectedVariants) {
    const validation = validateGradingOutcomes([variant.result])
    assert.equal(validation.ok, false, variant.label)
    if (!validation.ok) {
      assert.ok(
        validation.errors.some((message) => variant.pattern.test(message)),
        `${variant.label}: ${validation.errors.join(' ')}`,
      )
    }
    assert.throws(
      () => buildReportHtml([], { grading: [variant.result as ExportGradingOutcome] }),
      /Incompatible or invalid grading evidence/,
      variant.label,
    )
  }

 // Duplicate/conflicting result keys are rejected.
  const duplicateValidation = validateGradingOutcomes([logicResult, logicResult])
  assert.equal(duplicateValidation.ok, false)
  if (!duplicateValidation.ok) {
    assert.ok(
      duplicateValidation.errors.some((message) => /Duplicate or conflicting grading evidence/.test(message)),
      duplicateValidation.errors.join(' '),
    )
  }
  const conflictValidation = validateGradingOutcomes([
    logicResult,
    { ...logicResult, status: 'FAIL', output: '0', rationale: 'conflict' },
  ])
  assert.equal(conflictValidation.ok, false)
  if (!conflictValidation.ok) {
    assert.ok(
      conflictValidation.errors.some((message) => /Duplicate or conflicting grading evidence/.test(message)),
      conflictValidation.errors.join(' '),
    )
  }

 // Rejected export bundle creates no directory.
  const rejectedOut = join(dir, 'rejected-bundle')
  const claimed = {
    ...logicResult,
    status: 'PASS',
    output: codingResult.output,
    prompt: coding.prompt,
    technicalStatus: 'failed',
  }
  assert.throws(
    () =>
      writeExportsBundle([], {
        outDir: rejectedOut,
        generatePdf: false,
        grading: [claimed],
      }),
    /Incompatible or invalid grading evidence/,
  )
  assert.equal(existsSync(rejectedOut), false)
})

for (const member of ['"category":"logic"', '"__proto__":{"extra":true}']) {
  test(`Astra rejects ambiguous pinned file: ${member}`, async t => {
    const { root, dataDir, summaryPath } = await prepareTreeRun(t)
    const path = join(root, 'benchmarks/cases/v0.1/en/en-coding-sumeven-01.json')
    writeFileSync(path, readFileSync(path, 'utf8').replace('{', `{${member},`))
    writeFileSync(summaryPath, JSON.stringify({ results: [trustedOutcome('en-logic-series-01', 'PASS', '42')] }))
    const out = join(root, 'out')
    const result = runExportCli(root, dataDir, summaryPath, out)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /registry initialization failed/i)
    assert.equal(existsSync(out), false)
  })
}

for (const reason of ['content_filter', 'tool_calls', 'unknown', 'length', 'stop']) {
  test(`Astra reconciles mock gateway, recorded run, benchmark and export: ${reason}`, async t => {
    const { root, dataDir, summaryPath } = await prepareTreeRun(t)
    const provider = await startOpenAiMock({ models: ['m'], v1Models: [{ key: 'm', loaded_instances: [{id:'m'}] }],
      chat(_req, res) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '42' }, finish_reason: reason }] })}\n\n`)
        res.end('data: [DONE]\n\n')
      },
    })
    t.after(provider.close)
    const gateway = await startGateway(makeConfig([provider.config], {
      recordRuns: true, runDataDir: dataDir, requireResidentModel: true,
    }))
    t.after(gateway.close)
    const summary = await runBenchmark({ cases: [requireCase('en-logic-series-01')], model: 'lmstudio:m',
      executor: createGatewayExecutor(gateway.baseUrl, 'chat') })
    const row = summary.results[0]
    const store = new RunRecordStore(dataDir)
    let records = (await store.readAll()).records
    for (let i = 0; records.length < 2 && i < 50; i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
      records = (await store.readAll()).records
    }
    const recorded = records.find(r => r.model.id === 'lmstudio:m')
    assert.ok(recorded)
    assert.equal(row.technicalStatus, recorded.status)
    assert.equal(row.status, reason === 'stop' ? 'PASS' : 'INCOMPLETE')
    assert.equal(Reflect.get(row, 'runId'), recorded.runId)
    writeFileSync(summaryPath, JSON.stringify(summary))
    const out = join(root, 'out')
    const cli = runExportCli(root, dataDir, summaryPath, out)
    assert.equal(cli.status, 0, cli.stderr)
    const published = JSON.parse(readFileSync(join(out, 'grading.json'), 'utf8')).grading[0]
    assert.equal(published.status, row.status)
    assert.equal(published.execution, 'record-matched-unauthenticated')
    assert.equal(published.runId, recorded.runId)
    for (const mismatch of [{ ...recorded, output: { ...recorded.output, sha256: '0'.repeat(64) } },
      { ...recorded, model: { ...recorded.model, id: 'lmstudio:other' } },
      { ...recorded, generation: { ...recorded.generation, maxTokens: 5 } },
      { ...recorded, prompt: { ...recorded.prompt, sha256: '0'.repeat(64) } },
      { ...recorded, kind: 'completion' as const }, { ...recorded, kind: 'chat' as const },
      { ...recorded, finishReason: 'other', truncated: true }]) {
      assert.throws(() => buildReportHtml([mismatch], { grading: [row] }))
    }
  })
}

test('Astra rejects false successful technical fields and inconsistent enclosing summaries', async t => {
  const { root, dataDir, summaryPath } = await prepareTreeRun(t)
  const valid = trustedOutcome('en-logic-series-01', 'PASS', '42')
  for (const finishReason of ['tool_calls', 'content_filter', 'invented', null]) {
    assert.equal(validateGradingOutcomes([{ ...valid, finishReason }]).ok, false)
  }
  const summary = await runBenchmark({ cases: [requireCase(valid.caseId)], model:'lmstudio:m', executor:{
    async execute() { return { technicalStatus: 'completed', finishReason:'stop', truncated:false, errorCode:'unexpected', output:'42' } },
  } })
  assert.equal(summary.results[0].status, 'ERROR')
  assert.equal(summary.status, 'failed')
  assert.equal(summary.trusted, false)
  for (const content of [JSON.stringify({ trusted:false, status:'cancelled', counts:{PASS:0}, results:[valid] }),
    JSON.stringify({results:[valid]}).replace('"output":"42"', '"output":"bad","output":"42"')]) {
    writeFileSync(summaryPath, content)
    const out = join(root, 'invalid')
    assert.notEqual(runExportCli(root, dataDir, summaryPath, out).status, 0)
    assert.equal(existsSync(out), false)
  }
  const report = buildReportHtml([makeRecord('unrelated')], { grading: [valid] })
  assert.match(report, /execution unverified/i)
  assert.doesNotMatch(report, /Trusted repository - completed/)
})
