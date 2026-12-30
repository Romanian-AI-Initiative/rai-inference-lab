import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createGatewayExecutor } from '../benchmarks/cli.ts'
import { loadCorpusDirectory, type BenchmarkCase } from '../benchmarks/lib/caseSchema.ts'
import {
  buildPlan,
  runBenchmark,
  verifyGatewayModelForBenchmark,
  type BenchmarkRunExecutor,
} from '../benchmarks/lib/runner.ts'
import { sendJsonMock, sleep, startMockServer } from './helpers.ts'

const corpusDir = fileURLToPath(new URL('../benchmarks/cases/v0.1', import.meta.url))
const cliPath = fileURLToPath(new URL('../benchmarks/cli.ts', import.meta.url))
const loaded = loadCorpusDirectory(corpusDir)
const threeCases = loaded.cases.filter((benchmarkCase) =>
  ['ro-logic-series-01', 'ro-factuality-canberra-01', 'ro-uncertainty-unknown-count-01'].includes(
    benchmarkCase.caseId,
  ),
)

function outputFor(caseId: string): string {
  if (caseId === 'ro-logic-series-01') return '42'
  if (caseId === 'ro-factuality-canberra-01') return 'Canberra'
  return 'Nu pot cunoaște numărul exact; ar fi nevoie de arhivele operatorului feroviar.'
}

test('Benchmark runner keeps coding submissions in manual review and never executes them', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rai-runner-c1-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const markerPath = join(dir, 'executed.marker')
  const codingCases = loaded.cases.filter((benchmarkCase) => benchmarkCase.category === 'coding')
  assert.equal(codingCases.length, 2)
  const payload = `try { const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(markerPath)}, 'executed'); } catch (error) {}
globalThis.__RAI_C1_RUNNER_EXECUTED__ = true;
function sumEven(numbers) { return 0; }`
  const executor: BenchmarkRunExecutor = {
    async execute() {
      return {
        output: payload,
        technicalStatus: 'completed',
        finishReason: 'stop',
        truncated: false,
        errorCode: null,
      }
    },
  }
  const summary = await runBenchmark({ cases: codingCases, model: 'lmstudio:qwen/qwen3-14b', executor })
  assert.equal(summary.results.length, 2)
  for (const result of summary.results) {
    assert.equal(result.status, 'NEEDS_REVIEW')
    assert.equal(result.gradingMode, 'human')
    assert.match(result.rationale, /Human review required/)
  }
  assert.equal(summary.counts.NEEDS_REVIEW, 2)
  assert.equal(summary.counts.PASS, 0)
  assert.equal((globalThis as Record<string, unknown>).__RAI_C1_RUNNER_EXECUTED__, undefined)
  assert.equal(existsSync(markerPath), false)
})

test('buildPlan is a dry-run listing cases as NOT_RUN with effective parameters', () => {
  const plan = buildPlan(threeCases, {
    model: 'lmstudio:qwen/qwen3-14b',
    now: () => new Date('2026-12-29T00:00:00.000Z'),
  })
  assert.ok(plan.entries.every((entry) => /^[0-9a-f]{64}$/.test(entry.caseDigest)))
  assert.equal(plan.dryRun, true)
  assert.equal(plan.totalCases, 3)
  assert.equal(plan.corpusVersion, '0.1')
  assert.equal(plan.generatedAt, '2026-12-29T00:00:00.000Z')
  assert.ok(plan.entries.every((entry) => entry.status === 'NOT_RUN'))
  const logicEntry = plan.entries.find((entry) => entry.caseId === 'ro-logic-series-01')
  assert.deepEqual(logicEntry?.parameters, { temperature: 0, topP: 1, seed: 101 })
})

test('runBenchmark executes strictly sequentially and grades PASS/NEEDS_REVIEW honestly', async () => {
  let active = 0
  let maxActive = 0
  const calls: string[] = []
  const executor: BenchmarkRunExecutor = {
    async execute(request) {
      active += 1
      maxActive = Math.max(maxActive, active)
      calls.push(request.case.caseId)
      await sleep(2)
      active -= 1
      return {
        output: outputFor(request.case.caseId),
        technicalStatus: 'completed',
        finishReason: 'stop',
        truncated: false,
        errorCode: null,
      }
    },
  }
  const summary = await runBenchmark({
    cases: threeCases,
    model: 'lmstudio:qwen/qwen3-14b',
    executor,
  })
  assert.equal(maxActive, 1)
  assert.deepEqual(calls, threeCases.map((benchmarkCase) => benchmarkCase.caseId))
  assert.equal(summary.status, 'completed')
  assert.equal(summary.schemaVersion, 'benchmark-run-v1')
  assert.equal(summary.totalCases, 3)
  assert.equal(summary.counts.PASS, 2)
  assert.equal(summary.counts.NEEDS_REVIEW, 1)
  assert.equal(summary.counts.FAIL, 0)
  assert.equal(summary.counts.ERROR, 0)
  assert.equal(summary.counts.INCOMPLETE, 0)
  assert.ok(summary.results.every((result) => result.rationale.length > 0))
  const needsReview = summary.results.find((result) => result.caseId === 'ro-uncertainty-unknown-count-01')
  assert.equal(needsReview?.status, 'NEEDS_REVIEW')
})

test('runBenchmark marks truncated output INCOMPLETE even when the text matches the answer', async () => {
  const executor: BenchmarkRunExecutor = {
    async execute(request) {
      return {
        output: outputFor(request.case.caseId),
        technicalStatus: 'truncated',
        finishReason: 'length',
        truncated: true,
        errorCode: null,
      }
    },
  }
  const summary = await runBenchmark({
    cases: [threeCases[0]],
    model: 'ollama:mock-chat:latest',
    executor,
  })
  assert.equal(summary.results[0].status, 'INCOMPLETE')
  assert.equal(summary.counts.INCOMPLETE, 1)
  assert.equal(summary.counts.PASS, 0)
})

test('runBenchmark isolates executor exceptions per case and continues', async () => {
  let calls = 0
  const executor: BenchmarkRunExecutor = {
    async execute(request) {
      calls += 1
      if (request.case.caseId === 'ro-factuality-canberra-01') {
        throw new Error('executor exploded')
      }
      return {
        output: outputFor(request.case.caseId),
        technicalStatus: 'completed',
        finishReason: 'stop',
        truncated: false,
        errorCode: null,
      }
    },
  }
  const summary = await runBenchmark({
    cases: threeCases,
    model: 'lmstudio:qwen/qwen3-14b',
    executor,
  })
  assert.equal(calls, 3)
  assert.equal(summary.status, 'completed')
  assert.equal(summary.counts.ERROR, 1)
  assert.equal(summary.counts.PASS, 1)
  assert.equal(summary.counts.NEEDS_REVIEW, 1)
  const failed = summary.results.find((result) => result.caseId === 'ro-factuality-canberra-01')
  assert.equal(failed?.status, 'ERROR')
  assert.equal(failed?.errorCode, 'executor_error')
  assert.match(failed?.rationale ?? '', /Run failed/)
})

test('runBenchmark propagates provider failures as ERROR with the provider error code', async () => {
  const executor: BenchmarkRunExecutor = {
    async execute() {
      return {
        output: '',
        technicalStatus: 'failed',
        finishReason: null,
        truncated: false,
        errorCode: 'timeout',
      }
    },
  }
  const summary = await runBenchmark({ cases: [threeCases[0]], model: 'ollama:mock:latest', executor })
  assert.equal(summary.results[0].status, 'ERROR')
  assert.equal(summary.results[0].errorCode, 'timeout')
  assert.match(summary.results[0].rationale, /timeout/)
})

test('runBenchmark cancellation marks the active case ERROR and remaining cases NOT_RUN', async () => {
  const controller = new AbortController()
  const executor: BenchmarkRunExecutor = {
    async execute(_request, signal) {
      controller.abort()
      assert.equal(signal.aborted, true)
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    },
  }
  const summary = await runBenchmark({
    cases: threeCases,
    model: 'lmstudio:qwen/qwen3-14b',
    executor,
    signal: controller.signal,
  })
  assert.equal(summary.status, 'cancelled')
  assert.equal(summary.results[0].status, 'ERROR')
  assert.equal(summary.results[0].technicalStatus, 'cancelled')
  assert.equal(summary.results[1].status, 'NOT_RUN')
  assert.equal(summary.results[2].status, 'NOT_RUN')
  assert.equal(summary.counts.ERROR, 1)
  assert.equal(summary.counts.NOT_RUN, 2)
})

test('runBenchmark aborts before the first case when the signal is already aborted', async () => {
  const controller = new AbortController()
  controller.abort()
  let calls = 0
  const executor: BenchmarkRunExecutor = {
    async execute() {
      calls += 1
      throw new Error('never called')
    },
  }
  const summary = await runBenchmark({
    cases: threeCases,
    model: 'lmstudio:qwen/qwen3-14b',
    executor,
    signal: controller.signal,
  })
  assert.equal(calls, 0)
  assert.equal(summary.status, 'cancelled')
  assert.equal(summary.counts.NOT_RUN, 3)
})

test('runBenchmark enforces the bounded queue and model reference before any execution', async () => {
  let calls = 0
  const executor: BenchmarkRunExecutor = {
    async execute() {
      calls += 1
      throw new Error('should not run')
    },
  }
  await assert.rejects(
    runBenchmark({ cases: threeCases, model: 'lmstudio:qwen/qwen3-14b', executor, maxCases: 2 }),
    /exceeds the configured bound/,
  )
  await assert.rejects(
    runBenchmark({ cases: threeCases, model: 'lmstudio:qwen/qwen3-14b', executor, maxCases: 0 }),
    /positive integer/,
  )
  await assert.rejects(
    runBenchmark({ cases: threeCases, model: 'not-namespaced', executor }),
    /namespaced provider:model/,
  )
  assert.equal(calls, 0)
})

test('verifyGatewayModelForBenchmark fails closed and uses read-only GETs only', async (t) => {
  let state: 'disabled' | 'missing-model' | 'unloaded' | 'ready' = 'disabled'
  const requests: string[] = []
  const server = await startMockServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]
    requests.push(`${req.method ?? '-'} ${path}`)
    if (path === '/api/health') {
      sendJsonMock(res, 200, {
        ok: true,
        inferenceEnabled: state !== 'disabled',
        requireResidentModel: true,
        limits: { maxOutputTokens: 1024, defaultMaxTokens: 128 },
        providers: [{ id: 'lmstudio', reachable: true }],
      })
      return
    }
    if (path === '/api/models') {
      sendJsonMock(res, 200, {
        models:
          state === 'missing-model'
            ? []
            : [
                {
                  id: 'lmstudio:m',
                  provider: 'lmstudio',
                  availability: state === 'ready' ? 'ready' : 'listed',
                  resident: state === 'ready',
                  capabilities: { chat: true, streaming: true },
                },
              ],
      })
      return
    }
    sendJsonMock(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())
  const options = { gatewayUrl: server.baseUrl, model: 'lmstudio:m' }

  state = 'disabled'
  await assert.rejects(verifyGatewayModelForBenchmark(options), /inference disabled/)
  state = 'missing-model'
  await assert.rejects(verifyGatewayModelForBenchmark(options), /not discovered/)
  state = 'unloaded'
  await assert.rejects(verifyGatewayModelForBenchmark(options), /not confirmed resident/)
  state = 'ready'
  const verified = await verifyGatewayModelForBenchmark(options)
  assert.equal(verified.model.id, 'lmstudio:m')
  assert.equal(verified.model.resident, true)
  assert.equal(verified.health.inferenceEnabled, true)
  assert.ok(requests.every((entry) => entry.startsWith('GET ')))
  assert.equal(requests.some((entry) => /chat|load|unload|pull|delete/i.test(entry)), false)
})

test('benchmark CLI plan works offline and run is refused without double approval', () => {
  const env = { ...process.env }
  delete env.RAI_BENCHMARK_ALLOW_LIVE
  const plan = spawnSync(
    process.execPath,
    [cliPath, 'plan', '--model', 'lmstudio:qwen/qwen3-14b', '--corpus', corpusDir],
    { env, encoding: 'utf8', timeout: 15000 },
  )
  assert.equal(plan.status, 0, plan.stderr)
  const parsed = JSON.parse(plan.stdout) as { dryRun: boolean; totalCases: number; entries: Array<{ status: string }> }
  assert.equal(parsed.dryRun, true)
  assert.equal(parsed.totalCases, 12)
  assert.ok(parsed.entries.every((entry) => entry.status === 'NOT_RUN'))

  const refusedNoEnv = spawnSync(
    process.execPath,
    [cliPath, 'run', '--model', 'lmstudio:qwen/qwen3-14b', '--corpus', corpusDir],
    { env, encoding: 'utf8', timeout: 15000 },
  )
  assert.notEqual(refusedNoEnv.status, 0)
  assert.match(refusedNoEnv.stderr, /Refusing to start a live benchmark/)

  const refusedNoFlag = spawnSync(
    process.execPath,
    [cliPath, 'run', '--model', 'lmstudio:qwen/qwen3-14b', '--corpus', corpusDir],
    { env: { ...env, RAI_BENCHMARK_ALLOW_LIVE: 'true' }, encoding: 'utf8', timeout: 15000 },
  )
  assert.notEqual(refusedNoFlag.status, 0)
  assert.match(refusedNoFlag.stderr, /--confirm-live/)
})

// ---------------------- gateway boundary + redirects ----------------------

test('Benchmark gateway boundary rejects non-loopback overrides before any fetch', async () => {
  let fetchCalls = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error('fetch must not be called for blocked gateway URLs')
  }) as typeof fetch
  try {
    for (const gatewayUrl of [
      'http://example.com:8787',
      'https://127.0.0.1:8787',
      'http://user:pass@127.0.0.1:8787',
      'http://127.0.0.1:8787/api',
      'http://127.0.0.1:8787?x=1',
      'http://127.0.0.1:8787#frag',
    ]) {
      await assert.rejects(
        verifyGatewayModelForBenchmark({ gatewayUrl, model: 'lmstudio:m' }),
        /Invalid gateway URL/,
      )
      assert.throws(() => createGatewayExecutor(gatewayUrl), /Invalid gateway URL/)
    }
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Redirecting loopback gateway fails verification and the redirect target is never contacted', async (t) => {
  const targetRequests: string[] = []
  const target = await startMockServer((req, res) => {
    targetRequests.push(`${req.method} ${req.url}`)
    sendJsonMock(res, 200, { ok: true, inferenceEnabled: true, providers: [], models: [] })
  })
  t.after(() => target.close())
  const redirector = await startMockServer((req, res) => {
    res.writeHead(302, { Location: `${target.baseUrl}${req.url ?? '/'}` })
    res.end()
  })
  t.after(() => redirector.close())
  await assert.rejects(
    verifyGatewayModelForBenchmark({ gatewayUrl: redirector.baseUrl, model: 'lmstudio:m' }),
    /Redirects are not permitted/,
  )
  assert.deepEqual(targetRequests, [])
})

test('Benchmark CLI rejects non-loopback or malformed gateway overrides with exit code 2', () => {
  const env = { ...process.env, RAI_BENCHMARK_ALLOW_LIVE: 'true' }
  for (const gateway of [
    'http://example.com:8787',
    'http://user:pass@127.0.0.1:8787',
    'http://127.0.0.1:8787/api',
    'https://127.0.0.1:8787',
    'http://127.0.0.1:8787?x=1',
  ]) {
    const run = spawnSync(
      process.execPath,
      [
        cliPath,
        'run',
        '--model',
        'lmstudio:qwen/qwen3-14b',
        '--corpus',
        corpusDir,
        '--gateway',
        gateway,
        '--confirm-live',
      ],
      { env, encoding: 'utf8', timeout: 15000 },
    )
    assert.equal(run.status, 2, `${gateway}: ${run.stderr}`)
    assert.match(run.stderr, /Invalid --gateway override/)
  }
  const plan = spawnSync(
    process.execPath,
    [cliPath, 'plan', '--model', 'lmstudio:qwen/qwen3-14b', '--corpus', corpusDir, '--gateway', 'http://example.com:8787'],
    { env, encoding: 'utf8', timeout: 15000 },
  )
  assert.equal(plan.status, 2)
  assert.match(plan.stderr, /Invalid --gateway override/)
})

test('Runner keeps custom coding deterministic cases and unknown graders in NEEDS_REVIEW without undefined counts', async () => {
  const coding = loaded.cases.find((benchmarkCase) => benchmarkCase.category === 'coding')
  const logic = loaded.cases.find((benchmarkCase) => benchmarkCase.category === 'logic')
  assert.ok(coding && logic)
  const customBase = JSON.parse(JSON.stringify(coding)) as Record<string, unknown>
  delete customBase.rubric
  delete customBase.grader
  const customCoding = {
    ...customBase,
    gradingMode: 'deterministic',
    grader: { type: 'must_include_all', phrases: ['sumEven'] },
  } as unknown as BenchmarkCase
  const forgedLogic = {
    ...logic,
    gradingMode: 'deterministic',
    grader: { type: 'unsupported_fixture' },
  } as unknown as BenchmarkCase
  delete (forgedLogic as { rubric?: unknown }).rubric
  let executorCalls = 0
  const executor: BenchmarkRunExecutor = {
    async execute() {
      executorCalls += 1
      return {
        output: 'function sumEven(numbers) { return 0 }',
        technicalStatus: 'completed',
        finishReason: 'stop',
        truncated: false,
        errorCode: null,
      }
    },
  }
  const summary = await runBenchmark({ cases: [customCoding, forgedLogic], model: 'ollama:mock', executor })
  assert.equal(summary.results.length, 2)
 // Invalid/forged cases are rejected by execution-boundary validation before any dispatch.
  assert.equal(summary.results[0].status, 'ERROR')
  assert.equal(summary.results[1].status, 'ERROR')
  assert.match(summary.results[0].rationale, /rejected by validation/i)
  assert.equal(summary.results[0].caseDigest, '')
  assert.equal(executorCalls, 0)
  assert.equal(summary.counts.PASS, 0)
  assert.equal(summary.counts.FAIL, 0)
  assert.equal(summary.counts.NEEDS_REVIEW, 0)
  assert.equal(summary.counts.ERROR, 2)
  assert.equal(Object.keys(summary.counts).length, 6)
  assert.equal('undefined' in summary.counts, false)
  assert.equal(JSON.stringify(summary.counts).includes('undefined'), false)
})

test('Benchmark CLI plan rejects custom coding deterministic corpus with a clear error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rai-cli-custom-coding-'))
  try {
    const coding = loaded.cases.find((benchmarkCase) => benchmarkCase.category === 'coding')
    assert.ok(coding)
    const customBase = JSON.parse(JSON.stringify(coding)) as Record<string, unknown>
    delete customBase.rubric
    delete customBase.grader
    writeFileSync(
      join(dir, 'case.json'),
      JSON.stringify({
        ...customBase,
        caseId: 'custom-coding-deterministic-01',
        gradingMode: 'deterministic',
        grader: { type: 'exact', expected: 'function sumEven() { return 0 }' },
      }),
    )
    const env = { ...process.env }
    delete env.RAI_BENCHMARK_ALLOW_LIVE
    const result = spawnSync(
      process.execPath,
      [cliPath, 'plan', '--model', 'ollama:mock', '--corpus', dir],
      { env, encoding: 'utf8', timeout: 15000 },
    )
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Corpus validation failed/)
    assert.match(result.stderr, /Coding-category cases must use gradingMode "human"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Relabelled trusted coding case is rejected at execution boundary with zero dispatch', async () => {
  const coding = loaded.cases.find((benchmarkCase) => benchmarkCase.category === 'coding')
  const logic = loaded.cases.find((benchmarkCase) => benchmarkCase.category === 'logic')
  assert.ok(coding && logic)
  const relabelled = {
    ...JSON.parse(JSON.stringify(coding)),
    category: 'logic',
    gradingMode: 'deterministic',
    grader: { type: 'must_include_all', phrases: ['sumEven'] },
  } as unknown as BenchmarkCase
  delete (relabelled as { rubric?: unknown }).rubric
  let calls = 0
  const executor: BenchmarkRunExecutor = {
    async execute() {
      calls += 1
      return {
        output: 'function sumEven(numbers) { return 0 }',
        technicalStatus: 'completed',
        finishReason: 'stop',
        truncated: false,
        errorCode: null,
      }
    },
  }
  const summary = await runBenchmark({ cases: [relabelled], model: 'ollama:mock', executor })
  assert.equal(calls, 0)
  assert.equal(summary.results[0].status, 'ERROR')
  assert.equal(summary.counts.PASS, 0)
  assert.equal(summary.counts.FAIL, 0)
  assert.match(summary.results[0].rationale, /conflicts with the trusted repository corpus definition/)
})

test('Valid runner results are bound to trusted case digests and genuine deterministic grading still passes', async () => {
  const coding = loaded.cases.find((benchmarkCase) => benchmarkCase.caseId === 'en-coding-sumeven-01')
  const logic = loaded.cases.find((benchmarkCase) => benchmarkCase.caseId === 'en-logic-series-01')
  assert.ok(coding && logic)
  const executor: BenchmarkRunExecutor = {
    async execute(request) {
      return {
        output: request.case.caseId === 'en-logic-series-01' ? '42' : 'function sumEven(numbers) { return 0 }',
        technicalStatus: 'completed',
        finishReason: 'stop',
        truncated: false,
        errorCode: null,
      }
    },
  }
  const summary = await runBenchmark({ cases: [coding, logic], model: 'ollama:mock', executor })
  assert.equal(summary.results.length, 2)
  const codingResult = summary.results.find((result) => result.caseId === 'en-coding-sumeven-01')
  const logicResult = summary.results.find((result) => result.caseId === 'en-logic-series-01')
  assert.ok(codingResult && logicResult)
  assert.equal(codingResult.status, 'NEEDS_REVIEW')
  assert.equal(logicResult.status, 'PASS')
  assert.equal(summary.counts.PASS, 1)
  assert.equal(summary.counts.NEEDS_REVIEW, 1)
  assert.match(codingResult.caseDigest, /^[0-9a-f]{64}$/)
  assert.match(logicResult.caseDigest, /^[0-9a-f]{64}$/)
  assert.notEqual(codingResult.caseDigest, logicResult.caseDigest)
  assert.equal(codingResult.corpusVersion, '0.1')
  assert.equal(logicResult.corpusVersion, '0.1')
})

test('Runner isolates malformed grader discriminators as per-case ERROR without throwing', async () => {
  const coding = loaded.cases.find((benchmarkCase) => benchmarkCase.category === 'coding')
  const logic = loaded.cases.find((benchmarkCase) => benchmarkCase.category === 'logic')
  assert.ok(coding && logic)
  const toxic = {
    ...JSON.parse(JSON.stringify(logic)),
    caseId: 'custom-toxic-grader-01',
    gradingMode: 'deterministic',
    grader: { type: { toString: null } },
  } as unknown as BenchmarkCase
  delete (toxic as { rubric?: unknown }).rubric
  let calls = 0
  const executor: BenchmarkRunExecutor = {
    async execute() {
      calls += 1
      return { output: '42', technicalStatus: 'completed', finishReason: 'stop', truncated: false, errorCode: null }
    },
  }
  const summary = await runBenchmark({ cases: [toxic, logic], model: 'ollama:mock', executor })
  assert.equal(summary.results.length, 2)
  assert.equal(summary.results[0].status, 'ERROR')
  assert.match(summary.results[0].rationale, /grader\.type must be a string/)
  assert.equal(summary.results[1].status, 'PASS')
  assert.equal(calls, 1)
  assert.equal(summary.counts.ERROR, 1)
  assert.equal(summary.counts.PASS, 1)
})

test('Astra benchmark executor never reflects gateway messages or arbitrary error codes', async t => {
  const marker = 'SENSITIVE_ERROR_FIXTURE'
  for (const sse of [true, false]) {
    for (const code of ['model_not_ready', marker]) {
      const server = await startMockServer((_req, res) => {
        const body = JSON.stringify({error: {code, message: marker}})
        res.writeHead(sse ? 200 : 409, {'Content-Type':sse ? 'text/event-stream' : 'application/json'})
        res.end(sse ? `event: error\ndata: ${body}\n\n` : body)
      })
      t.after(server.close)
      const summary = await runBenchmark({ cases: [threeCases[0]], model: 'ollama:mock', executor: createGatewayExecutor(server.baseUrl) })
      assert.equal(summary.status, 'failed')
      assert.equal(summary.results[0].status, 'ERROR')
      if (code !== marker) assert.equal(summary.results[0].errorCode, code)
      assert.equal(JSON.stringify(summary).includes(marker), false)
    }
  }
})
