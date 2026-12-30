import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { sha256Hex, type RunRecord } from '../server/runRecord.ts'
import { RunRecordStore } from '../server/runStore.ts'
import {
  basicChatBody,
  makeConfig,
  postChat,
  readSse,
  sendJsonMock,
  sleep,
  startGateway,
  startOllamaMock,
  type MockOllamaOptions,
} from './helpers.ts'

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'rai-capture-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

interface RunsBody {
  schemaVersion: number
  recordingEnabled: boolean
  runs: RunRecord[]
  total: number
  errors: string[]
}

async function getRuns(baseUrl: string, query = ''): Promise<RunsBody> {
  const response = await fetch(`${baseUrl}/api/runs${query}`)
  assert.equal(response.status, 200)
  return (await response.json()) as RunsBody
}

async function setupCapture(
  t: TestContext,
  options: { recordRuns?: boolean; includePromptsInRecords?: boolean; mock?: MockOllamaOptions } = {},
): Promise<{
  dir: string
  store: RunRecordStore
  ollama: Awaited<ReturnType<typeof startOllamaMock>>
  gateway: Awaited<ReturnType<typeof startGateway>>
}> {
  const dir = tempDir(t)
  const store = new RunRecordStore(dir)
  const ollama = await startOllamaMock({
    psModels: [{ name: 'mock-chat:latest', context_length: 4096 }],
    tags: {
      'mock-chat:latest': {
        details: { quantization_level: 'BF16', context_length: 524288, runner: 'llamacpp' },
        capabilities: ['completion', 'tools'],
      },
    },
    ...options.mock,
  })
  t.after(() => ollama.close())
  const gateway = await startGateway(
    makeConfig([ollama.config], {
      recordRuns: options.recordRuns ?? true,
      runDataDir: dir,
      includePromptsInRecords: options.includePromptsInRecords ?? false,
    }),
  )
  t.after(() => gateway.close())
  return { dir, store, ollama, gateway }
}

test('gateway persists a completed run record with configuration snapshot and redacted prompt', async (t) => {
  const { store, gateway } = await setupCapture(t)
  const response = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(response.status, 200)
  const events = await readSse(response)
  const start = events[0].data as { runId: string; params: { temperature: number; maxTokens: number } }
  const done = events[events.length - 1].data as { truncated: boolean }

  const body = await getRuns(gateway.baseUrl)
  assert.equal(body.recordingEnabled, true)
  assert.equal(body.runs.length, 1)
  const record = body.runs[0]
  assert.equal(record.schemaVersion, 1)
  assert.equal(record.runId, start.runId)
  assert.equal(record.kind, 'chat')
  assert.equal(record.status, 'completed')
  assert.equal(record.truncated, done.truncated)
  assert.equal(record.finishReason, 'stop')
  assert.equal(record.outcome, 'final-answer')
  assert.equal(record.provider.id, 'ollama')
  assert.equal(record.model.id, 'ollama:mock-chat:latest')
  assert.equal(record.model.rawId, 'mock-chat:latest')
  assert.equal(record.model.quantisation, 'BF16')
  assert.equal(record.model.maxContextLength, 524288)
  assert.equal(record.model.loadedContextLength, 4096)
  assert.equal(record.model.engine, 'llamacpp')
  assert.equal(record.model.resident, true)
  assert.equal(record.generation.temperature, 0.7)
  assert.equal(record.generation.topP, 0.9)
  assert.equal(record.generation.maxTokens, 1024)
  assert.equal(record.generation.seed, null)
  assert.equal(record.generation.reasoning, 'provider-default')
  assert.equal(record.limits.maxOutputTokens, 4096)
  assert.equal(record.limits.defaultMaxTokens, 1024)
  assert.equal(record.prompt.redacted, true)
  assert.equal('text' in record.prompt, false)
  assert.equal(record.prompt.sha256, sha256Hex('user:Hello mock provider'))
  assert.equal(record.output.characters, 'Hello from mock'.length)
  assert.equal(record.output.sha256, sha256Hex('Hello from mock'))
  assert.equal(record.telemetry?.outputTokens.value, 12)
  assert.equal(record.telemetry?.outputTokens.provenance, 'provider-reported')
  assert.equal(record.error, null)
  assert.ok(record.hardware.platform.length > 0)
  assert.equal(record.software.gatewayVersion, '0.1.0')
  assert.equal(record.software.nodeVersion, process.version)

  const raw = JSON.stringify(record)
  assert.equal(raw.includes('Hello mock provider'), false)
  assert.equal(raw.includes('Hello from mock'), false)
  assert.equal(validateRecord(record), true)

  const fromStore = await store.get(record.runId)
  assert.equal(fromStore?.runId, record.runId)
})

function validateRecord(record: RunRecord): boolean {
  return record.schemaVersion === 1 && record.runId.length > 0
}

test('gateway records truncated, failed and cancelled runs with honest statuses', async (t) => {
  const { store, gateway } = await setupCapture(t, {
    mock: {
      chat: (req, res) => {
        const body = req.headers['x-test-mode']
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        if (body === undefined) {
 // Default: mirrored from the request body is not available here; use query flag in URL.
        }
        res.end('{"message":{"content":"cut"},"done":true,"done_reason":"length","eval_count":128,"eval_duration":1000000000}\n')
      },
    },
  })
  const truncatedResponse = await postChat(gateway.baseUrl, basicChatBody())
  assert.equal(truncatedResponse.status, 200)
  await readSse(truncatedResponse)
  let records = (await store.list()).records
  assert.equal(records[0].status, 'truncated')
  assert.equal(records[0].truncated, true)
  assert.equal(records[0].finishReason, 'length')
  assert.equal(records[0].outcome, 'final-answer')
  assert.equal(records[0].output.characters, 'cut'.length)

 // Failed provider request
  const failing = await startOllamaMock({ chat: (_req, res) => sendJsonMock(res, 500, { error: 'boom' }) })
  t.after(() => failing.close())
  const failingDir = tempDir(t)
  const failingGateway = await startGateway(
    makeConfig([failing.config], { recordRuns: true, runDataDir: failingDir }),
  )
  t.after(() => failingGateway.close())
  const failedResponse = await postChat(failingGateway.baseUrl, basicChatBody())
  assert.equal(failedResponse.status, 502)
  const failedRuns = await getRuns(failingGateway.baseUrl)
  assert.equal(failedRuns.runs.length, 1)
  assert.equal(failedRuns.runs[0].status, 'failed')
  assert.equal(failedRuns.runs[0].error?.code, 'upstream_http_error')
  assert.equal(failedRuns.runs[0].outcome, null)
  assert.equal(failedRuns.runs[0].telemetry, null)

 // Client cancellation mid-stream
  const slow = await startOllamaMock({
    chat: (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      res.write('{"message":{"content":"partial"},"done":false}\n')
      const timer = setInterval(() => {
        if (!res.writableEnded) res.write('{"message":{"content":"."},"done":false}\n')
      }, 30)
      res.on('close', () => clearInterval(timer))
    },
  })
  t.after(() => slow.close())
  const cancelDir = tempDir(t)
  const cancelGateway = await startGateway(
    makeConfig([slow.config], { recordRuns: true, runDataDir: cancelDir }),
  )
  t.after(() => cancelGateway.close())
  const controller = new AbortController()
  const cancelResponsePromise = fetch(`${cancelGateway.baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(basicChatBody()),
    signal: controller.signal,
  })
  const cancelResponse = await cancelResponsePromise
  const reader = cancelResponse.body?.getReader()
  assert.ok(reader)
  await reader.read()
  controller.abort()
  await sleep(120)
  const cancelledRuns = await getRuns(cancelGateway.baseUrl)
  assert.equal(cancelledRuns.runs.length, 1)
  assert.equal(cancelledRuns.runs[0].status, 'cancelled')
  assert.equal(cancelledRuns.runs[0].error?.code, 'cancelled')
})

test('includePromptsInRecords opt-in stores prompt text; default never does', async (t) => {
  const { gateway } = await setupCapture(t, { includePromptsInRecords: true })
  const response = await postChat(gateway.baseUrl, basicChatBody())
  await readSse(response)
  const runs = await getRuns(gateway.baseUrl)
  assert.equal(runs.runs[0].prompt.redacted, false)
  assert.equal(runs.runs[0].prompt.text, 'user:Hello mock provider')
})

test('run endpoints support filters, detail, comparison and confirmed clear with CSRF guard', async (t) => {
  const { gateway, store } = await setupCapture(t)
  const firstResponse = await postChat(gateway.baseUrl, basicChatBody())
  await readSse(firstResponse)
  await postChat(gateway.baseUrl, basicChatBody('ollama:mock-chat:latest', { params: { temperature: 0.1 } })).then(readSse)

  const all = await getRuns(gateway.baseUrl)
  assert.equal(all.total, 2)
  assert.equal((await getRuns(gateway.baseUrl, '?limit=1')).runs.length, 1)
  assert.equal((await getRuns(gateway.baseUrl, '?status=cancelled')).total, 0)
  const badStatus = await fetch(`${gateway.baseUrl}/api/runs?status=bogus`)
  assert.equal(badStatus.status, 400)
  const badLimit = await fetch(`${gateway.baseUrl}/api/runs?limit=0`)
  assert.equal(badLimit.status, 400)
  const badKind = await fetch(`${gateway.baseUrl}/api/runs?kind=other`)
  assert.equal(badKind.status, 400)

  const runId = all.runs[0].runId
  const detail = await fetch(`${gateway.baseUrl}/api/runs/${runId}`)
  assert.equal(detail.status, 200)
  const detailBody = (await detail.json()) as { run: RunRecord }
  assert.equal(detailBody.run.runId, runId)
  assert.equal((await fetch(`${gateway.baseUrl}/api/runs/missing`)).status, 404)

  const compare = await fetch(`${gateway.baseUrl}/api/runs/compare?ids=${all.runs[0].runId},${all.runs[1].runId}`)
  assert.equal(compare.status, 200)
  const comparison = (await compare.json()) as { comparable: boolean; warnings: string[]; differences: unknown[] }
  assert.equal(comparison.comparable, false)
  assert.ok(comparison.warnings.some((warning) => /Temperature differs/.test(warning)))
  assert.equal((await fetch(`${gateway.baseUrl}/api/runs/compare`)).status, 400)
  assert.equal((await fetch(`${gateway.baseUrl}/api/runs/compare?ids=${runId},missing`)).status, 404)

  const noJson = await fetch(`${gateway.baseUrl}/api/runs/clear`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"confirm":true}' })
  assert.equal(noJson.status, 415)
  const noConfirm = await fetch(`${gateway.baseUrl}/api/runs/clear`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"confirm":false}' })
  assert.equal(noConfirm.status, 400)
  const cleared = await fetch(`${gateway.baseUrl}/api/runs/clear`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"confirm":true}' })
  assert.equal(cleared.status, 200)
  assert.deepEqual(await cleared.json(), { cleared: 2, recordingEnabled: true })
  assert.equal((await getRuns(gateway.baseUrl)).runs.length, 0)
  assert.equal((await store.list()).records.length, 0)
})

test('run recording is opt-in: default gateway reports recording disabled and stores nothing', async (t) => {
  const ollama = await startOllamaMock()
  t.after(() => ollama.close())
  const gateway = await startGateway(makeConfig([ollama.config]))
  t.after(() => gateway.close())
  await readSse(await postChat(gateway.baseUrl, basicChatBody()))
  const runs = await getRuns(gateway.baseUrl)
  assert.equal(runs.recordingEnabled, false)
  assert.deepEqual(runs.runs, [])
  assert.equal(runs.total, 0)
  assert.equal((await fetch(`${gateway.baseUrl}/api/runs/compare?ids=a,b`)).status, 404)
  const cleared = await fetch(`${gateway.baseUrl}/api/runs/clear`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"confirm":true}',
  })
  assert.equal(cleared.status, 200)
  assert.deepEqual(await cleared.json(), { cleared: 0, recordingEnabled: false })
})

test('run records never include reasoning text', async (t) => {
  const { gateway } = await setupCapture(t, {
    mock: {
      chat: (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        res.write('{"message":{"thinking":"SECRET_RECORD_THOUGHT","content":""},"done":false}\n')
        res.write('{"message":{"content":"Visible"},"done":false}\n')
        res.end('{"message":{"content":""},"done":true,"done_reason":"stop","eval_count":2,"eval_duration":1000000000}\n')
      },
    },
  })
  await readSse(await postChat(gateway.baseUrl, basicChatBody()))
  const runs = await getRuns(gateway.baseUrl)
  assert.equal(runs.runs.length, 1)
  const serialised = JSON.stringify(runs)
  assert.equal(serialised.includes('SECRET_RECORD_THOUGHT'), false)
  assert.equal(serialised.includes('"thinking"'), false)
  assert.equal(runs.runs[0].status, 'completed')
  assert.equal(runs.runs[0].output.characters, 'Visible'.length)
})
