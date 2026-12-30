import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildGpuAdapterMemoryTelemetry,
  buildTelemetry,
  emptyProviderTelemetry,
  gatewayDerivedThroughput,
  GPU_ADAPTER_MEMORY_NOTE,
  GPU_ADAPTER_MEMORY_UNAVAILABLE_NOTE,
} from '../server/telemetry.ts'

test('buildTelemetry prefers provider-reported throughput over a derived value', () => {
  const bundle = buildTelemetry({
    startedAt: 1000,
    firstDeltaAt: 1200,
    finishedAt: 2200,
    provider: { outputTokens: 50, tokensPerSecond: 42.5, gpuMemoryMb: null },
  })
  assert.deepEqual(bundle.tokensPerSecond, {
    value: 42.5,
    unit: 'tok/s',
    provenance: 'provider-reported',
  })
  assert.equal(bundle.outputTokens.provenance, 'provider-reported')
  assert.equal(bundle.timeToFirstTokenMs.provenance, 'measured')
  assert.equal(bundle.timeToFirstTokenMs.value, 200)
  assert.equal(bundle.totalLatencyMs.value, 1200)
  assert.equal(bundle.totalLatencyMs.provenance, 'measured')
})

test('buildTelemetry derives throughput from provider tokens over the measured decode window', () => {
  const bundle = buildTelemetry({
    startedAt: 1000,
    firstDeltaAt: 1500,
    finishedAt: 2000,
    provider: { outputTokens: 25, tokensPerSecond: null, gpuMemoryMb: null },
  })
  assert.equal(bundle.tokensPerSecond.provenance, 'gateway-derived')
  assert.equal(bundle.tokensPerSecond.unit, 'tok/s')
  assert.equal(bundle.tokensPerSecond.value, 50)
  assert.match(bundle.tokensPerSecond.note ?? '', /Derived from provider-reported output tokens/)
  assert.match(bundle.tokensPerSecond.note ?? '', /first content delta to stream completion/)
  assert.equal(bundle.outputTokens.value, 25)
  assert.equal(bundle.outputTokens.provenance, 'provider-reported')
})

test('gatewayDerivedThroughput returns unavailable without tokens or a positive decode window', () => {
  const cases: Array<[number | null, number | null, number]> = [
    [null, 1500, 2000],
    [0, 1500, 2000],
    [25, null, 2000],
    [25, 2000, 2000],
    [25, 2500, 2000],
    [Number.NaN, 1500, 2000],
  ]
  for (const [tokens, firstDeltaAt, finishedAt] of cases) {
    const value = gatewayDerivedThroughput(tokens, firstDeltaAt, finishedAt)
    assert.equal(value.value, null)
    assert.equal(value.provenance, 'unavailable')
    assert.equal(value.unit, 'tok/s')
  }
})

test('buildTelemetry keeps unavailable fields null rather than zero', () => {
  const bundle = buildTelemetry({
    startedAt: 100,
    firstDeltaAt: null,
    finishedAt: 200,
    provider: emptyProviderTelemetry(),
  })
  assert.equal(bundle.timeToFirstTokenMs.value, null)
  assert.equal(bundle.timeToFirstTokenMs.provenance, 'unavailable')
  assert.equal(bundle.outputTokens.value, null)
  assert.equal(bundle.outputTokens.provenance, 'unavailable')
  assert.equal(bundle.tokensPerSecond.value, null)
  assert.equal(bundle.tokensPerSecond.provenance, 'unavailable')
  assert.equal(bundle.gpuMemoryMb.value, null)
  assert.equal(bundle.gpuAdapterMemory.provenance, 'unavailable')
  assert.equal(bundle.gpuAdapterMemory.note, GPU_ADAPTER_MEMORY_UNAVAILABLE_NOTE)
})

test('buildGpuAdapterMemoryTelemetry reports rounded whole-adapter baseline, peak and post', () => {
  const memory = buildGpuAdapterMemoryTelemetry({ baselineMb: 5704.4, peakMb: 8245.2, postMb: 8100.6 })
  assert.deepEqual(memory, {
    baselineMb: 5704,
    peakMb: 8245,
    postMb: 8101,
    provenance: 'gateway-observed',
    note: GPU_ADAPTER_MEMORY_NOTE,
  })
  assert.match(memory.note, /not model-specific VRAM/)
  assert.match(memory.note, /Whole-adapter/)

  assert.deepEqual(buildGpuAdapterMemoryTelemetry({ baselineMb: null, peakMb: null, postMb: null }), {
    baselineMb: null,
    peakMb: null,
    postMb: null,
    provenance: 'unavailable',
    note: GPU_ADAPTER_MEMORY_UNAVAILABLE_NOTE,
  })
  assert.deepEqual(buildGpuAdapterMemoryTelemetry(null), {
    baselineMb: null,
    peakMb: null,
    postMb: null,
    provenance: 'unavailable',
    note: GPU_ADAPTER_MEMORY_UNAVAILABLE_NOTE,
  })
  assert.equal(buildGpuAdapterMemoryTelemetry({ baselineMb: null, peakMb: 7000, postMb: null }).provenance, 'gateway-observed')
  assert.equal(buildGpuAdapterMemoryTelemetry({ baselineMb: -5, peakMb: Number.NaN, postMb: null }).provenance, 'unavailable')
})

test('buildTelemetry includes the adapter-memory sample when provided', () => {
  const bundle = buildTelemetry({
    startedAt: 0,
    firstDeltaAt: 10,
    finishedAt: 110,
    provider: { outputTokens: 4, tokensPerSecond: null, gpuMemoryMb: null },
    gpuAdapterMemory: { baselineMb: 100, peakMb: 300, postMb: 250 },
  })
  assert.equal(bundle.gpuAdapterMemory.provenance, 'gateway-observed')
  assert.equal(bundle.gpuAdapterMemory.baselineMb, 100)
  assert.equal(bundle.gpuAdapterMemory.peakMb, 300)
  assert.equal(bundle.gpuAdapterMemory.postMb, 250)
  assert.equal(bundle.tokensPerSecond.provenance, 'gateway-derived')
  assert.equal(bundle.tokensPerSecond.value, 40)
})
