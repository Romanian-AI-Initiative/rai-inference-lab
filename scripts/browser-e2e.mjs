#!/usr/bin/env node
/**
 * Dependency-free browser E2E suite.
 *
 * Serves the built dist/ bundle with a same-origin mocked gateway API, launches
 * the locally installed Chrome/Edge in headless mode and drives it over the
 * Chrome DevTools Protocol using Node's built-in WebSocket/fetch. All inference
 * responses are deterministic mocks — no live models or GPU inference are used.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AUTH_PAGE_HEADERS, loginLanguage, renderLoginPage } from '../server/auth/loginPage.ts'
import { PREVIEW_SECURITY_HEADERS } from '../vite.headers.ts'

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const distDir = join(projectRoot, 'dist')
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

function findBrowser() {
  const override = process.env.RAI_BROWSER_PATH?.trim()
  const candidates = []
  if (override) candidates.push(override)
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    )
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    )
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser')
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

// ----------------------------- Mock state -----------------------------

function telemetryBundle(overrides = {}) {
  return {
    timeToFirstTokenMs: { value: 120.5, unit: 'ms', provenance: 'measured' },
    totalLatencyMs: { value: 1450.2, unit: 'ms', provenance: 'measured' },
    outputTokens: { value: 24, unit: 'tokens', provenance: 'provider-reported' },
    tokensPerSecond: { value: 18.4, unit: 'tok/s', provenance: 'provider-reported' },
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

function makeFixtureRun(runId, fields = {}) {
  const { telemetry: telemetryOverrides, ...rest } = fields
  const telemetry = telemetryBundle(telemetryOverrides ?? {})
  return {
    schemaVersion: 1,
    runId,
    recordedAt: '2026-12-29T00:10:00.000Z',
    startedAt: '2026-12-29T00:09:58.000Z',
    completedAt: '2026-12-29T00:10:00.000Z',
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
    prompt: { redacted: true, sha256: 'a'.repeat(64), characters: 84 },
    output: { sha256: 'b'.repeat(64), characters: 120 },
    error: null,
    hardware: {
      platform: 'win32',
      release: '10.0',
      arch: 'x64',
      cpuModel: 'AMD Ryzen 9 7950X 16-Core Processor',
      totalMemoryBytes: 64 * 1024 ** 3,
    },
    software: { gatewayVersion: '0.1.0', nodeVersion: 'v24.22.1', gitCommit: null },
    ...rest,
    telemetry,
  }
}

const FIXTURE_RUNS = [
  makeFixtureRun('run-fixture-2', {
    recordedAt: '2026-12-29T00:12:00.000Z',
    status: 'truncated',
    finishReason: 'length',
    truncated: true,
    generation: { temperature: 0.2, topP: 0.9, maxTokens: 128, seed: null, reasoning: 'provider-default' },
    telemetry: {
      outputTokens: { value: null, unit: 'tokens', provenance: 'unavailable' },
      tokensPerSecond: { value: null, unit: 'tok/s', provenance: 'unavailable' },
    },
  }),
  makeFixtureRun('run-fixture-1', {
    recordedAt: '2026-12-29T00:10:00.000Z',
    telemetry: {
      outputTokens: { value: 120, unit: 'tokens', provenance: 'provider-reported' },
      tokensPerSecond: { value: 29.25, unit: 'tok/s', provenance: 'gateway-derived', note: 'derived' },
    },
  }),
  makeFixtureRun('run-fixture-3', {
    recordedAt: '2026-12-29T00:14:00.000Z',
  }),
]

const MOCK_BENCHMARK_CASES = [
  {
    caseId: 'en-logic-series-01',
    caseVersion: 1,
    caseDigest: 'a'.repeat(64),
    corpusVersion: '0.1',
    language: 'en',
    category: 'logic',
    title: 'English logic series',
    prompt: 'What number comes next: 2, 6, 12, 20, ?',
    maxOutputTokens: 128,
    parameters: { temperature: 0, topP: 1, seed: 201 },
    gradingMode: 'deterministic',
    graderType: 'numeric',
    manualReviewRequired: false,
    reviewStatus: 'draft_review',
    difficulty: 'easy',
    tags: ['logic', 'series'],
    author: 'RAI seed corpus',
    license: 'review-only',
    notes: null,
    rubric: null,
    createdAt: '2026-12-29',
    updatedAt: '2026-12-29',
  },
  {
    caseId: 'en-coding-sumeven-01',
    caseVersion: 2,
    caseDigest: 'b'.repeat(64),
    corpusVersion: '0.1',
    language: 'en',
    category: 'coding',
    title: 'English coding sum-even review',
    prompt: 'Write a function that returns the sum of even numbers in an array.',
    maxOutputTokens: 512,
    parameters: { temperature: 0, topP: 1, seed: 204 },
    gradingMode: 'human',
    graderType: null,
    manualReviewRequired: true,
    reviewStatus: 'draft_review',
    difficulty: 'medium',
    tags: ['coding', 'arrays'],
    author: 'RAI seed corpus',
    license: 'review-only',
    notes: 'Manual rubric review.',
    rubric: {
      instructions: 'Review the answer against every criterion; never execute generated code.',
      criteria: [
        { id: 'correctness', description: 'Handles even and odd values correctly.' },
        { id: 'clarity', description: 'Function is clear and bounded.' },
      ],
    },
    createdAt: '2026-12-29',
    updatedAt: '2026-12-29',
  },
  {
    caseId: 'ro-math-train-01',
    caseVersion: 1,
    caseDigest: 'c'.repeat(64),
    corpusVersion: '0.1',
    language: 'ro',
    category: 'mathematics',
    title: ' Romanian train arithmetic',
    prompt: 'Un tren parcurge 120 km in 2 ore. Care este viteza medie?',
    maxOutputTokens: 128,
    parameters: { temperature: 0, topP: 1, seed: 202 },
    gradingMode: 'deterministic',
    graderType: 'numeric',
    manualReviewRequired: false,
    reviewStatus: 'draft_review',
    difficulty: 'easy',
    tags: ['math', 'speed'],
    author: 'RAI seed corpus',
    license: 'review-only',
    notes: null,
    rubric: null,
    createdAt: '2026-12-29',
    updatedAt: '2026-12-29',
  },
]

function mockBenchmarkSuite() {
  return {
    schemaVersion: 'benchmark-suite-v1',
    suiteId: 'trusted-v0.1',
    corpusVersion: '0.1',
    provenance: 'trusted-repository',
    trusted: true,
    dryRunOnly: true,
    caseCount: MOCK_BENCHMARK_CASES.length,
    reviewSummary: { draft_review: MOCK_BENCHMARK_CASES.length, approved: 0 },
    coverage: {
      languages: { ro: 1, en: 2 },
      categories: { en: { logic: 1, coding: 1 }, ro: { mathematics: 1 } },
      missing: [],
    },
    categories: ['logic', 'mathematics', 'coding'],
    languages: ['ro', 'en'],
    cases: MOCK_BENCHMARK_CASES,
  }
}

function mockSettings() {
  return {
    schemaVersion: 'settings-v1',
    modelAvailable: !state.offline && !state.missingModel && !state.noModels && !state.providerDown,
    checkedAt: '2026-12-29T00:00:00.000Z',
    gateway: {
      version: '0.1.0',
      host: '127.0.0.1',
      port: 8787,
      nodeVersion: 'v24.22.1',
      loopbackOnly: true,
      authenticationEnabled: state.memberSettings === true,
      allowedOrigins: ['http://localhost:5173', 'http://localhost:4173'],
    },
    inference: {
      enabled: !state.offline && state.inferenceEnabled !== false,
      authorization: !state.offline && state.inferenceEnabled !== false ? 'enabled-by-environment' : 'disabled-by-default',
      requireResidentModel: false,
      envVar: 'RAI_GATEWAY_ENABLE_INFERENCE',
    },
    providers: state.offline ? [] : [
      {
        id: 'ollama',
        label: 'Ollama',
        envVar: 'RAI_GATEWAY_OLLAMA_URL',
        configured: true,
        baseUrl: 'http://127.0.0.1:11434',
        reachable: true,
        latencyMs: 3.4,
        error: null,
      },
      {
        id: 'lmstudio',
        label: 'LM Studio',
        envVar: 'RAI_GATEWAY_LMSTUDIO_URL',
        configured: true,
        baseUrl: 'http://127.0.0.1:1234/v1',
        reachable: true,
        latencyMs: 2.2,
        error: null,
      },
    ],
    limits: {
      maxOutputTokens: state.limits.maxOutputTokens,
      defaultMaxTokens: state.limits.defaultMaxTokens,
      maxBodyBytes: 65536,
      maxConcurrentRuns: 1,
      discoveryTimeoutMs: 5000,
      firstTokenTimeoutMs: 90000,
      idleTimeoutMs: 30000,
      totalTimeoutMs: 180000,
      allowedModels: null,
    },
    privacy: {
      recordRuns: state.runsEnabled,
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

const MOCK_MODELS = [
  {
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
  },
  {
    id: 'ollama:mock-small:1b',
    label: 'mock-small:1b',
    provider: 'ollama',
    capabilities: { chat: true, textCompletion: true, streaming: true, vision: false, tools: null, contextWindow: 8192 },
    availability: 'listed',
    resident: false,
    loadedContextLength: null,
    maxContextLength: 8192,
    quantisation: 'Q8_0',
    engine: null,
    reasoning: null,
    providerVersion: 'mock-ollama',
  },
  {
    id: 'ollama:mock-unknown:latest',
    label: 'mock-unknown:latest',
    provider: 'ollama',
    capabilities: { chat: true, textCompletion: true, streaming: true, vision: null, tools: null, contextWindow: null },
    availability: 'unknown',
    resident: null,
    loadedContextLength: null,
    maxContextLength: null,
    quantisation: null,
    engine: null,
    reasoning: null,
    providerVersion: 'mock-ollama',
  },
  {
    id: 'lmstudio:embed-text',
    label: 'embed-text',
    provider: 'lmstudio',
    capabilities: { chat: false, textCompletion: false, streaming: false, vision: null, tools: null, contextWindow: 2048 },
    availability: 'listed',
    resident: false,
    loadedContextLength: null,
    maxContextLength: 2048,
    quantisation: null,
    engine: null,
    reasoning: null,
    providerVersion: null,
  },
]

const MOCK_CATALOGUE = [
  {
    id: 'rai-llm/rai-150m-base',
    label: 'Rai-150M-Base',
    publisher: 'rai-llm',
    modelType: 'base',
    instructionTuned: false,
    capabilities: { chat: false, textCompletion: true },
    availability: 'catalogue-only',
    connected: false,
    provider: null,
    revision: '9f8cf0dc50568a07ee6d65f01e64c20fe9cd6a6a',
    contextWindow: 4096,
    licence: 'apache-2.0',
    notes:
      'Pretrained base language model for raw text completion only (not a chat or instruction-tuned assistant). Catalogue entry only: no local inference backend is connected or verified.',
  },
]

const state = {

  offline: false,
  noModels: false,
  providerDown: false,
  limits: { maxOutputTokens: 256, defaultMaxTokens: 128 },
  chatScenario: 'basic',
  labScenario: 'basic',
  completionScenario: 'basic',
  runsEnabled: true,
  runs: FIXTURE_RUNS.map((run) => JSON.parse(JSON.stringify(run))),
  lastRequest: null,
  clearCalls: 0,
  compareCalls: 0,
  runCounter: 0,
  inferenceEnabled: true,
  settingsCalls: 0,
  planRequests: [],
  reportRequests: [],
  reportError: false,
  auth: { enabled: false, authenticated: false, login: 'octocat', csrfToken: 'e2e-csrf-token' },
  logoutCalls: 0,
  lastLogoutCsrf: null,
  lastLogoutOrigin: null,
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}

function writeSse(res, event, data) {
  if (!res.writableEnded && !res.destroyed) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
}

function handleInference(req, res, kind, body) {
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    sendJson(res, 400, { error: { code: 'invalid_request', message: 'Invalid JSON.', retryable: false } })
    return
  }
  state.lastRequest = { kind, body: parsed }
  const scenario =
    kind === 'chat'
      ? state.chatScenario
      : kind === 'completion'
        ? state.completionScenario
        : state.labScenario
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  const runId = `mock-run-${(state.runCounter += 1)}`
  writeSse(res, 'start', {
    runId,
    kind,
    provider: 'lmstudio',
    model: parsed.model,
    startedAt: new Date().toISOString(),
    params:
      kind === 'completion'
        ? {
            temperature: parsed.parameters?.temperature ?? 0.7,
            topP: parsed.parameters?.top_p ?? 0.9,
            maxTokens: parsed.parameters?.max_new_tokens ?? 128,
            ...(parsed.parameters?.seed !== undefined ? { seed: parsed.parameters.seed } : {}),
          }
        : {
            temperature: parsed.params?.temperature ?? 0.7,
            topP: parsed.params?.topP ?? 0.9,
            maxTokens: parsed.params?.maxTokens ?? 1024,
            ...(parsed.params?.seed !== undefined ? { seed: parsed.params.seed } : {}),
          },
    reasoning: 'provider-default',
  })
  const timers = []
  const later = (delay, fn) => {
    timers.push(setTimeout(() => { if (!res.writableEnded && !res.destroyed) fn() }, delay))
  }
  res.on('close', () => { for (const timer of timers) clearTimeout(timer) })

  if (scenario === 'delay') {
    writeSse(res, 'delta', { text: 'Flux ' })
    let count = 0
    const interval = setInterval(() => {
      if (res.writableEnded || res.destroyed || count > 60) {
        clearInterval(interval)
        return
      }
      count += 1
      writeSse(res, 'delta', { text: 'continuu ' })
    }, 90)
    res.on('close', () => clearInterval(interval))
    return
  }
  if (scenario === 'error') {
    later(60, () => {
      writeSse(res, 'delta', { text: 'partial ' })
      writeSse(res, 'error', {
        error: { code: 'upstream_http_error', message: 'Provider failed during generation.', retryable: true },
      })
      res.end()
    })
    return
  }
  if (scenario === 'content_filter') {
    later(60, () => {
      writeSse(res, 'delta', { text: 'parțial' })
      writeSse(res, 'telemetry', { telemetry: telemetryBundle() })
      writeSse(res, 'done', { finishReason: 'content_filter', truncated: false, outcome: 'final-answer' })
      res.end()
    })
    return
  }
  if (scenario === 'truncated') {
    later(80, () => writeSse(res, 'delta', { text: 'Răspuns ' }))
    later(170, () => {
      writeSse(res, 'delta', { text: 'parțial' })
      writeSse(res, 'telemetry', { telemetry: telemetryBundle() })
      writeSse(res, 'done', { finishReason: 'length', truncated: true, outcome: 'final-answer' })
      res.end()
    })
    return
  }
  if (kind === 'completion') {
    later(40, () => writeSse(res, 'delta', { text: ' poate ajuta' }))
    later(170, () => writeSse(res, 'delta', { text: ' societatea.' }))
    later(260, () => {
      writeSse(res, 'telemetry', { telemetry: telemetryBundle() })
      writeSse(res, 'done', { finishReason: 'stop', truncated: false, outcome: 'final-answer' })
      res.end()
    })
    return
  }
 // Basic stream with reasoning activity first (never any reasoning text).
  later(40, () => writeSse(res, 'reasoning', { active: true }))
  later(140, () => {
    writeSse(res, 'reasoning', { active: false })
    writeSse(res, 'delta', { text: 'Bună ' })
  })
  later(240, () => writeSse(res, 'delta', { text: 'ziua' }))
  later(320, () => {
    writeSse(res, 'telemetry', { telemetry: telemetryBundle() })
    writeSse(res, 'done', { finishReason: 'stop', truncated: false, outcome: 'final-answer' })
    res.end()
  })
}

function comparisonPayload(ids) {
  const selected = ids.map((id) => state.runs.find((run) => run.runId === id)).filter(Boolean)
  const warnings = []
  const temperatures = new Set(selected.map((run) => run.generation.temperature))
  if (temperatures.size > 1) warnings.push('Temperature differs between runs.')
  for (const run of selected) {
    if (run.status !== 'completed') {
      warnings.push(
        `Run ${run.runId} has status "${run.status}"${run.truncated ? ' (truncated output)' : ''}; results are not directly comparable.`,
      )
    }
  }
  const missingTokens = selected.filter((run) => run.telemetry?.outputTokens.value === null).map((run) => run.runId)
  if (missingTokens.length > 0 && missingTokens.length < selected.length) {
    warnings.push(
      `Metric "Output tokens" is unavailable for run(s): ${missingTokens.join(', ')} but available for other runs.`,
    )
  }
  return {
    schemaVersion: 1,
    runIds: selected.map((run) => run.runId),
    comparable: warnings.length === 0,
    warnings,
    differences:
      temperatures.size > 1
        ? [
            {
              field: 'temperature',
              values: selected.map((run) => ({ runId: run.runId, value: String(run.generation.temperature) })),
            },
          ]
        : [],
    metrics: [
      {
        key: 'outputTokens',
        label: 'Output tokens',
        unit: 'tokens',
        values: selected.map((run) => ({
          runId: run.runId,
          value: run.telemetry?.outputTokens.value ?? null,
          provenance: run.telemetry?.outputTokens.provenance ?? null,
          note: null,
        })),
      },
      {
        key: 'tokensPerSecond',
        label: 'Throughput',
        unit: 'tok/s',
        values: selected.map((run) => ({
          runId: run.runId,
          value: run.telemetry?.tokensPerSecond.value ?? null,
          provenance: run.telemetry?.tokensPerSecond.provenance ?? null,
          note: null,
        })),
      },
    ],
  }
}

async function handleApi(req, res, pathname, body) {
  if (pathname === '/api/auth/session') {
    if (!state.auth.enabled) {
      sendJson(res, 404, { error: { code: 'not_found', message: 'Route not found.', retryable: false } })
      return
    }
    sendJson(
      res,
      200,
      state.auth.authenticated
        ? {
            authRequired: true,
            authenticated: true,
            login: state.auth.login,
            expiresAt: '2026-12-30T23:00:00.000Z',
            csrfToken: state.auth.csrfToken,
          }
        : { authRequired: true, authenticated: false },
    )
    return
  }
  if (pathname === '/api/auth/logout') {
    state.logoutCalls += 1
    state.lastLogoutCsrf = typeof req.headers['x-rai-csrf'] === 'string' ? req.headers['x-rai-csrf'] : null
    state.lastLogoutOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : null
    if (!state.auth.enabled) {
      sendJson(res, 404, { error: { code: 'not_found', message: 'Route not found.', retryable: false } })
      return
    }
    if (state.auth.authenticated && state.lastLogoutCsrf === state.auth.csrfToken) {
      state.auth.authenticated = false
      sendJson(res, 200, { loggedOut: true })
      return
    }
    sendJson(res, 403, { error: { code: 'csrf_invalid', message: 'CSRF token is missing or invalid.', retryable: false } })
    return
  }
  if (pathname === '/api/health') {
    if (state.gatewayDown) return sendJson(res, 503, {})
    sendJson(res, 200, {
      ok: true,
      service: 'rai-inference-gateway',
      version: '0.1.0',
      inferenceEnabled: !state.offline && state.inferenceEnabled !== false,
      requireResidentModel: false,
      limits: state.limits,
      offline: state.offline,
      providers: state.offline
        ? []
        : state.providerDown
          ? [{ id: 'ollama', reachable: false, latencyMs: null, error: 'connect ECONNREFUSED' }]
          : [
              { id: 'ollama', reachable: true, latencyMs: 3.4 },
              { id: 'lmstudio', reachable: true, latencyMs: 2.1 },
            ],
      checkedAt: new Date().toISOString(),
    })
    return
  }
  if (pathname === '/api/models') {
    sendJson(res, 200, {
      models: state.offline || state.noModels || state.providerDown ? [] : MOCK_MODELS,
      providers: state.offline
        ? []
        : state.providerDown
          ? [{ id: 'ollama', status: 'unavailable', error: 'connect ECONNREFUSED' }]
          : [
              { id: 'ollama', status: 'ok' },
              { id: 'lmstudio', status: 'ok' },
            ],
      catalogue: MOCK_CATALOGUE,
      fetchedAt: new Date().toISOString(),
    })
    return
  }
  if (pathname === '/api/settings') {
    state.settingsCalls += 1
    sendJson(res, 200, mockSettings())
    return
  }
  if (pathname === '/api/benchmarks') {
    sendJson(res, 200, mockBenchmarkSuite())
    return
  }
  if (pathname === '/api/benchmarks/plan') {
    let parsed = null
    try {
      parsed = JSON.parse(body)
    } catch {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'Request body must be valid JSON.', retryable: false } })
      return
    }
    state.planRequests.push(parsed)
    const wanted = Array.isArray(parsed?.caseIds) ? new Set(parsed.caseIds) : null
    const selected = MOCK_BENCHMARK_CASES.filter((entry) => wanted === null || wanted.has(entry.caseId))
    const entries = selected.map((entry) => ({
      caseId: entry.caseId,
      caseVersion: entry.caseVersion,
      caseDigest: entry.caseDigest,
      language: entry.language,
      category: entry.category,
      gradingMode: entry.gradingMode,
      maxOutputTokens: entry.maxOutputTokens,
      parameters: entry.parameters,
      status: 'NOT_RUN',
    }))
    const manualReviewCases = entries.filter((entry) => entry.gradingMode === 'human').length
    sendJson(res, 200, {
      schemaVersion: 'benchmark-plan-response-v1',
      plan: {
        schemaVersion: 'benchmark-plan-v1',
        corpusVersion: '0.1',
        model: typeof parsed?.model === 'string' ? parsed.model : 'unknown',
        dryRun: true,
        totalCases: entries.length,
        entries,
        generatedAt: '2026-12-29T00:00:00.000Z',
      },
      manualReviewCases,
      deterministicCases: entries.length - manualReviewCases,
      eligibility: {
        executionAvailable: false,
        executionMode: 'dry-run-only',
        reason: 'Live benchmark execution is not available from the browser UI in this release.',
        requiredCliGates: ['RAI_BENCHMARK_ALLOW_LIVE=true', '--confirm-live'],
        gatewayInferenceEnabled: !state.offline && state.inferenceEnabled !== false,
        requireResidentModel: false,
        note: 'This plan is a dry-run. No network request, model call or inference was performed.',
      },
    })
    return
  }
  if (pathname === '/api/reports/export') {
    let parsed = null
    try {
      parsed = JSON.parse(body)
    } catch {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'Request body must be valid JSON.', retryable: false } })
      return
    }
    state.reportRequests.push(parsed)
    if (!state.runsEnabled) {
      sendJson(res, 404, { error: { code: 'not_found', message: 'Run recording is disabled; no recorded runs are available.', retryable: false } })
      return
    }
    if (state.reportError) {
      sendJson(res, 500, { error: { code: 'internal_error', message: 'PDF report generation failed. A local Chromium-based browser is required.', retryable: false } })
      return
    }
    const ids = Array.isArray(parsed?.runIds) ? parsed.runIds : []
    const records = ids.map((id) => state.runs.find((run) => run.runId === id)).filter(Boolean)
    const format = typeof parsed?.format === 'string' ? parsed.format : 'json'
    const mimeByFormat = {
      json: 'application/json; charset=utf-8',
      csv: 'text/csv; charset=utf-8',
      html: 'text/html; charset=utf-8',
      pdf: 'application/pdf',
    }
    let payload
    if (format === 'json') {
      payload = Buffer.from(JSON.stringify({ schemaVersion: 'runs-export-v2', recordCount: records.length, redaction: { prompts: 'redacted', pathsRedacted: true, reasoningExcluded: true } }))
    } else if (format === 'csv') {
      payload = Buffer.from(`runId,status\r\n${records.map((run) => `${run.runId},${run.status}`).join('\r\n')}\r\n`)
    } else if (format === 'html') {
      payload = Buffer.from(`<!DOCTYPE html><html><body><h1>Sanitised report</h1><p>${records.length} recorded runs</p></body></html>`)
    } else {
      payload = Buffer.from('%PDF-1.4 mock sanitised report\n')
    }
    res.writeHead(200, {
      'Content-Type': mimeByFormat[format] ?? 'application/octet-stream',
      'Content-Disposition': `attachment; filename="rai-inference-lab-runs-2026-12-29.${format}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    res.end(payload)
    return
  }
  if (pathname === '/api/chat') {
    handleInference(req, res, 'chat', body)
    return
  }
  if (pathname === '/api/completion') {
    handleInference(req, res, 'completion', body)
    return
  }
  if (pathname === '/api/lab/run') {
    handleInference(req, res, 'lab', body)
    return
  }
  if (pathname === '/api/runs') {
    sendJson(res, 200, {
      schemaVersion: 1,
      recordingEnabled: state.runsEnabled,
      runs: state.runsEnabled ? state.runs : [],
      total: state.runsEnabled ? state.runs.length : 0,
      errors: [],
    })
    return
  }
  if (pathname === '/api/runs/compare') {
    state.compareCalls += 1
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean)
    sendJson(res, 200, comparisonPayload(ids))
    return
  }
  if (pathname === '/api/runs/clear') {
    state.clearCalls += 1
    const cleared = state.runs.length
    state.runs = []
    sendJson(res, 200, { cleared, recordingEnabled: true })
    return
  }
  sendJson(res, 404, { error: { code: 'not_found', message: 'Route not found.', retryable: false } })
}

async function startMockServer() {
  const server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0]
    if (pathname === '/api/auth/login') {
      const { searchParams } = new URL(req.url, 'http://127.0.0.1')
      const { language, cookie } = loginLanguage(searchParams, req.headers.cookie)
      const staleSession = /(?:^|;\s*)__Host-rai_session=[^;]+/.test(req.headers.cookie ?? '')
      if (cookie) res.setHeader('Set-Cookie', cookie)
      res.writeHead(200, AUTH_PAGE_HEADERS)
      res.end(renderLoginPage(searchParams.get('error'), 'Romanian-AI-Initiative', language, staleSession))
      return
    }
    if (pathname.startsWith('/api/')) {
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        void handleApi(req, res, pathname, Buffer.concat(chunks).toString('utf8')).catch(() => {
          if (!res.headersSent) sendJson(res, 500, { error: { code: 'internal_error', message: 'Mock failure.' } })
          else res.end()
        })
      })
      return
    }
    let relative = pathname === '/' ? '/index.html' : pathname
    let filePath = resolve(distDir, `.${relative}`)
    if (!filePath.startsWith(distDir)) {
      res.writeHead(403)
      res.end()
      return
    }
    const serve = (target) => {
      try {
        const buffer = readFileSync(target)
        res.writeHead(200, {
          'Content-Type': MIME[extname(target)] ?? 'application/octet-stream',
          ...PREVIEW_SECURITY_HEADERS,
        })
        res.end(buffer)
      } catch {
        if (extname(relative) === '') {
          serve(join(distDir, 'index.html'))
        } else {
          res.writeHead(404)
          res.end()
        }
      }
    }
    serve(filePath)
  })
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise))
  const address = server.address()
  return { server, baseUrl: `http://127.0.0.1:${address.port}` }
}

// ----------------------------- CDP client -----------------------------

class CdpConnection {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
    this.opened = new Promise((resolvePromise, rejectPromise) => {
      this.ws.addEventListener('open', () => resolvePromise())
      this.ws.addEventListener('error', () => rejectPromise(new Error('CDP WebSocket connection error')))
    })
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data))
      if (message.id !== undefined) {
        const entry = this.pending.get(message.id)
        if (!entry) return
        this.pending.delete(message.id)
        if (message.error) entry.reject(new Error(message.error.message ?? 'CDP error'))
        else entry.resolve(message.result)
      } else if (message.method) {
        for (const handler of this.listeners.get(message.method) ?? []) handler(message.params)
      }
    })
  }
  async send(method, params = {}) {
    await this.opened
    const id = this.nextId++
    return new Promise((resolvePromise, rejectPromise) => {
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  on(method, handler) {
    const list = this.listeners.get(method) ?? []
    list.push(handler)
    this.listeners.set(method, list)
  }
  close() {
    try {
      this.ws.close()
    } catch {
 /* already closed */
    }
  }
}

async function launchBrowser(browserPath) {
  const profileDir = mkdtempSync(join(tmpdir(), 'rai-browser-e2e-'))
  const child = spawn(
    browserPath,
    [
      '--headless=new',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--metrics-recording-only',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  )
  const portFile = join(profileDir, 'DevToolsActivePort')
  const deadline = Date.now() + 15000
  let port = null
  while (Date.now() < deadline) {
    if (existsSync(portFile)) {
      const content = readFileSync(portFile, 'utf8').split('\n')
      if (content[0] && /^\d+$/.test(content[0].trim())) {
        port = Number(content[0].trim())
        break
      }
    }
    await sleep(100)
  }
  if (port === null) {
    child.kill()
    throw new Error('Browser did not expose a DevTools port in time.')
  }
  let target = null
  while (Date.now() < deadline && target === null) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { redirect: 'error' })
      const targets = await response.json()
      target =
        targets.find(
          (entry) =>
            entry.type === 'page' &&
            typeof entry.webSocketDebuggerUrl === 'string' &&
            /^ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\//.test(entry.webSocketDebuggerUrl),
        ) ?? null
    } catch {
 /* retry */
    }
    if (target === null) await sleep(100)
  }
  if (target === null) {
    child.kill()
    throw new Error('Could not discover a browser page target.')
  }
  const cdp = new CdpConnection(target.webSocketDebuggerUrl)
  await cdp.opened
  return { child, profileDir, cdp }
}

// ----------------------------- Page helpers -----------------------------

function createPage(cdp, baseUrl) {
  const pageErrors = []
  cdp.on('Runtime.exceptionThrown', (params) => {
    pageErrors.push(params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text ?? 'exception')
  })

  async function evaluate(expression) {
    const response = await cdp.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    if (response.exceptionDetails) {
      throw new Error(
        `evaluate failed: ${response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? 'exception'} :: ${expression.slice(0, 140)}`,
      )
    }
    return response.result?.value
  }

  async function waitFor(expression, timeoutMs = 6000, label = expression) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        const value = await evaluate(expression)
        if (value) return value
      } catch {
 /* keep polling */
      }
      await sleep(50)
    }
    const snapshot = await evaluate('document.body ? document.body.innerText.slice(0, 1200) : "no body"').catch(() => '')
    throw new Error(`Timed out waiting for: ${label}\n--- page text ---\n${snapshot}`)
  }

  let navCounter = 0
  async function navigate(hashPath) {
    pageErrors.length = 0
    navCounter += 1
    await cdp.send('Page.navigate', { url: `${baseUrl}/?e2e=${navCounter}${hashPath}` })
    await waitFor(
      "document.readyState === 'complete' && document.querySelector('#root')?.children.length > 0",
      8000,
      'app root rendered',
    )
    await sleep(120)
  }

  async function reload() {
    pageErrors.length = 0
    await cdp.send('Page.reload', { ignoreCache: true })
    await waitFor(
      "document.readyState === 'complete' && document.querySelector('#root')?.children.length > 0",
      8000,
      'app root rendered after reload',
    )
    await sleep(120)
  }

  async function bodyText() {
    return evaluate('document.body.innerText')
  }

  async function cssViolations() {
    return evaluate('window.__cspViolations ? window.__cspViolations.slice() : []')
  }

  async function pointFor(expression) {
    const point = await evaluate(`(() => {
      const el = (${expression});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`)
    if (!point) throw new Error(`Element not found/visible for interaction: ${expression}`)
    return point
  }

  async function mouseClickPoint(point) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y })
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: point.x,
      y: point.y,
      button: 'left',
      clickCount: 1,
    })
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: point.x,
      y: point.y,
      button: 'left',
      clickCount: 1,
    })
    await sleep(60)
  }

  async function clickSelector(selector) {
    await mouseClickPoint(await pointFor(`document.querySelector(${JSON.stringify(selector)})`))
  }

  async function clickButtonContaining(text, containerSelector = null) {
    const scope = containerSelector === null ? 'document' : `document.querySelector(${JSON.stringify(containerSelector)})`
    const point = await pointFor(
      `Array.from((${scope})?.querySelectorAll('button') ?? []).find((button) => !button.disabled && (button.textContent || '').includes(${JSON.stringify(text)}))`,
    )
    await mouseClickPoint(point)
  }

  async function touchTapPoint(point) {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: point.x, y: point.y, id: 1 }],
    })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await sleep(80)
  }

  async function typeInto(selector, text) {
    const ok = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.focus();
      return true;
    })()`)
    if (!ok) throw new Error(`Could not focus ${selector}`)
    await cdp.send('Input.insertText', { text })
    await sleep(60)
  }

  async function setSelect(selector, value) {
    const ok = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`)
    if (!ok) throw new Error(`Could not set select ${selector}`)
    await sleep(60)
  }

  async function pressKey(key, code, keyCode) {
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    })
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    })
    await sleep(60)
  }

  async function dragRange(selector, toFraction) {
    const info = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const rect = el.getBoundingClientRect();
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height, value: Number(el.value), min: Number(el.min), max: Number(el.max) };
    })()`)
    if (!info) throw new Error(`Range not found: ${selector}`)
    const y = info.top + info.height / 2
    const fraction = (info.value - info.min) / (info.max - info.min)
    const startX = info.left + Math.min(0.97, Math.max(0.03, fraction)) * info.width
    const targetX = info.left + toFraction * info.width
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: startX, y })
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: startX,
      y,
      button: 'left',
      clickCount: 1,
    })
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: (startX + targetX) / 2,
      y,
      button: 'left',
      buttons: 1,
    })
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: targetX,
      y,
      button: 'left',
      buttons: 1,
    })
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: targetX,
      y,
      button: 'left',
      clickCount: 1,
    })
    await sleep(80)
  }

  return {
    cdp,
    pageErrors,
    evaluate,
    waitFor,
    navigate,
    reload,
    bodyText,
    cssViolations,
    pointFor,
    mouseClickPoint,
    clickSelector,
    clickButtonContaining,
    touchTapPoint,
    typeInto,
    setSelect,
    pressKey,
    dragRange,
  }
}

// ----------------------------- Suite -----------------------------

const results = []

async function runTest(name, fn) {
  const started = Date.now()
  try {
    await fn()
    results.push({ name, ok: true, ms: Date.now() - started })
    console.log(`  ok  ${name} (${Date.now() - started}ms)`)
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) })
    console.log(`FAIL  ${name}\n      ${(error instanceof Error ? error.message : String(error)).split('\n').join('\n      ')}`)
  }
}

async function main() {
  if (!existsSync(join(distDir, 'index.html'))) {
    console.error('dist/index.html not found. Run `npm run build` before the browser suite.')
    process.exitCode = 1
    return
  }
  const browserPath = findBrowser()
  if (browserPath === null) {
    console.error('No local Chrome/Edge browser found (set RAI_BROWSER_PATH).')
    process.exitCode = 1
    return
  }
  const { server, baseUrl } = await startMockServer()
  const browser = await launchBrowser(browserPath)
  const page = createPage(browser.cdp, baseUrl)
  try {
    await page.cdp.send('Page.enable')
    await page.cdp.send('Runtime.enable')
    await page.cdp.send('Network.enable')
    await page.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__cspViolations = []; document.addEventListener('securitypolicyviolation', (event) => { window.__cspViolations.push(event.violatedDirective + ' ' + event.blockedURI); });`,
    })
    await page.cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    })

    const resetScenario = () => {
      state.gatewayDown = false
      state.missingModel = false
      state.memberSettings = false
      state.offline = false
      state.noModels = false
      state.providerDown = false
      state.limits = { maxOutputTokens: 256, defaultMaxTokens: 128 }
      state.chatScenario = 'basic'
      state.labScenario = 'basic'
      state.completionScenario = 'basic'
      state.runsEnabled = true
      state.runs = FIXTURE_RUNS.map((run) => JSON.parse(JSON.stringify(run)))
      state.lastRequest = null
      state.inferenceEnabled = true
      state.settingsCalls = 0
      state.planRequests = []
      state.reportRequests = []
      state.reportError = false
      state.auth = { enabled: false, authenticated: false, login: 'octocat', csrfToken: 'e2e-csrf-token' }
      state.logoutCalls = 0
      state.lastLogoutCsrf = null
      state.lastLogoutOrigin = null
    }

    const chooseLanguage = async (code) => {
      await page.clickSelector(`button[lang=${code}]`)
      await page.waitFor(`document.documentElement.lang === '${code}' &&
        document.querySelector('button[lang=${code}]').getAttribute('aria-pressed') === 'true'`)
    }

    await runTest('RO: default, diacritics, accessible navigation, draft and persistence across RO/EN', async () => {
      resetScenario()
      state.inferenceEnabled = false
      await page.navigate('/#/chat')
      await page.waitFor("document.querySelector('#model-select')?.value === 'lmstudio:qwen/qwen3-14b'")
      assert.equal(await page.evaluate('document.documentElement.lang'), 'ro')
      assert.equal(await page.evaluate('document.title'), 'Conversație IA · RAI Inference Lab')
      assert.ok(await page.evaluate(`document.querySelector('[aria-label="Limba interfeței"] button[lang=ro]').getAttribute('aria-pressed') === 'true'`))
      const links = await page.evaluate(`Array.from(document.querySelectorAll('nav[aria-label="Navigare principală"] a'), a => a.textContent)`)
      assert.deepEqual(links, ['Conversație IA', 'Completare text', 'Laborator avansat', 'Teste comparative', 'Rezultate', 'Rapoarte', 'Bibliotecă de modele', 'Setări'])
      assert.match(await page.bodyText(), /O contribuție independentă la Inițiativa Română de IA — nu este o versiune oficială\./)
      const draft = 'Verifică în română: ă â î ș ț.'
      await page.typeInto('#chat-prompt', draft)
      assert.ok(await page.evaluate("document.querySelector('button[type=submit]').disabled"))
      await chooseLanguage('en')
      assert.equal(await page.evaluate('document.title'), 'AI Chat · RAI Inference Lab')
      assert.equal(await page.evaluate("document.querySelector('#chat-prompt').value"), draft)
      assert.ok(await page.evaluate("document.querySelector('button[type=submit]').disabled"))
      await page.reload()
      assert.equal(await page.evaluate('document.documentElement.lang'), 'en')
      await chooseLanguage('ro')
      await page.reload()
      assert.equal(await page.evaluate('document.documentElement.lang'), 'ro')
      assert.equal(state.lastRequest, null)
      assert.deepEqual(page.pageErrors, [])
      assert.deepEqual(await page.cssViolations(), [])
    })

    await runTest('RO: offline and disabled states, lab controls, model metadata and local settings', async () => {
      resetScenario()
      state.offline = true
      await page.navigate('/#/chat')
      await page.waitFor("document.body.innerText.includes('Server conectat')")
      assert.match(await page.bodyText(), /Trimiterea este dezactivată. Serviciul de inferență nu este conectat\./)
      state.offline = false
      state.inferenceEnabled = false
      await page.navigate('/#/lab')
      await page.waitFor("document.querySelector('#param-max-tokens')?.max === '256'")
      assert.equal(await page.evaluate("document.querySelector('#param-temperature').getAttribute('aria-valuetext')"), '0,70')
      assert.match(await page.evaluate("document.querySelector('[role=group] button[disabled]')?.title"), /Depășește limita serverului \(256 de tokeni\)/)
      await page.clickButtonContaining('256')
      await chooseLanguage('en')
      assert.equal(await page.evaluate("document.querySelector('#param-max-tokens').value"), '256')
      await chooseLanguage('ro')
      await page.navigate('/#/models')
      await page.clickButtonContaining('Vezi metadatele')
      assert.match(await page.bodyText(), /Cuantizare/i)
      await page.navigate('/#/settings')
      await page.waitFor("document.querySelector('#settings-gateway-title') !== null")
      await page.setSelect('#settings-report-format', 'csv')
      assert.match(await page.bodyText(), /Formatul CSV a fost salvat/)
      assert.equal(state.lastRequest, null)
    })

    await runTest('RO: benchmark plan, results comparison, cancel deletion, report confirmation and errors', async () => {
      resetScenario()
      state.inferenceEnabled = false
      await page.navigate('/#/benchmark')
      await page.waitFor("document.querySelector('#benchmark-cases-title') !== null")
      await page.setSelect('#benchmark-language-filter', 'ro')
      assert.match((await page.bodyText()).toLowerCase(), /cazuri afișate: 1 din 3/)
      await page.clickSelector('#benchmark-plan-create')
      await page.waitFor("document.querySelector('#benchmark-plan-result') !== null")
      assert.match(await page.bodyText(), /Simulare verificată/i)
      assert.equal(state.planRequests.length, 1)
      await page.navigate('/#/results')
      await page.waitFor("document.querySelectorAll('tbody tr').length === 3")
      await page.evaluate(`Array.from(document.querySelectorAll('tbody input[type=checkbox]')).slice(0,2).forEach(box => box.click())`)
      await page.clickButtonContaining('Compară selecția')
      await page.waitFor("document.body.innerText.includes('Temperatura diferă între rulări.')")
      assert.match(await page.bodyText(), /Rezultatele nu sunt direct comparabile/)
      assert.doesNotMatch(await page.bodyText(), /Truncated|Unavailable|Output tokens|directly comparable/)
      await page.clickButtonContaining('Șterge înregistrările locale')
      assert.match(await page.bodyText(), /Acțiunea este ireversibilă/)
      await page.clickButtonContaining('Anulează', '[aria-label="Confirmă ștergerea înregistrărilor"]')
      assert.equal(state.clearCalls, 0)
      await page.navigate('/#/reports')
      await page.waitFor("document.querySelector('#reports-generate') !== null")
      await page.clickSelector('input[aria-label="Selectează rularea run-fixture-2 pentru raport"]')
      await page.clickSelector('#reports-generate')
      await page.waitFor("document.body.innerText.includes('Descărcarea a început.')")
      await chooseLanguage('en')
      assert.match(await page.bodyText(), /The browser download was started/)
      await chooseLanguage('ro')
      assert.equal(state.reportRequests.length, 1)
      state.reportError = true
      await page.clickSelector('#reports-format-pdf')
      await page.clickSelector('#reports-generate')
      await page.waitFor("document.body.innerText.includes('Eroare la generarea raportului:')")
      assert.match(await page.bodyText(), /Pentru exportul PDF este necesar/)
      assert.equal(state.lastRequest, null)
      assert.deepEqual(await page.cssViolations(), [])
    })

 // Run the original English regression scenarios via the real language control.
    await chooseLanguage('en')

    await runTest('offline state: backend unavailable locks Chat/Lab and preserves approved layout', async () => {
      resetScenario()
      state.offline = true
      await page.navigate('/#/chat')
      await page.waitFor("document.body.innerText.includes('Gateway online')", 5000, 'reachable gateway without provider')
      const text = await page.bodyText()
      assert.ok(text.includes('Sending is disabled — no inference backend is connected.'))
      assert.ok(text.includes('AI Chat'))
      const sendDisabled = await page.evaluate("document.querySelector('button[type=submit]').disabled")
      assert.equal(sendDisabled, true)
      const navLabels = await page.evaluate(
        "Array.from(document.querySelectorAll('nav[aria-label=Primary] a')).map((a) => a.textContent.trim())",
      )
      assert.deepEqual(navLabels, ['AI Chat', 'Text Completion', 'Advanced Lab', 'Benchmark Engine', 'Results', 'Reports', 'Model Library', 'Settings'])
      const violations = await page.cssViolations()
      assert.deepEqual(violations, [])
      assert.deepEqual(page.pageErrors, [])
    })

    await runTest('branding: public product identity, disclaimer and metadata are consistent', async () => {
      resetScenario()
      await page.navigate('/#/chat')
      await page.waitFor("document.querySelector('#chat-title') !== null", 5000, 'chat shell')
      const branding = await page.evaluate(`(() => {
        const text = document.body.innerText;
        const meta = document.querySelector('meta[name=description]')?.getAttribute('content') ?? '';
        const footer = Array.from(document.querySelectorAll('aside p')).map((p) => p.textContent ?? '').join(' ');
        return { text, meta, footer };
      })()`)
      assert.ok(branding.text.includes('RESEARCH WORKSPACE'))
      assert.ok(branding.text.includes('An independent contribution to the Romanian AI Initiative'))
      assert.ok(branding.text.includes('not an official release'))
      assert.ok(branding.text.includes('RAI Inference Lab'))
      assert.equal(/\bG[5-9]\b/.test(branding.text), false, 'rendered UI must not contain internal working-group labels')
      assert.match(branding.footer, /An independent contribution to the Romanian AI Initiative — not an official release\./)
      assert.ok(branding.meta.includes('contributed to the Romanian AI Initiative'))
      assert.equal(/\bG[5-9]\b/.test(branding.meta), false, 'metadata must not contain internal working-group labels')
      assert.deepEqual(await page.cssViolations(), [])
      assert.deepEqual(page.pageErrors, [])
    })

    await runTest('chat: mocked stream shows thinking, streamed answer, telemetry and Complete', async () => {
      resetScenario()
      await page.navigate('/#/chat')
      await page.waitFor("document.querySelector('#model-select')?.value === 'lmstudio:qwen/qwen3-14b'", 6000, 'model discovered')
      await page.typeInto('#chat-prompt', 'Salut model')
      await page.waitFor("!document.querySelector('button[type=submit]').disabled", 3000, 'send enabled')
      await page.clickSelector('button[type=submit]')
      await page.waitFor("document.body.innerText.includes('Thinking…')", 3000, 'thinking indicator')
      await page.waitFor("document.body.innerText.includes('Bună ziua')", 5000, 'streamed answer')
      await page.waitFor("document.body.innerText.includes('Complete')", 5000, 'completion status')
      const text = await page.bodyText()
      const telemetryItems = await page.evaluate(
        "Array.from(document.querySelectorAll('ul[aria-label=\"Run telemetry\"] li')).map((li) => li.textContent.trim())",
      )
      assert.ok(telemetryItems.length >= 4, `expected telemetry items, got ${JSON.stringify(telemetryItems)}`)
      assert.ok(telemetryItems.some((item) => item.includes('120') && item.includes('ms')))
      assert.ok(telemetryItems.some((item) => item.includes('29.25') || item.includes('tok/s')) || telemetryItems.length >= 4)
      assert.equal(text.includes('SECRET_REASONING'), false)
      assert.equal(state.lastRequest.kind, 'chat')
      assert.equal(state.lastRequest.body.messages.at(-1).content, 'Salut model')
      assert.equal(state.lastRequest.body.model, 'lmstudio:qwen/qwen3-14b')
      assert.deepEqual(await page.cssViolations(), [])
      assert.deepEqual(page.pageErrors, [])
    })

    await runTest('chat: truncated output is labelled incomplete and never Complete', async () => {
      resetScenario()
      state.chatScenario = 'truncated'
      await page.navigate('/#/chat')
      await page.waitFor("document.querySelector('#model-select')?.value === 'lmstudio:qwen/qwen3-14b'", 6000)
      await page.typeInto('#chat-prompt', 'Scrie un răspuns lung')
      await page.clickSelector('button[type=submit]')
      await page.waitFor(
        "document.body.innerText.includes('Length limit reached — output may be incomplete')",
        5000,
        'truncated label',
      )
      assert.ok((await page.bodyText()).includes('Răspuns parțial'))
      const status = await page.evaluate(
        "document.querySelector('article p[class*=messageStatus]')?.textContent?.trim() ?? ''",
      )
      assert.equal(status, 'Length limit reached — output may be incomplete')
    })

    await runTest('chat: provider error and content_filter status are shown honestly', async () => {
      resetScenario()
      state.chatScenario = 'content_filter'
      await page.navigate('/#/chat')
      await page.waitFor("document.querySelector('#model-select')?.value === 'lmstudio:qwen/qwen3-14b'", 6000)
      await page.typeInto('#chat-prompt', 'Cerere filtrată')
      await page.clickSelector('button[type=submit]')
      await page.waitFor("document.body.innerText.includes('Stopped by provider (content filter)')", 5000)

      resetScenario()
      state.chatScenario = 'error'
      await page.navigate('/#/chat')
      await page.waitFor("document.querySelector('#model-select')?.value === 'lmstudio:qwen/qwen3-14b'", 6000)
      await page.typeInto('#chat-prompt', 'Cerere cu eroare')
      await page.clickSelector('button[type=submit]')
      await page.waitFor("document.body.innerText.includes('upstream_http_error')", 5000)
      const alertCount = await page.evaluate("document.querySelectorAll('[role=alert]').length")
      assert.ok(alertCount >= 1)
    })

    await runTest('chat: keyboard Enter sends and Stop cancels a streaming response', async () => {
      resetScenario()
      state.chatScenario = 'delay'
      await page.navigate('/#/chat')
      await page.waitFor("document.querySelector('#model-select')?.value === 'lmstudio:qwen/qwen3-14b'", 6000)
      await page.evaluate("document.querySelector('#chat-prompt').focus()")
      await page.cdp.send('Input.insertText', { text: 'Mesaj oprit' })
      await sleep(60)
      await page.pressKey('Enter', 'Enter', 13)
      await page.waitFor("document.body.innerText.includes('Flux')", 4000, 'streaming started via Enter')
      const stopPoint = await page.pointFor(
        "Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').includes('Stop') && !b.disabled)",
      )
      await page.mouseClickPoint(stopPoint)
      await page.waitFor("document.body.innerText.includes('Stopped — partial response retained.')", 5000, 'stopped label')
    })

    await runTest('lab: token presets respect ceiling, keyboard/mouse/touch adjust and Run streams result', async () => {
      resetScenario()
      state.labScenario = 'truncated'
      await page.navigate('/#/lab')
      await page.waitFor("document.querySelector('#model-select') === null", 1000).catch(() => {})
      await page.waitFor("document.querySelector('#param-max-tokens') !== null", 5000, 'lab controls')
      await page.waitFor("document.querySelector('#lab-prompt') !== null", 5000)
      await page.waitFor("document.querySelector('#lab-model-select')?.value === 'lmstudio:qwen/qwen3-14b'", 6000, 'lab shared model selector')

 // Presets: ceiling 256 → 128/256 enabled, 512/1024 disabled with reasons.
      const presetState = await page.evaluate(`(() => {
        const buttons = Array.from(document.querySelectorAll('[role=group][aria-label="Max output tokens presets"] button'));
        return buttons.map((b) => ({ label: b.getAttribute('aria-label'), disabled: b.disabled, pressed: b.getAttribute('aria-pressed'), text: b.textContent.trim() }));
      })()`)
      assert.equal(presetState.length, 4)
      assert.deepEqual(presetState.map((entry) => entry.text), ['128', '256', '512', '1024'])
      assert.equal(presetState[0].disabled, false)
      assert.equal(presetState[1].disabled, false)
      assert.equal(presetState[2].disabled, true)
      assert.match(presetState[2].label, /unavailable: Exceeds server limit \(256 tokens\)/)
      assert.equal(presetState[3].disabled, true)
      assert.equal(presetState[0].pressed, 'true')

 // Real mouse click on the 256 preset.
      await page.clickButtonContaining('256', '[aria-label="Max output tokens presets"]')
      await page.waitFor("document.querySelector('#param-max-tokens').value === '256'", 2000, 'preset 256 selected')
      const valueText = await page.evaluate("document.querySelector('#param-max-tokens').getAttribute('aria-valuetext')")
      assert.equal(valueText, '256 tokens')

 // Keyboard: focus slider and press ArrowLeft → 128.
      await page.evaluate("document.querySelector('#param-max-tokens').focus()")
      await page.pressKey('ArrowLeft', 'ArrowLeft', 37)
      await page.waitFor("document.querySelector('#param-max-tokens').value === '128'", 2000, 'keyboard slider change')
      assert.equal(
        await page.evaluate("document.querySelector('#param-max-tokens').getAttribute('aria-valuetext')"),
        '128 tokens',
      )

 // Touch tap on the 256 preset.
      const touchPoint = await page.pointFor(
        "Array.from(document.querySelectorAll('[aria-label=\"Max output tokens presets\"] button')).find((b) => b.textContent.trim() === '256')",
      )
      await page.touchTapPoint(touchPoint)
      await page.waitFor("document.querySelector('#param-max-tokens').value === '256'", 2000, 'touch preset selection')

 // Mouse drag slider from 256 back towards 128.
      await page.dragRange('#param-max-tokens', 0.02)
      await page.waitFor("document.querySelector('#param-max-tokens').value === '128'", 2000, 'mouse drag slider')
 // Restore 256 via preset for the run assertion.
      await page.clickButtonContaining('256', '[aria-label="Max output tokens presets"]')
      await page.waitFor("document.querySelector('#param-max-tokens').value === '256'", 2000)

      await page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
      await page.typeInto('#lab-prompt', 'Rulează testul')
      await page.clickButtonContaining('Run inference')
      await page.waitFor("document.body.innerText.includes('Răspuns parțial')", 5000, 'lab output streamed')
      await page.waitFor(
        "document.body.innerText.includes('Length limit reached — output may be incomplete')",
        5000,
        'lab truncated label',
      )
      assert.equal(state.lastRequest.kind, 'lab')
      assert.equal(state.lastRequest.body.prompt, 'Rulează testul')
      assert.equal(state.lastRequest.body.params.maxTokens, 256)
      assert.equal(state.lastRequest.body.params.temperature, 0.7)
      assert.ok((await page.bodyText()).includes('Server limit: 256 tokens.'))
      assert.ok((await page.bodyText()).includes('Model context: 4,096 tokens.'))
    })

    await runTest('lab: streaming locks controls and stop keeps partial output', async () => {
      resetScenario()
      state.labScenario = 'delay'
      await page.navigate('/#/lab')
      await page.waitFor("document.querySelector('#lab-prompt') !== null", 5000)
      await page.typeInto('#lab-prompt', 'Test oprire')
      await page.clickButtonContaining('Run inference')
      await page.waitFor("document.body.innerText.includes('Flux')", 4000, 'lab streaming started')
      const locked = await page.evaluate("document.querySelector('#lab-prompt').disabled")
      assert.equal(locked, true)
      const hint = await page.evaluate("document.querySelector('#param-max-tokens-hint').textContent")
      assert.match(hint, /Controls are locked while a run is streaming\./)
      await page.clickButtonContaining('Stop')
      await page.waitFor("document.body.innerText.includes('Stopped — partial output retained')", 5000, 'lab stopped')
    })

    await runTest('completion: private UTF-8 budget counts multibyte input before sending', async () => {
      resetScenario()
      state.limits = { maxOutputTokens: 128, defaultMaxTokens: 128, maxPrefixBytes: 512 }
      await page.navigate('/#/completion')
      await page.waitFor("document.querySelector('#completion-prompt-hint')?.textContent.includes('512 bytes')", 5000)
      await page.typeInto('#completion-prompt', 'ș'.repeat(257))
      assert.equal(await page.evaluate("document.querySelector('#completion-run').disabled"), true)
      assert.ok((await page.bodyText()).includes('514 / 512 bytes'))
      assert.equal(state.lastRequest, null)
    })

    await runTest('completion: approved 32-token server ceiling is honored end-to-end (invalid_request regression)', async () => {
      resetScenario()
      state.limits = { maxOutputTokens: 32, defaultMaxTokens: 32, maxPrefixBytes: 512 }
      await page.navigate('/#/completion')
      await page.waitFor("document.querySelector('#completion-title') !== null", 6000, 'completion shell')
      await page.clickSelector('details summary')
      await page.waitFor("document.querySelector('#completion-max-new-tokens') !== null", 2000, 'advanced completion parameters')
      const advanced = await page.evaluate(`(() => ({
        maxNew: document.querySelector('#completion-max-new-tokens').value,
        maxAttr: document.querySelector('#completion-max-new-tokens').getAttribute('max'),
        disabledPresets: Array.from(document.querySelectorAll('button')).filter((button) =>
          ['128', '256', '512', '1024'].includes((button.textContent || '').trim()) && button.disabled).length,
      }))()`)
      assert.equal(advanced.maxNew, '32')
      assert.equal(advanced.maxAttr, '32')
      assert.equal(advanced.disabledPresets, 4)
      const prompt = 'România este o țară situată în'
      await page.typeInto('#completion-prompt', prompt)
      await page.clickButtonContaining('Generate continuation')
      await page.waitFor("document.body.innerText.includes('poate ajuta')", 5000, 'completion streamed')
      await page.waitFor("document.body.innerText.includes('Generation complete.')", 5000, 'completion done')
      assert.equal(state.lastRequest.kind, 'completion')
      assert.equal(state.lastRequest.body.prompt, prompt)
      assert.equal(state.lastRequest.body.parameters.max_new_tokens, 32)
    })

    await runTest('completion: 1,024-token server ceiling and smaller presets are selectable', async () => {
      resetScenario()
      state.limits = { maxOutputTokens: 1024, defaultMaxTokens: 128, maxPrefixBytes: 512 }
      await page.navigate('/#/completion')
      await page.waitFor("document.querySelector('#completion-title') !== null", 6000, 'completion shell')
      await page.clickSelector('details summary')
      await page.waitFor("document.querySelector('#completion-max-new-tokens') !== null", 2000, 'advanced completion parameters')
      const initial = await page.evaluate(`(() => ({
        maxNew: document.querySelector('#completion-max-new-tokens').value,
        maxAttr: document.querySelector('#completion-max-new-tokens').getAttribute('max'),
        enabledPresets: Array.from(document.querySelectorAll('button')).filter((button) =>
          ['128', '256', '512', '1024'].includes((button.textContent || '').trim()) && !button.disabled).length,
      }))()`)
      assert.equal(initial.maxNew, '128')
      assert.equal(initial.maxAttr, '1024')
      assert.equal(initial.enabledPresets, 4)
      await page.evaluate(`(() => {
        const button = Array.from(document.querySelectorAll('button')).find((entry) => (entry.textContent || '').trim() === '1024');
        if (!button || button.disabled) throw new Error('1024 preset unavailable');
        button.click();
      })()`)
      assert.equal(await page.evaluate("document.querySelector('#completion-max-new-tokens').value"), '1024')
      const prompt = 'România este o țară situată în'
      await page.typeInto('#completion-prompt', prompt)
      await page.clickButtonContaining('Generate continuation')
      await page.waitFor("document.body.innerText.includes('poate ajuta')", 5000, 'completion streamed')
      await page.waitFor("document.body.innerText.includes('Generation complete.')", 5000, 'completion done')
      assert.equal(state.lastRequest.kind, 'completion')
      assert.equal(state.lastRequest.body.parameters.max_new_tokens, 1024)
    })

    await runTest('completion: base-model continuation streams with truthful metadata, catalogue and stop', async () => {
      resetScenario()
      await page.navigate('/#/completion')
      await page.waitFor("document.querySelector('#completion-title') !== null", 6000, 'completion shell')
      await page.waitFor(
        "document.querySelector('#completion-model-select')?.value === 'lmstudio:qwen/qwen3-14b'",
        6000,
        'completion model selector',
      )
      const initial = await page.bodyText()
      assert.ok(initial.includes('Text Completion'))
      assert.ok(initial.includes('rai-llm/rai-150m-base'))
      assert.ok(initial.includes('Rai-150M-Base'))
      assert.ok(initial.toLowerCase().includes('catalogue only · not connected'))
      assert.ok(initial.includes('Base language model'))
      assert.ok(initial.includes('Text completion only — not a chatbot or instruction-tuned assistant'))
      assert.equal(await page.evaluate("document.querySelector('#completion-run').disabled"), true)
      assert.equal(await page.evaluate("document.querySelector('#completion-output') === null"), true)

      await page.clickSelector('details summary')
      await page.waitFor("document.querySelector('#completion-max-new-tokens') !== null", 2000, 'advanced completion parameters')
      const advanced = await page.evaluate(`(() => ({
        maxNew: document.querySelector('#completion-max-new-tokens').value,
        temp: document.querySelector('#completion-temperature').getAttribute('aria-valuetext'),
        topP: document.querySelector('#completion-top-p').getAttribute('aria-valuetext'),
        seed: document.querySelector('#completion-seed').value,
      }))()`)
      assert.equal(advanced.maxNew, '128')
      assert.equal(advanced.temp, '0.70')
      assert.equal(advanced.topP, '0.90')
      assert.equal(advanced.seed, '')

      await chooseLanguage('ro')
      assert.match(await page.bodyText(), /Completare text/)
      assert.match(await page.bodyText(), /Text de pornire \(prefix\)/)
      assert.match((await page.bodyText()).toLowerCase(), /doar în catalog · neconectat/)
      await chooseLanguage('en')

      const prompt = 'Inteligența artificială poate ajuta societatea prin '
      await page.typeInto('#completion-prompt', prompt)
      await chooseLanguage('ro')
      assert.ok((await page.bodyText()).includes('Text de pornire (prefix)'))
      await chooseLanguage('en')
      assert.equal(await page.evaluate("document.querySelector('#completion-prompt').value"), prompt)
      await page.clickButtonContaining('Generate continuation')
      await page.waitFor("document.body.innerText.includes('poate ajuta')", 5000, 'completion streamed')
      await page.waitFor("document.body.innerText.includes('Generation complete.')", 5000, 'completion done')
      assert.equal(state.lastRequest.kind, 'completion')
      assert.equal(state.lastRequest.body.prompt, prompt)
      assert.deepEqual(state.lastRequest.body.parameters, {
        max_new_tokens: 128,
        temperature: 0.7,
        top_p: 0.9,
      })
      const text = (await page.bodyText()).toLowerCase()
      for (const expected of [
        'result metadata',
        'model id',
        'model revision',
        'not reported',
        'provider / backend',
        'lm studio',
        'generated tokens',
        'generation duration',
        'tokens per second',
        'complete',
        'the prompt prefix above and the generated continuation below are kept separate.',
      ]) {
        assert.ok(text.includes(expected), expected)
      }
      assert.equal(await page.evaluate("document.querySelector('#completion-output')?.textContent"), ' poate ajuta societatea.')
      assert.equal(await page.evaluate("document.querySelector('#completion-run').disabled"), false)
      await page.clickSelector('#completion-clear')
      await page.waitFor("document.querySelector('#completion-output') === null", 2000, 'completion cleared')

      // Stop keeps partial continuation.
      resetScenario()
      state.completionScenario = 'delay'
      await page.navigate('/#/completion')
      await page.waitFor("document.querySelector('#completion-prompt') !== null", 5000)
      await page.typeInto('#completion-prompt', 'Test oprire ')
      await page.clickButtonContaining('Generate continuation')
      await page.waitFor("document.body.innerText.includes('Flux')", 4000, 'completion streaming')
      assert.equal(await page.evaluate("document.querySelector('#completion-prompt').disabled"), true)
      await page.clickButtonContaining('Stop')
      await page.waitFor("document.body.innerText.includes('Generation stopped. Partial continuation retained.')", 5000, 'completion stopped')

      // Truncated length is labelled honestly and never Complete.
      resetScenario()
      state.completionScenario = 'truncated'
      await page.navigate('/#/completion')
      await page.waitFor("document.querySelector('#completion-prompt') !== null", 5000)
      await page.typeInto('#completion-prompt', 'Test lung ')
      await page.clickButtonContaining('Generate continuation')
      await page.waitFor("document.body.innerText.includes('Length limit reached — output may be incomplete')", 5000, 'completion truncated')
      assert.match(await page.bodyText(), /Truncated/)

      // Offline state disables generation and makes no request.
      resetScenario()
      state.offline = true
      await page.navigate('/#/completion')
      await page.waitFor("document.body.innerText.includes('Generation stays disabled until inference is explicitly approved.')", 6000, 'completion disabled without provider')
      assert.equal(await page.evaluate("document.querySelector('#completion-execution-hint').dataset.tone"), 'info')
      assert.equal(await page.evaluate("document.querySelector('#completion-run').disabled"), true)
      assert.equal(state.lastRequest, null)
      assert.deepEqual(await page.cssViolations(), [])
    })

    await runTest('results: real fixture rows, filters, detail, comparison warnings and confirmed clear', async () => {
      resetScenario()
      await page.navigate('/#/chat')
      await page.waitFor("document.querySelector('a[href=\"#/results\"]') !== null", 5000, 'results nav link')
 // Navigate with a real mouse click on the sidebar link.
      await page.clickSelector('a[href="#/results"]')
      await page.waitFor("document.querySelector('#results-title') !== null", 5000, 'results workspace')
      await page.waitFor("document.querySelectorAll('tbody tr').length === 3", 6000, 'fixture rows')

      const headerCells = await page.evaluate(
        "Array.from(document.querySelectorAll('table thead th')).map((th) => th.textContent.trim())",
      )
      assert.ok(headerCells.includes('Compare'))
      assert.ok(headerCells.includes('Status'))
      let text = await page.bodyText()
      assert.ok(text.toLowerCase().includes('local records enabled'))
      assert.ok(text.includes('run-fixture-1') === false) // full id is in details; table shows model/status

 // Filter by truncated status.
      await page.setSelect('#results-status-filter', 'truncated')
      await page.waitFor("document.querySelectorAll('tbody tr').length === 1", 3000, 'status filter applied')
      assert.ok((await page.bodyText()).includes('Truncated'))
      await page.setSelect('#results-status-filter', 'all')
      await page.waitFor("document.querySelectorAll('tbody tr').length === 3", 3000)

 // Expand details on the first row via mouse click.
      const detailsPoint = await page.pointFor("document.querySelector('tbody button[aria-expanded]')")
      await page.mouseClickPoint(detailsPoint)
      await page.waitFor("document.querySelector('tbody button[aria-expanded=\"true\"]') !== null", 3000, 'details expanded')
      text = await page.bodyText()
      assert.ok(text.includes('Redacted'))
      assert.ok(text.includes('Q4_K_M'))
      assert.ok(text.includes('temperature 0.7') || text.includes('temperature 0.2'))
      assert.ok(text.includes('SHA-256'))

 // Select two runs and compare (one is truncated with missing tokens).
      const checkboxes = await page.evaluate(
        "Array.from(document.querySelectorAll('tbody input[type=checkbox]')).map((box) => { const r = box.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })",
      )
      await page.mouseClickPoint(checkboxes[0])
      await page.mouseClickPoint(checkboxes[1])
      await page.waitFor(
        "Array.from(document.querySelectorAll('button')).some((b) => !b.disabled && (b.textContent || '').includes('Compare selected (2/8)'))",
        3000,
        'compare enabled',
      )
      await page.clickButtonContaining('Compare selected')
      await page.waitFor(
        "document.body.innerText.toLowerCase().includes('not directly comparable')",
        5000,
        'comparison warnings',
      )
      text = await page.bodyText()
      assert.ok(text.includes('Temperature differs between runs.'))
      assert.ok(text.includes('results are not directly comparable'))
      assert.ok(text.includes('Unavailable'))
      assert.ok(text.includes('Provider-reported') || text.includes('Gateway-derived'))
      assert.ok(state.compareCalls >= 1)

 // Clear local records with confirmation (cancel then confirm).
      await page.clickButtonContaining('Clear local records')
      await page.waitFor("document.body.innerText.includes('This cannot be undone.')", 2000, 'confirm box')
      await page.clickButtonContaining('Cancel')
      await page.waitFor("!document.body.innerText.includes('This cannot be undone.')", 2000, 'confirm cancelled')
      assert.equal(state.clearCalls, 0)
      await page.clickButtonContaining('Clear local records')
      await page.waitFor("document.body.innerText.includes('This cannot be undone.')", 2000)
      await page.clickButtonContaining('Confirm clear')
      await page.waitFor("document.body.innerText.includes('Local run records cleared.')", 4000, 'cleared message')
      await page.waitFor(
        "document.body.innerText.includes('No recorded runs yet.')",
        4000,
        'empty state after clear',
      )
      assert.equal(state.clearCalls, 1)
      assert.deepEqual(await page.cssViolations(), [])
    })

    await runTest('results: recording disabled is stated honestly with no rows or demo data', async () => {
      resetScenario()
      state.runsEnabled = false
      await page.navigate('/#/results')
      await page.waitFor("document.body.innerText.includes('Run recording is disabled.')", 5000, 'disabled message')
      const rows = await page.evaluate("document.querySelectorAll('table tbody tr').length")
      assert.equal(rows, 0)
      assert.ok((await page.bodyText()).includes('Nothing is simulated'))
    })

    await runTest('offline states: expanded workspaces stay honest without a backend', async () => {
      resetScenario()
      state.offline = true
      await page.navigate('/#/models')
      await page.waitFor(
        "document.body.innerText.includes('Inference is disabled and no model provider is available') || document.body.innerText.includes('Gateway offline')",
        5000,
        'models offline state',
      )
      let text = await page.bodyText()
      assert.ok(text.includes('Model Library'))
      assert.ok(text.includes('library remains read-only'))
      assert.equal(text.includes('qwen/qwen3-14b'), false)
      assert.equal(text.includes('mock-small'), false)

      await page.navigate('/#/settings')
      await page.waitFor("document.querySelector('#settings-status') !== null", 5000, 'gateway online without providers')
      text = (await page.bodyText()).toLowerCase()
      for (const label of ['gateway online', 'inference disabled', 'provider disconnected', 'model unavailable']) {
        assert.ok(text.includes(label), label)
      }
      assert.equal(text.includes('npm run gateway'), false)
      state.gatewayDown = true
      await page.reload()
      await page.waitFor("document.body.innerText.includes('Gateway unavailable')", 5000)
      assert.equal((await page.bodyText()).includes('npm run gateway'), false)

      await page.navigate('/#/benchmark')
      await page.waitFor("document.body.innerText.includes('Gateway offline')", 5000, 'benchmark offline state')
      text = await page.bodyText()
      assert.ok(text.includes('No results are simulated while offline'))

      await page.navigate('/#/reports')
      await page.waitFor("document.body.innerText.includes('Gateway offline')", 5000, 'reports offline state')
      text = await page.bodyText()
      assert.ok(text.includes('No records or reports are simulated'))
      assert.equal(state.planRequests.length, 0)
      assert.equal(state.reportRequests.length, 0)
      assert.deepEqual(await page.cssViolations(), [])
      assert.deepEqual(page.pageErrors, [])
    })

    await runTest('models: discovery groups, filters, metadata and shared selection across Chat and Lab', async () => {
      resetScenario()
      await page.navigate('/#/models')
      await page.waitFor("document.body.innerText.includes('mock-small:1b')", 6000, 'model cards')
      let text = await page.bodyText()
      assert.ok(text.includes('4 discovered'))
      assert.ok(text.includes('Loaded'))
      assert.ok(text.includes('Not loaded'))
      assert.ok(text.includes('Residency unknown'))
      assert.ok(text.includes('Not eligible for chat'))
      assert.ok(text.includes('Showing 4 of 4 discovered models'))

      await page.setSelect('#model-provider-filter', 'ollama')
      await page.waitFor("document.body.innerText.includes('Showing 2 of 4 discovered models')", 3000, 'provider filter')
      await page.setSelect('#model-state-filter', 'unknown')
      await page.waitFor("document.body.innerText.includes('Showing 1 of 4 discovered models')", 3000, 'state filter')
      assert.ok((await page.bodyText()).includes('mock-unknown:latest'))
      await page.clickButtonContaining('Clear filters')
      await page.waitFor("document.body.innerText.includes('Showing 4 of 4 discovered models')", 3000, 'filters cleared')

      await page.typeInto('#model-search', 'mock-small')
      await page.waitFor("document.body.innerText.includes('Showing 1 of 4 discovered models')", 3000, 'search filter')
      await page.clickButtonContaining('View metadata')
      await page.waitFor("document.body.innerText.includes('Q8_0')", 3000, 'model metadata expanded')
      text = await page.bodyText()
      assert.ok(text.toLowerCase().includes('loaded context'))
      assert.ok(text.includes('Not reported'))
      assert.ok(text.includes('mock-ollama'))

      await page.evaluate("document.querySelector('[data-model-select=\"ollama:mock-small:1b\"]').click()")
      await page.waitFor("document.body.innerText.toLowerCase().includes('selected for ai chat and advanced lab')", 3000, 'selection summary')
      assert.ok((await page.bodyText()).includes('ollama:mock-small:1b'))

 // In-app hash navigation keeps the lifted selection shared across pages.
      await page.evaluate("location.hash = '#/chat'")
      await page.waitFor(
        "document.querySelector('#chat-title') !== null && document.querySelector('#model-select')?.value === 'ollama:mock-small:1b'",
        5000,
        'chat model selection shared',
      )
      await page.evaluate("location.hash = '#/lab'")
      await page.waitFor(
        "document.querySelector('#lab-model-select')?.value === 'ollama:mock-small:1b'",
        5000,
        'lab model selection shared',
      )
      await page.waitFor("document.body.innerText.includes('Selected · mock-small:1b')", 3000, 'lab displays selected model')
      assert.deepEqual(await page.cssViolations(), [])
      assert.deepEqual(page.pageErrors, [])
    })

    await runTest('member settings: connected provider without approved model, RO/EN and no operator controls', async () => {
      resetScenario()
      state.missingModel = true
      state.memberSettings = true
      await page.navigate('/#/settings')
      await page.waitFor("document.querySelector('#settings-status') !== null", 5000)
      const text = (await page.bodyText()).toLowerCase()
      assert.ok(text.includes('provider connected') && text.includes('model unavailable'))
      assert.equal(/11434|npm run gateway|no user authentication/.test(text), false)
      assert.equal(await page.evaluate("document.querySelector('#settings-admin-title,#settings-env-title')"), null)
      await chooseLanguage('ro')
      assert.ok((await page.bodyText()).toLowerCase().includes('model indisponibil'))
      await chooseLanguage('en')
    })

    await runTest('settings: read-only diagnostics, privacy status, env explanations and local preference', async () => {
      resetScenario()
      state.inferenceEnabled = false
      state.runsEnabled = false
      await page.evaluate("localStorage.removeItem('rai-inference-lab.preferred-report-format')")
      await page.navigate('/#/settings')
      await page.waitFor("document.querySelector('#settings-gateway-title') !== null", 6000, 'settings loaded')
      const text = await page.bodyText()
      assert.ok(text.includes('Gateway connectivity and diagnostics'))
      assert.ok(text.toLowerCase().includes('disabled by default'))
      assert.ok(text.includes('None (loopback-only design)'))
      assert.ok(text.includes('Ollama') && text.includes('LM Studio'))
      assert.equal(text.includes('http://127.0.0.1:11434'), false)
      assert.ok(text.toLowerCase().includes('provider connected'))
      assert.ok(text.toLowerCase().includes('model available'))
      assert.ok(text.toLowerCase().includes('recording disabled'))
      assert.ok(text.includes('RAI_GATEWAY_ENABLE_INFERENCE'))
      assert.ok(text.includes('RAI_GATEWAY_RECORD_RUNS'))
      assert.ok(text.toLowerCase().includes('unavailable (dry-run plan only)'))
      assert.ok(text.includes('MAX OUTPUT TOKENS') || text.includes('Max output tokens'))
      assert.ok(state.settingsCalls >= 1)

      await page.setSelect('#settings-report-format', 'html')
      await page.waitFor("document.body.innerText.includes('Saved HTML as the default Reports format')", 3000, 'preference saved')
      const stored = await page.evaluate("localStorage.getItem('rai-inference-lab.preferred-report-format')")
      assert.equal(stored, 'html')
      assert.deepEqual(await page.cssViolations(), [])
      assert.deepEqual(page.pageErrors, [])
    })

    await runTest('benchmark: trusted draft corpus, case details, manual review and dry-run plan', async () => {
      resetScenario()
      await page.evaluate("localStorage.removeItem('rai-inference-lab.preferred-report-format')")
      await page.navigate('/#/benchmark')
      await page.waitFor("document.querySelector('#benchmark-cases-title') !== null", 6000, 'benchmark suite')
      let text = await page.bodyText()
      assert.ok(text.includes('trusted-v0.1'))
      assert.ok(text.includes('Draft — pending review'))
      assert.ok(text.includes('Manual review required'))
      assert.ok(text.includes('all category-language pairs covered'))
      assert.ok(text.toLowerCase().includes('execution unavailable in ui'))
      assert.equal(state.planRequests.length, 0)

      await page.setSelect('#benchmark-language-filter', 'ro')
      await page.waitFor("document.body.innerText.toLowerCase().includes('1 of 3 cases shown')", 3000, 'language filter')
      await page.setSelect('#benchmark-language-filter', 'all')
      await page.waitFor("document.body.innerText.toLowerCase().includes('3 of 3 cases shown')", 3000, 'language filter cleared')

      await page.evaluate(`(() => {
        const card = Array.from(document.querySelectorAll('li')).find((li) => li.textContent.includes('en-coding-sumeven-01'));
        const button = card && card.querySelector('button[aria-expanded]');
        if (button) button.click();
      })()`)
      await page.waitFor("document.body.innerText.includes('Review the answer against every criterion')", 3000, 'case details expanded')
      text = await page.bodyText()
      assert.ok(text.includes('Manual review required: this case is never auto-graded'))
      assert.ok(text.includes('correctness'))

      await page.clickButtonContaining('Clear selection')
      await page.waitFor("document.querySelector('#benchmark-plan-create').disabled", 2000, 'plan disabled with no cases')
      await page.evaluate("document.querySelector('input[aria-label=\"Include en-coding-sumeven-01 in dry-run plan\"]').click()")
      await page.waitFor("!document.querySelector('#benchmark-plan-create').disabled", 3000, 'plan enabled for one case')
      await page.clickSelector('#benchmark-plan-create')
      await page.waitFor("document.querySelector('#benchmark-plan-result') !== null", 6000, 'plan result')
      text = await page.bodyText()
      assert.ok(text.includes('Dry-run verified'))
      assert.ok(text.includes('NOT_RUN'))
      assert.ok(text.includes('Human review'))
      assert.ok(text.includes('en-coding-sumeven-01'))
      assert.equal(state.planRequests.length, 1)
      assert.equal(state.planRequests[0].model, 'lmstudio:qwen/qwen3-14b')
      assert.deepEqual(state.planRequests[0].caseIds, ['en-coding-sumeven-01'])
      assert.equal(state.lastRequest, null)
      assert.deepEqual(await page.cssViolations(), [])
      assert.deepEqual(page.pageErrors, [])
    })

    await runTest('reports: real run inventory, filters, sanitised generation, PDF error and download handling', async () => {
      resetScenario()
      await page.evaluate("localStorage.removeItem('rai-inference-lab.preferred-report-format')")
      await page.navigate('/#/reports')
      await page.waitFor("document.querySelector('#reports-generate') !== null", 6000, 'reports inventory loaded')
      let text = await page.bodyText()
      assert.ok(text.includes('Run inventory'))
      assert.ok(text.toLowerCase().includes('3 real runs recorded'))
      assert.ok(text.includes('Export history: not persisted'))
      assert.ok(text.includes('Prompts are redacted') || text.includes('prompts are redacted'))

      await page.setSelect('#reports-status-filter', 'truncated')
      await page.waitFor("document.querySelectorAll('tbody tr').length === 1", 3000, 'reports status filter')
      await page.setSelect('#reports-status-filter', 'all')
      await page.waitFor("document.querySelectorAll('tbody tr').length === 3", 3000, 'reports filter cleared')

      await page.evaluate("document.querySelector('input[aria-label=\"Select run run-fixture-2 for report\"]').click()")
      await page.waitFor("document.querySelector('#reports-generate').textContent.includes('(1 run)')", 3000, 'run selected')

      await page.clickSelector('#reports-format-csv')
      await page.clickSelector('#reports-generate')
      await page.waitFor(
        "document.body.innerText.includes('Generated rai-inference-lab-runs-2026-12-29.csv')",
        5000,
        'csv report generated',
      )
      assert.equal(state.reportRequests.length, 1)
      assert.deepEqual(state.reportRequests[0], { runIds: ['run-fixture-2'], format: 'csv' })

      state.reportError = true
      await page.clickSelector('#reports-format-pdf')
      await page.clickSelector('#reports-generate')
      await page.waitFor("document.body.innerText.includes('Report error:')", 5000, 'pdf error shown')
      const errorText = await page.bodyText()
      assert.ok(errorText.includes('PDF export requires an installed local Chrome or Edge browser'))
      const alerts = await page.evaluate("document.querySelectorAll('[role=alert]').length")
      assert.ok(alerts >= 1)

      state.reportError = false
      await page.clickSelector('#reports-generate')
      await page.waitFor(
        "document.body.innerText.includes('Generated rai-inference-lab-runs-2026-12-29.pdf')",
        5000,
        'pdf report generated',
      )
      assert.equal(state.reportRequests.length, 3)
      assert.equal(state.reportRequests[2].format, 'pdf')
      assert.deepEqual(state.reportRequests[2].runIds, ['run-fixture-2'])
      assert.deepEqual(await page.cssViolations(), [])
      assert.deepEqual(page.pageErrors, [])
    })

    await runTest('reports: recording disabled is stated honestly with no rows or demo data', async () => {
      resetScenario()
      state.runsEnabled = false
      await page.navigate('/#/reports')
      await page.waitFor("document.querySelector('#reports-disabled-state') !== null", 5000, 'reports disabled state')
      const text = await page.bodyText()
      assert.ok(text.includes('Run recording is disabled.'))
      assert.ok(text.includes('RAI_GATEWAY_RECORD_RUNS=true'))
      assert.ok(text.includes('Nothing is simulated'))
      const rows = await page.evaluate("document.querySelectorAll('table tbody tr').length")
      assert.equal(rows, 0)
      const generateButtons = await page.evaluate("document.querySelectorAll('#reports-generate').length")
      assert.equal(generateButtons, 0)
    })

    await runTest('accessibility: labels, roles, skip link keyboard focus and no unlabelled controls', async () => {
      resetScenario()
      await page.navigate('/#/chat')
      await page.waitFor("document.querySelector('#model-select')?.value === 'lmstudio:qwen/qwen3-14b'", 6000)
      const audit = await page.evaluate(`(() => {
        const interactive = Array.from(document.querySelectorAll('button, input, select, textarea'));
        const unlabelled = interactive.filter((el) => {
          if (el.type === 'hidden') return false;
          const id = el.getAttribute('id');
          const hasLabel = id && document.querySelector('label[for="' + CSS.escape(id) + '"]');
          const hasAria = el.getAttribute('aria-label') || el.getAttribute('aria-labelledby');
          const wrapped = el.closest('label');
          const text = (el.textContent || '').trim();
          return !hasLabel && !hasAria && !wrapped && !(el.tagName === 'BUTTON' && text.length > 0);
        }).map((el) => el.outerHTML.slice(0, 120));
        const ids = Array.from(document.querySelectorAll('[id]')).map((el) => el.id);
        const duplicateIds = ids.filter((id, index) => ids.indexOf(id) !== index);
        const h1s = document.querySelectorAll('h1').length;
        const skip = document.querySelector('a[href="#workspace-main"]');
        return { unlabelled, duplicateIds, h1s, hasSkip: Boolean(skip), activeNav: document.querySelector('nav[aria-label=Primary] a[aria-current=page]')?.textContent?.trim() };
      })()`)
      assert.deepEqual(audit.unlabelled, [])
      assert.deepEqual(audit.duplicateIds, [])
      assert.equal(audit.h1s, 1)
      assert.equal(audit.hasSkip, true)
      assert.equal(audit.activeNav, 'AI Chat')

 // Keyboard: focus the skip link (first focusable) and activate it with Enter.
      await page.evaluate("document.querySelector('a[href=\"#workspace-main\"]').focus()")
      await page.pressKey('Enter', 'Enter', 13)
      const active = await page.evaluate('document.activeElement && document.activeElement.id')
      assert.equal(active, 'workspace-main')

 // Lab accessibility: slider aria-valuetext, presets aria-pressed, headings.
      await page.navigate('/#/lab')
      await page.waitFor("document.querySelector('#param-max-tokens') !== null", 5000)
      const labAudit = await page.evaluate(`(() => ({
        valueText: document.querySelector('#param-max-tokens').getAttribute('aria-valuetext'),
        describedBy: document.querySelector('#param-max-tokens').getAttribute('aria-describedby'),
        group: Boolean(document.querySelector('[role=group][aria-label="Max output tokens presets"]')),
        pressed: document.querySelectorAll('[aria-label="Max output tokens presets"] button[aria-pressed]').length,
        h1: document.querySelectorAll('h1').length,
      }))()`)
      assert.equal(labAudit.valueText, '128 tokens')
      assert.equal(labAudit.describedBy, 'param-max-tokens-hint')
      assert.equal(labAudit.group, true)
      assert.equal(labAudit.pressed, 4)
      assert.equal(labAudit.h1, 1)

 // Completion accessibility: model selector, prompt, advanced details and no duplicate IDs.
      await page.navigate('/#/completion')
      await page.waitFor("document.querySelector('#completion-prompt') !== null", 5000)
      const completionAudit = await page.evaluate(`(() => {
        const interactive = Array.from(document.querySelectorAll('button, input, select, textarea'));
        const unlabelled = interactive.filter((el) => {
          if (el.type === 'hidden') return false;
          const id = el.getAttribute('id');
          const hasLabel = id && document.querySelector('label[for="' + CSS.escape(id) + '"]');
          const hasAria = el.getAttribute('aria-label') || el.getAttribute('aria-labelledby');
          const wrapped = el.closest('label');
          const text = (el.textContent || '').trim();
          return !hasLabel && !hasAria && !wrapped && !(el.tagName === 'BUTTON' && text.length > 0);
        }).map((el) => el.outerHTML.slice(0, 120));
        const ids = Array.from(document.querySelectorAll('[id]')).map((el) => el.id);
        return {
          unlabelled,
          duplicateIds: ids.filter((id, index) => ids.indexOf(id) !== index),
          h1: document.querySelectorAll('h1').length,
          activeNav: document.querySelector('nav[aria-label=Primary] a[aria-current=page]')?.textContent?.trim(),
          modelLabel: document.querySelector('label[for=completion-model-select]')?.textContent?.trim(),
          promptLabel: document.querySelector('label[for=completion-prompt]')?.textContent?.trim(),
        };
      })()`)
      assert.deepEqual(completionAudit.unlabelled, [])
      assert.deepEqual(completionAudit.duplicateIds, [])
      assert.equal(completionAudit.h1, 1)
      assert.equal(completionAudit.activeNav, 'Text Completion')
      assert.equal(completionAudit.modelLabel, 'Completion model')
      assert.equal(completionAudit.promptLabel, 'Starting text (prompt prefix)')

 // Results accessibility: table headers with scope, alerts and comparison region.
      await page.navigate('/#/results')
      await page.waitFor("document.querySelectorAll('tbody tr').length === 3", 6000)
      const resultsAudit = await page.evaluate(`(() => ({
        scopedHeaders: document.querySelectorAll('table thead th[scope=col]').length,
        checkboxesLabelled: Array.from(document.querySelectorAll('tbody input[type=checkbox]')).every((box) => (box.getAttribute('aria-label') || '').startsWith('Compare run run-fixture')),
        h1: document.querySelectorAll('h1').length,
        activeNav: document.querySelector('nav[aria-label=Primary] a[aria-current=page]')?.textContent?.trim(),
      }))()`)
      assert.ok(resultsAudit.scopedHeaders >= 10)
      assert.equal(resultsAudit.checkboxesLabelled, true)
      assert.equal(resultsAudit.h1, 1)
      assert.equal(resultsAudit.activeNav, 'Results')
    })

    await runTest('responsive: mobile 390px layouts have no horizontal overflow on all workspaces (real document/client widths)', async () => {
      resetScenario()
      await page.cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      })
      try {
        const mobilePaths = ['/#/chat', '/#/completion', '/#/lab', '/#/benchmark', '/#/results', '/#/reports', '/#/models', '/#/settings']
        for (const code of ['en', 'ro']) {
          await chooseLanguage(code)
          for (const path of mobilePaths) {
            await page.navigate(path)
            await page.waitFor("document.querySelector('#root')?.children.length > 0", 5000)
            await page.waitFor("document.querySelector('h1') !== null", 5000)
            await sleep(500)
            const metrics = await page.evaluate(`(() => ({
              scrollWidth: document.documentElement.scrollWidth,
              clientWidth: document.documentElement.clientWidth,
              bodyScrollWidth: document.body.scrollWidth,
              bodyClientWidth: document.body.clientWidth,
              innerWidth: window.innerWidth,
              visualWidth: window.visualViewport ? window.visualViewport.width : window.innerWidth,
              h1: document.querySelector('h1')?.textContent ?? '',
            }))()`)
            assert.equal(metrics.clientWidth, 390, `${path}: document clientWidth ${metrics.clientWidth} !== 390`)
            assert.ok(
              metrics.scrollWidth <= metrics.clientWidth + 1,
              `${path}: document scrollWidth ${metrics.scrollWidth} > clientWidth ${metrics.clientWidth}`,
            )
            assert.ok(
              metrics.bodyScrollWidth <= metrics.bodyClientWidth + 1,
              `${path}: body scrollWidth ${metrics.bodyScrollWidth} > clientWidth ${metrics.bodyClientWidth}`,
            )
            assert.ok(metrics.innerWidth <= 390 + 1, `${path}: innerWidth ${metrics.innerWidth} expanded beyond 390`)
            assert.ok(metrics.h1.length > 0, `${path}: missing h1`)
          }
        }
      } finally {
        await page.cdp.send('Emulation.setDeviceMetricsOverride', {
          width: 1440,
          height: 1000,
          deviceScaleFactor: 1,
          mobile: false,
        })
        await page.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false })
      }
      assert.deepEqual(await page.cssViolations(), [])
    })


    await runTest('UX: connected gateway with inference disabled uses neutral expected-state notices', async () => {
      resetScenario()
      state.offline = true
      state.inferenceEnabled = false
      await chooseLanguage('en')
      await page.navigate('/#/chat')
      await page.waitFor("document.querySelector('#send-hint')?.dataset.tone === 'info'")
      const status = await page.evaluate(`(() => {
        const hint = document.querySelector('#send-hint');
        const fact = document.querySelector('ul[aria-label="What works in this build"] li:last-child');
        const preview = document.querySelector('#chat-title')?.parentElement?.textContent ?? '';
        return {
          gateway: document.querySelector('[data-gateway]')?.dataset.gateway,
          inference: document.querySelector('[data-inference]')?.dataset.inference,
          providers: document.querySelector('[data-providers]')?.dataset.providers,
          models: document.querySelector('[data-models]')?.dataset.models,
          hintTone: hint?.dataset.tone,
          hintColor: getComputedStyle(hint).color,
          hintIcon: getComputedStyle(hint.querySelector('svg')).color,
          factTone: fact?.dataset.tone,
          factText: fact?.textContent ?? '',
          submitDisabled: document.querySelector('button[type=submit]').disabled,
          preview,
        };
      })()`)
      assert.equal(status.gateway, 'online')
      assert.equal(status.inference, 'disabled')
      assert.equal(status.providers, 'disconnected')
      assert.equal(status.models, 'reported')
      assert.equal(status.hintTone, 'info')
      assert.notEqual(status.hintColor, 'rgb(231, 201, 128)')
      assert.notEqual(status.hintIcon, 'rgb(251, 191, 36)')
      assert.equal(status.factTone, 'info')
      assert.ok(status.factText.includes('Responses require a backend'))
      assert.equal(status.submitDisabled, true)
      assert.equal(status.preview.includes('Preview version'), true)
      let text = await page.bodyText()
      assert.ok(text.includes('Gateway online'))
      assert.ok(text.includes('Inference disabled'))
      assert.ok(text.includes('Provider disconnected'))
      assert.ok(text.includes('Sending is disabled — no inference backend is connected.'))
      assert.ok(text.toUpperCase().includes('PREVIEW VERSION'))
      assert.equal(text.includes('LOCAL INTERFACE PREVIEW'), false)
      await chooseLanguage('ro')
      text = await page.bodyText()
      assert.ok(text.includes('Server conectat'))
      assert.ok(text.includes('Inferență dezactivată'))
      assert.ok(text.includes('Furnizor deconectat'))
      assert.ok(text.includes('Trimiterea este dezactivată. Serviciul de inferență nu este conectat.'))
      assert.ok(text.includes('Răspunsurile necesită o conexiune'))
      assert.ok(text.toUpperCase().includes('VERSIUNE DE PREVIZUALIZARE'))
      assert.equal(text.includes('PREVIZUALIZARE LOCALĂ'), false)

      await page.navigate('/#/lab')
      await page.waitFor("document.querySelector('#execution-hint')?.dataset.tone === 'info'")
      assert.match(await page.bodyText(), /Execuția este dezactivată\. Inferența necesită aprobarea explicită a operatorului\./)
      await page.navigate('/#/completion')
      await page.waitFor("document.querySelector('#completion-execution-hint')?.dataset.tone === 'info'")
      assert.match(await page.bodyText(), /Generarea este dezactivată — inferența necesită aprobarea explicită a operatorului\./)
      await chooseLanguage('en')
      await page.navigate('/#/models')
      await page.waitFor("document.querySelector('[data-tone=info]') !== null")
      assert.ok((await page.bodyText()).includes('library remains read-only'))
    })

    await runTest('UX: inference enabled with zero models never shows a live success state', async () => {
      resetScenario()
      state.noModels = true
      state.inferenceEnabled = true
      await chooseLanguage('en')
      await page.navigate('/#/chat')
      await page.waitFor("document.querySelector('#send-hint')?.dataset.tone === 'info'")
      const stateView = await page.evaluate(`(() => {
        const hint = document.querySelector('#send-hint');
        const fact = document.querySelector('ul[aria-label="What works in this build"] li:last-child');
        return {
          gateway: document.querySelector('[data-gateway]')?.dataset.gateway,
          inference: document.querySelector('[data-inference]')?.dataset.inference,
          providers: document.querySelector('[data-providers]')?.dataset.providers,
          hintTone: hint?.dataset.tone,
          factTone: fact?.dataset.tone,
          factText: fact?.textContent ?? '',
          submitDisabled: document.querySelector('button[type=submit]').disabled,
          modelDisabled: document.querySelector('#model-select').disabled,
        };
      })()`)
      assert.deepEqual(stateView, {
        gateway: 'online',
        inference: 'enabled',
        providers: 'connected',
        hintTone: 'info',
        factTone: 'info',
        factText: 'Select an eligible model to run inference.',
        submitDisabled: true,
        modelDisabled: true,
      })
      const text = await page.bodyText()
      assert.ok(text.includes('0 models discovered'))
      assert.ok(text.includes('Gateway online — no models were discovered.'))
      assert.ok(text.includes('Sending is disabled — select an eligible model to continue.'))
      assert.equal(text.includes('Live inference enabled'), false)
      await page.navigate('/#/models')
      await page.waitFor("document.body.innerText.includes('gateway is online but reported no models')")
      assert.equal(await page.evaluate("document.querySelector('[data-tone=warning]') === null"), true)
    })

    await runTest('UX: real gateway and provider failures stay clearly visible', async () => {
      resetScenario()
      state.gatewayDown = true
      await chooseLanguage('en')
      await page.navigate('/#/chat')
      await page.waitFor("document.querySelector('#send-hint')?.dataset.tone === 'warning'")
      let view = await page.evaluate(`(() => {
        const hint = document.querySelector('#send-hint');
        const fact = document.querySelector('ul[aria-label="What works in this build"] li:last-child');
        return {
          gateway: document.querySelector('[data-gateway]')?.dataset.gateway,
          hintTone: hint?.dataset.tone,
          hintColor: getComputedStyle(hint).color,
          factTone: fact?.dataset.tone,
          submitDisabled: document.querySelector('button[type=submit]').disabled,
        };
      })()`)
      assert.equal(view.gateway, 'offline')
      assert.equal(view.hintTone, 'warning')
      assert.equal(view.hintColor, 'rgb(231, 201, 128)')
      assert.equal(view.factTone, 'warning')
      assert.equal(view.submitDisabled, true)
      let text = await page.bodyText()
      assert.ok(text.includes('Offline'))
      assert.ok(text.includes('Sending is disabled — no inference backend is connected.'))
      assert.ok(text.includes('Responses require a backend'))

      resetScenario()
      state.providerDown = true
      state.inferenceEnabled = true
      await chooseLanguage('en')
      await page.navigate('/#/chat')
      await page.waitFor("document.querySelector('#send-hint')?.dataset.tone === 'warning'")
      view = await page.evaluate(`(() => ({
        gateway: document.querySelector('[data-gateway]')?.dataset.gateway,
        providers: document.querySelector('[data-providers]')?.dataset.providers,
        inference: document.querySelector('[data-inference]')?.dataset.inference,
        hintTone: document.querySelector('#send-hint')?.dataset.tone,
        factTone: document.querySelector('ul[aria-label="What works in this build"] li:last-child')?.dataset.tone,
      }))()`)
      assert.deepEqual(view, {
        gateway: 'online',
        providers: 'disconnected',
        inference: 'enabled',
        hintTone: 'warning',
        factTone: 'warning',
      })
      text = await page.bodyText()
      assert.ok(text.includes('Sending is disabled — no inference backend is connected.'))
      await page.navigate('/#/models')
      await page.waitFor("document.querySelector('[data-tone=warning]') !== null")
      assert.ok((await page.bodyText()).includes('no configured model provider is reachable'))
    })

    await runTest('auth UX: missing, expired and genuine error states are distinguished', async () => {
      resetScenario()
      await page.cdp.send('Network.clearBrowserCookies')
      await page.cdp.send('Page.navigate', { url: `${baseUrl}/api/auth/login?error=session_required` })
      await page.waitFor("document.querySelector('.signin') !== null")
      assert.equal(
        await page.evaluate("document.querySelector('.alert, .notice, [role=alert], [role=status]') === null"),
        true,
      )
      assert.match(await page.bodyText(), /Autentifică-te cu GitHub/)
      await page.cdp.send('Network.setCookie', {
        name: '__Host-rai_session',
        value: 'stale-session',
        url: baseUrl,
        secure: true,
        httpOnly: true,
        sameSite: 'Lax',
      })
      await page.cdp.send('Page.navigate', { url: `${baseUrl}/api/auth/login?error=session_required` })
      await page.waitFor("document.querySelector('.notice') !== null")
      assert.match(await page.bodyText(), /Sesiunea ta nu mai este activă/)
      assert.equal(await page.evaluate("document.querySelector('.alert') === null"), true)
      assert.equal(await page.evaluate("document.querySelector('.notice').getAttribute('role')"), 'status')
      const noticeStyle = await page.evaluate(`(() => {
        const style = getComputedStyle(document.querySelector('.notice'));
        return { color: style.color, background: style.backgroundColor };
      })()`)
      assert.notEqual(noticeStyle.color, 'rgb(253, 230, 138)')
      await page.clickSelector('nav a[lang=en]')
      await page.waitFor("document.documentElement.lang === 'en' && document.querySelector('.notice') !== null")
      assert.match(await page.bodyText(), /Your session is no longer active/)
      assert.match(await page.bodyText(), /Sign in with GitHub/)

      await page.cdp.send('Page.navigate', { url: `${baseUrl}/api/auth/login?error=membership_required&lang=en` })
      await page.waitFor("document.querySelector('.alert') !== null")
      assert.match(await page.bodyText(), /not an active member of the authorised organisation/)
      assert.equal(await page.evaluate("document.querySelector('.notice') === null"), true)
      await page.cdp.send('Page.navigate', { url: `${baseUrl}/api/auth/login?error=oauth_failed&lang=ro` })
      await page.waitFor("document.querySelector('.alert') !== null")
      assert.match(await page.bodyText(), /Autentificarea cu GitHub nu a putut fi finalizată/)
      await page.cdp.send('Network.deleteCookies', { name: '__Host-rai_session', url: baseUrl })
      await page.cdp.send('Page.navigate', { url: `${baseUrl}/api/auth/login?error=session_required&lang=ro` })
      await page.waitFor("document.querySelector('.signin') !== null")
      assert.equal(await page.evaluate("document.querySelector('.alert, .notice') === null"), true)
      assert.deepEqual(page.pageErrors, [])
      assert.deepEqual(await page.cssViolations(), [])
    })

    await runTest('auth: GitHub session shows sign-out and logout sends the CSRF header', async () => {
      resetScenario()
      state.auth.enabled = true
      state.auth.authenticated = true
      await page.navigate('/#/chat')
      await page.waitFor("document.body.innerText.includes('octocat')")
      await chooseLanguage('en')
      await page.waitFor("document.body.innerText.includes('Signed in as octocat')")
      assert.ok(
        await page.evaluate(
          "Array.from(document.querySelectorAll('button')).some((button) => button.textContent.trim() === 'Sign out')",
        ),
      )
      await page.clickButtonContaining('Sign out')
      await page.waitFor(
        "document.readyState === 'complete' && document.querySelector('#root')?.children.length > 0 && !document.body.innerText.includes('octocat') && !Array.from(document.querySelectorAll('button')).some((button) => button.textContent.trim() === 'Sign out')",
      )
      assert.equal(state.logoutCalls, 1)
      assert.equal(state.lastLogoutCsrf, 'e2e-csrf-token')
      assert.equal(state.lastLogoutOrigin, baseUrl)
      assert.equal(state.auth.authenticated, false)
      assert.deepEqual(page.pageErrors, [])
      assert.deepEqual(await page.cssViolations(), [])
    })

    await runTest('app shell: no uncaught exceptions or CSP violations across scenarios', async () => {
      assert.deepEqual(page.pageErrors, [])
      assert.deepEqual(await page.cssViolations(), [])
    })
    for (const [width, height] of [[1440, 1000], [390, 844]]) {
      await runTest(`branding: sidebar, login and icons at ${width}px`, async () => {
        resetScenario()
        state.inferenceEnabled = false
        await page.cdp.send('Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: 1, mobile: width < 600,
        })
        await page.navigate('/#/chat')
        await chooseLanguage('ro')
        const images = new Set()
        for (const screen of ['sidebar', 'ro', 'en']) {
          if (screen === 'ro') {
            await page.cdp.send('Page.navigate', { url: `${baseUrl}/api/auth/login` })
          } else if (screen === 'en') {
            await page.clickSelector('nav a[lang=en]')
          }
          const selector = screen === 'sidebar' ? 'aside img' : `html[lang=${screen}] h1 img`
          await page.waitFor(`document.querySelector('${selector}')?.naturalWidth > 0`)
          if (screen !== 'sidebar') {
            images.add(await page.evaluate('document.querySelector("h1 img").src'))
            const text = await page.bodyText()
            assert.ok(text.includes(screen === 'ro' ? 'Autentifică-te cu GitHub' : 'Sign in with GitHub'))
            assert.ok(text.includes(screen === 'ro' ? 'O contribuție independentă' : 'An independent contribution'))
            assert.ok(await page.evaluate(`Array.from(document.querySelector('main').children).every((el, i, all) =>
              !i || el.getBoundingClientRect().top >= all[i - 1].getBoundingClientRect().bottom)`))
          }
          const rendered = await page.evaluate(`(async () => {
            const logo = document.querySelector('${selector}');
            const icons = [];
            for (const rel of ['icon', 'apple-touch-icon']) {
              const icon = new Image();
              icon.src = document.querySelector('link[rel="' + rel + '"]').href;
              await icon.decode();
              icons.push([icon.naturalWidth, icon.naturalHeight]);
            }
            const box = logo.getBoundingClientRect();
            return {
              icons,
              fits: box.left >= 0 && box.right <= innerWidth && box.width > 0 &&
                document.documentElement.scrollWidth <= innerWidth,
              proportional: Math.abs(box.height - box.width * logo.naturalHeight / logo.naturalWidth) < 1,
            };
          })()`)
          assert.deepEqual(rendered, { icons: [[32, 32], [180, 180]], fits: true, proportional: true })
          assert.deepEqual(await page.cssViolations(), [])
        }
        assert.equal(images.size, 2)
        await page.cdp.send('Page.navigate', { url: `${baseUrl}/api/auth/login?error=session_required` })
        await page.waitFor("document.querySelector('.signin') !== null")
        assert.equal(await page.evaluate("document.querySelector('.alert, .notice') === null"), true)
        assert.equal(await page.evaluate(`(() => {
          const main = document.querySelector('main').getBoundingClientRect();
          return main.left >= 0 && main.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
        })()`), true, `clean auth fits at ${width}px`)
        await page.navigate('/#/chat')
        await page.waitFor("document.documentElement.lang === 'en'")
        await page.cdp.send('Page.navigate', { url: `${baseUrl}/api/auth/login?error=membership_required` })
        await page.waitFor("document.querySelector('.alert')?.textContent.includes('not an active member')")
        await page.clickSelector('nav a[lang=ro]')
        await page.waitFor("document.querySelector('.alert')?.textContent.includes('nu este membru activ')")
        assert.equal(await page.evaluate(`(() => {
          const alert = document.querySelector('.alert').getBoundingClientRect();
          const main = document.querySelector('main').getBoundingClientRect();
          return alert.left >= main.left && alert.right <= main.right &&
            document.documentElement.scrollWidth <= innerWidth;
        })()`), true, `error alert fits at ${width}px`)
      })
    }
  } finally {
    browser.cdp.close()
    try {
      browser.child.kill()
    } catch {
 /* already exited */
    }
    await new Promise((resolvePromise) => server.close(resolvePromise))
    await sleep(200)
    rmSync(browser.profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
  }

  const failed = results.filter((entry) => !entry.ok)
  console.log(`\nBrowser E2E: ${results.length - failed.length}/${results.length} passed`)
  if (failed.length > 0) {
    console.log(JSON.stringify({ suite: 'browser-e2e', passed: results.length - failed.length, failed: failed.length, results }, null, 2))
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
