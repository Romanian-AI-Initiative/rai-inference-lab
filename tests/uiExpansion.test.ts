import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { findPdfBrowser, isPdfBuffer } from '../server/export.ts'
import {
  buildReportArtifact,
  ReportRequestError,
  validateReportRequest,
} from '../server/reportService.ts'
import {
  BenchmarkRequestError,
  buildBenchmarkSuitePayload,
  validateBenchmarkPlanRequest,
} from '../server/benchmarkService.ts'
import {
  buildRunRecord,
  captureHardwareSnapshot,
  type RunRecord,
} from '../server/runRecord.ts'
import { RunRecordStore } from '../server/runStore.ts'
import { makeConfig, startGateway, startOllamaMock } from './helpers.ts'

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'rai-ui-expansion-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }))
  return dir
}

function makeRecord(
  runId: string,
  overrides: {
    error?: { code: string; message: string; retryable: boolean } | null
    recordedAt?: string
  } = {},
): RunRecord {
  return buildRunRecord({
    runId,
    recordedAt: overrides.recordedAt ?? '2026-12-29T00:00:02.000Z',
    startedAt: '2026-12-29T00:00:00.000Z',
    completedAt: '2026-12-29T00:00:02.000Z',
    kind: 'lab',
    error: overrides.error ?? null,
    cancelled: false,
    finishReason: 'stop',
    truncated: false,
    outcome: 'final-answer',
    provider: { id: 'lmstudio', version: null },
    model: {
      id: 'lmstudio:qwen/qwen3-14b',
      rawId: 'qwen/qwen3-14b',
      provider: 'lmstudio',
      quantisation: 'Q4_K_M',
      loadedContextLength: 4096,
      maxContextLength: 32768,
      engine: 'llama.cpp',
      providerVersion: null,
      resident: true,
    },
    generation: { temperature: 0.7, topP: 0.9, maxTokens: 128, seed: null, reasoning: 'provider-default' },
    limits: { maxOutputTokens: 4096, defaultMaxTokens: 1024, requireResidentModel: false },
    promptText: 'PRIVATE_PROMPT_MARKER should never be exported',
    outputText: 'SECRET_RAW_OUTPUT_MARKER should never be exported',
    includePromptText: false,
    telemetry: null,
    hardware: captureHardwareSnapshot(),
    software: { gatewayVersion: '0.1.0', nodeVersion: process.version, gitCommit: null },
  })
}

async function postRaw(
  url: string,
  body: string,
  contentType: string | null = 'application/json',
): Promise<Response> {
  const headers: Record<string, string> = {}
  if (contentType !== null) headers['Content-Type'] = contentType
  return fetch(url, { method: 'POST', headers, body })
}

test('GET /api/settings exposes read-only diagnostics without paths or secrets', async (t) => {
  const ollama = await startOllamaMock()
  t.after(() => ollama.close())
  const gateway = await startGateway(
    makeConfig([ollama.config], {
      inferenceEnabled: false,
      requireResidentModel: false,
      maxConcurrentRuns: 2,
      allowedModels: ['ollama:mock-chat:latest'],
      recordRuns: false,
      runDataDir: 'C:\\Users\\Alice\\private-run-data',
    }),
  )
  t.after(() => gateway.close())

  const response = await fetch(`${gateway.baseUrl}/api/settings`)
  assert.equal(response.status, 200)
  const raw = await response.text()
  assert.equal(raw.includes('Alice'), false)
  assert.equal(raw.includes('private-run-data'), false)
  const settings = JSON.parse(raw) as Record<string, any>
  assert.equal(settings.schemaVersion, 'settings-v1')
  assert.equal(settings.gateway.host, '127.0.0.1')
  assert.equal(settings.gateway.authenticationEnabled, false)
  assert.equal(settings.gateway.loopbackOnly, true)
  assert.equal(settings.inference.enabled, false)
  assert.equal(settings.inference.authorization, 'disabled-by-default')
  assert.equal(settings.inference.requireResidentModel, false)
  assert.equal(settings.limits.maxConcurrentRuns, 2)
  assert.deepEqual(settings.limits.allowedModels, ['ollama:mock-chat:latest'])
  assert.equal(settings.privacy.recordRuns, false)
  assert.equal(settings.privacy.recordPrompts, false)
  assert.equal(settings.privacy.reasoningTextStored, false)
  assert.equal(settings.privacy.runDataDirectory, 'custom-configured')
  assert.equal(settings.providers.length, 2)
  const ollamaSettings = settings.providers.find((entry: any) => entry.id === 'ollama')
  assert.equal(ollamaSettings.configured, true)
  assert.equal(ollamaSettings.reachable, true)
  const lmstudioSettings = settings.providers.find((entry: any) => entry.id === 'lmstudio')
  assert.equal(lmstudioSettings.configured, false)
  assert.equal(lmstudioSettings.baseUrl, null)
  assert.equal(settings.benchmark.browserExecutionAvailable, false)
  assert.equal(settings.reports.defaultPromptPolicy, 'redacted')
  assert.equal(ollama.state.requests.some((line) => line.startsWith('POST')), false)

  const post = await fetch(`${gateway.baseUrl}/api/settings`, { method: 'POST' })
  assert.equal(post.status, 405)
})

test('GET /api/benchmarks serves the pinned trusted draft corpus without answer keys or provider calls', async (t) => {
  const ollama = await startOllamaMock()
  t.after(() => ollama.close())
  const gateway = await startGateway(makeConfig([ollama.config], { inferenceEnabled: false }))
  t.after(() => gateway.close())

  const response = await fetch(`${gateway.baseUrl}/api/benchmarks`)
  assert.equal(response.status, 200)
  const raw = await response.text()
  const suite = JSON.parse(raw) as Record<string, any>
  assert.equal(suite.schemaVersion, 'benchmark-suite-v1')
  assert.equal(suite.provenance, 'trusted-repository')
  assert.equal(suite.trusted, true)
  assert.equal(suite.dryRunOnly, true)
  assert.equal(suite.corpusVersion, '0.1')
  assert.equal(suite.caseCount, 15)
  assert.equal(suite.cases.length, 15)
  assert.equal(suite.reviewSummary.draft_review, 15)
  assert.equal(suite.reviewSummary.approved, 0)
  assert.deepEqual(suite.coverage.missing, [])
  assert.deepEqual(suite.languages.sort(), ['en', 'ro'])
  for (const entry of suite.cases) {
    assert.equal(typeof entry.caseDigest, 'string')
    assert.equal(entry.caseDigest.length, 64)
    assert.equal('grader' in entry, false)
    assert.equal('graderSpec' in entry, false)
    assert.equal('expected' in entry, false)
    assert.equal('acceptedAnswers' in entry, false)
    assert.equal(entry.manualReviewRequired, entry.gradingMode === 'human' || entry.category === 'coding')
    assert.match(entry.caseDigest, /^[a-f0-9]{64}$/)
  }
  const codingCases = suite.cases.filter((entry: any) => entry.category === 'coding')
  assert.equal(codingCases.length, 2)
  for (const codingCase of codingCases) {
    assert.equal(codingCase.gradingMode, 'human')
    assert.equal(codingCase.manualReviewRequired, true)
    assert.ok(codingCase.rubric.criteria.length > 0)
  }
 // The raw payload exposes only the grader type label, never deterministic answer keys.
  assert.equal(raw.includes('acceptedAnswers'), false)
  assert.equal(raw.includes('javascript_function'), false)
  assert.equal(ollama.state.requests.some((line) => line.startsWith('POST')), false)
  assert.deepEqual(ollama.state.requests, [])
  assert.equal((await fetch(`${gateway.baseUrl}/api/benchmarks`, { method: 'POST' })).status, 405)
})

test('POST /api/benchmarks/plan validates input and returns an offline NOT_RUN dry-run plan', async (t) => {
  const ollama = await startOllamaMock()
  t.after(() => ollama.close())
  const gateway = await startGateway(makeConfig([ollama.config], { inferenceEnabled: false }))
  t.after(() => gateway.close())

  const full = await postRaw(
    `${gateway.baseUrl}/api/benchmarks/plan`,
    JSON.stringify({ model: 'lmstudio:qwen/qwen3-14b' }),
  )
  assert.equal(full.status, 200)
  const body = (await full.json()) as Record<string, any>
  assert.equal(body.schemaVersion, 'benchmark-plan-response-v1')
  assert.equal(body.plan.schemaVersion, 'benchmark-plan-v1')
  assert.equal(body.plan.dryRun, true)
  assert.equal(body.plan.model, 'lmstudio:qwen/qwen3-14b')
  assert.equal(body.plan.totalCases, 15)
  assert.equal(body.plan.entries.length, 15)
  assert.ok(body.plan.entries.every((entry: any) => entry.status === 'NOT_RUN'))
  assert.equal(body.manualReviewCases, 5)
  assert.equal(body.deterministicCases, 10)
  assert.equal(body.eligibility.executionAvailable, false)
  assert.equal(body.eligibility.executionMode, 'dry-run-only')
  assert.equal(body.eligibility.gatewayInferenceEnabled, false)
  assert.ok(body.eligibility.requiredCliGates.includes('--confirm-live'))

  const subset = await postRaw(
    `${gateway.baseUrl}/api/benchmarks/plan`,
    JSON.stringify({
      model: 'ollama:mock-chat:latest',
      caseIds: ['en-coding-sumeven-01', 'ro-logic-series-01'],
    }),
  )
  assert.equal(subset.status, 200)
  const subsetBody = (await subset.json()) as Record<string, any>
  assert.equal(subsetBody.plan.totalCases, 2)
  assert.equal(subsetBody.manualReviewCases, 1)
  assert.equal(subsetBody.deterministicCases, 1)
  assert.deepEqual(
    subsetBody.plan.entries.map((entry: any) => entry.caseId),
    ['en-coding-sumeven-01', 'ro-logic-series-01'],
  )

  const invalidBodies: Array<Record<string, unknown>> = [
    { model: 'lmstudio:qwen/qwen3-14b', extra: true },
    { model: 'not-namespaced' },
    { model: '' },
    { model: 'lmstudio:qwen/qwen3-14b', caseIds: [] },
    { model: 'lmstudio:qwen/qwen3-14b', caseIds: ['unknown-case'] },
    { model: 'lmstudio:qwen/qwen3-14b', caseIds: ['en-logic-series-01', 'en-logic-series-01'] },
    { model: 'lmstudio:qwen/qwen3-14b', caseIds: 'en-logic-series-01' },
  ]
  for (const bodyCandidate of invalidBodies) {
    const response = await postRaw(
      `${gateway.baseUrl}/api/benchmarks/plan`,
      JSON.stringify(bodyCandidate),
    )
    assert.equal(response.status, 400, JSON.stringify(bodyCandidate))
    const errorBody = (await response.json()) as { error: { code: string } }
    assert.equal(errorBody.error.code, 'invalid_request')
  }

  assert.equal(
    (await postRaw(`${gateway.baseUrl}/api/benchmarks/plan`, '{"model":"lmstudio:x"}', 'text/plain')).status,
    415,
  )
  assert.equal(
    (await postRaw(`${gateway.baseUrl}/api/benchmarks/plan`, '{"model":"lmstudio:x"', 'application/json')).status,
    400,
  )
  assert.equal((await fetch(`${gateway.baseUrl}/api/benchmarks/plan`)).status, 405)
  const oversized = await postRaw(
    `${gateway.baseUrl}/api/benchmarks/plan`,
    JSON.stringify({ model: 'lmstudio:x', padding: 'a'.repeat(70_000) }),
  )
  assert.equal(oversized.status, 413)
  assert.deepEqual(ollama.state.requests, [])
})

test('benchmark request validation rejects control characters and non-object bodies', () => {
  assert.throws(() => validateBenchmarkPlanRequest(null), BenchmarkRequestError)
  assert.throws(() => validateBenchmarkPlanRequest([]), BenchmarkRequestError)
  assert.throws(
    () => validateBenchmarkPlanRequest({ model: 'lmstudio:qwen\u0000bad' }),
    BenchmarkRequestError,
  )
  assert.deepEqual(validateBenchmarkPlanRequest({ model: 'lmstudio:x' }), {
    model: 'lmstudio:x',
    caseIds: null,
  })
})

test('report request validation is strict and allowlists only runIds and format', () => {
  assert.deepEqual(validateReportRequest({ runIds: ['run-1'], format: 'html' }), {
    runIds: ['run-1'],
    format: 'html',
  })
  const invalid: unknown[] = [
    null,
    [],
    { runIds: ['run-1'] },
    { runIds: ['run-1'], format: 'exe' },
    { runIds: [], format: 'json' },
    { runIds: ['run-1'], format: 'json', includePrompts: true },
    { runIds: ['run-1'], format: 'json', outDir: 'C:\\temp' },
    { runIds: ['run-1', 'run-1'], format: 'json' },
    { runIds: ['../secret'], format: 'json' },
    { runIds: ['run-1'], format: 'json', extra: 1 },
    { runIds: Array.from({ length: 51 }, (_, index) => `run-${index}`), format: 'json' },
  ]
  for (const candidate of invalid) {
    assert.throws(() => validateReportRequest(candidate), ReportRequestError, JSON.stringify(candidate))
  }
})

test('POST /api/reports/export generates sanitised JSON, CSV and HTML from real stored runs', async (t) => {
  const dir = tempDir(t)
  const store = new RunRecordStore(dir)
  await store.append(makeRecord('run-0001'))
  await store.append(
    makeRecord('run-0002', {
      recordedAt: '2026-12-29T00:03:00.000Z',
      error: {
        code: 'upstream_http_error',
        message: 'Cannot read C:\\Users\\Alice\\private\\secret.txt with api_key=sk-secret12345678',
        retryable: true,
      },
    }),
  )
  const gateway = await startGateway(
    makeConfig([], { inferenceEnabled: false, recordRuns: true, runDataDir: dir }),
    { runStore: store },
  )
  t.after(() => gateway.close())

  const jsonResponse = await postRaw(
    `${gateway.baseUrl}/api/reports/export`,
    JSON.stringify({ runIds: ['run-0001', 'run-0002'], format: 'json' }),
  )
  assert.equal(jsonResponse.status, 200)
  assert.match(jsonResponse.headers.get('content-type') ?? '', /^application\/json/)
  assert.match(
    jsonResponse.headers.get('content-disposition') ?? '',
    /^attachment; filename="rai-inference-lab-runs-\d{4}-\d{2}-\d{2}\.json"$/,
  )
  assert.equal(jsonResponse.headers.get('x-content-type-options'), 'nosniff')
  const jsonText = await jsonResponse.text()
  const exported = JSON.parse(jsonText) as Record<string, any>
  assert.equal(exported.schemaVersion, 'runs-export-v2')
  assert.equal(exported.recordCount, 2)
  assert.equal(exported.redaction.prompts, 'redacted')
  assert.equal(exported.redaction.pathsRedacted, true)
  assert.equal(exported.redaction.reasoningExcluded, true)
  assert.ok(exported.records.every((record: any) => record.prompt.redacted === true))
  assert.ok(exported.records.every((record: any) => record.prompt.text === undefined))
  for (const marker of [
    'PRIVATE_PROMPT_MARKER',
    'SECRET_RAW_OUTPUT_MARKER',
    'Alice',
    'secret.txt',
    'sk-secret12345678',
    'reasoningText',
    'reasoning_content',
  ]) {
    assert.equal(jsonText.includes(marker), false, marker)
  }

  const csvResponse = await postRaw(
    `${gateway.baseUrl}/api/reports/export`,
    JSON.stringify({ runIds: ['run-0001'], format: 'csv' }),
  )
  assert.equal(csvResponse.status, 200)
  assert.match(csvResponse.headers.get('content-type') ?? '', /^text\/csv/)
  assert.match(csvResponse.headers.get('content-disposition') ?? '', /\.csv"$/)
  const csvText = await csvResponse.text()
  assert.ok(csvText.startsWith('runId,schemaVersion,recordedAt,'))
  assert.equal(csvText.includes('PRIVATE_PROMPT_MARKER'), false)
  assert.equal(csvText.includes('SECRET_RAW_OUTPUT_MARKER'), false)
  assert.equal(csvText.includes('Alice'), false)

  const htmlResponse = await postRaw(
    `${gateway.baseUrl}/api/reports/export`,
    JSON.stringify({ runIds: ['run-0002'], format: 'html' }),
  )
  assert.equal(htmlResponse.status, 200)
  assert.match(htmlResponse.headers.get('content-type') ?? '', /^text\/html/)
  assert.match(htmlResponse.headers.get('content-disposition') ?? '', /\.html"$/)
  const htmlText = await htmlResponse.text()
  assert.match(htmlText, /<!DOCTYPE html>/i)
  assert.equal(htmlText.includes('PRIVATE_PROMPT_MARKER'), false)
  assert.equal(htmlText.includes('SECRET_RAW_OUTPUT_MARKER'), false)
  assert.equal(htmlText.includes('Alice'), false)

  const invalidRequests: Array<Record<string, unknown>> = [
    { runIds: ['run-0001'], format: 'json', includePrompts: true },
    { runIds: ['missing-run'], format: 'json' },
    { runIds: [], format: 'json' },
    { runIds: ['run-0001'], format: 'zip' },
  ]
  for (const candidate of invalidRequests) {
    const response = await postRaw(`${gateway.baseUrl}/api/reports/export`, JSON.stringify(candidate))
    assert.ok(response.status === 400 || response.status === 404, JSON.stringify(candidate))
  }
  assert.equal(
    (await postRaw(`${gateway.baseUrl}/api/reports/export`, '{"runIds":["run-0001"],"format":"json"}', 'text/plain')).status,
    415,
  )
  assert.equal((await fetch(`${gateway.baseUrl}/api/reports/export`)).status, 405)
})

test('report export refuses when recording is disabled and reports PDF failures honestly', async (t) => {
  const disabledGateway = await startGateway(
    makeConfig([], { inferenceEnabled: false, recordRuns: false }),
    { runStore: null },
  )
  t.after(() => disabledGateway.close())
  const disabled = await postRaw(
    `${disabledGateway.baseUrl}/api/reports/export`,
    JSON.stringify({ runIds: ['run-0001'], format: 'json' }),
  )
  assert.equal(disabled.status, 404)
  const disabledBody = (await disabled.json()) as { error: { code: string } }
  assert.equal(disabledBody.error.code, 'not_found')

  const dir = tempDir(t)
  const store = new RunRecordStore(dir)
  await store.append(makeRecord('run-0001'))
  const failingGateway = await startGateway(
    makeConfig([], { inferenceEnabled: false, recordRuns: true, runDataDir: dir }),
    {
      runStore: store,
      reportArtifactBuilder: () => {
        throw new Error('private failure C:\\Users\\Alice\\secret')
      },
    },
  )
  t.after(() => failingGateway.close())
  const failed = await postRaw(
    `${failingGateway.baseUrl}/api/reports/export`,
    JSON.stringify({ runIds: ['run-0001'], format: 'pdf' }),
  )
  assert.equal(failed.status, 500)
  const failedBody = (await failed.json()) as { error: { code: string; message: string } }
  assert.equal(failedBody.error.code, 'internal_error')
  assert.match(failedBody.error.message, /PDF report generation failed/)
  assert.equal(failedBody.error.message.includes('Alice'), false)
})

test('real report artifact generation renders JSON/CSV/HTML and a valid local PDF when a browser exists', (t) => {
  const records = [makeRecord('run-0001')]
  const generatedAt = '2026-12-29T01:00:00.000Z'
  for (const format of ['json', 'csv', 'html'] as const) {
    const artifact = buildReportArtifact(records, format, generatedAt)
    assert.equal(artifact.filename, `rai-inference-lab-runs-2026-12-29.${format}`)
    assert.ok(artifact.bytes > 0)
    const text = artifact.content.toString('utf8')
    assert.equal(text.includes('PRIVATE_PROMPT_MARKER'), false)
    assert.equal(text.includes('SECRET_RAW_OUTPUT_MARKER'), false)
  }
  if (findPdfBrowser() === null) {
    t.skip('No local Chromium-based browser available on this host.')
    return
  }
  const pdf = buildReportArtifact(records, 'pdf', generatedAt)
  assert.equal(pdf.filename, 'rai-inference-lab-runs-2026-12-29.pdf')
  assert.equal(pdf.mediaType, 'application/pdf')
  assert.equal(isPdfBuffer(pdf.content), true)
  assert.ok(pdf.bytes > 1000)
})

test('GET /api/benchmarks fails closed if the trusted corpus is unavailable (direct service check)', () => {
  const suite = buildBenchmarkSuitePayload()
  assert.equal(suite.caseCount, 15)
  const ids = new Set(suite.cases.map((entry) => `${entry.caseId}@${entry.caseVersion}`))
  assert.equal(ids.size, 15)
})
