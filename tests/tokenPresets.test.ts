import assert from 'node:assert/strict'
import test from 'node:test'
import type { GatewayModel } from '../src/lib/gateway.ts'
import { modelContextLimit, resolveTokenPresets, TOKEN_PRESETS } from '../src/lib/tokenPresets.ts'

function model(overrides: Partial<GatewayModel> = {}): GatewayModel {
  return {
    id: 'lmstudio:qwen/qwen3-14b',
    label: 'qwen/qwen3-14b',
    provider: 'lmstudio',
    capabilities: { chat: true, textCompletion: true, streaming: true, vision: null, tools: null, contextWindow: null },
    availability: 'ready',
    ...overrides,
  }
}

test('token presets are exactly 128, 256, 512 and 1024', () => {
  assert.deepEqual([...TOKEN_PRESETS], [128, 256, 512, 1024])
})

test('resolveTokenPresets enables all presets within the default 4,096 ceiling when context is unknown', () => {
  const availability = resolveTokenPresets({ maxOutputTokens: 4096, defaultMaxTokens: 1024 }, null)
  assert.equal(availability.ceiling, 4096)
  assert.equal(availability.contextLimit, null)
  assert.deepEqual(
    availability.options.map((option) => [option.value, option.enabled, option.reason]),
    [
      [128, true, null],
      [256, true, null],
      [512, true, null],
      [1024, true, null],
    ],
  )
})

test('resolveTokenPresets disables presets above the configured server ceiling', () => {
  const availability = resolveTokenPresets({ maxOutputTokens: 256, defaultMaxTokens: 128 }, null)
  assert.equal(availability.ceiling, 256)
  assert.deepEqual(
    availability.options.map((option) => option.enabled),
    [true, true, false, false],
  )
  assert.match(availability.options[2].reason ?? '', /Exceeds server limit \(256 tokens\)/)
  assert.match(availability.options[3].reason ?? '', /Exceeds server limit \(256 tokens\)/)
})

test('resolveTokenPresets disables presets above the verified model context limit', () => {
  const loadedSmall = resolveTokenPresets(
    { maxOutputTokens: 4096, defaultMaxTokens: 1024 },
    model({ resident: true, loadedContextLength: 512, maxContextLength: 32768 }),
  )
  assert.equal(loadedSmall.contextLimit, 512)
  assert.deepEqual(
    loadedSmall.options.map((option) => option.enabled),
    [true, true, true, false],
  )
  assert.match(loadedSmall.options[3].reason ?? '', /Exceeds model context \(512 tokens\)/)

  const unloadedWithKnownMax = resolveTokenPresets(
    { maxOutputTokens: 4096, defaultMaxTokens: 1024 },
    model({ resident: false, loadedContextLength: null, maxContextLength: 256 }),
  )
  assert.equal(unloadedWithKnownMax.contextLimit, 256)
  assert.deepEqual(
    unloadedWithKnownMax.options.map((option) => option.enabled),
    [true, true, false, false],
  )
})

test('resolveTokenPresets falls back to capability contextWindow and unknown limits defensively', () => {
  assert.equal(
    modelContextLimit(
      model({ capabilities: { chat: true, textCompletion: true, streaming: true, vision: null, tools: null, contextWindow: 1024 } }),
    ),
    1024,
  )
  assert.equal(modelContextLimit(null), null)

  const fallback = resolveTokenPresets(null, null)
  assert.equal(fallback.ceiling, 4096)
  assert.ok(fallback.options.every((option) => option.enabled))

  const smallApprovedCap = resolveTokenPresets({ maxOutputTokens: 32, defaultMaxTokens: 32 }, null)
  assert.equal(smallApprovedCap.ceiling, 32)
  assert.ok(smallApprovedCap.options.every((option) => !option.enabled))
  assert.match(smallApprovedCap.options[0].reason ?? '', /Exceeds server limit \(32 tokens\)/)

  const smallCap = resolveTokenPresets({ maxOutputTokens: 64, defaultMaxTokens: 64 }, null)
  assert.equal(smallCap.ceiling, 64)
  assert.ok(smallCap.options.every((option) => !option.enabled))

  const malformed = resolveTokenPresets({ maxOutputTokens: 0, defaultMaxTokens: 0 }, null)
  assert.equal(malformed.ceiling, 4096)
})
