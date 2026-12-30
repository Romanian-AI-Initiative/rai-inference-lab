// Build entry only. The host receives one ES module, not TypeScript source.
import { fstatSync, readFileSync } from 'node:fs'
import { MODEL_DIGEST, SOCKET } from '../server/privateOllamaPolicy.ts'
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

// A stale pre-bundle configuration must never override the compiled identity.
if (process.env.RAI_OLLAMA_DIGEST !== undefined && process.env.RAI_OLLAMA_DIGEST !== MODEL_DIGEST) {
  throw new Error('Model policy mismatch')
}
createRelay(MODEL_DIGEST, process.env.RAI_RELAY_ALLOW_GENERATION === 'true').listen({ fd })
