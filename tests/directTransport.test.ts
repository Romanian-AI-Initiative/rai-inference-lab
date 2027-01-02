import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { isDirectNodeTransportAvailable } from '../src/lib/directTransport.ts'
import { sendJsonMock, startMockServer } from './helpers.ts'

const execFileAsync = promisify(execFile)
const corpusDir = fileURLToPath(new URL('../benchmarks/cases/v0.1', import.meta.url))
const cliPath = fileURLToPath(new URL('../benchmarks/cli.ts', import.meta.url))
const preflightPath = fileURLToPath(new URL('../scripts/preflight.ts', import.meta.url))

function cleanProxyEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (/(?:^|_)proxy$/i.test(key) || key === 'NODE_OPTIONS' || key === 'NODE_USE_ENV_PROXY') continue
    env[key] = value
  }
  return env
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

test('direct Node transport is available in this runtime and uses node:http', () => {
  assert.equal(isDirectNodeTransportAvailable(), true)
})

test('Provider, streaming, benchmark executor and verification stay direct under proxy-enabling configurations', async (t) => {
  const originRequests: string[] = []
  const proxyHits: string[] = []
  const origin = await startMockServer((req, res, body) => {
    const path = (req.url ?? '/').split('?')[0]
    originRequests.push(`${req.method} ${path}`)
    if (path === '/api/health') {
      sendJsonMock(res, 200, {
        ok: true,
        inferenceEnabled: true,
        requireResidentModel: false,
        limits: { maxOutputTokens: 4096, defaultMaxTokens: 1024 },
        providers: [{ id: 'ollama', reachable: true }],
      })
      return
    }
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
    if (path === '/api/lab/run' && req.method === 'POST') {
      JSON.parse(body)
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      res.write(
        sse('start', {
          runId: 'r1',
          kind: 'lab',
          provider: 'ollama',
          model: 'ollama:m',
          startedAt: new Date().toISOString(),
        }),
      )
      res.write(sse('delta', { text: '42' }))
      res.write(sse('done', { finishReason: 'stop', outcome: 'final-answer', truncated: false }))
      res.end()
      return
    }
    if (path === '/api/ps') {
      sendJsonMock(res, 200, { models: [] })
      return
    }
    if (path === '/api/tags') {
      sendJsonMock(res, 200, { models: [{ name: 'm', model: 'm' }] })
      return
    }
    sendJsonMock(res, 404, { error: 'not found' })
  })
  t.after(() => origin.close())
  const proxy = await startMockServer((req, res) => {
    proxyHits.push(`${req.method} ${req.url}`)
    sendJsonMock(res, 403, { error: 'proxy blocked' })
  })
  proxy.server.on('connect', (req, socket) => {
    proxyHits.push(`CONNECT ${req.url ?? ''}`)
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    socket.end()
  })
  t.after(() => proxy.close())

  const childScript = `
    import { fetchChecked, fetchOptionalJsonResult } from './server/adapters/shared.ts'
    import { streamInferenceRun } from './src/lib/inferenceClient.ts'
    import { verifyGatewayModelForBenchmark } from './benchmarks/lib/runner.ts'
    import { createGatewayExecutor } from './benchmarks/cli.ts'
    const origin = ${JSON.stringify(origin.baseUrl)}
    const signal = AbortSignal.timeout(8000)
    const out = {}
    try {
      const checked = await fetchChecked(origin + '/api/tags', { method: 'GET', signal })
      out.http = 'ok:' + checked.status
      await checked.body?.cancel()
    } catch (error) { out.http = (error && error.code) || String(error) }
    try {
      const optional = await fetchOptionalJsonResult(origin + '/api/ps', signal)
      out.optional = optional.state
    } catch (error) { out.optional = 'error:' + String(error) }
    let streamError = null
    let streamText = ''
    const streamOutcome = await streamInferenceRun(
      origin + '/api/lab/run',
      { model: 'ollama:m', prompt: 'fixture', params: { temperature: 0, topP: 1, maxTokens: 128 } },
      { onDelta: (text) => { streamText += text }, onError: (error) => { streamError = error.code } },
      signal,
    )
    out.stream = streamOutcome + ':' + streamError + ':' + streamText
    try {
      const verified = await verifyGatewayModelForBenchmark({ gatewayUrl: origin, model: 'ollama:m', mode: 'chat' }, signal)
      out.verify = 'ok:' + verified.health.inferenceEnabled
    } catch (error) { out.verify = 'error:' + (error && error.message ? error.message : String(error)) }
    try {
      const outcome = await createGatewayExecutor(origin, 'chat').execute(
        { model: 'ollama:m', case: { prompt: 'fixture' }, params: { temperature: 0, topP: 1, maxTokens: 128 } },
        signal,
      )
      out.executor = outcome.technicalStatus + ':' + outcome.output
    } catch (error) { out.executor = 'error:' + (error && error.message ? error.message : String(error)) }
    console.log(JSON.stringify(out))
  `
  const configurations: Array<{ label: string; env: Record<string, string>; args?: string[] }> = [
    {
      label: 'NODE_USE_ENV_PROXY + HTTP_PROXY (no exclusion)',
      env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy.baseUrl, NO_PROXY: '' },
    },
    {
      label: 'quoted NODE_OPTIONS --use-env-proxy',
      env: { NODE_OPTIONS: '"--use-env-proxy"', HTTP_PROXY: proxy.baseUrl },
    },
    {
      label: 'NO_PROXY excludes a different port only',
      env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy.baseUrl, NO_PROXY: '127.0.0.1:9' },
    },
    {
      label: 'direct --use-env-proxy process flag',
      env: { HTTP_PROXY: proxy.baseUrl },
      args: ['--use-env-proxy'],
    },
    {
      label: 'ALL_PROXY only with enablement',
      env: { NODE_USE_ENV_PROXY: '1', ALL_PROXY: proxy.baseUrl },
    },
    {
      label: 'HTTP_PROXY configured but proxy routing disabled',
      env: { HTTP_PROXY: proxy.baseUrl },
    },
  ]
  const baseEnv = cleanProxyEnv()
  for (const configuration of configurations) {
    originRequests.length = 0
    proxyHits.length = 0
    const { stdout } = await execFileAsync(
      process.execPath,
      [...(configuration.args ?? []), '--input-type=module', '-e', childScript],
      {
        cwd: process.cwd(),
        env: { ...baseEnv, ...configuration.env },
        encoding: 'utf8',
        timeout: 20000,
      },
    )
    const result = JSON.parse(stdout.trim()) as Record<string, string>
    assert.equal(result.http, 'ok:200', configuration.label)
    assert.equal(result.optional, 'available', configuration.label)
    assert.equal(result.stream, 'completed:null:42', configuration.label)
    assert.equal(result.verify, 'ok:true', configuration.label)
    assert.equal(result.executor, 'completed:42', configuration.label)
    assert.deepEqual(proxyHits, [], `${configuration.label}: proxy must not be contacted`)
    for (const expected of ['GET /api/tags', 'GET /api/ps', 'POST /api/lab/run', 'GET /api/health', 'GET /api/models']) {
      assert.ok(originRequests.includes(expected), `${configuration.label}: expected direct ${expected}`)
    }
  }
})

test('Benchmark CLI and preflight stay direct under quoted NODE_OPTIONS proxy enablement', async (t) => {
  const originRequests: string[] = []
  const proxyHits: string[] = []
  const origin = await startMockServer((req, res, body) => {
    const path = (req.url ?? '/').split('?')[0]
    originRequests.push(`${req.method} ${path}`)
    if (path === '/api/health') {
      sendJsonMock(res, 200, {
        ok: true,
        inferenceEnabled: true,
        requireResidentModel: false,
        limits: { maxOutputTokens: 4096, defaultMaxTokens: 1024 },
        providers: [{ id: 'ollama', reachable: true }],
      })
      return
    }
    if (path === '/api/models') {
      sendJsonMock(res, 200, {
        models: [
          {
            id: 'ollama:m',
            provider: 'ollama',
            availability: 'ready',
            resident: true,
            quantisation: 'Q4_K_M',
            loadedContextLength: 4096,
            maxContextLength: 32768,
            engine: 'llamacpp',
            capabilities: { chat: true, streaming: true },
          },
        ],
        providers: [{ id: 'ollama', status: 'ok' }],
      })
      return
    }
    if (path === '/api/lab/run' && req.method === 'POST') {
      JSON.parse(body)
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      res.write(
        sse('start', {
          runId: 'r-cli',
          kind: 'lab',
          provider: 'ollama',
          model: 'ollama:m',
          startedAt: new Date().toISOString(),
        }),
      )
      res.write(sse('delta', { text: '42' }))
      res.write(sse('done', { finishReason: 'stop', outcome: 'final-answer', truncated: false }))
      res.end()
      return
    }
    sendJsonMock(res, 404, { error: 'not found' })
  })
  t.after(() => origin.close())
  const proxy = await startMockServer((req, res) => {
    proxyHits.push(`${req.method} ${req.url}`)
    sendJsonMock(res, 403, { error: 'proxy blocked' })
  })
  proxy.server.on('connect', (req, socket) => {
    proxyHits.push(`CONNECT ${req.url ?? ''}`)
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    socket.end()
  })
  t.after(() => proxy.close())
  const env = {
    ...cleanProxyEnv(),
    RAI_BENCHMARK_ALLOW_LIVE: 'true',
    NODE_OPTIONS: '"--use-env-proxy"',
    HTTP_PROXY: proxy.baseUrl,
    NO_PROXY: '127.0.0.1:9',
  }

  const benchmarkRun = await execFileAsync(
    process.execPath,
    [
      cliPath,
      'run',
      '--model',
      'ollama:m',
      '--corpus',
      corpusDir,
      '--case',
      'en-logic-series-01',
      '--gateway',
      origin.baseUrl,
      '--confirm-live',
    ],
    { cwd: process.cwd(), env, encoding: 'utf8', timeout: 25000 },
  )
  const summary = JSON.parse(benchmarkRun.stdout.trim()) as {
    status: string
    counts: { PASS: number; ERROR: number }
    results: Array<{ status: string; caseDigest: string }>
  }
  assert.equal(summary.status, 'completed')
  assert.equal(summary.counts.PASS, 1)
  assert.equal(summary.counts.ERROR, 0)
  assert.equal(summary.results[0].status, 'PASS')
  assert.match(summary.results[0].caseDigest, /^[0-9a-f]{64}$/)
  assert.ok(originRequests.includes('GET /api/health'))
  assert.ok(originRequests.includes('GET /api/models'))
  assert.ok(originRequests.includes('POST /api/lab/run'))
  assert.deepEqual(proxyHits, [])

  originRequests.length = 0
  const preflightRun = await execFileAsync(
    process.execPath,
    [
      preflightPath,
      '--gateway',
      origin.baseUrl,
      '--model',
      'ollama:m',
      '--require-gateway',
      '--allow-live',
      '--min-free-ram-mb',
      '0',
    ],
    { cwd: process.cwd(), env, encoding: 'utf8', timeout: 25000 },
  )
  const report = JSON.parse(preflightRun.stdout.trim()) as {
    ok: boolean
    checks: Array<{ id: string; status: string }>
  }
  assert.equal(report.ok, true)
  assert.equal(report.checks.find((entry) => entry.id === 'gateway-reachability')?.status, 'PASS')
  assert.equal(report.checks.find((entry) => entry.id === 'model-readiness')?.status, 'PASS')
  assert.ok(originRequests.includes('GET /api/health'))
  assert.ok(originRequests.includes('GET /api/models'))
  assert.deepEqual(proxyHits, [])
})
