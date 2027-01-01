import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { once } from 'node:events'
import { createServer, createConnection } from 'node:net'
import { randomUUID } from 'node:crypto'
import { createRelay } from '../deploy/ollama-relay.ts'
import {
  APPROVED_MODEL_REFS, DEFAULT_PRIVATE_MODEL_REF, MODEL, MODEL_DIGEST, MODEL_REF, PRIVATE_MODEL_POLICIES,
  RAI_150M_DIGEST, RAI_150M_MODEL, RAI_150M_MODEL_REF,
  ROBASELM_125M_F16_DIGEST, ROBASELM_125M_F16_MODEL, ROBASELM_260M_F16_DIGEST, ROBASELM_260M_F16_MODEL,
  ROBASELM_260M_Q5_DIGEST, ROBASELM_260M_Q5_MODEL,
  parsePrivateModelsJson, type PrivateModelPolicy,
} from '../server/privateOllamaPolicy.ts'
import { MemberQuota } from '../server/memberQuota.ts'
import { PrivateOllamaAdapter } from '../server/adapters/privateOllama.ts'
import { loadConfigFromEnv } from '../server/config.ts'
import { sendJsonMock, startMockServer } from './helpers.ts'

const raiPolicy = PRIVATE_MODEL_POLICIES.find(policy => policy.model === RAI_150M_MODEL)!
const roPolicy = PRIVATE_MODEL_POLICIES.find(policy => policy.model === MODEL)!

function rowFor(policy: PrivateModelPolicy, overrides: Record<string, unknown> = {}) {
  return {
    name: policy.model,
    model: policy.model,
    digest: policy.digest,
    details: { family: policy.family, quantization_level: policy.quantisation },
    ...overrides,
  }
}

const env = {
  RAI_GATEWAY_PRIVATE_OLLAMA: 'true', RAI_GATEWAY_PUBLIC_ORIGIN: 'https://rai.example.com', RAI_AUTH_MODE: 'github',
  RAI_AUTH_GITHUB_CLIENT_ID: 'mock', RAI_AUTH_GITHUB_CLIENT_SECRET: 'test-only-no-key-123',
  RAI_GATEWAY_OLLAMA_URL: 'off', RAI_GATEWAY_LMSTUDIO_URL: 'off', RAI_GATEWAY_MAX_OUTPUT_TOKENS: '128',
  RAI_GATEWAY_ALLOWED_MODELS: APPROVED_MODEL_REFS.join(','),
  RAI_GATEWAY_FIRST_TOKEN_TIMEOUT_MS: '60000', RAI_GATEWAY_TOTAL_TIMEOUT_MS: '120000',
}
const raiBody = { model: RAI_150M_MODEL, prompt: 'prefix', params: { temperature: 0.7, topP: 0.9, maxTokens: 8 } }
const roBody = { model: MODEL, prompt: 'prefix', params: { temperature: 0.7, topP: 0.9, maxTokens: 8 } }

async function rawExchange(path: string, payload: object): Promise<Array<Record<string, unknown>>> {
  const socket = createConnection({ path })
  socket.write(JSON.stringify(payload) + '\n')
  socket.setEncoding('utf8')
  let text = ''
  for await (const chunk of socket) text += chunk
  return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
}

test('private configuration allows an explicit Ollama allowlist and requires separate approval for generation', () => {
  const config = loadConfigFromEnv(env)
  assert.equal(config.inferenceEnabled, false)
  assert.equal(config.privateOllama, true)
  assert.deepEqual(config.allowedModels, [...APPROVED_MODEL_REFS])
  assert.equal(DEFAULT_PRIVATE_MODEL_REF, RAI_150M_MODEL_REF)
  assert.throws(() => loadConfigFromEnv({ ...env, RAI_GATEWAY_ENABLE_INFERENCE: 'true' }))
  assert.equal(loadConfigFromEnv({ ...env, RAI_GATEWAY_ENABLE_INFERENCE: 'true', RAI_DEPLOY_ALLOW_INFERENCE: 'true' }).privateOllama, true)
  for (const override of [{ RAI_AUTH_MODE: 'basic' }, { RAI_AUTH_GITHUB_ORG: 'other' }, { RAI_GATEWAY_OLLAMA_URL: '' },
    { RAI_GATEWAY_ALLOWED_MODELS: `${MODEL_REF},lmstudio:other` }, { RAI_GATEWAY_ALLOWED_MODELS: '' },
    { RAI_GATEWAY_ALLOWED_MODELS: Array.from({ length: 9 }, (_, i) => `ollama:m-${i}:latest`).join(',') },
    { RAI_GATEWAY_MAX_CONCURRENT_RUNS: '2' }, { RAI_GATEWAY_RECORD_RUNS: 'yes' }, { RAI_GATEWAY_RECORD_PROMPTS: '1' },
    { RAI_GATEWAY_CPU: 'true' }, { RAI_GATEWAY_MAX_OUTPUT_TOKENS: '1025' }, { RAI_GATEWAY_TOTAL_TIMEOUT_MS: '130000' }]) {
    assert.throws(() => loadConfigFromEnv({ ...env, ...override }))
  }
  assert.equal(parsePrivateModelsJson(JSON.stringify(PRIVATE_MODEL_POLICIES)).length, 5)
  for (const bad of ['{', '[]', '{}', JSON.stringify([{ ...raiPolicy, digest: 'bad' }]),
    JSON.stringify([{ ...raiPolicy, capabilities: { chat: true, textCompletion: true } }]),
    JSON.stringify([{ ...raiPolicy, extra: true }]),
    JSON.stringify([raiPolicy, { ...roPolicy, model: raiPolicy.model }]),
    JSON.stringify([{ ...raiPolicy, default: true }, { ...roPolicy, default: true }]),
    JSON.stringify([{ ...raiPolicy, numThread: 0 }]), JSON.stringify([{ ...raiPolicy, maxOutput: 1025 }]),
    JSON.stringify(Array.from({ length: 9 }, (_, i) => ({ ...roPolicy, model: `m-${i}:latest`, default: false })))]) {
    assert.throws(() => parsePrivateModelsJson(bad))
  }
  for (const policy of PRIVATE_MODEL_POLICIES) {
    assert.equal(policy.capabilities.chat, false)
    assert.equal(policy.capabilities.textCompletion, true)
    assert.equal(policy.maxOutput, 1024)
    assert.equal(policy.maxContext, 4096)
    assert.equal(policy.numThread, 2)
    assert.equal(policy.executable, true)
  }
  assert.deepEqual(PRIVATE_MODEL_POLICIES.filter(policy => policy.default === true).map(policy => policy.model), [RAI_150M_MODEL])
  assert.throws(() => createRelay([], true))
  assert.throws(() => createRelay([{ ...raiPolicy, digest: 'a'.repeat(63) }], true))
  assert.throws(() => createRelay(PRIVATE_MODEL_POLICIES, 'yes' as unknown as boolean))
})

test('rolling quota expires by member without session state', () => {
  const quota = new MemberQuota()
  for (let i = 0; i < 6; i++) quota.take(1, i)
  assert.throws(() => quota.take(1, 59999), { code: 'quota_exceeded' })
  quota.take(2, 59999)
  quota.take(1, 60000)
  assert.throws(() => quota.take(1, 60000), { code: 'quota_exceeded' })
})

interface FixtureOptions {
  enabled?: boolean
  policies?: readonly PrivateModelPolicy[]
  rows?: unknown[]
  hold?: boolean
}

async function fixture(t: TestContext, options: FixtureOptions = {}) {
  const policies = options.policies ?? PRIVATE_MODEL_POLICIES
  const state = {
    rows: (options.rows ?? PRIVATE_MODEL_POLICIES.map(policy => rowFor(policy))) as unknown[],
    redirect: false, calls: 0, posts: 0, closed: false, truncated: false, fail: false, hold: options.hold ?? false,
    bodies: [] as string[],
  }
  const mock = await startMockServer((req, res, body) => {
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
    state.bodies.push(body)
    const parsed = JSON.parse(body) as { model: string }
    res.on('close', () => { state.closed = true })
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.write(JSON.stringify({ model: parsed.model, done: false, response: 'x' }) + '\n')
    if (state.hold) return
    if (state.truncated) {
      res.end()
      return
    }
    res.end(JSON.stringify({ model: parsed.model, response: '', done: true, done_reason: 'stop', eval_count: 1 }) + '\n')
  })
  t.after(() => mock.close())
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\rai-${randomUUID()}` : `/tmp/rai-${randomUUID()}.sock`
  const relay = createRelay(policies, options.enabled ?? true, mock.port)
  relay.listen(path)
  await once(relay, 'listening')
  t.after(() => { relay.close() })
  const adapter = new PrivateOllamaAdapter(path)
  const stream = (body: object = raiBody, signal = AbortSignal.timeout(3000)) =>
    adapter.streamCompletion(body as never, { signal, runId: 'test' })[Symbol.asyncIterator]()
  return { state, path, adapter, stream, mock, policies }
}

test('relay discovers approved models dynamically with availability, identity and capabilities', async t => {
  const { state, path, adapter } = await fixture(t)
  state.rows = [...state.rows, { name: 'unapproved:latest', model: 'unapproved:latest', digest: 'b'.repeat(64), details: { family: 'llama', quantization_level: 'Q4_0' } }]
  const [frame] = await rawExchange(path, { discover: true })
  assert.equal(frame.enabled, true)
  const models = frame.models as Array<Record<string, unknown>>
  assert.deepEqual(models.map(model => model.model), [
    RAI_150M_MODEL, MODEL, ROBASELM_125M_F16_MODEL, ROBASELM_260M_Q5_MODEL, ROBASELM_260M_F16_MODEL,
  ])
  assert.deepEqual(models[0], {
    model: RAI_150M_MODEL, label: 'RAI 150M Base — Experimental', available: true, digest: RAI_150M_DIGEST,
    family: 'qwen3', quantisation: 'F16', capabilities: { chat: false, textCompletion: true },
    contextWindow: 4096, maxContext: 4096, maxOutput: 1024, numThread: 2, executable: true, default: true,
  })
  const expectedNew = [
    [MODEL, MODEL_DIGEST, 'RoBaseLM 125M Q5', 'Q5_K_M'],
    [ROBASELM_125M_F16_MODEL, ROBASELM_125M_F16_DIGEST, 'RoBaseLM 125M F16', 'F16'],
    [ROBASELM_260M_Q5_MODEL, ROBASELM_260M_Q5_DIGEST, 'RoBaseLM 260M Q5', 'Q5_K_M'],
    [ROBASELM_260M_F16_MODEL, ROBASELM_260M_F16_DIGEST, 'RoBaseLM 260M F16', 'F16'],
  ] as const
  for (const [index, [model, digest, label, quantisation]] of expectedNew.entries()) {
    assert.deepEqual(models[index + 1], {
      model, label, available: true, digest, family: 'llama', quantisation,
      capabilities: { chat: false, textCompletion: true }, contextWindow: 4096, maxContext: 4096,
      maxOutput: 1024, numThread: 2, executable: true, default: false,
    })
  }
  assert.deepEqual(frame.installed, { model: MODEL, digest: MODEL_DIGEST, family: 'llama', quantisation: 'Q5_K_M' })
  const listed = await adapter.listModels()
  assert.deepEqual(listed.map(model => model.id), [
    RAI_150M_MODEL, MODEL, ROBASELM_125M_F16_MODEL, ROBASELM_260M_Q5_MODEL, ROBASELM_260M_F16_MODEL,
  ])
  assert.equal(listed[0].label, 'RAI 150M Base — Experimental')
  assert.equal(listed[0].revision, RAI_150M_DIGEST)
  assert.deepEqual(listed[0].capabilities, { chat: false, textCompletion: true, streaming: true, vision: false, tools: false, contextWindow: 4096 })
  assert.equal(listed[0].metadata?.quantisation, 'F16')
  assert.equal(listed[1].revision, MODEL_DIGEST)
  assert.equal(listed[2].label, 'RoBaseLM 125M F16')
  assert.equal(listed[2].revision, ROBASELM_125M_F16_DIGEST)
  assert.equal(listed[3].revision, ROBASELM_260M_Q5_DIGEST)
  assert.equal(listed[4].label, 'RoBaseLM 260M F16')
  assert.equal(listed[4].revision, ROBASELM_260M_F16_DIGEST)
  assert.ok(listed.every(model => model.capabilities.chat === false && model.capabilities.textCompletion === true))
})

test('discovery availability fails closed on missing, duplicate, aliased, wrong-digest or wrong-detail rows', async t => {
  const { state, path, adapter } = await fixture(t)
  const base = rowFor(raiPolicy)
  for (const raiRows of [[], [base, base], [{ ...base, model: 'other' }], [{ ...base, digest: 'c'.repeat(64) }],
    [{ ...base, details: { ...base.details, family: 'other' } }],
    [{ ...base, details: { ...base.details, quantization_level: 'Q4_0' } }], [{ ...base, name: 'alias:latest' }]]) {
    state.rows = [...raiRows, rowFor(roPolicy)]
    const [frame] = await rawExchange(path, { discover: true })
    const models = frame.models as Array<Record<string, unknown>>
    assert.equal(models[0].available, false)
    assert.equal(models[0].digest, null)
    assert.equal(models[0].family, null)
    assert.equal(models[0].quantisation, null)
    assert.equal(models[1].available, true)
    assert.deepEqual((await adapter.listModels()).map(model => model.id), [MODEL])
  }
  state.rows = [rowFor(raiPolicy), rowFor(roPolicy)]
  state.redirect = true
  await assert.rejects(adapter.health(), { code: 'backend_unreachable' })
  assert.equal(state.posts, 0)
})

test('newly installed approved model becomes discoverable without code change but stays non-executable until authorised', async t => {
  const extra: PrivateModelPolicy = {
    ...raiPolicy, model: 'new-approved:latest', digest: 'a'.repeat(64), label: 'New Approved Model',
    executable: false, default: false, numThread: 4,
  }
  const { state, path, adapter } = await fixture(t, { policies: [...PRIVATE_MODEL_POLICIES, extra] })
  const extraIndex = PRIVATE_MODEL_POLICIES.length
  const approvedIds = [RAI_150M_MODEL, MODEL, ROBASELM_125M_F16_MODEL, ROBASELM_260M_Q5_MODEL, ROBASELM_260M_F16_MODEL]
  const [before] = await rawExchange(path, { discover: true })
  assert.equal((before.models as Array<Record<string, unknown>>)[extraIndex].available, false)
  assert.deepEqual((await adapter.listModels()).map(model => model.id), approvedIds)
  state.rows = [...state.rows, rowFor(extra)]
  const [after] = await rawExchange(path, { discover: true })
  const discovered = (after.models as Array<Record<string, unknown>>)[extraIndex]
  assert.equal(discovered.available, true)
  assert.equal(discovered.executable, false)
  assert.deepEqual((await adapter.listModels()).map(model => model.id), [...approvedIds, extra.model])
  const denied = await rawExchange(path, { model: extra.model, prompt: 'prefix', params: { temperature: 0.7, topP: 0.9, maxTokens: 4 } })
  assert.deepEqual(denied, [{ error: 'denied' }])
  assert.equal(state.posts, 0)
  const authorised: PrivateModelPolicy = { ...extra, executable: true }
  const second = await fixture(t, { policies: [...PRIVATE_MODEL_POLICIES, authorised] })
  second.state.rows = [...second.state.rows, rowFor(authorised)]
  const frames = await rawExchange(second.path, { model: authorised.model, prompt: 'prefix', params: { temperature: 0.7, topP: 0.9, maxTokens: 4 } })
  assert.equal(frames[0].response, 'x')
  assert.deepEqual(JSON.parse(second.state.bodies[0]), {
    model: authorised.model, prompt: 'prefix', raw: true, stream: true,
    options: { num_ctx: 4096, num_predict: 4, temperature: 0.7, top_p: 0.9, num_thread: 4 },
  })
})

test('relay enforces num_thread=2 for both models and model-specific context/output bounds', async t => {
  const { adapter, state } = await fixture(t)
  const consume = async (body: object) => {
    for await (const _ of adapter.streamCompletion(body as never, { signal: AbortSignal.timeout(3000), runId: 'test' })) { /* collect */ }
  }
  await consume(raiBody)
  assert.deepEqual(JSON.parse(state.bodies[0]), {
    model: RAI_150M_MODEL, prompt: 'prefix', raw: true, stream: true,
    options: { num_ctx: 4096, num_predict: 8, temperature: 0.7, top_p: 0.9, num_thread: 2 },
  })
  await consume(roBody)
  assert.deepEqual(JSON.parse(state.bodies[1]), {
    model: MODEL, prompt: 'prefix', raw: true, stream: true,
    options: { num_ctx: 4096, num_predict: 8, temperature: 0.7, top_p: 0.9, num_thread: 2 },
  })
  await consume({ ...raiBody, params: { temperature: 0, topP: 1, maxTokens: 4, seed: 7 } })
  assert.deepEqual(JSON.parse(state.bodies[2]).options, {
    num_ctx: 4096, num_predict: 4, temperature: 0, top_p: 1, num_thread: 2, seed: 7,
  })
  await consume({ model: ROBASELM_260M_F16_MODEL, prompt: 'prefix', params: { temperature: 0.7, topP: 0.9, maxTokens: 8 } })
  assert.deepEqual(JSON.parse(state.bodies[3]), {
    model: ROBASELM_260M_F16_MODEL, prompt: 'prefix', raw: true, stream: true,
    options: { num_ctx: 4096, num_predict: 8, temperature: 0.7, top_p: 0.9, num_thread: 2 },
  })
})

test('private relay rejects arbitrary commands, unknown models, non-executable models and oversize inputs before HTTP', async t => {
  const { path, state } = await fixture(t)
  const bads = [
    { path: '/api/pull' }, { ...raiBody, model: 'other' }, { ...raiBody, url: 'http://example.invalid' },
    { ...raiBody, params: { ...raiBody.params, num_ctx: 65536 } }, { ...raiBody, params: { ...raiBody.params, maxTokens: 1025 } },
    { ...raiBody, params: { ...raiBody.params, maxTokens: -1 } }, { ...raiBody, params: { ...raiBody.params, maxTokens: 4.5 } },
    { ...raiBody, params: { ...raiBody.params, temperature: 2.1 } }, { ...raiBody, params: { ...raiBody.params, topP: 1.1 } },
    { ...raiBody, params: { ...raiBody.params, seed: -1 } }, { ...raiBody, params: { ...raiBody.params, extra: true } },
    { ...raiBody, prompt: 'x'.repeat(513) }, { ...raiBody, extra: true }, { discover: true, extra: true },
  ]
  for (const bad of bads) {
    const [reply] = await rawExchange(path, bad)
    assert.equal(reply.error, 'denied', JSON.stringify(bad))
  }
  assert.equal(state.calls, 0)
})

test('relay disables generation independently of discovery and enforces the global slot', async t => {
  const off = await fixture(t, { enabled: false })
  assert.equal((await off.adapter.discover()).enabled, false)
  assert.equal((await off.adapter.listModels()).length, 5)
  await assert.rejects(off.stream().next(), { code: 'inference_disabled' })
  assert.equal(off.state.posts, 0)

  const { stream, state } = await fixture(t, { hold: true })
  const controller = new AbortController()
  const active = stream(raiBody, controller.signal)
  assert.equal((await active.next()).value.type, 'delta')
  await assert.rejects(stream(roBody).next(), { code: 'overloaded' })
  const pending = active.next()
  controller.abort()
  await assert.rejects(pending)
  for (let i = 0; !state.closed && i < 50; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(state.closed, true)
  state.hold = false
  state.truncated = true
  const next = stream(roBody)
  assert.equal((await next.next()).value.type, 'delta')
  await assert.rejects(next.next())
  assert.equal(state.posts, 2)
})

test('relay rechecks the matched digest before POST and returns safe errors', async t => {
  const { path, state } = await fixture(t)
  state.rows = [rowFor(raiPolicy, { digest: 'c'.repeat(64) }), rowFor(roPolicy)]
  assert.deepEqual(await rawExchange(path, raiBody), [{ error: 'missing' }])
  assert.equal(state.posts, 0)
})

async function fixtureWithFail(t: TestContext) {
  const f = await fixture(t)
  f.state.fail = true
  return f
}

test('unavailable host and missing socket fail closed without upstream error text', async t => {
  const { adapter, stream } = await fixtureWithFail(t)
  await assert.rejects(adapter.listModels(), { code: 'backend_unreachable', message: 'Private provider unavailable.' })
  await assert.rejects(stream().next(), { code: 'backend_unreachable', message: 'Provider unavailable.' })
  const missing = new PrivateOllamaAdapter(process.platform === 'win32' ? `\\\\.\\pipe\\rai-${randomUUID()}` : `/tmp/${randomUUID()}.sock`)
  await assert.rejects(missing.health(), { code: 'backend_unreachable' })
})

test('idle private socket timeout reaches upstream and releases the global slot', async t => {
  const { stream, state } = await fixture(t, { hold: true })
  const active = stream(raiBody, AbortSignal.timeout(500))
  assert.equal((await active.next()).value.type, 'delta')
  await assert.rejects(active.next(), { name: 'TimeoutError' })
  for (let i = 0; !state.closed && i < 50; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(state.closed, true)
  assert.equal(state.posts, 1)
})

test('adapter keeps backwards compatibility with legacy single-model installed discovery', async t => {
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\rai-${randomUUID()}` : `/tmp/rai-${randomUUID()}.sock`
  let reply: object = { enabled: false, installed: { model: MODEL, digest: MODEL_DIGEST, family: 'llama', quantisation: 'Q5_K_M' } }
  const server = createServer(socket => socket.end(JSON.stringify(reply) + '\n'))
  server.listen(path)
  await once(server, 'listening')
  t.after(() => { server.close() })
  const adapter = new PrivateOllamaAdapter(path)
  const discovered = await adapter.discover()
  assert.equal(discovered.enabled, false)
  assert.deepEqual(discovered.models.map(model => model.id), [MODEL])
  assert.equal(discovered.models[0].label, 'RoBaseLM 125M Q5')
  reply = { enabled: false, installed: null }
  assert.deepEqual((await adapter.discover()).models, [])
  reply = { enabled: false, installed: { model: MODEL, digest: 'd'.repeat(64), family: 'llama', quantisation: 'Q5_K_M' } }
  await assert.rejects(adapter.discover(), { code: 'backend_unreachable' })
})

test('relay/adapter stream a bounded 1024-delta response larger than 64 KiB (1024-token regression)', async t => {
  const frames = Array.from({ length: 1024 }, () => ({ response: 'x'.repeat(120), done: false }))
  let sentBytes = 0
  const mock = await startMockServer((req, res, body) => {
    if (req.url === '/api/tags') return sendJsonMock(res, 200, { models: [rowFor(raiPolicy), rowFor(roPolicy)] })
    const parsed = JSON.parse(body) as { model: string }
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    for (const frame of frames) {
      const line = JSON.stringify({ model: parsed.model, ...frame }) + '\n'
      sentBytes += Buffer.byteLength(line)
      res.write(line)
    }
    res.end(JSON.stringify({ model: parsed.model, response: '', done: true, done_reason: 'length', eval_count: 1024 }) + '\n')
  })
  t.after(() => mock.close())
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\rai-big-${randomUUID()}` : `/tmp/rai-big-${randomUUID()}.sock`
  const relay = createRelay(PRIVATE_MODEL_POLICIES, true, mock.port)
  relay.listen(path)
  await once(relay, 'listening')
  t.after(() => relay.close())
  const adapter = new PrivateOllamaAdapter(path)
  let deltas = 0
  let finishReason = ''
  let outputTokens = -1
  for await (const event of adapter.streamCompletion(
    { model: RAI_150M_MODEL, prompt: 'prefix', params: { temperature: 0, topP: 1, maxTokens: 1024 } },
    { signal: AbortSignal.timeout(10000), runId: 'big' },
  )) {
    if (event.type === 'delta') deltas += 1
    if (event.type === 'done') { finishReason = event.finishReason; outputTokens = event.providerTelemetry.outputTokens ?? -1 }
  }
  assert.ok(sentBytes > 65536, `expected >64 KiB upstream stream, got ${sentBytes}`)
  assert.equal(deltas, 1024)
  assert.equal(finishReason, 'length')
  assert.equal(outputTokens, 1024)
})
