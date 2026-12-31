// Build entry only. The host receives one ES module, not TypeScript source.
import { fstatSync, readFileSync } from 'node:fs'
import { PRIVATE_MODELS_FILE, SOCKET, parsePrivateModelsJson } from '../server/privateOllamaPolicy.ts'
import { createRelay } from './ollama-relay.ts'

if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== '1') {
  throw new Error('Requires systemd socket activation')
}
// LISTEN_FDS alone would also accept an accidentally configured TCP listener.
const fd = 3
const stat = fstatSync(fd)
if (!stat.isSocket() || !readFileSync('/proc/self/net/unix', 'utf8').split('\n').some(line => {
  const fields = line.trim().split(/\s+/)
  return fields[4] === '0001' && fields[6] === String(stat.ino) && fields[7] === SOCKET
})) throw new Error('Expected the private Unix stream socket')

const modelsFile = process.env.RAI_RELAY_MODELS_FILE?.trim() || PRIVATE_MODELS_FILE
if (!modelsFile.startsWith('/') || modelsFile.length > 4096) throw new Error('Invalid approved model configuration path')
let rawModels: string
try {
  rawModels = readFileSync(modelsFile, 'utf8')
} catch {
  throw new Error('Approved model configuration unavailable')
}
const models = parsePrivateModelsJson(rawModels)
// A stale pre-bundle single-model configuration must never override the compiled identity.
if (process.env.RAI_OLLAMA_DIGEST !== undefined && !models.some(model => model.digest === process.env.RAI_OLLAMA_DIGEST)) {
  throw new Error('Model policy mismatch')
}
createRelay(models, process.env.RAI_RELAY_ALLOW_GENERATION === 'true').listen({ fd })
