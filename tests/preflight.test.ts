import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { runPreflight, type PreflightDeps, type PreflightInput } from '../server/preflight.ts'
import { sendJsonMock, startMockServer } from './helpers.ts'

function baseInput(overrides: Partial<PreflightInput> = {}): PreflightInput {
  return {
    gatewayUrl: 'http://127.0.0.1:8787',
    model: 'lmstudio:qwen/qwen3-14b',
    dataDir: '/tmp/rai-test-data',
    ...overrides,
  }
}

function deps(overrides: Partial<PreflightDeps> = {}): PreflightDeps {
  return {
    now: () => new Date('2026-12-29T01:00:00.000Z'),
    getGatewayHealth: async () => ({
      inferenceEnabled: false,
      requireResidentModel: true,
      providers: [
        { id: 'lmstudio', reachable: true },
        { id: 'ollama', reachable: true },
      ],
    }),
    getGatewayModels: async () => [
      {
        id: 'lmstudio:qwen/qwen3-14b',
        provider: 'lmstudio',
        availability: 'ready',
        resident: true,
        quantisation: 'Q4_K_M',
        loadedContextLength: 4096,
        maxContextLength: 32768,
        engine: 'llama.cpp',
      },
    ],
    getGitState: async () => ({ branch: 'g6-autonomous-001', head: 'a'.repeat(40), dirtyFiles: [] }),
    getPortBindings: async () => [
      { port: 1234, address: '127.0.0.1' },
      { port: 11434, address: '::1' },
    ],
    getGpuMemoryMb: async () => 14000,
    getRam: () => ({ freeBytes: 8 * 1024 ** 3, totalBytes: 64 * 1024 ** 3 }),
    ...overrides,
  }
}

const execFileAsync = promisify(execFile)

async function runCliAsync(args: string[], timeoutMs = 25000): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(process.execPath, args, { encoding: 'utf8', timeout: timeoutMs })
    return { code: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string }
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    }
  }
}

function check(report: Awaited<ReturnType<typeof runPreflight>>, id: string) {
  const found = report.checks.find((entry) => entry.id === id)
  assert.ok(found, `missing check ${id}`)
  return found
}

test('preflight passes a safe read-only baseline and never mutates services', async () => {
  const report = await runPreflight(baseInput(), deps())
  assert.equal(report.ok, true)
  assert.equal(report.generatedAt, '2026-12-29T01:00:00.000Z')
  assert.equal(check(report, 'git-state').status, 'PASS')
  assert.equal(check(report, 'gateway-reachability').status, 'PASS')
  assert.equal(check(report, 'inference-gate').status, 'PASS')
  assert.equal(check(report, 'providers').status, 'PASS')
  const model = check(report, 'model-readiness')
  assert.equal(model.status, 'PASS')
  assert.match(model.detail, /resident/)
  assert.match(model.detail, /Q4_K_M/)
  assert.equal(check(report, 'provider-binding-exposure').status, 'PASS')
  assert.equal(check(report, 'memory-ram').status, 'PASS')
  assert.equal(check(report, 'memory-gpu').status, 'PASS')
})

test('preflight fails closed when live inference is enabled without explicit approval', async () => {
  const report = await runPreflight(baseInput(), deps({
    getGatewayHealth: async () => ({
      inferenceEnabled: true,
      requireResidentModel: true,
      providers: [{ id: 'lmstudio', reachable: true }],
    }),
  }))
  assert.equal(report.ok, false)
  assert.equal(check(report, 'inference-gate').status, 'FAIL')
  assert.match(check(report, 'inference-gate').detail, /operator approval/i)

  const approved = await runPreflight(baseInput({ allowLive: true }), deps({
    getGatewayHealth: async () => ({
      inferenceEnabled: true,
      requireResidentModel: true,
      providers: [{ id: 'lmstudio', reachable: true }],
    }),
  }))
  assert.equal(approved.ok, true)
  assert.equal(check(approved, 'inference-gate').status, 'PASS')
})

test('preflight handles unreachable gateway and model readiness failures', async () => {
  const optional = await runPreflight(baseInput({ model: null }), deps({
    getGatewayHealth: async () => null,
  }))
  assert.equal(optional.ok, true)
  assert.equal(check(optional, 'gateway-reachability').status, 'WARN')
  assert.equal(optional.checks.some((entry) => entry.id === 'model-readiness'), false)

  const required = await runPreflight(baseInput({ requireGateway: true }), deps({
    getGatewayHealth: async () => null,
  }))
  assert.equal(required.ok, false)
  assert.equal(check(required, 'gateway-reachability').status, 'FAIL')
  assert.equal(check(required, 'model-readiness').status, 'FAIL')

  const missing = await runPreflight(baseInput(), deps({ getGatewayModels: async () => [] }))
  assert.equal(missing.ok, false)
  assert.match(check(missing, 'model-readiness').detail, /not discovered/)

  const unloaded = await runPreflight(baseInput(), deps({
    getGatewayModels: async () => [
      { id: 'lmstudio:qwen/qwen3-14b', provider: 'lmstudio', availability: 'listed', resident: false },
    ],
  }))
  assert.equal(unloaded.ok, false)
  assert.match(check(unloaded, 'model-readiness').detail, /not confirmed resident/)

  const noProvider = await runPreflight(baseInput({ model: null }), deps({
    getGatewayHealth: async () => ({
      inferenceEnabled: false,
      providers: [{ id: 'lmstudio', reachable: false }],
    }),
  }))
  assert.equal(noProvider.ok, false)
  assert.equal(check(noProvider, 'providers').status, 'FAIL')
})

test('preflight warns about provider LAN binding exposure and low memory fails', async () => {
  const exposed = await runPreflight(baseInput(), deps({
    getPortBindings: async () => [
      { port: 1234, address: '0.0.0.0' },
      { port: 11434, address: '::' },
      { port: 8787, address: '127.0.0.1' },
    ],
  }))
  assert.equal(exposed.ok, true)
  const exposure = check(exposed, 'provider-binding-exposure')
  assert.equal(exposure.status, 'WARN')
  assert.match(exposure.detail, /LM Studio port 1234 is bound to 0\.0\.0\.0/)
  assert.match(exposure.detail, /Ollama port 11434 is bound to ::/)
  assert.match(exposure.detail, /not changed by this tool/)

  const noBindings = await runPreflight(baseInput(), deps({ getPortBindings: async () => null }))
  assert.equal(check(noBindings, 'provider-binding-exposure').status, 'WARN')

  const lowRam = await runPreflight(baseInput({ minFreeRamBytes: 4 * 1024 ** 3 }), deps({
    getRam: () => ({ freeBytes: 1024 ** 3, totalBytes: 8 * 1024 ** 3 }),
  }))
  assert.equal(lowRam.ok, false)
  assert.equal(check(lowRam, 'memory-ram').status, 'FAIL')

  const gpuOver = await runPreflight(baseInput({ gpuLimitMb: 12000 }), deps({ getGpuMemoryMb: async () => 14000 }))
  assert.equal(gpuOver.ok, false)
  assert.equal(check(gpuOver, 'memory-gpu').status, 'FAIL')
  const gpuOk = await runPreflight(baseInput({ gpuLimitMb: 15000 }), deps({ getGpuMemoryMb: async () => 14000 }))
  assert.equal(gpuOk.ok, true)
  assert.equal(check(gpuOk, 'memory-gpu').status, 'PASS')
  const gpuUnknown = await runPreflight(baseInput({ gpuLimitMb: 15000 }), deps({ getGpuMemoryMb: async () => null }))
  assert.equal(gpuUnknown.ok, true)
  assert.equal(check(gpuUnknown, 'memory-gpu').status, 'WARN')
})

test('preflight warns on a dirty working tree without failing', async () => {
  const report = await runPreflight(baseInput(), deps({
    getGitState: async () => ({ branch: 'main', head: 'b'.repeat(40), dirtyFiles: [' M README.md'] }),
  }))
  assert.equal(report.ok, true)
  const git = check(report, 'git-state')
  assert.equal(git.status, 'WARN')
  assert.match(git.detail, /1 uncommitted change/)
})

test('preflight CLI help works and exits non-zero when a required gateway is unreachable', () => {
  const cliPath = fileURLToPath(new URL('../scripts/preflight.ts', import.meta.url))
  const help = spawnSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8', timeout: 15000 })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /strictly read-only/i)

  const unreachable = spawnSync(
    process.execPath,
    [cliPath, '--gateway', 'http://127.0.0.1:9', '--require-gateway', '--min-free-ram-mb', '0'],
    { encoding: 'utf8', timeout: 20000 },
  )
  assert.equal(unreachable.status, 1)
  const report = JSON.parse(unreachable.stdout) as { ok: boolean; checks: Array<{ id: string; status: string }> }
  assert.equal(report.ok, false)
  assert.equal(report.checks.find((entry) => entry.id === 'gateway-reachability')?.status, 'FAIL')
})

// ---------------------- gateway override + redirects ----------------------

test('Preflight CLI rejects non-loopback or malformed gateway overrides before any request', () => {
  const cliPath = fileURLToPath(new URL('../scripts/preflight.ts', import.meta.url))
  for (const gateway of [
    'http://example.com:8787',
    'http://user:pass@127.0.0.1:8787',
    'http://127.0.0.1:8787/api',
    'http://127.0.0.1:8787?x=1',
    'https://127.0.0.1:8787',
  ]) {
    const result = spawnSync(
      process.execPath,
      [cliPath, '--gateway', gateway, '--min-free-ram-mb', '0'],
      { encoding: 'utf8', timeout: 15000 },
    )
    assert.equal(result.status, 2, `${gateway}: ${result.stderr}`)
    assert.match(result.stderr, /Invalid --gateway override/)
  }
})

test('Preflight does not follow a redirecting loopback gateway and reports it unreachable (async, redirect observed)', async (t) => {
  const cliPath = fileURLToPath(new URL('../scripts/preflight.ts', import.meta.url))
  const targetRequests: string[] = []
  const target = await startMockServer((req, res) => {
    targetRequests.push(`${req.method} ${req.url}`)
    sendJsonMock(res, 200, { ok: true, inferenceEnabled: false, providers: [] })
  })
  t.after(() => target.close())
  const sourceRequests: string[] = []
  const redirector = await startMockServer((req, res) => {
    sourceRequests.push(`${req.method} ${req.url}`)
    res.writeHead(302, { Location: `${target.baseUrl}${req.url ?? '/'}` })
    res.end()
  })
  t.after(() => redirector.close())
  const result = await runCliAsync([
    cliPath,
    '--gateway',
    redirector.baseUrl,
    '--require-gateway',
    '--min-free-ram-mb',
    '0',
  ])
  assert.equal(result.code, 1, result.stderr)
 // The redirect must actually have been received and rejected (not merely a timeout).
  assert.ok(
    sourceRequests.includes('GET /api/health'),
    `expected source health request to be received, got ${JSON.stringify(sourceRequests)}`,
  )
  const report = JSON.parse(result.stdout) as {
    ok: boolean
    checks: Array<{ id: string; status: string; detail: string }>
  }
  assert.equal(report.ok, false)
  const gatewayCheck = report.checks.find((entry) => entry.id === 'gateway-reachability')
  assert.equal(gatewayCheck?.status, 'FAIL')
  assert.deepEqual(targetRequests, [])
})

test('Preflight does not follow a redirecting /api/models response (async, redirect observed)', async (t) => {
  const cliPath = fileURLToPath(new URL('../scripts/preflight.ts', import.meta.url))
  const targetRequests: string[] = []
  const target = await startMockServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]
    targetRequests.push(`${req.method} ${path}`)
    if (path === '/api/models') {
      sendJsonMock(res, 200, {
        models: [
          {
            id: 'ollama:m',
            provider: 'ollama',
            availability: 'ready',
            resident: true,
            capabilities: { chat: true, streaming: true },
          },
        ],
        providers: [{ id: 'ollama', status: 'ok' }],
      })
      return
    }
    sendJsonMock(res, 200, { ok: true })
  })
  t.after(() => target.close())
  const sourceRequests: string[] = []
  const redirector = await startMockServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]
    sourceRequests.push(`${req.method} ${path}`)
    if (path === '/api/health') {
      sendJsonMock(res, 200, {
        ok: true,
        inferenceEnabled: true,
        requireResidentModel: false,
        providers: [{ id: 'ollama', reachable: true }],
      })
      return
    }
    if (path === '/api/models') {
      res.writeHead(302, { Location: `${target.baseUrl}/api/models` })
      res.end()
      return
    }
    sendJsonMock(res, 404, {})
  })
  t.after(() => redirector.close())
  const result = await runCliAsync([
    cliPath,
    '--gateway',
    redirector.baseUrl,
    '--model',
    'ollama:m',
    '--require-gateway',
    '--allow-live',
    '--min-free-ram-mb',
    '0',
  ])
  assert.equal(result.code, 1, result.stderr)
  assert.ok(
    sourceRequests.includes('GET /api/models'),
    `expected source models request to be received, got ${JSON.stringify(sourceRequests)}`,
  )
  const report = JSON.parse(result.stdout) as {
    ok: boolean
    checks: Array<{ id: string; status: string; detail: string }>
  }
  assert.equal(report.ok, false)
  assert.equal(report.checks.find((entry) => entry.id === 'model-readiness')?.status, 'FAIL')
  assert.deepEqual(targetRequests, [])
})
