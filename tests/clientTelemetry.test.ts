import assert from 'node:assert/strict'
import test from 'node:test'
import type { TelemetryBundle } from '../src/lib/inferenceClient.ts'
import {
  parseGatewayLimits,
  parseGatewayModel,
  resolveLabMaxTokensValue,
  resolveLabTokenLimits,
} from '../src/lib/gateway.ts'
import { describeCompletion, LENGTH_LIMIT_LABEL } from '../src/lib/runStatus.ts'
import {
  adapterMemoryDetail,
  buildTelemetryTiles,
  chatTelemetryItems,
  formatMetricValue,
  formatOutputTokens,
  provenanceChipLabel,
} from '../src/lib/telemetryDisplay.ts'

function makeBundle(overrides: Partial<TelemetryBundle> = {}): TelemetryBundle {
  return {
    timeToFirstTokenMs: { value: 200, unit: 'ms', provenance: 'measured' },
    totalLatencyMs: { value: 1200, unit: 'ms', provenance: 'measured' },
    outputTokens: { value: 29, unit: 'tokens', provenance: 'provider-reported' },
    tokensPerSecond: { value: 107.31, unit: 'tok/s', provenance: 'gateway-derived' },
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

test('Romanian telemetry uses decimal commas, token counts and honest completion states', () => {
  const bundle = makeBundle()
  assert.equal(formatOutputTokens(bundle, 'ro'), '29 de tokeni (raportat de furnizor)')
  assert.equal(formatMetricValue(107.31, 'tok/s', 'ro'), '107,31')
  assert.equal(buildTelemetryTiles(null, 'ro')[0].chip, 'Fără date')
  assert.match(describeCompletion('length', true, null, 'ro').label, /poate fi incomplet/)
  assert.match(describeCompletion('stop', false, 'no-final-answer', 'ro').label, /Fără răspuns final/)
  assert.match(describeCompletion('content_filter', false, null, 'ro').label, /filtru de conținut/)
})

const observedMemory = {
  baselineMb: 5704,
  peakMb: 8245,
  postMb: 8100,
  provenance: 'gateway-observed' as const,
  note: 'Whole-adapter dedicated GPU memory observed on Windows via system performance counters; includes all GPU consumers and is not model-specific VRAM.',
}

test('parseGatewayLimits accepts valid server limits including small approved caps and rejects malformed limits', () => {
  assert.deepEqual(parseGatewayLimits({ maxOutputTokens: 256, defaultMaxTokens: 128 }), {
    maxOutputTokens: 256,
    defaultMaxTokens: 128,
  })
  assert.deepEqual(parseGatewayLimits({ maxOutputTokens: 4096, defaultMaxTokens: 1024 }), {
    maxOutputTokens: 4096,
    defaultMaxTokens: 1024,
  })
  assert.deepEqual(parseGatewayLimits({ maxOutputTokens: 32, defaultMaxTokens: 32, maxPrefixBytes: 512 }), {
    maxOutputTokens: 32,
    defaultMaxTokens: 32,
    maxPrefixBytes: 512,
  })
  assert.deepEqual(parseGatewayLimits({ maxOutputTokens: 64, defaultMaxTokens: 64 }), {
    maxOutputTokens: 64,
    defaultMaxTokens: 64,
  })
  for (const invalid of [
    undefined,
    null,
    'x',
    {},
    { maxOutputTokens: 0, defaultMaxTokens: 1 },
    { maxOutputTokens: -1, defaultMaxTokens: 1 },
    { maxOutputTokens: 5000, defaultMaxTokens: 1 },
    { maxOutputTokens: 256, defaultMaxTokens: 512 },
    { maxOutputTokens: 256, defaultMaxTokens: 1.5 },
    { maxOutputTokens: '256', defaultMaxTokens: '128' },
  ]) {
    assert.equal(parseGatewayLimits(invalid), null)
  }
})

test('resolveLabTokenLimits aligns arbitrary ceilings/defaults and falls back defensively', () => {
  assert.deepEqual(resolveLabTokenLimits(null), { min: 128, max: 4096, step: 128, default: 1024 })
  assert.deepEqual(resolveLabTokenLimits({ maxOutputTokens: 256, defaultMaxTokens: 128 }), {
    min: 128,
    max: 256,
    step: 128,
    default: 128,
  })
  assert.deepEqual(resolveLabTokenLimits({ maxOutputTokens: 512, defaultMaxTokens: 128 }), {
    min: 128,
    max: 512,
    step: 128,
    default: 128,
  })
 // Non-step-aligned ceiling/default cases from review F4.
  assert.deepEqual(resolveLabTokenLimits({ maxOutputTokens: 200, defaultMaxTokens: 150 }), {
    min: 128,
    max: 200,
    step: 8,
    default: 144,
  })
  assert.deepEqual(resolveLabTokenLimits({ maxOutputTokens: 300, defaultMaxTokens: 200 }), {
    min: 128,
    max: 300,
    step: 4,
    default: 200,
  })
  assert.deepEqual(resolveLabTokenLimits({ maxOutputTokens: 300, defaultMaxTokens: 64 }), {
    min: 128,
    max: 300,
    step: 4,
    default: 128,
  })
  assert.deepEqual(resolveLabTokenLimits({ maxOutputTokens: 2048, defaultMaxTokens: 256 }), {
    min: 128,
    max: 2048,
    step: 128,
    default: 256,
  })
  assert.deepEqual(resolveLabTokenLimits({ maxOutputTokens: 128, defaultMaxTokens: 64 }), {
    min: 128,
    max: 128,
    step: 128,
    default: 128,
  })
  assert.deepEqual(resolveLabTokenLimits({ maxOutputTokens: 4096, defaultMaxTokens: 1024 }), {
    min: 128,
    max: 4096,
    step: 128,
    default: 1024,
  })
 // Small valid server ceilings (for example the approved 32-token cap) are honored exactly.
  assert.deepEqual(resolveLabTokenLimits({ maxOutputTokens: 32, defaultMaxTokens: 32 }), {
    min: 1,
    max: 32,
    step: 1,
    default: 32,
  })
  assert.deepEqual(resolveLabTokenLimits({ maxOutputTokens: 64, defaultMaxTokens: 64 }), {
    min: 1,
    max: 64,
    step: 1,
    default: 64,
  })
  assert.deepEqual(resolveLabTokenLimits({ maxOutputTokens: Number.NaN, defaultMaxTokens: 128 }), {
    min: 128,
    max: 4096,
    step: 128,
    default: 1024,
  })
})

test('resolveLabMaxTokensValue uses explicit touched state and aligns to the slider', () => {
 // Untouched: server default wins.
  assert.equal(resolveLabMaxTokensValue(1024, { maxOutputTokens: 256, defaultMaxTokens: 128 }, false), 128)
  assert.equal(resolveLabMaxTokensValue(1024, { maxOutputTokens: 2048, defaultMaxTokens: 256 }, false), 256)
 // Touched: the user's selection remains selectable, including exactly 1,024 (F3).
  assert.equal(resolveLabMaxTokensValue(1024, { maxOutputTokens: 2048, defaultMaxTokens: 256 }, true), 1024)
  assert.equal(resolveLabMaxTokensValue(256, { maxOutputTokens: 256, defaultMaxTokens: 128 }, true), 256)
  assert.equal(resolveLabMaxTokensValue(1024, { maxOutputTokens: 256, defaultMaxTokens: 128 }, true), 256)
  assert.equal(resolveLabMaxTokensValue(1024, { maxOutputTokens: 300, defaultMaxTokens: 200 }, true), 300)
  assert.equal(resolveLabMaxTokensValue(1024, { maxOutputTokens: 200, defaultMaxTokens: 150 }, true), 200)
  assert.equal(resolveLabMaxTokensValue(150, { maxOutputTokens: 200, defaultMaxTokens: 150 }, true), 152)
  assert.equal(resolveLabMaxTokensValue(64, { maxOutputTokens: 256, defaultMaxTokens: 128 }, true), 128)
  assert.equal(resolveLabMaxTokensValue(Number.NaN, { maxOutputTokens: 256, defaultMaxTokens: 128 }, true), 128)
 // Offline / legacy gateway (limits null): stored value preserved within client bounds.
  assert.equal(resolveLabMaxTokensValue(1024, null, false), 1024)
  assert.equal(resolveLabMaxTokensValue(256, null, true), 256)
  assert.equal(resolveLabMaxTokensValue(9999, null, true), 4096)
 // Small valid ceilings are honored; NaN limits still fall back defensively.
  assert.equal(resolveLabMaxTokensValue(1024, { maxOutputTokens: 64, defaultMaxTokens: 64 }, false), 64)
  assert.equal(resolveLabMaxTokensValue(1024, { maxOutputTokens: 64, defaultMaxTokens: 64 }, true), 64)
  assert.equal(resolveLabMaxTokensValue(1024, { maxOutputTokens: Number.NaN, defaultMaxTokens: 128 }, false), 1024)
})

test('provenance labels distinguish measured, provider, derived, observed and unavailable', () => {
  assert.equal(provenanceChipLabel('measured'), 'Measured')
  assert.equal(provenanceChipLabel('provider-reported'), 'Provider-reported')
  assert.equal(provenanceChipLabel('gateway-derived'), 'Gateway-derived')
  assert.equal(provenanceChipLabel('gateway-observed'), 'System counter')
  assert.equal(provenanceChipLabel('unavailable'), 'Unavailable')
})

test('metric formatting keeps units clear', () => {
  assert.equal(formatMetricValue(107.314, 'tok/s'), '107.31')
  assert.equal(formatMetricValue(8245.4, 'MB'), '8,245')
  assert.equal(formatMetricValue(29, 'tokens'), '29')
  assert.equal(formatMetricValue(6485.84, 'ms'), '6485.8')
  assert.equal(formatMetricValue(87198, 'ms'), '87198')
})

test('chatTelemetryItems lists only available values with explicit provenance', () => {
  const observed = chatTelemetryItems(makeBundle({ gpuAdapterMemory: observedMemory }))
  assert.deepEqual(observed, [
    '29 tokens (provider-reported)',
    '107.31 tok/s (gateway-derived)',
    'TTFT 200 ms (measured)',
    'Total 1200 ms (measured)',
    'Adapter memory peak 8,245 MB (system counter, whole-adapter)',
  ])

  const minimal = chatTelemetryItems(
    makeBundle({
      outputTokens: { value: null, unit: 'tokens', provenance: 'unavailable' },
      tokensPerSecond: { value: null, unit: 'tok/s', provenance: 'unavailable' },
      timeToFirstTokenMs: { value: null, unit: 'ms', provenance: 'unavailable' },
      totalLatencyMs: { value: 32917, unit: 'ms', provenance: 'measured' },
    }),
  )
  assert.deepEqual(minimal, ['Total 32917 ms (measured)'])
})

test('formatOutputTokens returns provider-labelled tokens or null', () => {
  assert.equal(formatOutputTokens(makeBundle()), '29 tokens (provider-reported)')
  assert.equal(
    formatOutputTokens(makeBundle({ outputTokens: { value: null, unit: 'tokens', provenance: 'unavailable' } })),
    null,
  )
})

test('buildTelemetryTiles shows derived throughput and whole-adapter memory with explicit provenance', () => {
  const tiles = buildTelemetryTiles(makeBundle({ gpuAdapterMemory: observedMemory }))
  assert.equal(tiles.length, 4)
  assert.deepEqual(tiles[0], {
    key: 'tokensPerSecond',
    label: 'Throughput',
    value: '107.31',
    unit: 'tok/s',
    chip: 'Gateway-derived',
    tone: 'derived',
    ariaLabel: 'Throughput: 107.31 tok/s, gateway-derived',
  })
  assert.equal(tiles[1].chip, 'Measured')
  assert.equal(tiles[1].value, '200')
  assert.equal(tiles[2].value, '1200')
  assert.equal(tiles[2].chip, 'Measured')
  assert.equal(tiles[3].label, 'Adapter memory')
  assert.equal(tiles[3].value, '8,245')
  assert.equal(tiles[3].unit, 'MB')
  assert.equal(tiles[3].chip, 'System counter')
  assert.equal(tiles[3].tone, 'observed')
  assert.equal(
    tiles[3].ariaLabel,
    'Adapter memory: peak 8,245 MB (whole-adapter; baseline 5,704 MB, post 8,100 MB), system counter',
  )
  assert.equal(tiles[3].ariaLabel.toLowerCase().includes('vram'), false)
})

test('buildTelemetryTiles keeps approved placeholders when no telemetry is available', () => {
  const tiles = buildTelemetryTiles(null)
  assert.deepEqual(tiles.map((tile) => [tile.label, tile.value, tile.unit, tile.chip]), [
    ['Throughput', '—', 'tok/s', 'Unavailable'],
    ['Time to first token', '—', 'ms', 'Unavailable'],
    ['Total latency', '—', 'ms', 'Unavailable'],
    ['Memory', '—', 'GB', 'Unavailable'],
  ])
  assert.deepEqual(tiles.map((tile) => tile.ariaLabel), [
    'Throughput: unavailable',
    'Time to first token: unavailable',
    'Total latency: unavailable',
    'Memory: unavailable',
  ])
  assert.equal(tiles.every((tile) => tile.tone === 'muted'), true)

  const unavailableMemory = buildTelemetryTiles(makeBundle())
  assert.equal(unavailableMemory[3].label, 'Memory')
  assert.equal(unavailableMemory[3].value, '—')
  assert.equal(unavailableMemory[3].unit, 'GB')
  assert.equal(unavailableMemory[3].chip, 'Unavailable')
})

test('provider-reported memory takes precedence over adapter memory when present', () => {
  const tiles = buildTelemetryTiles(
    makeBundle({
      gpuMemoryMb: { value: 512, unit: 'MB', provenance: 'provider-reported' },
      gpuAdapterMemory: observedMemory,
    }),
  )
  assert.equal(tiles[3].label, 'Memory')
  assert.equal(tiles[3].value, '512')
  assert.equal(tiles[3].chip, 'Provider-reported')
  assert.equal(tiles[3].tone, 'provider')
})

test('adapterMemoryDetail describes baseline, peak and post as whole-adapter, not model VRAM', () => {
  const detail = adapterMemoryDetail(makeBundle({ gpuAdapterMemory: observedMemory }))
  assert.ok(detail !== null)
  assert.match(detail, /whole-adapter dedicated GPU memory/)
  assert.match(detail, /baseline 5,704 MB → observed peak 8,245 MB → post 8,100 MB/)
  assert.match(detail, /not model-specific VRAM/)
  assert.equal(adapterMemoryDetail(makeBundle()), null)
})

test('parseGatewayModel carries verified metadata and defaults legacy fields to null', () => {
  const full = parseGatewayModel({
    id: 'lmstudio:qwen/qwen3-14b',
    label: 'qwen/qwen3-14b',
    provider: 'lmstudio',
    availability: 'ready',
    resident: true,
    loadedContextLength: 4096,
    maxContextLength: 32768,
    quantisation: 'Q4_K_M',
    engine: 'llama.cpp',
    reasoning: { allowedOptions: ['off', 'on'], default: 'on' },
    providerVersion: '0.4.32',
    capabilities: { chat: true, streaming: true, vision: false, tools: true, contextWindow: 32768 },
  })
  assert.ok(full)
  assert.equal(full.resident, true)
  assert.equal(full.loadedContextLength, 4096)
  assert.equal(full.maxContextLength, 32768)
  assert.equal(full.quantisation, 'Q4_K_M')
  assert.equal(full.engine, 'llama.cpp')
  assert.deepEqual(full.reasoning, { allowedOptions: ['off', 'on'], default: 'on' })
  assert.equal(full.providerVersion, '0.4.32')

  const legacy = parseGatewayModel({
    id: 'ollama:legacy',
    label: 'legacy',
    provider: 'ollama',
    availability: 'listed',
    capabilities: { chat: true, streaming: true },
  })
  assert.ok(legacy)
  assert.equal(legacy.resident, null)
  assert.equal(legacy.loadedContextLength, null)
  assert.equal(legacy.maxContextLength, null)
  assert.equal(legacy.quantisation, null)
  assert.equal(legacy.engine, null)
  assert.equal(legacy.reasoning, null)
  assert.equal(legacy.providerVersion, null)

  const malformed = parseGatewayModel({
    id: 'ollama:bad-meta',
    label: 'bad-meta',
    provider: 'ollama',
    availability: 'unknown',
    resident: 'yes',
    loadedContextLength: -5,
    maxContextLength: 'big',
    quantisation: 7,
    reasoning: { allowedOptions: ['ok', 5], default: 'ok' },
    capabilities: {},
  })
  assert.ok(malformed)
  assert.equal(malformed.resident, null)
  assert.equal(malformed.loadedContextLength, null)
  assert.equal(malformed.maxContextLength, null)
  assert.equal(malformed.quantisation, null)
  assert.equal(malformed.reasoning, null)
  assert.equal(parseGatewayModel(null), null)
})

test('describeCompletion never labels truncated or non-standard stops as complete', () => {
  assert.deepEqual(describeCompletion('stop', false, 'final-answer'), { state: 'completed', label: 'Complete' })
  assert.deepEqual(describeCompletion(null, undefined, 'final-answer'), { state: 'completed', label: 'Complete' })
  assert.deepEqual(describeCompletion('length', true, 'final-answer'), {
    state: 'truncated',
    label: LENGTH_LIMIT_LABEL,
  })
 // Even without an explicit truncated flag, length is never complete.
  assert.equal(describeCompletion('length', false, 'final-answer').state, 'truncated')
  assert.equal(describeCompletion('length', true, 'no-final-answer').state, 'no-final-answer')
  assert.match(describeCompletion('length', true, 'no-final-answer').label, /token limit was reached/)
  assert.deepEqual(describeCompletion('stop', false, 'no-final-answer'), {
    state: 'no-final-answer',
    label: 'No final answer — the model finished without producing answer content.',
  })
  assert.deepEqual(describeCompletion('content_filter', false, 'final-answer'), {
    state: 'incomplete',
    label: 'Stopped by provider (content filter)',
  })
  assert.deepEqual(describeCompletion('tool_calls', false, 'final-answer'), {
    state: 'incomplete',
    label: 'Stopped: provider reported tool calls',
  })
  assert.deepEqual(describeCompletion('other', false, 'final-answer'), {
    state: 'incomplete',
    label: 'Stopped for a reason other than completion',
  })
  assert.deepEqual(describeCompletion('unrecognised', false, 'final-answer'), {
    state: 'incomplete',
    label: 'Stopped for a reason other than completion',
  })
})
