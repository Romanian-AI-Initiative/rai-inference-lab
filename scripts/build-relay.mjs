import { build } from 'vite'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { PRIVATE_MODEL_POLICIES } from '../server/privateOllamaPolicy.ts'

// Keep host-only output separate from the public Vite bundle and Docker context.
const root = fileURLToPath(new URL('../', import.meta.url))
const dir = new URL('../.tmp/relay/', import.meta.url)
const result = await build({
  root, configFile: false, publicDir: false, envDir: false,
  build: {
    write: false, minify: false, target: 'node18',
    lib: { entry: 'deploy/relay-main.ts', formats: ['es'], fileName: () => 'relay.mjs' },
    rolldownOptions: { external: /^node:/ },
  },
})
const outputs = [result].flat().flatMap(r => r.output)
const [entry] = outputs
if (outputs.length !== 1 || entry.type !== 'chunk' || entry.dynamicImports.length ||
    entry.imports.some(id => !['node:fs', 'node:net', 'node:http'].includes(id))) {
  throw new Error('Expected one standalone relay containing only approved Node built-ins')
}
const modelsJson = JSON.stringify(PRIVATE_MODEL_POLICIES, null, 2) + '\n'
const files = {
  'relay.mjs': entry.code,
  'rai-ollama.socket': await readFile(new URL('../deploy/rai-ollama.socket', import.meta.url), 'utf8'),
  'rai-ollama.service': await readFile(new URL('../deploy/rai-ollama.service', import.meta.url), 'utf8'),
  'rai-ollama.conf': 'RAI_RELAY_ALLOW_GENERATION=false\nRAI_RELAY_MODELS_FILE=/etc/rai-ollama.models.json\n',
  'rai-ollama.models.json': modelsJson,
}
await mkdir(dir, { recursive: true })
let manifest = ''
for (const [name, content] of Object.entries(files)) {
  const data = content.replaceAll('\r\n', '\n')
  await writeFile(new URL(name, dir), data)
  manifest += `${createHash('sha256').update(data).digest('hex')}  ${name}\n`
}
await writeFile(new URL('SHA256SUMS', dir), manifest)
console.log(`Relay bundle: ${fileURLToPath(dir)}\n${manifest}`)
