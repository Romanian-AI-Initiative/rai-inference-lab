import assert from 'node:assert/strict'
import test from 'node:test'
import {
  filterRuns,
  formatProvenance,
  formatRunMetric,
  parseComparisonResponse,
  parseRunRecord,
  parseRunsResponse,
  RUN_STATUS_OPTIONS,
  statusLabel,
  statusTone,
  type ClientRunRecord,
} from '../src/lib/runRecords.ts'
import { modeFromHash, WORKSPACES } from '../src/lib/workspace.ts'

function wireRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    runId: 'run-abc-123',
    recordedAt: '2026-12-29T00:00:01.000Z',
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
    prompt: { redacted: true, sha256: 'a'.repeat(64), characters: 12 },
    output: { sha256: 'b'.repeat(64), characters: 34 },
    telemetry: {
      timeToFirstTokenMs: { value: 220.1, unit: 'ms', provenance: 'measured' },
      totalLatencyMs: { value: 4322.2, unit: 'ms', provenance: 'measured' },
      outputTokens: { value: 120, unit: 'tokens', provenance: 'provider-reported' },
      tokensPerSecond: { value: 29.25, unit: 'tok/s', provenance: 'gateway-derived', note: 'derived' },
      gpuMemoryMb: { value: null, unit: 'MB', provenance: 'unavailable' },
      gpuAdapterMemory: {
        baselineMb: null,
        peakMb: null,
        postMb: null,
        provenance: 'unavailable',
        note: 'GPU adapter memory sampling is disabled or unavailable.',
      },
    },
    error: null,
    hardware: { platform: 'win32', release: '10.0', arch: 'x64', cpuModel: 'CPU', totalMemoryBytes: 64 * 1024 ** 3 },
    software: { gatewayVersion: '0.1.0', nodeVersion: 'v24', gitCommit: null },
    ...overrides,
  }
}

test('workspace routing includes the Results workspace and keeps legacy hashes', () => {
  assert.equal(WORKSPACES.results.hash, '#/results')
  assert.equal(WORKSPACES.results.label, 'Results')
  assert.equal(modeFromHash('#/results'), 'results')
  assert.equal(modeFromHash('#/lab'), 'lab')
  assert.equal(modeFromHash('#/chat'), 'chat')
  assert.equal(modeFromHash(''), 'chat')
  assert.equal(modeFromHash('#/unknown'), 'chat')
})

test('parseRunRecord parses full records, tolerates legacy shapes and rejects malformed entries', () => {
  const full = parseRunRecord(wireRecord())
  assert.ok(full)
  assert.equal(full.runId, 'run-abc-123')
  assert.equal(full.status, 'completed')
  assert.equal(full.model.quantisation, 'Q4_K_M')
  assert.equal(full.model.loadedContextLength, 4096)
  assert.equal(full.generation.seed, null)
  assert.equal(full.telemetry?.outputTokens.value, 120)
  assert.equal(full.telemetry?.tokensPerSecond.provenance, 'gateway-derived')
  assert.equal(full.prompt.redacted, true)
  assert.equal(full.hardware.platform, 'win32')

  const legacy = parseRunRecord({
    runId: 'run-legacy',
    recordedAt: '2026-12-29T00:00:00Z',
    status: 'failed',
    model: { id: 'ollama:legacy' },
  })
  assert.ok(legacy)
  assert.equal(legacy.provider.id, 'unknown')
  assert.equal(legacy.model.quantisation, null)
  assert.equal(legacy.telemetry, null)
  assert.equal(legacy.error, null)
  assert.equal(legacy.prompt.redacted, true)
  assert.equal(legacy.generation.reasoning, 'unknown')
  assert.equal(legacy.truncated, false)

  const malformedTelemetry = parseRunRecord(
    wireRecord({ telemetry: { timeToFirstTokenMs: { value: 'fast', provenance: 'measured' } } }),
  )
  assert.ok(malformedTelemetry)
  assert.equal(malformedTelemetry.telemetry, null)

  assert.equal(parseRunRecord(null), null)
  assert.equal(parseRunRecord({}), null)
  assert.equal(parseRunRecord({ runId: '', recordedAt: 'x', status: 'completed', model: { id: 'm' } }), null)
  assert.equal(parseRunRecord({ runId: 'r', recordedAt: 'x', status: 'completed', model: {} }), null)
})

test('parseRunsResponse validates the envelope and filters invalid records', () => {
  const parsed = parseRunsResponse({
    schemaVersion: 1,
    recordingEnabled: true,
    total: 3,
    errors: ['line 2: bad', 7],
    runs: [wireRecord(), { bad: true }, wireRecord({ runId: 'run-2', status: 'truncated' })],
  })
  assert.ok(parsed)
  assert.equal(parsed.recordingEnabled, true)
  assert.equal(parsed.runs.length, 2)
  assert.equal(parsed.total, 3)
  assert.deepEqual(parsed.errors, ['line 2: bad'])

  const disabled = parseRunsResponse({ recordingEnabled: false, runs: [] })
  assert.ok(disabled)
  assert.equal(disabled.total, 0)

  assert.equal(parseRunsResponse(null), null)
  assert.equal(parseRunsResponse({ runs: [] }), null)
  assert.equal(parseRunsResponse({ recordingEnabled: true }), null)
})

test('filterRuns filters by status and model', () => {
  const base = parseRunRecord(wireRecord()) as ClientRunRecord
  const second = parseRunRecord(
    wireRecord({ runId: 'run-2', status: 'truncated', model: { id: 'ollama:other' } }),
  ) as ClientRunRecord
  const runs = [base, second]
  assert.equal(filterRuns(runs, {}).length, 2)
  assert.deepEqual(filterRuns(runs, { status: 'completed' }).map((run) => run.runId), ['run-abc-123'])
  assert.deepEqual(filterRuns(runs, { model: 'ollama:other' }).map((run) => run.runId), ['run-2'])
  assert.equal(filterRuns(runs, { status: 'failed', model: 'ollama:other' }).length, 0)
})

test('status labels/tones and metric formatting never fabricate zeros', () => {
  assert.equal(statusLabel('completed'), 'Completed')
  assert.equal(statusLabel('truncated'), 'Truncated')
  assert.equal(statusLabel('no-answer'), 'No final answer')
  assert.equal(statusLabel('cancelled'), 'Cancelled')
  assert.equal(statusLabel('incomplete'), 'Incomplete')
  assert.equal(statusLabel('failed'), 'Failed')
  assert.equal(statusTone('completed'), 'ok')
  assert.equal(statusTone('truncated'), 'warn')
  assert.equal(statusTone('failed'), 'error')
  assert.equal(statusTone('no-answer'), 'muted')
  assert.equal(RUN_STATUS_OPTIONS.length, 6)

  assert.equal(formatRunMetric(null, 'tokens'), 'Unavailable')
  assert.equal(formatRunMetric(Number.NaN, 'ms'), 'Unavailable')
  assert.equal(formatRunMetric(0, 'tokens'), '0 tokens')
  assert.equal(formatRunMetric(120, 'tokens'), '120 tokens')
  assert.equal(formatRunMetric(29.25, 'tok/s'), '29.25 tok/s')

  assert.equal(formatProvenance('measured'), 'Measured')
  assert.equal(formatProvenance('provider-reported'), 'Provider-reported')
  assert.equal(formatProvenance('gateway-derived'), 'Gateway-derived')
  assert.equal(formatProvenance('gateway-observed'), 'System counter')
  assert.equal(formatProvenance('unavailable'), 'Unavailable')
  assert.equal(formatProvenance(null), 'Unavailable')
})

test('parseComparisonResponse validates comparison payloads and rejects malformed shapes', () => {
  const valid = parseComparisonResponse({
    runIds: ['a', 'b'],
    comparable: false,
    warnings: ['Models differ between runs.', 3],
    differences: [{ field: 'model', values: [{ runId: 'a', value: 'm1' }, { runId: 'b', value: 'm2' }] }],
    metrics: [
      {
        key: 'outputTokens',
        label: 'Output tokens',
        unit: 'tokens',
        values: [
          { runId: 'a', value: 120, provenance: 'provider-reported', note: null },
          { runId: 'b', value: null, provenance: 'unavailable', note: 'not supplied' },
        ],
      },
    ],
  })
  assert.ok(valid)
  assert.equal(valid.comparable, false)
  assert.deepEqual(valid.warnings, ['Models differ between runs.'])
  assert.equal(valid.metrics.length, 1)
  assert.equal(valid.metrics[0].values[1].value, null)
  assert.equal(valid.differences[0].field, 'model')

  assert.equal(parseComparisonResponse(null), null)
  assert.equal(parseComparisonResponse({ metrics: [], warnings: [] }), null)
  assert.equal(parseComparisonResponse({ metrics: [{ key: 'x' }], warnings: [] }), null)
})
