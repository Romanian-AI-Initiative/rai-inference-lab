import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import test from 'node:test'
import { CpuAdapter, CPU_MODEL, CPU_REVISION } from '../server/adapters/cpu.ts'
import { loadConfigFromEnv } from '../server/config.ts'
import { makeConfig, postCompletion, readSse, startGateway } from './helpers.ts'

const env = {
  RAI_AUTH_MODE: 'github', RAI_AUTH_GITHUB_CLIENT_ID: 'test', RAI_AUTH_GITHUB_CLIENT_SECRET: 'fixture-secret-not-real',
  RAI_GATEWAY_PUBLIC_ORIGIN: 'https://rai.example.com', RAI_DEPLOY_ALLOW_INFERENCE: 'true',
  RAI_GATEWAY_ENABLE_INFERENCE: 'true', RAI_GATEWAY_CPU: 'true', RAI_GATEWAY_OLLAMA_URL: 'off',
  RAI_GATEWAY_LMSTUDIO_URL: 'off', RAI_GATEWAY_REQUIRE_RESIDENT_MODEL: 'true',
  RAI_GATEWAY_ALLOWED_MODELS: `cpu:${CPU_MODEL}`, RAI_GATEWAY_MAX_OUTPUT_TOKENS: '128',
}

test('CPU requires approved, authenticated, private, bounded configuration', () => {
  assert.equal(loadConfigFromEnv(env).cpuEnabled, true)
  for (const override of [
    { RAI_AUTH_MODE: 'basic' }, { RAI_DEPLOY_ALLOW_INFERENCE: 'false' }, { RAI_GATEWAY_ENABLE_INFERENCE: 'false' },
    { RAI_GATEWAY_MAX_CONCURRENT_RUNS: '2' }, { RAI_GATEWAY_MAX_OUTPUT_TOKENS: '129' },
    { RAI_GATEWAY_OLLAMA_URL: '' }, { RAI_GATEWAY_ALLOWED_MODELS: '' }, { RAI_GATEWAY_RECORD_PROMPTS: '1' },
    { RAI_GATEWAY_RECORD_RUNS: '1' }, { RAI_GATEWAY_REQUIRE_RESIDENT_MODEL: 'no' },
    { RAI_GATEWAY_ALLOWED_ORIGINS: 'http://localhost:5173' },
  ]) assert.throws(() => loadConfigFromEnv({ ...env, ...override }))
})

test('CPU gateway checks revision, raw prefix, usage, busy, failure and abort', async (t) => {
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\rai-${randomUUID()}` : `/tmp/rai-${randomUUID()}.sock`
  let revision = 'wrong'
  let reply = ''
  let prompt = ''
  let closed = false
  const server = createServer((socket) => {
    socket.once('data', (chunk) => {
      const message = JSON.parse(chunk.toString())
      if (message.health) {
        socket.end(JSON.stringify({ ready: true, model: CPU_MODEL, revision }) + '\n')
      } else {
        prompt = message.prompt
        if (reply) socket.end(reply)
        else socket.on('close', () => { closed = true })
      }
    })
  })
  server.listen(path)
  await once(server, 'listening')
  t.after(() => { server.close() })
  const adapter = new CpuAdapter(path)
  const gateway = await startGateway(makeConfig([], { firstTokenTimeoutMs: 150, maxOutputTokens: 128 }), { adapters: [adapter] })
  t.after(() => gateway.close())
  const send = () => postCompletion(gateway.baseUrl, { model: `cpu:${CPU_MODEL}`, prompt: '  țară \n' })
  assert.equal((await send()).status, 409)
  assert.equal(prompt, '')
  revision = CPU_REVISION
  reply = '{"delta":" continuare"}\n{"finish":"stop","tokens":2}\n'
  const events = await readSse(await send())
  assert.equal(prompt, '  țară \n')
  assert.deepEqual(events.map((e) => e.event), ['start', 'delta', 'telemetry', 'done'])
  assert.equal(events[0].data.revision, CPU_REVISION)
  assert.equal(events[1].data.text, ' continuare')
  reply = '{"error":"busy"}\n'
  assert.equal((await send()).status, 429)
  reply = '{"finish":"length","tokens":129}\n'
  assert.equal((await send()).status, 502)
  reply = '{"delta":" partial"}\n'
  assert.equal((await readSse(await send())).at(-1)?.event, 'error')
  reply = ''
  assert.equal((await send()).status, 504)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(closed, true)
})
