import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createBenchmarkPlan,
  fetchBenchmarkSuite,
  parseBenchmarkPlanResponse,
  parseBenchmarkSuite,
} from '../src/lib/benchmarks.ts'
import { isEligibleModel } from '../src/lib/gateway.ts'
import { describeModelState, filterModels, groupModelsByProvider, providerLabel, providerStatusLabel } from '../src/lib/models.ts'
import { sanitiseDownloadFilename } from '../src/lib/reports.ts'
import { parseSettingsResponse, type SettingsData } from '../src/lib/settings.ts'
import {
  LANGUAGE_KEY,
  readLanguage,
  writeLanguage,
  PREFERRED_REPORT_FORMAT_KEY,
  isReportFormat,
  readPreferredReportFormat,
  writePreferredReportFormat,
} from '../src/lib/uiPreferences.ts'
import { modeFromHash, WORKSPACES } from '../src/lib/workspace.ts'
import type { GatewayModel } from '../src/lib/gateway.ts'

function model(overrides: Partial<GatewayModel> = {}): GatewayModel {
  return {
    id: 'lmstudio:qwen/qwen3-14b',
    label: 'qwen/qwen3-14b',
    provider: 'lmstudio',
    capabilities: { chat: true, textCompletion: true, streaming: true, vision: false, tools: true, contextWindow: 32768 },
    availability: 'ready',
    resident: true,
    loadedContextLength: 4096,
    maxContextLength: 32768,
    quantisation: 'Q4_K_M',
    engine: 'llama.cpp',
    reasoning: { allowedOptions: ['off', 'on'], default: 'on' },
    providerVersion: null,
    ...overrides,
  }
}

test('workspace routing covers all nine workspaces and preserves legacy hashes', () => {
  assert.deepEqual(
    Object.keys(WORKSPACES).sort(),
    ['benchmark', 'chat', 'completion', 'lab', 'models', 'reports', 'results', 'settings', 'toolGuard'],
  )
  assert.equal(WORKSPACES.completion.hash, '#/completion')
  assert.equal(WORKSPACES.models.hash, '#/models')
  assert.equal(WORKSPACES.toolGuard.hash, '#/tool-guard')
  assert.equal(WORKSPACES.settings.hash, '#/settings')
  assert.equal(WORKSPACES.benchmark.hash, '#/benchmark')
  assert.equal(WORKSPACES.reports.hash, '#/reports')
  assert.equal(modeFromHash('#/completion'), 'completion')
  assert.equal(modeFromHash('#/models'), 'models')
  assert.equal(modeFromHash('#/tool-guard'), 'toolGuard')
  assert.equal(modeFromHash('#/settings'), 'settings')
  assert.equal(modeFromHash('#/benchmark'), 'benchmark')
  assert.equal(modeFromHash('#/reports'), 'reports')
  assert.equal(modeFromHash('#/results'), 'results')
  assert.equal(modeFromHash('#/lab'), 'lab')
  assert.equal(modeFromHash('#/chat'), 'chat')
  assert.equal(modeFromHash('#/unknown'), 'chat')
})

test('model state distinguishes loaded, not-loaded and unknown without assuming residency', () => {
  assert.equal(describeModelState(model()).state, 'loaded')
  assert.equal(describeModelState(model({ availability: 'listed', resident: false })).state, 'not-loaded')
  assert.equal(describeModelState(model({ availability: 'unknown', resident: null })).state, 'unknown')
  assert.equal(describeModelState(model({ availability: 'listed', resident: null })).state, 'unknown')
  assert.equal(describeModelState(model({ availability: 'weird', resident: null })).state, 'unknown')
  assert.equal(providerLabel('ollama'), 'Ollama')
  assert.equal(providerLabel('lmstudio'), 'LM Studio')
  assert.equal(providerLabel('other'), 'other')
  assert.equal(providerStatusLabel(null), 'No provider status reported')
  assert.equal(providerStatusLabel({ id: 'ollama', status: 'ok', error: null }), 'Discovery OK')
  assert.match(providerStatusLabel({ id: 'ollama', status: 'unavailable', error: 'timeout' }), /timeout/)

  assert.match(providerStatusLabel({ id: 'ollama', status: 'unavailable', error: 'timeout' }, 'ro'), /timp de așteptare depășit/)

  const models = [
    model(),
    model({ id: 'ollama:mock-small:1b', label: 'mock-small:1b', provider: 'ollama', availability: 'listed', resident: false, quantisation: null }),
    model({ id: 'ollama:mock-chat:latest', label: 'mock-chat:latest', provider: 'ollama', availability: 'unknown', resident: null, quantisation: 'Q8_0' }),
    model({ id: 'lmstudio:embed', label: 'embed', capabilities: { chat: false, textCompletion: false, streaming: false, vision: null, tools: null, contextWindow: null } }),
  ]
  assert.equal(filterModels(models, { provider: 'all', state: 'all', eligibleOnly: false, query: '' }, isEligibleModel).length, 4)
  assert.equal(filterModels(models, { provider: 'ollama', state: 'all', eligibleOnly: false, query: '' }, isEligibleModel).length, 2)
  assert.equal(filterModels(models, { provider: 'all', state: 'loaded', eligibleOnly: false, query: '' }, isEligibleModel).length, 2)
  assert.equal(filterModels(models, { provider: 'all', state: 'unknown', eligibleOnly: false, query: '' }, isEligibleModel).length, 1)
  assert.equal(filterModels(models, { provider: 'all', state: 'all', eligibleOnly: true, query: '' }, isEligibleModel).length, 3)
  assert.equal(filterModels(models, { provider: 'all', state: 'all', eligibleOnly: false, query: 'Q8_K' }, isEligibleModel).length, 0)
  assert.equal(filterModels(models, { provider: 'all', state: 'all', eligibleOnly: false, query: 'q8_0' }, isEligibleModel).length, 1)
  const groups = groupModelsByProvider(models, [{ id: 'ollama', status: 'ok', error: null }])
  assert.deepEqual(groups.map((group) => group.provider), ['lmstudio', 'ollama'])
  assert.equal(groups.find((group) => group.provider === 'ollama')?.models.length, 2)
})

test('UI preference helpers validate values and tolerate storage failures', () => {
  assert.equal(isReportFormat('json'), true)
  assert.equal(isReportFormat('exe'), false)
  const map = new Map<string, string>()
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value) },
  }
  assert.equal(readPreferredReportFormat(storage), 'json')
  assert.equal(writePreferredReportFormat('html', storage), true)
  assert.equal(map.get(PREFERRED_REPORT_FORMAT_KEY), 'html')
  assert.equal(readPreferredReportFormat(storage), 'html')
  map.set(PREFERRED_REPORT_FORMAT_KEY, 'not-a-format')
  assert.equal(readPreferredReportFormat(storage), 'json')
  const broken = {
    getItem: () => { throw new Error('blocked') },
    setItem: () => { throw new Error('blocked') },
  }
  assert.equal(readPreferredReportFormat(broken), 'json')
  assert.equal(writePreferredReportFormat('pdf', broken), false)
})

test('interface language defaults to RO, is independent of report settings and tolerates blocked storage', () => {
  const map = new Map([[PREFERRED_REPORT_FORMAT_KEY, 'pdf']])
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value) },
  }
  assert.equal(readLanguage(storage), 'ro')
  writeLanguage('en', storage)
  assert.equal(readLanguage(storage), 'en')
  assert.equal(readPreferredReportFormat(storage), 'pdf')
  map.set(LANGUAGE_KEY, 'invalid')
  assert.equal(readLanguage(storage), 'ro')
  assert.equal(readLanguage({ getItem() { throw new Error('blocked') } }), 'ro')
  assert.doesNotThrow(() => writeLanguage('ro', { setItem() { throw new Error('blocked') } }))
})

function validSettings(): SettingsData {
  return {
    schemaVersion: 'settings-v1',
    modelAvailable: null,
    adminPolicy: null,
    checkedAt: '2026-12-29T00:00:00.000Z',
    gateway: {
      version: '0.1.0',
      host: '127.0.0.1',
      port: 8787,
      nodeVersion: 'v24',
      loopbackOnly: true,
      authenticationEnabled: false,
      allowedOrigins: ['http://localhost:5173'],
    },
    inference: {
      enabled: false,
      authorization: 'disabled-by-default',
      requireResidentModel: false,
      envVar: 'RAI_GATEWAY_ENABLE_INFERENCE',
    },
    providers: [
      {
        id: 'ollama',
        label: 'Ollama',
        envVar: 'RAI_GATEWAY_OLLAMA_URL',
        configured: true,
        baseUrl: 'http://127.0.0.1:11434',
        reachable: true,
        latencyMs: 2.5,
        error: null,
      },
    ],
    limits: {
      maxOutputTokens: 4096,
      defaultMaxTokens: 1024,
      maxBodyBytes: 65536,
      maxPrefixBytes: null,
      requestsPerMinute: null,
      maxConcurrentRuns: 1,
      discoveryTimeoutMs: 5000,
      firstTokenTimeoutMs: 90000,
      idleTimeoutMs: 30000,
      totalTimeoutMs: 180000,
      allowedModels: null,
    },
    privacy: {
      recordRuns: false,
      recordPrompts: false,
      promptPolicy: 'redacted',
      reasoningTextStored: false,
      gpuMemorySamplerEnabled: false,
      runDataDirectory: 'default',
      runDataEnvVar: 'RAI_GATEWAY_DATA_DIR',
    },
    benchmark: {
      trustedCorpusVersion: '0.1',
      browserExecutionAvailable: false,
      liveExecutionRequires: ['RAI_BENCHMARK_ALLOW_LIVE=true', '--confirm-live'],
    },
    reports: {
      pdfGenerationAvailable: true,
      defaultPromptPolicy: 'redacted',
      defaultPathsRedacted: true,
      reasoningExcluded: true,
    },
  }
}

test('parseSettingsResponse accepts valid payloads and rejects malformed structures', () => {
  const parsed = parseSettingsResponse(validSettings())
  assert.ok(parsed)
  assert.equal(parsed.inference.enabled, false)
  assert.equal(parsed.providers[0]?.id, 'ollama')
  assert.equal(parseSettingsResponse({ ...validSettings(), schemaVersion: 'other' }), null)
  assert.equal(parseSettingsResponse(null), null)
  assert.equal(parseSettingsResponse({ ...validSettings(), providers: [{ id: 'broken' }] }), null)
  const badLimits = validSettings()
 // @ts-expect-error deliberate malformed payload for parser hardening
  badLimits.limits.maxOutputTokens = 'many'
  assert.equal(parseSettingsResponse(badLimits), null)
})

const validCase = {
  caseId: 'en-logic-series-01',
  caseVersion: 1,
  caseDigest: 'a'.repeat(64),
  corpusVersion: '0.1',
  language: 'en',
  category: 'logic',
  title: 'Logic',
  prompt: 'What comes next?',
  maxOutputTokens: 128,
  parameters: { temperature: 0, topP: 1, seed: 201 },
  gradingMode: 'deterministic',
  graderType: 'numeric',
  manualReviewRequired: false,
  reviewStatus: 'draft_review',
  difficulty: 'easy',
  tags: ['logic'],
  author: 'RAI',
  license: 'review-only',
  notes: null,
  rubric: null,
  createdAt: '2026-12-29',
  updatedAt: '2026-12-29',
}

function validSuite(): Record<string, unknown> {
  return {
    schemaVersion: 'benchmark-suite-v1',
    suiteId: 'trusted-v0.1',
    corpusVersion: '0.1',
    provenance: 'trusted-repository',
    trusted: true,
    dryRunOnly: true,
    caseCount: 1,
    reviewSummary: { draft_review: 1, approved: 0 },
    coverage: { languages: { ro: 0, en: 1 }, categories: { en: { logic: 1 } }, missing: [] },
    categories: ['logic'],
    languages: ['en'],
    cases: [validCase],
  }
}

test('parseBenchmarkSuite validates provenance and case shape', () => {
  const parsed = parseBenchmarkSuite(validSuite())
  assert.ok(parsed)
  assert.equal(parsed.caseCount, 1)
  assert.equal(parsed.trusted, true)
  assert.equal(parseBenchmarkSuite({ ...validSuite(), trusted: false }), null)
  assert.equal(parseBenchmarkSuite({ ...validSuite(), caseCount: 2 }), null)
  assert.equal(parseBenchmarkSuite({ ...validSuite(), cases: [{ ...validCase, maxOutputTokens: '128' }] }), null)
})

test('parseBenchmarkPlanResponse accepts only dry-run NOT_RUN payloads', () => {
  const base = {
    schemaVersion: 'benchmark-plan-response-v1',
    plan: {
      schemaVersion: 'benchmark-plan-v1',
      corpusVersion: '0.1',
      model: 'lmstudio:qwen/qwen3-14b',
      dryRun: true,
      totalCases: 1,
      entries: [
        {
          caseId: 'en-logic-series-01',
          caseVersion: 1,
          caseDigest: 'a'.repeat(64),
          language: 'en',
          category: 'logic',
          gradingMode: 'deterministic',
          maxOutputTokens: 128,
          parameters: { temperature: 0, topP: 1, seed: 201 },
          status: 'NOT_RUN',
        },
      ],
      generatedAt: '2026-12-29T00:00:00.000Z',
    },
    manualReviewCases: 0,
    deterministicCases: 1,
    eligibility: {
      executionAvailable: false,
      executionMode: 'dry-run-only',
      reason: 'not available',
      requiredCliGates: ['RAI_BENCHMARK_ALLOW_LIVE=true', '--confirm-live'],
      gatewayInferenceEnabled: false,
      requireResidentModel: false,
      note: 'No inference.',
    },
  }
  const parsed = parseBenchmarkPlanResponse(base)
  assert.ok(parsed)
  assert.equal(parsed.plan.dryRun, true)
  assert.equal(parsed.plan.entries[0]?.status, 'NOT_RUN')

  const executed = structuredClone(base)
  executed.plan.entries[0]!.status = 'PASS'
  assert.equal(parseBenchmarkPlanResponse(executed), null)
  const live = structuredClone(base)
  live.plan.dryRun = false
  assert.equal(parseBenchmarkPlanResponse(live), null)
  const eligible = structuredClone(base)
  eligible.eligibility.executionAvailable = true
  assert.equal(parseBenchmarkPlanResponse(eligible), null)
})

test('sanitiseDownloadFilename accepts only safe basenames with matching extensions', () => {
  assert.equal(
    sanitiseDownloadFilename('attachment; filename="rai-inference-lab-runs-2026-12-29.json"', 'json'),
    'rai-inference-lab-runs-2026-12-29.json',
  )
  assert.equal(sanitiseDownloadFilename(null, 'pdf'), 'rai-inference-lab-runs-export.pdf')
  assert.equal(
    sanitiseDownloadFilename('attachment; filename="../../evil.html"', 'html'),
    'rai-inference-lab-runs-export.html',
  )
  assert.equal(
    sanitiseDownloadFilename('attachment; filename="report.pdf"', 'html'),
    'rai-inference-lab-runs-export.html',
  )
  assert.equal(
    sanitiseDownloadFilename('attachment; filename="C:\\\\temp\\\\x.csv"', 'csv'),
    'rai-inference-lab-runs-export.csv',
  )
})

test('new client network functions reject non-loopback document origins before fetching', async () => {
  const originalFetch = globalThis.fetch
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  let calls = 0
  globalThis.fetch = (async () => {
    calls += 1
    throw new Error('fetch must not be called')
  }) as typeof fetch
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'http://review.invalid:4040' },
    configurable: true,
    writable: true,
  })
  try {
    await assert.rejects(() => fetchBenchmarkSuite(new AbortController().signal), /loopback|Blocked/)
    await assert.rejects(
      () => createBenchmarkPlan({ model: 'lmstudio:x' }, new AbortController().signal),
      /loopback|Blocked/,
    )
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = originalFetch
    if (originalLocation === undefined) delete (globalThis as { location?: unknown }).location
    else Object.defineProperty(globalThis, 'location', originalLocation)
  }
})
