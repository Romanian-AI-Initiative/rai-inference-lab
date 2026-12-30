import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  computePromptDigest,
  getTrustedCaseRegistry,
} from '../benchmarks/lib/caseSchema.ts'
import { validateGradingOutcomes } from '../benchmarks/lib/gradingPolicy.ts'
import {
  buildReportHtml,
  findPdfBrowser,
  serialiseRunsCsv,
  serialiseRunsJson,
  sha256HexOf,
  writeExportsBundle,
  type ExportGradingOutcome,
} from '../server/export.ts'
import { buildRunRecord, captureHardwareSnapshot, type RunRecord } from '../server/runRecord.ts'
import { RunRecordStore } from '../server/runStore.ts'
import { loadGradingOutcomes } from '../scripts/export-runs.ts'

const cliPath = fileURLToPath(new URL('../scripts/export-runs.ts', import.meta.url))

const answerMarker = 'SYNTHETIC_ANSWER_MARKER_7f3a9c'
const pathMarker = 'C:\\Users\\SyntheticFixture\\private\\answer.txt'
const posixPathMarker = '/home/syntheticfixture/private/answer.txt'
const credentialMarker = 'api_key=sk-SYNTHETICCREDENTIAL1234567890'
const promptMarker = 'SYNTHETIC_PROMPT_MARKER_4b7c1e'
const rationaleMarker = 'SYNTHETIC_RATIONALE_MARKER_2d8e5a'
const finishMarker = 'SYNTHETIC_FINISH_REASON_MARKER_99ab'
const errorMarker = 'SYNTHETIC_ERROR_CODE_MARKER_88cd'
const allMarkers = [
  answerMarker,
  pathMarker,
  posixPathMarker,
  credentialMarker,
  promptMarker,
  rationaleMarker,
  finishMarker,
  errorMarker,
  'SyntheticFixture',
  'syntheticfixture',
  'SYNTHETICCREDENTIAL',
]

function trustedDefinition(caseId: string) {
  const definition = [...getTrustedCaseRegistry().values()].find((entry) => entry.caseId === caseId)
  assert.ok(definition, `missing trusted case ${caseId}`)
  return definition
}

function rawOutcome(
  caseId: string,
  fields: {
    status: string
    technicalStatus: string
    output: string | null
    finishReason: string | null
    errorCode: string | null
    rationale: string
  },
): ExportGradingOutcome {
  const definition = trustedDefinition(caseId)
  return {
    caseId: definition.caseId,
    caseVersion: definition.caseVersion,
    language: definition.language,
    category: definition.category,
    gradingMode: definition.gradingMode,
    corpusVersion: definition.corpusVersion,
    caseDigest: definition.caseDigest,
    status: fields.status,
    provenance: 'trusted-repository',
    trusted: true,
    promptDigest: computePromptDigest(definition.prompt),
    technicalStatus: fields.technicalStatus,
    finishReason: fields.finishReason,
    truncated: false,
    errorCode: fields.errorCode,
    output: fields.output,
    rationale: fields.rationale,
  }
}

function syntheticRawOutcomes(): ExportGradingOutcome[] {
  const sensitiveOutput = [
    answerMarker,
    pathMarker,
    posixPathMarker,
    credentialMarker,
    promptMarker,
  ].join('\n')
  return [
 // must_include_all accepts extra leading text, so a long sensitive synthetic
 // answer can still earn a genuine deterministic PASS and be exported safely.
    rawOutcome('en-instruction-list-01', {
      status: 'PASS',
      technicalStatus: 'completed',
      output: `${sensitiveOutput}\n1. alpha\n2. beta\n3. gamma`,
      finishReason: 'stop',
      errorCode: null,
      rationale: rationaleMarker,
    }),
    rawOutcome('en-coding-sumeven-01', {
      status: 'NEEDS_REVIEW',
      technicalStatus: 'completed',
      output: `${sensitiveOutput}\nfunction sumEven(numbers) { return 0 }`,
      finishReason: 'stop',
      errorCode: null,
      rationale: rationaleMarker,
    }),
    rawOutcome('en-logic-series-01', {
      status: 'ERROR',
      technicalStatus: 'failed',
      output: `${sensitiveOutput}`,
      finishReason: finishMarker,
      errorCode: errorMarker,
      rationale: rationaleMarker,
    }),
  ]
}

function makeRecord(
  runId: string,
  options: {
    promptText?: string
    includePromptText?: boolean
    errorMessage?: string | null
    modelRawId?: string
    modelEngine?: string | null
  } = {},
): RunRecord {
  const promptText = options.promptText ?? 'Synthetic prompt.'
  return buildRunRecord({
    runId,
    recordedAt: '2026-12-29T00:00:02.000Z',
    startedAt: '2026-12-29T00:00:00.000Z',
    completedAt: '2026-12-29T00:00:02.000Z',
    kind: 'lab',
    error:
      options.errorMessage === undefined || options.errorMessage === null
        ? null
        : { code: 'upstream_http_error', message: options.errorMessage, retryable: false },
    cancelled: false,
    finishReason: options.errorMessage ? null : 'stop',
    truncated: false,
    outcome: options.errorMessage ? null : 'final-answer',
    provider: { id: 'lmstudio', version: null },
    model: {
      id: 'lmstudio:r3a-mock',
      rawId: options.modelRawId ?? 'r3a-mock',
      provider: 'lmstudio',
      quantisation: null,
      loadedContextLength: null,
      maxContextLength: null,
      engine: options.modelEngine ?? null,
      providerVersion: null,
      resident: null,
    },
    generation: { temperature: 0.7, topP: 0.9, maxTokens: 128, seed: null, reasoning: 'provider-default' },
    limits: { maxOutputTokens: 4096, defaultMaxTokens: 1024, requireResidentModel: false },
    promptText,
    outputText: 'Synthetic output text.',
    includePromptText: options.includePromptText ?? false,
    telemetry: null,
    hardware: captureHardwareSnapshot(),
    software: { gatewayVersion: '0.1.0', nodeVersion: process.version, gitCommit: null },
  })
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'rai-export-privacy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function assertNoMarkers(label: string, content: string | Buffer): void {
  const text = typeof content === 'string' ? content : content.toString('latin1')
  for (const marker of allMarkers) {
    assert.equal(text.includes(marker), false, `${label} leaked marker ${marker}`)
  }
}

function readBundleContents(outDir: string): Record<string, string> {
  const contents: Record<string, string> = {}
  for (const name of readdirSync(outDir).sort()) {
    contents[name] = readFileSync(join(outDir, name), 'utf8')
  }
  return contents
}

test('Default export bundle (API and CLI) never exposes raw grading answers, prompts, paths, credentials or arbitrary text', async (t) => {
  const rawOutcomes = syntheticRawOutcomes()
  const validation = validateGradingOutcomes(rawOutcomes)
  assert.equal(validation.ok, true)
  if (validation.ok) {
 // Internal validation still sees the raw output for deterministic re-grading.
    assert.equal(validation.values[0]?.output?.includes(answerMarker), true)
    assert.equal(validation.values[2]?.output?.includes(credentialMarker), true)
  }

  const dir = tempDir(t)
  const outDir = join(dir, 'api-bundle')
  const record = makeRecord('run-privacy-1', {
    promptText: `${promptMarker} ${pathMarker} ${credentialMarker}`,
    includePromptText: true,
    errorMessage: `Failed reading ${pathMarker} using ${credentialMarker}`,
    modelRawId: pathMarker,
    modelEngine: pathMarker,
  })
  writeExportsBundle([record], {
    outDir,
    generatePdf: false,
    generatedAt: '2026-12-29T01:00:00.000Z',
    grading: rawOutcomes,
  })
  const files = readdirSync(outDir).sort()
  assert.deepEqual(files, ['grading.json', 'manifest.json', 'report.html', 'runs.csv', 'runs.json'])
  const contents = readBundleContents(outDir)
  for (const [name, content] of Object.entries(contents)) {
    assertNoMarkers(`api ${name}`, content)
  }

  const manifest = JSON.parse(contents['manifest.json']) as {
    redaction: { prompts: string; pathsRedacted: boolean; reasoningExcluded: boolean }
    files: Array<{ name: string; sha256: string; bytes: number }>
  }
  assert.deepEqual(manifest.redaction, {
    prompts: 'redacted',
    pathsRedacted: true,
    reasoningExcluded: true,
  })
  assert.equal(manifest.files.length, 4)
  for (const file of manifest.files) {
    const bytes = readFileSync(join(outDir, file.name))
    assert.equal(file.bytes, bytes.length, file.name)
    assert.equal(file.sha256, sha256HexOf(bytes), file.name)
  }

  const gradingJson = JSON.parse(contents['grading.json']) as {
    grading: Array<Record<string, unknown>>
  }
  assert.equal(gradingJson.grading.length, 3)
  const expected = [
    {
      status: 'PASS',
      technicalStatus: 'completed',
      rationale: 'Deterministic grading passed for the supplied output against the pinned definition.',
    },
    {
      status: 'NEEDS_REVIEW',
      technicalStatus: 'completed',
      rationale: 'Manual review required for the supplied output against the pinned definition.',
    },
    {
      status: 'ERROR',
      technicalStatus: 'failed',
      rationale: 'Execution failed or was cancelled; no automatic correctness verdict was recorded.',
    },
  ]
  for (let index = 0; index < gradingJson.grading.length; index += 1) {
    const row = gradingJson.grading[index]
    const raw = rawOutcomes[index]
    assert.ok(row && raw)
    assert.equal('output' in row, false)
    assert.equal('prompt' in row, false)
    assert.equal(row.status, expected[index]?.status)
    assert.equal(row.technicalStatus, expected[index]?.technicalStatus)
    assert.equal(row.rationale, expected[index]?.rationale)
    assert.equal(row.provenance, 'trusted-repository')
    assert.equal(row.definitionTrusted, true)
    assert.equal('trusted' in row, false)
    assert.equal(row.execution, 'unverified')
    assert.equal(row.outputSha256, typeof raw.output === 'string' ? sha256HexOf(raw.output) : null)
    assert.equal(row.outputCharacters, typeof raw.output === 'string' ? raw.output.length : null)
    assert.equal(row.promptDigest, raw.promptDigest)
    assert.equal(row.finishReason, index === 2 ? 'redacted' : 'stop')
    assert.equal(row.errorCode, index === 2 ? 'redacted' : null)
  }

  const html = contents['report.html'] ?? ''
  assert.ok(html.includes('Trusted repository definition; execution unverified; completed'))
  assert.ok(html.includes('Deterministic grading passed for the supplied output against the pinned definition.'))
  assert.ok(html.includes(sha256HexOf(rawOutcomes[0]?.output ?? '')))
  assert.ok(html.includes('raw model answers, prompts and arbitrary rationale text are never included'))
  for (const name of ['runs.json', 'runs.csv']) {
    assert.match(contents[name], /model-[a-f0-9]{64}/)
    assert.doesNotMatch(contents[name], /SyntheticFixture|private[\\/]+answer|<redacted-credential>/)
  }

 // Standalone report builder also projects safely.
  const standaloneHtml = buildReportHtml([], { grading: rawOutcomes })
  assertNoMarkers('standalone html', standaloneHtml)
  assert.ok(standaloneHtml.includes(sha256HexOf(rawOutcomes[0]?.output ?? '')))

 // Exported loadGradingOutcomes returns only the sanitized public representation.
  const summaryFile = join(dir, 'summary.json')
  writeFileSync(summaryFile, JSON.stringify({ results: rawOutcomes }))
  const loaded = loadGradingOutcomes(summaryFile)
  assert.equal(loaded.length, 3)
  for (const outcome of loaded) {
    assert.equal('output' in outcome, false)
    assert.equal('rationale' in outcome && outcome.rationale === rationaleMarker, false)
    assert.match(outcome.outputSha256 ?? '', /^[0-9a-f]{64}$/)
  }
  assertNoMarkers('loadGradingOutcomes', JSON.stringify(loaded))

 // Fresh CLI export writes the same safe bundle contents.
  const dataDir = join(dir, 'data')
  await new RunRecordStore(dataDir).append(record)
  const cliOut = join(dir, 'cli-bundle')
  const cli = spawnSync(
    process.execPath,
    [
      cliPath,
      '--data-dir',
      dataDir,
      '--out',
      cliOut,
      '--no-pdf',
      '--benchmark-results',
      summaryFile,
      '--generated-at',
      '2026-12-29T01:00:00.000Z',
    ],
    { encoding: 'utf8', timeout: 20000 },
  )
  assert.equal(cli.status, 0, cli.stderr)
  const cliContents = readBundleContents(cliOut)
  assert.deepEqual(Object.keys(cliContents), [
    'grading.json',
    'manifest.json',
    'report.html',
    'runs.csv',
    'runs.json',
  ])
  for (const [name, content] of Object.entries(cliContents)) {
    assertNoMarkers(`cli ${name}`, content)
  }
  const cliManifest = JSON.parse(cliContents['manifest.json'] ?? '{}') as {
    redaction: { pathsRedacted: boolean }
  }
  assert.equal(cliManifest.redaction.pathsRedacted, true)
  const cliGrading = JSON.parse(cliContents['grading.json'] ?? '{}') as {
    grading: Array<Record<string, unknown>>
  }
  assert.equal(cliGrading.grading[0]?.outputSha256, sha256HexOf(rawOutcomes[0]?.output ?? ''))
  assert.equal('output' in (cliGrading.grading[0] ?? {}), false)

 // PDF derives from the sanitized HTML; verify contents and manifest when a browser exists.
  const browser = findPdfBrowser()
  if (browser !== null) {
    const pdfOut = join(dir, 'pdf-bundle')
    const pdfResult = writeExportsBundle([record], {
      outDir: pdfOut,
      generatePdf: true,
      generatedAt: '2026-12-29T01:00:00.000Z',
      grading: rawOutcomes,
    })
    const pdfFile = join(pdfOut, 'report.pdf')
    assert.equal(existsSync(pdfFile), true)
    const pdfBytes = readFileSync(pdfFile)
    assertNoMarkers('pdf bytes', pdfBytes)
    const pdfEntry = pdfResult.manifest.files.find((file) => file.name === 'report.pdf')
    assert.ok(pdfEntry)
    assert.equal(pdfEntry.bytes, pdfBytes.length)
    assert.equal(pdfEntry.sha256, sha256HexOf(pdfBytes))
    assertNoMarkers('pdf report.html', readFileSync(join(pdfOut, 'report.html'), 'utf8'))
  }
})

test('Path/credential redaction is truthful across record fields and opt-outs; unsafe exports fail closed', async (t) => {
  const dir = tempDir(t)
  const rawOutcomes = syntheticRawOutcomes()

 // Paths placed in record fields beyond error/telemetry are still redacted when policy is on.
  const record = makeRecord('run-path-fields', {
    modelRawId: pathMarker,
    modelEngine: posixPathMarker,
    errorMessage: `Read failed at ${pathMarker} (${credentialMarker})`,
    promptText: `Prompt with ${pathMarker} and ${promptMarker}`,
    includePromptText: true,
  })
  const outDir = join(dir, 'redacted-bundle')
  const result = writeExportsBundle([record], {
    outDir,
    generatePdf: false,
    grading: rawOutcomes,
  })
  assert.deepEqual(result.manifest.redaction, {
    prompts: 'redacted',
    pathsRedacted: true,
    reasoningExcluded: true,
  })
  const contents = readBundleContents(outDir)
  for (const [name, content] of Object.entries(contents)) {
    assertNoMarkers(`redacted ${name}`, content)
  }
  const runs = JSON.parse(contents['runs.json'] ?? '{}') as {
    records: Array<{ model: { rawId: string; engine: string | null }; prompt: { redacted: boolean } }>
  }
  assert.match(runs.records[0].model.rawId, /^model-[a-f0-9]{64}$/)
  assert.equal(runs.records[0]?.model.engine, null)
  assert.equal(runs.records[0]?.prompt.redacted, true)

 // Explicit path opt-out is declared honestly; grading artifacts remain sanitized regardless.
  const noRedactOut = join(dir, 'no-redact-bundle')
  const noRedact = writeExportsBundle([record], {
    outDir: noRedactOut,
    generatePdf: false,
    redactPaths: false,
    grading: rawOutcomes,
  })
  assert.equal(noRedact.manifest.redaction.pathsRedacted, false)
  const noRedactContents = readBundleContents(noRedactOut)
  for (const name of ['grading.json', 'manifest.json']) {
    assertNoMarkers(`no-redact ${name}`, noRedactContents[name] ?? '')
  }
  for (const marker of [answerMarker, rationaleMarker, finishMarker, errorMarker, promptMarker]) {
    assert.equal((noRedactContents['report.html'] ?? '').includes(marker), false)
  }
  assert.ok((noRedactContents['runs.json'] ?? '').includes('SyntheticFixture'))

 // Explicit prompt inclusion is declared honestly, but arbitrary prompt text cannot guarantee path redaction.
  const promptOut = join(dir, 'prompt-included-bundle')
  const promptIncluded = writeExportsBundle([record], {
    outDir: promptOut,
    generatePdf: false,
    includePrompts: true,
    grading: rawOutcomes,
  })
  assert.equal(promptIncluded.manifest.redaction.prompts, 'included-when-stored')
  assert.equal(promptIncluded.manifest.redaction.pathsRedacted, false)
  const promptContents = readBundleContents(promptOut)
  assert.ok((promptContents['runs.json'] ?? '').includes(promptMarker))
  assert.equal((promptContents['runs.json'] ?? '').includes('SyntheticFixture'), false)
  for (const name of ['grading.json', 'report.html', 'manifest.json']) {
    assertNoMarkers(`prompt-included ${name}`, promptContents[name] ?? '')
  }
  assertNoMarkers('prompt-included grading', promptContents['grading.json'] ?? '')
  assert.equal((promptContents['grading.json'] ?? '').includes(promptMarker), false)

 // Mismatched extra prompt markers fail validation and produce no bundle.
  const badPromptDir = join(dir, 'bad-prompt-bundle')
  const badPromptOutcomes = [{ ...rawOutcomes[0], prompt: `MISMATCHED_${promptMarker}` }]
  assert.throws(
    () =>
      writeExportsBundle([makeRecord('run-bad-prompt')], {
        outDir: badPromptDir,
        generatePdf: false,
        grading: badPromptOutcomes,
      }),
    /Incompatible or invalid grading evidence/,
  )
  assert.equal(existsSync(badPromptDir), false)

 // A tampered deterministic verdict with sensitive markers fails closed before writing.
  const tamperedDir = join(dir, 'tampered-bundle')
  const tampered = {
    ...rawOutcomes[0],
    status: 'PASS',
    output: `${answerMarker} ${pathMarker}`,
  }
  assert.throws(
    () =>
      writeExportsBundle([makeRecord('run-tampered')], {
        outDir: tamperedDir,
        generatePdf: false,
        grading: [tampered],
      }),
    /Incompatible or invalid grading evidence/,
  )
  assert.equal(existsSync(tamperedDir), false)

 // CLI rejects a summary with a mismatched sensitive prompt marker without creating output.
  const summaryFile = join(dir, 'bad-summary.json')
  writeFileSync(summaryFile, JSON.stringify({ results: badPromptOutcomes }))
  const dataDir = join(dir, 'data-bad-prompt')
  await new RunRecordStore(dataDir).append(makeRecord('run-cli-bad-prompt'))
  const cliOut = join(dir, 'cli-bad-prompt')
  const cli = spawnSync(
    process.execPath,
    [
      cliPath,
      '--data-dir',
      dataDir,
      '--out',
      cliOut,
      '--no-pdf',
      '--benchmark-results',
      summaryFile,
    ],
    { encoding: 'utf8', timeout: 20000 },
  )
  assert.notEqual(cli.status, 0)
  assert.match(cli.stderr, /Incompatible or invalid benchmark grading evidence/)
  assert.equal(existsSync(cliOut), false)
})

function codingAnswer(output: string): ExportGradingOutcome {
  return rawOutcome('en-coding-sumeven-01', { status: 'NEEDS_REVIEW', technicalStatus: 'completed',
    finishReason: 'stop', output, errorCode: null, rationale: rationaleMarker })
}

test('Astra legitimate completed answer does not collide with metadata', t => {
  const dir = tempDir(t)
  const result = writeExportsBundle([makeRecord('r')], { outDir: join(dir, 'out'),
    grading: [codingAnswer('completed')], generatePdf: false })
  assert.ok(result.files.some(file => file.endsWith('grading.json')))
})

test('Astra never overlays an old or user-managed directory', t => {
  const dir = tempDir(t)
  writeFileSync(join(dir, 'grading.json'), answerMarker)
  writeFileSync(join(dir, 'report.pdf'), answerMarker)
  assert.throws(() => writeExportsBundle([makeRecord('r')], { outDir: dir, generatePdf: false }))
  assert.deepEqual(readdirSync(dir).sort(), ['grading.json', 'report.pdf'])
})

test('Astra failed PDF cleans staging and creates no partial bundle', t => {
  const dir = tempDir(t)
  const invalid = join(dir, 'not-a-browser.txt')
  writeFileSync(invalid, 'Not executable')
  const old = process.env.RAI_BROWSER_PATH
  process.env.RAI_BROWSER_PATH = invalid
  try {
    assert.throws(() => writeExportsBundle([makeRecord('r')], { outDir: join(dir, 'out') }))
    assert.deepEqual(readdirSync(dir), ['not-a-browser.txt'])
  } finally {
    if (old === undefined) delete process.env.RAI_BROWSER_PATH
    else process.env.RAI_BROWSER_PATH = old
  }
})

for (const mode of ['api', 'cli']) {
  test(`Astra ${mode} allowlists run metadata and protects extracted PDF text`, async t => {
    const root = tempDir(t)
    const dataDir = join(root, 'data')
    const outDir = join(root, 'out')
    const record = makeRecord('D:\\internal\\IDA921', { modelRawId: 'D:\\internal\\RAW931',
      modelEngine: 'C:\\Users\\Example User\\ENG932', includePromptText:true, promptText: promptMarker })
    record.model.quantisation = 'sk-proj-TOK943'
    record.model.id = 'token=MODEL951'
    const output = `${answerMarker}\nSECOND976`
    Object.assign(record.output, { text: output })
    Object.assign(record.model, { debug: { prompt: promptMarker, reasoningText: 'THINK954' } })
    Object.assign(record.hardware, { release: 'token=REL972', extra: true })
    const grading = [codingAnswer(output)]
    const pdf = findPdfBrowser() !== null && !spawnSync('pdftotext', ['-v']).error
    if (!pdf) t.diagnostic('PDF text check requires installed Chromium and pdftotext')
    if (mode === 'api') {
      writeExportsBundle([record], { outDir, grading, generatePdf: pdf })
    } else {
      await new RunRecordStore(dataDir).append(record)
      const summary = join(root, 'summary.json')
      writeFileSync(summary, JSON.stringify({results:grading}))
      const cli = spawnSync(process.execPath, [cliPath, '--data-dir', dataDir, '--out', outDir,
        '--benchmark-results', summary, ...(pdf ? [] : ['--no-pdf'])], { encoding:'utf8', timeout:60000 })
      assert.equal(cli.status, 0, cli.stderr)
    }
    const leaks: string[] = []
    for (const name of readdirSync(outDir)) {
      const file = join(outDir, name)
      let text: string
      if (name === 'report.pdf') {
        const parsed = spawnSync('pdftotext', ['-enc', 'UTF-8', '-raw', file, '-'], { encoding:'utf8' })
        assert.equal(parsed.status, 0, parsed.stderr)
        assert.match(parsed.stdout, /Measurements/)
        text = parsed.stdout.replace(/\s/g, '')
      } else text = readFileSync(file, 'utf8')
      for (const marker of [...allMarkers, 'IDA921', 'RAW931', 'ENG932', 'TOK943', 'MODEL951', 'SECOND976', 'THINK954', 'REL972']) {
        if (text.includes(marker)) leaks.push(`${name}:${marker}`)
      }
    }
    if (pdf) assert.ok(existsSync(join(outDir, 'report.pdf')))
    assert.deepEqual(leaks, [])
    const run = JSON.parse(readFileSync(join(outDir, 'runs.json'), 'utf8')).records[0]
    assert.deepEqual(Object.keys(run.output).sort(), ['characters', 'sha256'])
    assert.equal('debug' in run.model || 'extra' in run.hardware, false)
  })
}

test('Astra relative output directory supports actual PDF creation', t => {
  if (!findPdfBrowser()) return t.skip('No installed PDF browser')
  const outDir = relative(process.cwd(), join(tempDir(t), 'relative'))
  writeExportsBundle([makeRecord('r')], { outDir })
  assert.ok(existsSync(join(outDir, 'report.pdf')))
})

test('Astra direct serializers do not trust caller-prepared records or labels', t => {
  const record = makeRecord('=1+2', {includePromptText:true, promptText:promptMarker})
  Object.assign(record.output, { answer: answerMarker })
  Object.assign(record.hardware, { cpuModel:pathMarker, arch:credentialMarker })
  Object.assign(record.software, { gitCommit: pathMarker, nodeVersion: promptMarker })
  Object.assign(record.provider, { id: credentialMarker, version:credentialMarker })
  Object.assign(record.limits, { hidden: { secret: credentialMarker } })
  const options = {generator:credentialMarker}
  const serialized = [serialiseRunsJson([record], options), serialiseRunsCsv([record]), buildReportHtml([record], options)]
  for (const content of serialized) {
    assertNoMarkers('standalone', content)
    assert.equal(content.includes('=1+2'), false)
  }
  assert.throws(() => buildReportHtml([record], { evidenceHashes: [{name:pathMarker, sha256:'0'.repeat(64)}] }))
  const outDir = join(tempDir(t), 'bad')
  assert.throws(() => writeExportsBundle([record, record], {outDir, generatePdf:false}), /Duplicate/)
  assert.equal(existsSync(outDir), false)
  assert.throws(() => writeExportsBundle([{...record, telemetry: { gpuMemoryMb:promptMarker }} as unknown as RunRecord],
    {outDir, generatePdf:false}))
  assert.equal(existsSync(outDir), false)
})

test('Astra CLI rejects stale legacy destinations, ambiguous JSONL and missing selections', async t => {
  const data = tempDir(t)
  const legacy = tempDir(t)
  const store = new RunRecordStore(data)
  const run = makeRecord('run-a')
  await store.append(run)
  writeFileSync(join(legacy, 'grading.json'), answerMarker)
  const call = (out: string, ...args: string[]) => spawnSync(process.execPath,
    [cliPath,'--data-dir',data,'--out',out,'--no-pdf',...args], { encoding:'utf8', timeout:15000 })
  assert.equal(call(legacy).status, 1)
  assert.deepEqual(readdirSync(legacy), ['grading.json'])
  const out = join(data, 'new')
  assert.equal(call(out, '--ids','run-a,absent').status, 1)
  writeFileSync(store.filePath, `${JSON.stringify(run)}\n{"runId":"other",${JSON.stringify(run).slice(1)}\n`)
  assert.equal(call(out).status, 1)
  assert.equal(existsSync(out), false)
})

test('Astra invalid grading matrix fails closed before API and fresh CLI publication', async t => {
  const root = tempDir(t)
  const data = join(root, 'data')
  const record = makeRecord('matrix')
  await new RunRecordStore(data).append(record)
  const file = join(root, 'raw-summary.json')
  const valid = rawOutcome('en-logic-series-01', {
    status:'PASS', technicalStatus:'completed', finishReason:'stop', output:'42', errorCode:null, rationale:rationaleMarker,
  })
  writeFileSync(file, JSON.stringify({results:[valid]}))
  const publicOnly = loadGradingOutcomes(file)[0]
  const coding = codingAnswer('completed')
  const variants = [
    [{...valid,output:'0'}], [{...valid,status:'FAIL'}], [{...valid,caseDigest:'0'.repeat(64)}],
    [{...valid,prompt:promptMarker}], [{...valid,promptDigest:undefined}], [{...valid,technicalStatus:'failed'}],
    [{...valid,caseId:'custom-logic'}], [valid, valid], [{...coding,status:'PASS'}], [{...coding,status:'FAIL'}],
    [{...valid,trusted:false}], [{...valid,output:undefined}], [{...valid,output:{answer:'42'}}], [publicOnly],
    [{...valid,finishReason:'content_filter'}], [{...valid,finishReason:'tool_calls'}],
    [{...valid,runId:'not-stored',provider:'lmstudio',model:record.model.id}],
  ]
  const cli = (out: string) => spawnSync(process.execPath,
    [cliPath,'--data-dir',data,'--out',out,'--benchmark-results',file,'--no-pdf'], { encoding:'utf8', timeout:15000 })
  for (const [index, rows] of variants.entries()) {
    const apiDir = join(root, `api-${index}`)
    const cliDir = join(root, `cli-${index}`)
    writeFileSync(file, JSON.stringify({results:rows}))
    assert.throws(() => writeExportsBundle([record], {
      outDir:apiDir, grading: rows as ExportGradingOutcome[], generatePdf:false,
    }))
    assert.equal(cli(cliDir).status, 1, `CLI must reject set ${index}`)
    assert.equal(existsSync(apiDir) || existsSync(cliDir), false)
  }
  writeFileSync(file, JSON.stringify({results:[valid,coding]}))
  const dir = join(root, 'positive')
  const positive = cli(dir)
  assert.equal(positive.status, 0, positive.stderr)
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'grading.json'),'utf8')).grading.map((r:{status:string}) => r.status),
    ['PASS','NEEDS_REVIEW'])
})
