import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { APPROVED_MODEL_REFS } from '../server/privateOllamaPolicy.ts'
import { loadConfigFromEnv } from '../server/config.ts'

function readRepoFile(relative: string): string {
  return readFileSync(fileURLToPath(new URL(`../${relative}`, import.meta.url)), 'utf8')
}

function composeEnv(source: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const match of source.matchAll(/^\s+- ((?:RAI_GATEWAY|RAI_DEPLOY)_[A-Z0-9_]+)=(.*)$/gm)) {
    env[match[1]] = match[2].trim()
  }
  return env
}

test('production compose enables approved private inference for authenticated contributors with read-only socket access', () => {
  const compose = readRepoFile('compose.yaml')
  const env = composeEnv(compose)
  assert.equal(env.RAI_GATEWAY_PRIVATE_OLLAMA, 'true')
  assert.equal(env.RAI_GATEWAY_ENABLE_INFERENCE, 'true')
  assert.equal(env.RAI_DEPLOY_ALLOW_INFERENCE, 'true')
  assert.equal(env.RAI_GATEWAY_OLLAMA_URL, 'off')
  assert.equal(env.RAI_GATEWAY_LMSTUDIO_URL, 'off')
  assert.equal(env.RAI_GATEWAY_ALLOWED_MODELS, APPROVED_MODEL_REFS.join(','))
  assert.equal(APPROVED_MODEL_REFS.length, 5)
  assert.equal(env.RAI_GATEWAY_MAX_OUTPUT_TOKENS, '1024')
  assert.equal(env.RAI_GATEWAY_DEFAULT_MAX_TOKENS, '128')
  assert.equal(env.RAI_GATEWAY_MAX_CONCURRENT_RUNS, '1')
  assert.equal(env.RAI_GATEWAY_DISCOVERY_TIMEOUT_MS, '2500')
  assert.equal(env.RAI_GATEWAY_FIRST_TOKEN_TIMEOUT_MS, '60000')
  assert.equal(env.RAI_GATEWAY_IDLE_TIMEOUT_MS, '30000')
  assert.equal(env.RAI_GATEWAY_TOTAL_TIMEOUT_MS, '120000')
  assert.equal(env.RAI_GATEWAY_RECORD_RUNS, 'false')
  assert.equal(env.RAI_GATEWAY_RECORD_PROMPTS, 'false')
  assert.equal('RAI_PRIVATE_ENABLE_INFERENCE' in env, false)
  assert.equal(compose.includes('RAI_PRIVATE_ENABLE_INFERENCE'), false)
  assert.match(compose, /- RAI_RELAY_CLIENT_GID=\$\{RAI_RELAY_CLIENT_GID:\?[^}\n]+\}/)
  assert.equal(/\$\{[^}]*RAI_GATEWAY_(?:PRIVATE_OLLAMA|ENABLE_INFERENCE|ALLOWED_MODELS|OLLAMA_URL|LMSTUDIO_URL)/.test(compose), false)
  assert.equal(/RAI_GATEWAY_ENABLE_INFERENCE\s*[:=]\s*['"]?false/.test(compose), false)
  assert.equal(/RAI_GATEWAY_ENABLE_INFERENCE\s*[:=]\s*\$\{/.test(compose), false)
  assert.equal(/RAI_DEPLOY_ALLOW_INFERENCE\s*[:=]\s*['"]?false/.test(compose), false)

  assert.match(compose, /read_only: true/)
  assert.match(compose, /tmpfs:\s*\n\s*- \/tmp:size=32m/)
  assert.match(compose, /cap_drop:\s*\n\s*- ALL/)
  assert.match(compose, /no-new-privileges:true/)
  assert.match(compose, /mem_limit: 256m/)
  assert.match(compose, /cpus: 0\.50/)
  assert.match(compose, /pids_limit: 128/)
  assert.match(compose, /healthcheck:/)
  assert.match(compose, /expose:\s*\n\s*- "8080"/)
  assert.match(compose, /networks:\s*\n\s*- rai-lab-internal/)
  assert.equal(/^\s+ports:/m.test(compose), false)
  assert.equal(/network_mode:\s*host/.test(compose), false)
  assert.equal(/docker\.sock|privileged:\s*true|user:\s*['"]?(?:root|0(?::0)?)['"]?/i.test(compose), false)

  const mount = compose.match(/volumes:\s*\n\s*- type: bind\s*\n\s*source: (\/[^\s]+)\s*\n\s*target: (\/[^\s]+)\s*\n\s*read_only: true\s*\n\s*bind:\s*\n\s*create_host_path: false/)
  assert.ok(mount, 'expected one explicit read-only relay socket bind')
  assert.equal(mount[1], '/run/rai-ollama')
  assert.equal(mount[2], '/run/rai-ollama')
  assert.equal((compose.match(/^\s*- type: /gm) ?? []).length, 1)
  assert.match(compose, /group_add:\s*\n\s*- \$\{RAI_RELAY_CLIENT_GID:\?[^}\n]+\}/)
  assert.equal(/group_add:\s*\n\s*- ['"]?986['"]?/.test(compose), false)
})

test('production compose environment satisfies approved private inference config with bounded output', () => {
  const env = composeEnv(readRepoFile('compose.yaml'))
  const base = {
    ...env,
    RAI_GATEWAY_PUBLIC_ORIGIN: 'https://rai.example.com',
    RAI_AUTH_MODE: 'github',
    RAI_AUTH_GITHUB_CLIENT_ID: 'mock',
    RAI_AUTH_GITHUB_CLIENT_SECRET: 'test-only-no-key-123',
  }
  const config = loadConfigFromEnv(base)
  assert.equal(config.privateOllama, true)
  assert.equal(config.inferenceEnabled, true)
  assert.equal(config.requireResidentModel, false)
  assert.deepEqual(config.allowedModels, [...APPROVED_MODEL_REFS])
  assert.equal(config.maxOutputTokens, 1024)
  assert.equal(config.defaultMaxTokens, 128)
  assert.equal(config.maxConcurrentRuns, 1)
  assert.equal(config.recordRuns, false)
  assert.equal(config.includePromptsInRecords, false)
  assert.deepEqual(config.providers, [])
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_AUTH_MODE: 'basic' }), /Deployed inference requires GitHub OAuth and explicit approval/)
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_AUTH_GITHUB_ORG: 'other' }), /private Ollama deployment configuration/)
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_DEPLOY_ALLOW_INFERENCE: 'false' }), /Deployed inference requires GitHub OAuth and explicit approval/)
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_GATEWAY_MAX_OUTPUT_TOKENS: '16' }), /RAI_GATEWAY_MAX_OUTPUT_TOKENS/)
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_GATEWAY_MAX_OUTPUT_TOKENS: '1025' }), /private Ollama deployment configuration/)
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_GATEWAY_ALLOWED_MODELS: `${APPROVED_MODEL_REFS[0]},lmstudio:other` }), /private Ollama deployment configuration/)
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_GATEWAY_ALLOWED_MODELS: '' }), /private Ollama deployment configuration/)
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_GATEWAY_ALLOWED_MODELS: Array.from({ length: 9 }, (_, i) => `ollama:model-${i}:latest`).join(',') }), /private Ollama deployment configuration/)
  assert.throws(() => loadConfigFromEnv({ ...base, RAI_GATEWAY_OLLAMA_URL: 'http://127.0.0.1:11434' }), /private Ollama deployment configuration/)
})

test('generation review overlay is separate and defaults both gates to false', () => {
  const overlay = readRepoFile('compose.ollama-review.yaml')
  assert.match(overlay, /RAI_GATEWAY_ENABLE_INFERENCE: \$\{RAI_PRIVATE_ENABLE_INFERENCE:-false\}/)
  assert.match(overlay, /RAI_DEPLOY_ALLOW_INFERENCE: \$\{RAI_DEPLOY_ALLOW_INFERENCE:-false\}/)
  assert.doesNotMatch(overlay, /group_add:|volumes:|RAI_GATEWAY_PRIVATE_OLLAMA|ALLOWED_MODELS|\/run\/rai-ollama/)
  assert.doesNotMatch(overlay, /RAI_PRIVATE_ENABLE_INFERENCE:-true|RAI_DEPLOY_ALLOW_INFERENCE:-true/)
  const compose = readRepoFile('compose.yaml')
  assert.equal(compose.includes('compose.ollama-review'), false)
  assert.match(readRepoFile('COOLIFY-PRIVATE-SOCKET.md'), /RAI_RELAY_CLIENT_GID=986/)
  assert.match(readRepoFile('COOLIFY-PRIVATE-SOCKET.md'), /## Rollback procedure/)
  assert.equal(existsSync(fileURLToPath(new URL('../COOLIFY-PRIVATE-SOCKET.md', import.meta.url))), true)
  assert.match(readRepoFile('deploy/docker-entrypoint.sh'), /RAI_RELAY_CLIENT_GID.*positive numeric host GID/)
})
