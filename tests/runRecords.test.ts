import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { compareRuns } from '../server/comparison.ts'
import {
  buildPromptMetadata,
  buildRunRecord,
  captureHardwareSnapshot,
  deriveRunStatus,
  sha256Hex,
  validateRunRecord,
  type RunRecord,
} from '../server/runRecord.ts'
import { RUN_STORE_FILENAME, RunRecordStore, resolveDefaultRunDataDir } from '../server/runStore.ts'
import type { TelemetryBundle } from '../server/telemetry.ts'

function sampleTelemetry(overrides: Partial<TelemetryBundle> = {}): TelemetryBundle {
  return {
    timeToFirstTokenMs: { value: 200, unit: 'ms', provenance: 'measured' },
    totalLatencyMs: { value: 1200, unit: 'ms', provenance: 'measured' },
    outputTokens: { value: 29, unit: 'tokens', provenance: 'provider-reported' },
    tokensPerSecond: { value: 107.31, unit: 'tok/s', provenance: 'provider-reported' },
    gpuMemoryMb: { value: null, unit: 'MB', provenance: 'unavailable' },
    gpuAdapterMemory: {
      baselineMb: null,
      peakMb: null,
      postMb: null,
      provenance: 'unavailable',
      note: 'GPU adapter memory sampling is disabled or unavailable.',
    },
    ...overrides,
  }
}

function sampleRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  const prompt = 'user:Hello'
  const output = 'Hello world'
  return {
    schemaVersion: 1,
    runId: '11111111-1111-4111-8111-111111111111',
    recordedAt: '2026-12-29T00:00:00.000Z',
    startedAt: '2026-12-29T00:00:00.000Z',
    completedAt: '2026-12-29T00:00:01.000Z',
    kind: 'lab',
    status: 'completed',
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
    prompt: { redacted: true, sha256: sha256Hex(prompt), characters: prompt.length },
    output: { sha256: sha256Hex(output), characters: output.length },
    telemetry: sampleTelemetry(),
    error: null,
    hardware: captureHardwareSnapshot(),
    software: { gatewayVersion: '0.1.0', nodeVersion: process.version, gitCommit: null },
    ...overrides,
  }
}

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'rai-runs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('validateRunRecord accepts a well-formed record and rejects malformed or reasoning-bearing ones', () => {
  const valid = sampleRecord()
  const accepted = validateRunRecord(valid)
  assert.equal(accepted.ok, true)

  const reject = (input: unknown, pattern: RegExp): void => {
    const result = validateRunRecord(input)
    assert.equal(result.ok, false, String(pattern))
    if (!result.ok) assert.ok(result.errors.some((message) => pattern.test(message)), JSON.stringify(result.errors))
  }
  reject(null, /JSON object/)
  reject({ ...valid, schemaVersion: 2 }, /schemaVersion/)
  reject({ ...valid, runId: '' }, /runId/)
  reject({ ...valid, status: 'done' }, /status is invalid/)
  reject({ ...valid, finishReason: 'mystery' }, /finishReason/)
  reject({ ...valid, truncated: 'no' }, /truncated/)
  reject({ ...valid, reasoningText: 'secret chain of thought' }, /reasoning field: reasoningText/)
  reject({ ...valid, thinking: 'secret' }, /reasoning field: thinking/)
  reject({ ...valid, prompt: { redacted: true, sha256: sha256Hex('x'), characters: 1, text: 'leaked' } }, /Redacted prompts must not include prompt text/)
  reject({ ...valid, prompt: { redacted: false, sha256: sha256Hex('x'), characters: 1 } }, /Unredacted prompts must include prompt text/)
  reject({ ...valid, prompt: { redacted: true, sha256: 'not-a-hash', characters: 1 } }, /prompt.sha256/)
  reject({ ...valid, telemetry: 'bad' }, /telemetry/)
  reject({ ...valid, error: { code: 'x' } }, /error must be/)
  reject({ ...valid, model: { ...valid.model, quantisation: 5 } }, /model.quantisation/)
  reject({ ...valid, generation: { ...valid.generation, reasoning: 'maybe' } }, /generation.reasoning/)
})

test('deriveRunStatus distinguishes completed, truncated, incomplete, no-answer, cancelled and failed', () => {
  assert.equal(deriveRunStatus({ error: false, cancelled: false, finishReason: 'stop', truncated: false, outcome: 'final-answer' }), 'completed')
  assert.equal(deriveRunStatus({ error: false, cancelled: false, finishReason: 'length', truncated: true, outcome: 'final-answer' }), 'truncated')
  assert.equal(deriveRunStatus({ error: false, cancelled: false, finishReason: 'content_filter', truncated: false, outcome: 'final-answer' }), 'incomplete')
  assert.equal(deriveRunStatus({ error: false, cancelled: false, finishReason: 'length', truncated: true, outcome: 'no-final-answer' }), 'no-answer')
  assert.equal(deriveRunStatus({ error: false, cancelled: true, finishReason: null, truncated: false, outcome: null }), 'cancelled')
  assert.equal(deriveRunStatus({ error: true, cancelled: false, finishReason: null, truncated: false, outcome: null }), 'failed')
})

test('prompt metadata is redacted by default and includes text only when explicitly enabled', () => {
  const redacted = buildPromptMetadata('prompt text', false)
  assert.deepEqual(redacted, { redacted: true, sha256: sha256Hex('prompt text'), characters: 11 })
  assert.equal('text' in redacted, false)
  const included = buildPromptMetadata('prompt text', true)
  assert.equal(included.redacted, false)
  assert.equal(included.text, 'prompt text')
  assert.equal(included.sha256, sha256Hex('prompt text'))
})

test('buildRunRecord derives status, redacts prompts and never contains reasoning fields', () => {
  const promptText = 'user:Hello mock provider'
  const outputText = 'Hello from mock'
  const record = buildRunRecord({
    runId: 'run-1',
    recordedAt: '2026-12-29T00:00:01.000Z',
    startedAt: '2026-12-29T00:00:00.000Z',
    completedAt: '2026-12-29T00:00:01.000Z',
    kind: 'chat',
    error: null,
    cancelled: false,
    finishReason: 'length',
    truncated: true,
    outcome: 'final-answer',
    provider: { id: 'ollama', version: '0.40.26' },
    model: {
      id: 'ollama:mock-chat:latest',
      rawId: 'mock-chat:latest',
      provider: 'ollama',
      quantisation: 'BF16',
      loadedContextLength: 4096,
      maxContextLength: 524288,
      engine: 'llamacpp',
      providerVersion: '0.40.26',
      resident: true,
    },
    generation: { temperature: 0.2, topP: 0.5, maxTokens: 128, seed: 7, reasoning: 'provider-default' },
    limits: { maxOutputTokens: 256, defaultMaxTokens: 128, requireResidentModel: true },
    promptText,
    outputText,
    includePromptText: false,
    telemetry: sampleTelemetry(),
    hardware: captureHardwareSnapshot(),
    software: { gatewayVersion: '0.1.0', nodeVersion: process.version, gitCommit: null },
  })
  assert.equal(record.status, 'truncated')
  assert.equal(record.truncated, true)
  assert.equal(record.prompt.redacted, true)
  assert.equal(record.prompt.sha256, sha256Hex(promptText))
  assert.equal(record.output.sha256, sha256Hex(outputText))
  const serialised = JSON.stringify(record)
  assert.equal(serialised.includes(promptText), false)
  assert.equal(serialised.includes(outputText), false)
  assert.equal(/reasoningText|reasoning_content|thinking/.test(serialised), false)
  assert.equal(validateRunRecord(record).ok, true)
})

test('RunRecordStore appends, filters, reads, deletes, prunes and clears atomically', async (t) => {
  const dir = tempDir(t)
  const store = new RunRecordStore(dir)
  assert.equal(resolveDefaultRunDataDir({ RAI_GATEWAY_DATA_DIR: dir }), dir)
  assert.match(resolveDefaultRunDataDir({}), /\.rai-inference-lab$/)

  const first = sampleRecord({ runId: 'run-1' })
  const second = sampleRecord({ runId: 'run-2', status: 'truncated', truncated: true, finishReason: 'length' })
  const third = sampleRecord({ runId: 'run-3', status: 'failed', finishReason: null, outcome: null, telemetry: null })
  await Promise.all([store.append(first), store.append(second), store.append(third)])

  const all = await store.list()
  assert.equal(all.errors.length, 0)
  assert.equal(all.total, 3)
  assert.deepEqual(all.records.map((record) => record.runId), ['run-3', 'run-2', 'run-1'])

  assert.deepEqual((await store.list({ status: 'truncated' })).records.map((r) => r.runId), ['run-2'])
  assert.deepEqual((await store.list({ kind: 'lab' })).records.length, 3)
  assert.deepEqual((await store.list({ kind: 'chat' })).records.length, 0)
  assert.equal((await store.list({ limit: 1 })).records.length, 1)
  assert.equal((await store.list({ limit: 1 })).total, 3)
  assert.deepEqual((await store.list({ model: 'lmstudio:qwen/qwen3-14b' })).total, 3)
  assert.equal((await store.get('run-2'))?.status, 'truncated')
  assert.equal(await store.get('missing'), null)

  assert.equal(await store.delete('run-2'), true)
  assert.equal(await store.delete('run-2'), false)
  assert.equal((await store.list()).total, 2)
  assert.equal((await store.readAll()).errors.length, 0)

  const pruned = await store.prune(1)
  assert.equal(pruned, 1)
  assert.deepEqual((await store.list()).records.map((r) => r.runId), ['run-3'])
  assert.equal(await store.prune(5), 0)

  assert.equal(await store.clear(), 1)
  assert.equal((await store.list()).total, 0)
  const files = readdirSync(dir).sort()
  assert.deepEqual(files, [RUN_STORE_FILENAME])
})

test('RunRecordStore rejects invalid records and reports corrupt lines without inventing records', async (t) => {
  const dir = tempDir(t)
  const store = new RunRecordStore(dir)
  await assert.rejects(store.append({ ...sampleRecord(), schemaVersion: 2 } as unknown as RunRecord), /Invalid run record/)
  await store.append(sampleRecord({ runId: 'good-1' }))
  writeFileSync(store.filePath, `${readFileSync(store.filePath, 'utf8')}not-json\n${JSON.stringify({ schemaVersion: 2 })}\n`)
  const result = await store.list()
  assert.equal(result.records.length, 1)
  assert.equal(result.records[0].runId, 'good-1')
  assert.equal(result.errors.length, 2)
  assert.match(result.errors[0], /invalid JSON/)
  assert.match(result.errors[1], /schemaVersion/)
})

test('compareRuns warns about non-comparable configurations and never fabricates missing metrics', () => {
  const a = sampleRecord({ runId: 'a' })
  const b = sampleRecord({ runId: 'b' })
  const identical = compareRuns([a, b])
  assert.equal(identical.comparable, true)
  assert.deepEqual(identical.warnings, [])
  assert.deepEqual(identical.differences, [])
  assert.equal(identical.metrics.find((metric) => metric.key === 'outputTokens')?.values[0].value, 29)

  const single = compareRuns([a])
  assert.equal(single.comparable, false)
  assert.match(single.warnings[0], /at least two runs/)

  const differentModel = compareRuns([
    a,
    sampleRecord({ runId: 'b', model: { ...b.model, id: 'ollama:other', quantisation: null, loadedContextLength: null } }),
  ])
  assert.equal(differentModel.comparable, false)
  assert.ok(differentModel.warnings.some((warning) => /Models differ/.test(warning)))
  assert.ok(differentModel.warnings.some((warning) => /Quantisation differs or is unknown/.test(warning)))
  assert.ok(differentModel.warnings.some((warning) => /Loaded context length differs or is unknown/.test(warning)))
  assert.ok(differentModel.differences.some((difference) => difference.field === 'model'))

  const differentParams = compareRuns([
    a,
    sampleRecord({ runId: 'b', generation: { ...b.generation, temperature: 0.2, maxTokens: 256, seed: 5 } }),
  ])
  assert.ok(differentParams.warnings.some((warning) => /Temperature differs/.test(warning)))
  assert.ok(differentParams.warnings.some((warning) => /Max output tokens differs/.test(warning)))
  assert.ok(differentParams.warnings.some((warning) => /Seed differs/.test(warning)))

  const truncated = compareRuns([a, sampleRecord({ runId: 'b', status: 'truncated', truncated: true })])
  assert.equal(truncated.comparable, false)
  assert.ok(truncated.warnings.some((warning) => /status "truncated"/.test(warning)))

  const noTelemetry = compareRuns([a, sampleRecord({ runId: 'b', telemetry: null })])
  assert.equal(noTelemetry.comparable, false)
  assert.ok(noTelemetry.warnings.some((warning) => /unavailable for run\(s\): b/.test(warning)))
  for (const metric of noTelemetry.metrics) {
    assert.equal(metric.values[1].value, null)
    assert.equal(metric.values[1].provenance, null)
  }
})
