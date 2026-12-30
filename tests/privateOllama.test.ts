import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { randomUUID } from 'node:crypto'
import { createRelay } from '../deploy/ollama-relay.ts'
import { MODEL, MODEL_DIGEST, MODEL_REF } from '../server/privateOllamaPolicy.ts'
import { MemberQuota } from '../server/memberQuota.ts'
import { PrivateOllamaAdapter } from '../server/adapters/privateOllama.ts'
import { loadConfigFromEnv } from '../server/config.ts'
import { sendJsonMock, startMockServer } from './helpers.ts'

const digest = MODEL_DIGEST
const row = { name: MODEL, digest, details: { family: 'llama', quantization_level: 'Q5_K_M' } }
const body = { model: MODEL, prompt: 'prefix', params: { temperature: 0.7, topP: 0.9, maxTokens: 32 } }
const env = {
  RAI_GATEWAY_PRIVATE_OLLAMA: 'true', RAI_GATEWAY_PUBLIC_ORIGIN: 'https://rai.example.com', RAI_AUTH_MODE: 'github',
  RAI_AUTH_GITHUB_CLIENT_ID: 'mock', RAI_AUTH_GITHUB_CLIENT_SECRET: 'test-only-no-key-123',
  RAI_GATEWAY_OLLAMA_URL: 'off', RAI_GATEWAY_LMSTUDIO_URL: 'off', RAI_GATEWAY_MAX_OUTPUT_TOKENS: '128',
  RAI_GATEWAY_ALLOWED_MODELS: MODEL_REF, RAI_GATEWAY_FIRST_TOKEN_TIMEOUT_MS: '60000', RAI_GATEWAY_TOTAL_TIMEOUT_MS: '120000',
}
test('private configuration allows discovery-only and requires separate approval for generation', () => {
  assert.equal(loadConfigFromEnv(env).inferenceEnabled, false)
  assert.throws(() => loadConfigFromEnv({ ...env, RAI_GATEWAY_ENABLE_INFERENCE: 'true' }))
  assert.equal(loadConfigFromEnv({ ...env, RAI_GATEWAY_ENABLE_INFERENCE: 'true', RAI_DEPLOY_ALLOW_INFERENCE: 'true' }).privateOllama, true)
  for (const override of [{ RAI_AUTH_MODE: 'basic' }, { RAI_AUTH_GITHUB_ORG: 'other' }, { RAI_GATEWAY_OLLAMA_URL: '' },
    { RAI_GATEWAY_ALLOWED_MODELS: `${MODEL_REF},ollama:other` }, { RAI_GATEWAY_MAX_CONCURRENT_RUNS: '2' },
    { RAI_GATEWAY_RECORD_RUNS: 'yes' }, { RAI_GATEWAY_RECORD_PROMPTS: '1' }, { RAI_GATEWAY_CPU: 'true' },
    { RAI_GATEWAY_MAX_OUTPUT_TOKENS: '129' }, { RAI_GATEWAY_TOTAL_TIMEOUT_MS: '130000' }]) {
    assert.throws(() => loadConfigFromEnv({ ...env, ...override }))
  }
  assert.throws(() => createRelay('bad digest', true))
  assert.throws(() => createRelay('a'.repeat(64), true))
})

test('rolling quota expires by member without session state', () => {
  const quota = new MemberQuota()
  for (let i = 0; i < 6; i++) quota.take(1, i)
  assert.throws(() => quota.take(1, 59999), { code: 'quota_exceeded' })
  quota.take(2, 59999)
  quota.take(1, 60000)
  assert.throws(() => quota.take(1, 60000), { code: 'quota_exceeded' })
})

async function fixture(t: TestContext, enabled = true) {
  const state = { rows: [row] as unknown[], redirect: false, calls: 0, posts: 0, closed: false, truncated: false, fail: false }
  const mock = await startMockServer((req, res) => {
    state.calls++
    if (state.fail) {
      res.writeHead(503)
      res.end('sensitive upstream text')
      return
    }
    if (state.redirect) {
      res.writeHead(302, { location: '/forbidden' })
      res.end()
      return
    }
    if (req.url === '/api/tags') return sendJsonMock(res, 200, { models: state.rows })
    state.posts++
    res.on('close', () => { state.closed = true })
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.write(JSON.stringify({ model: MODEL, done: false, response: 'x' }) + '\n')
    if (state.truncated) res.end()
  })
  t.after(() => mock.close())
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\rai-${randomUUID()}` : `/tmp/rai-${randomUUID()}.sock`
  const relay = createRelay(digest, enabled, mock.port)
  relay.listen(path)
  await once(relay, 'listening')
  t.after(() => { relay.close() })
  const adapter = new PrivateOllamaAdapter(path)
  const stream = (signal = AbortSignal.timeout(3000)) => adapter.streamCompletion(body, { signal, runId: 'test' })[Symbol.asyncIterator]()
  return { state, path, adapter, stream, mock }
}

test('private relay rejects arbitrary commands, unknown options and oversize inputs before HTTP', async t => {
  const { path, state } = await fixture(t)
  for (const bad of [{ path: '/api/pull' }, { ...body, model: 'other' }, { ...body, url: 'http://example.invalid' },
    { ...body, params: { ...body.params, num_ctx: 65536 } }, { ...body, prompt: 'x'.repeat(513) },
    { ...body, params: { ...body.params, maxTokens: -1 } }]) {
    const socket = createConnection({ path })
    socket.write(JSON.stringify(bad) + '\n')
    const [reply] = await once(socket, 'data')
    assert.equal(JSON.parse(reply.toString()).error, 'denied')
    socket.destroy()
  }
  assert.equal(state.calls, 0)
})

test('private discovery never advertises duplicates, aliases, wrong digest or family; no redirect following', async t => {
  const { state, adapter, stream } = await fixture(t)
  for (const rows of [[], [row, row], [{ ...row, model: 'other' }], [{ ...row, digest: 'c'.repeat(64) }],
    [{ ...row, details: { ...row.details, family: 'other' } }], [{ ...row, details: { ...row.details, quantization_level: 'other' } }]]) {
    state.rows = rows
    assert.deepEqual(await adapter.listModels(), [])
    await assert.rejects(stream().next(), { code: 'model_not_found' })
  }
  state.redirect = true
  await assert.rejects(adapter.health(), { code: 'backend_unreachable' })
  assert.equal(state.posts, 0)
})

test('relay disables generation independently of discovery', async t => {
  const { adapter, stream, state } = await fixture(t, false)
  assert.equal((await adapter.discover()).enabled, false)
  await assert.rejects(stream().next(), { code: 'inference_disabled' })
  assert.equal(state.posts, 0)
})

test('global relay slot, disconnect propagation and truncated stream never reports done', async t => {
  const { stream, state } = await fixture(t)
  const controller = new AbortController()
  const active = stream(controller.signal)
  assert.equal((await active.next()).value.type, 'delta')
  await assert.rejects(stream().next(), { code: 'overloaded' })
  const pending = active.next()
  controller.abort()
  await assert.rejects(pending)
  for (let i = 0; !state.closed && i < 50; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(state.closed, true)
  state.truncated = true
  const next = stream()
  assert.equal((await next.next()).value.type, 'delta')
  await assert.rejects(next.next())
  assert.equal(state.posts, 2)
})

test('unavailable host and missing socket fail closed without upstream error text', async t => {
  const { state, adapter, stream } = await fixture(t)
  state.fail = true
  await assert.rejects(adapter.listModels(), { code: 'backend_unreachable', message: 'Private provider unavailable.' })
  await assert.rejects(stream().next(), { code: 'backend_unreachable', message: 'Provider unavailable.' })
  assert.equal(state.posts, 0)
  const missing = new PrivateOllamaAdapter(process.platform === 'win32' ? `\\\\.\\pipe\\rai-${randomUUID()}` : `/tmp/${randomUUID()}.sock`)
  await assert.rejects(missing.health(), { code: 'backend_unreachable' })
})

test('idle private socket timeout reaches upstream and releases the global slot', async t => {
  const { stream, state } = await fixture(t)
  const active = stream(AbortSignal.timeout(500))
  assert.equal((await active.next()).value.type, 'delta')
  await assert.rejects(active.next(), { name: 'TimeoutError' })
  for (let i = 0; !state.closed && i < 50; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(state.closed, true)
  assert.equal(state.posts, 1)
})
