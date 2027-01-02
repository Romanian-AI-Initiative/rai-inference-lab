import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createGatewayExecutor } from '../benchmarks/cli.ts'
import { loadCorpusDirectory } from '../benchmarks/lib/caseSchema.ts'
import { runBenchmark } from '../benchmarks/lib/runner.ts'
import { buildReportHtml } from '../server/export.ts'
import { buildRunRecord, captureHardwareSnapshot } from '../server/runRecord.ts'
import { startMockServer } from './helpers.ts'

const logicCase = loadCorpusDirectory('benchmarks/cases/v0.1').cases.find(
  (entry) => entry.caseId === 'ro-logic-series-01',
)!
const { temperature, topP, seed } = logicCase.parameters
const maxTokens = logicCase.maxOutputTokens

/** Runs one case on a mock gateway and builds the record the real gateway would save for it. */
async function runCase(t: TestContext, mode: 'chat' | 'completion', revision = 'rev-1') {
  const kind = mode === 'completion' ? 'completion' : 'lab'
  const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(
      frame('start', {
        runId: 'run-1', kind, provider: 'ollama', model: 'ollama:base', revision,
        params: { temperature, topP, maxTokens, seed },
      }) +
        frame('delta', { text: '42' }) +
        frame('done', { finishReason: 'stop', truncated: false, outcome: 'final-answer' }),
    )
  })
  t.after(() => server.close())
  const summary = await runBenchmark({
    cases: [logicCase],
    model: 'ollama:base',
    executor: createGatewayExecutor(server.baseUrl, mode, 'rev-1'),
  })
  const at = '2027-01-02T00:00:00.000Z'
  const record = buildRunRecord({
    runId: 'run-1', recordedAt: at, startedAt: at, completedAt: at, kind,
    error: null, cancelled: false, finishReason: 'stop', truncated: false, outcome: 'final-answer',
    provider: { id: 'ollama', version: null },
    model: {
      id: 'ollama:base', rawId: 'base', provider: 'ollama', quantisation: null,
      loadedContextLength: null, maxContextLength: null, engine: null, providerVersion: null, resident: null,
    },
    generation: { temperature, topP, maxTokens, seed: seed ?? null, reasoning: 'provider-default' },
    limits: { maxOutputTokens: 4096, defaultMaxTokens: 1024, requireResidentModel: false },
    promptText: kind === 'completion' ? logicCase.prompt : `user:${logicCase.prompt}`,
    outputText: '42', includePromptText: false, telemetry: null,
    hardware: captureHardwareSnapshot(),
    software: { gatewayVersion: 'test', nodeVersion: process.version, gitCommit: null },
  })
  return { row: summary.results[0], record, grading: summary.results }
}

test('control: a chat PASS exports with its run record', async (t) => {
  const { row, record, grading } = await runCase(t, 'chat')
  assert.equal(row.status, 'PASS')
  assert.doesNotThrow(() => buildReportHtml([record], { grading }))
})

test('bug 1: a completion PASS exports with its run record', async (t) => {
  const { row, record, grading } = await runCase(t, 'completion')
  assert.equal(row.status, 'PASS')
  assert.doesNotThrow(() => buildReportHtml([record], { grading }))
})

test('bug 2: a client-rejected completion run does not block export', async (t) => {
  const { row, record, grading } = await runCase(t, 'completion', 'rev-2')
  assert.equal(row.errorCode, 'metadata_mismatch')
  assert.doesNotThrow(() => buildReportHtml([record], { grading }))
})
