import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { computePromptDigest, getTrustedCaseRegistry } from '../benchmarks/lib/caseSchema.ts'
import { loadGradingOutcomes } from '../scripts/export-runs.ts'
import {
  buildPdfCommand,
  buildReportHtml,
  CSV_COLUMNS,
  escapeCsvField,
  escapeHtml,
  findPdfBrowser,
  generatePdfFromHtml,
  isPdfBuffer,
  prepareRecordsForExport,
  redactText,
  serialiseRunsCsv,
  serialiseRunsJson,
  sha256HexOf,
  writeExportsBundle,
  type ExportGradingOutcome,
} from '../server/export.ts'
import {
  buildRunRecord,
  captureHardwareSnapshot,
  deriveRunStatus,
  sha256Hex,
  validateRunRecord,
  type RunRecord,
} from '../server/runRecord.ts'
import { RunRecordStore } from '../server/runStore.ts'
import type { TelemetryBundle } from '../server/telemetry.ts'

function sampleTelemetry(): TelemetryBundle {
  return {
    timeToFirstTokenMs: { value: 220.1, unit: 'ms', provenance: 'measured' },
    totalLatencyMs: { value: 4322.2, unit: 'ms', provenance: 'measured' },
    outputTokens: { value: 120, unit: 'tokens', provenance: 'provider-reported' },
    tokensPerSecond: { value: 29.25, unit: 'tok/s', provenance: 'provider-reported' },
    gpuMemoryMb: { value: null, unit: 'MB', provenance: 'unavailable' },
    gpuAdapterMemory: {
      baselineMb: 13800,
      peakMb: 14423,
      postMb: 14100,
      provenance: 'gateway-observed',
      note: 'Whole-adapter dedicated GPU memory observed on Windows via system performance counters; includes all GPU consumers and is not model-specific VRAM.',
    },
  }
}

function makeRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  const promptText = 'user:Explică diferența dintre un model de limbaj și un motor de căutare.'
  const outputText = 'Un model de limbaj generează text, iar un motor de căutare indexează pagini.'
  const record = buildRunRecord({
    runId: overrides.runId ?? 'run-0001',
    recordedAt: overrides.recordedAt ?? '2026-12-29T00:00:02.000Z',
    startedAt: '2026-12-29T00:00:00.000Z',
    completedAt: '2026-12-29T00:00:02.000Z',
    kind: 'lab',
    error: overrides.error ?? null,
    cancelled: false,
    finishReason: overrides.finishReason ?? 'stop',
    truncated: overrides.truncated ?? false,
    outcome: overrides.outcome ?? 'final-answer',
    provider: { id: 'lmstudio', version: null },
    model: {
      id: 'lmstudio:qwen/qwen3-14b',
      rawId: 'qwen/qwen3-14b',
      provider: 'lmstudio',
      quantisation: 'Q4_K_M',
      loadedContextLength: 4096,
      maxContextLength: 32768,
      engine: 'llama.cpp',
      providerVersion: null,
      resident: true,
    },
    generation: { temperature: 0.7, topP: 0.9, maxTokens: 128, seed: null, reasoning: 'provider-default' },
    limits: { maxOutputTokens: 4096, defaultMaxTokens: 1024, requireResidentModel: false },
    promptText,
    outputText,
    includePromptText: overrides.prompt?.text !== undefined,
    telemetry: overrides.telemetry === undefined ? sampleTelemetry() : overrides.telemetry,
    hardware: captureHardwareSnapshot(),
    software: { gatewayVersion: '0.1.0', nodeVersion: process.version, gitCommit: null },
  })
  const merged: RunRecord = { ...record, ...overrides }
  if (overrides.status !== undefined) merged.status = overrides.status
  else {
    merged.status = deriveRunStatus({
      error: merged.error !== null,
      cancelled: false,
      finishReason: merged.finishReason,
      truncated: merged.truncated,
      outcome: merged.outcome,
    })
  }
  return merged
}

function trustedGradingOutcome(
  caseId: string,
  status: string,
  overrides: Partial<ExportGradingOutcome> = {},
): ExportGradingOutcome {
  const definition = [...getTrustedCaseRegistry().values()].find((entry) => entry.caseId === caseId)
  assert.ok(definition, `missing trusted case ${caseId}`)
  let execution: Pick<
    ExportGradingOutcome,
    'technicalStatus' | 'finishReason' | 'truncated' | 'errorCode' | 'output'
  >
  if (status === 'NOT_RUN') {
    execution = { technicalStatus: 'not-run', finishReason: null, truncated: false, errorCode: null, output: null }
  } else if (status === 'ERROR') {
    execution = { technicalStatus: 'failed', finishReason: null, truncated: false, errorCode: 'mock_error', output: null }
  } else if (status === 'INCOMPLETE') {
    execution = { technicalStatus: 'truncated', finishReason: 'length', truncated: true, errorCode: null, output: 'partial' }
  } else {
    const output =
      caseId.includes('logic')
        ? status === 'FAIL'
          ? '0'
          : '42'
        : caseId.includes('factuality')
          ? 'Canberra'
          : caseId.includes('math')
            ? '80'
            : status === 'NEEDS_REVIEW'
              ? 'manual review output'
              : '0'
    execution = { technicalStatus: 'completed', finishReason: 'stop', truncated: false, errorCode: null, output }
  }
  return {
    caseId: definition.caseId,
    caseVersion: definition.caseVersion,
    language: definition.language,
    category: definition.category,
    gradingMode: definition.gradingMode,
    corpusVersion: definition.corpusVersion,
    caseDigest: definition.caseDigest,
    status,
    provenance: 'trusted-repository',
    trusted: true,
    promptDigest: computePromptDigest(definition.prompt),
    ...execution,
    ...overrides,
  }
}

function writeTemp(dir: string, name: string, results: unknown[]): string {
  const file = join(dir, name)
  writeFileSync(file, JSON.stringify({ results }))
  return file
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'rai-export-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = []
  let current = ''
  let inQuotes = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (inQuotes) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"'
          index += 1
        } else {
          inQuotes = false
        }
      } else {
        current += char
      }
    } else if (char === '"') {
      inQuotes = true
    } else if (char === ',') {
      fields.push(current)
      current = ''
    } else {
      current += char
    }
  }
  fields.push(current)
  return fields
}

test('prepareRecordsForExport sorts deterministically and redacts prompts by default', () => {
  const withText = makeRecord({
    runId: 'run-b',
    recordedAt: '2026-12-29T00:00:02.000Z',
    prompt: { redacted: false, sha256: sha256Hex('prompt'), characters: 6, text: 'prompt' },
  })
  const plain = makeRecord({ runId: 'run-a', recordedAt: '2026-12-29T00:00:01.000Z' })
  const sorted = prepareRecordsForExport([withText, plain])
  assert.deepEqual(sorted.map((record) => record.runId), ['run-a', 'run-b'].map(id => `run-${sha256Hex(`run:${id}`)}`))
  assert.equal(sorted[1].prompt.redacted, true)
  assert.equal('text' in sorted[1].prompt, false)
  assert.equal(sorted[1].prompt.sha256, sha256Hex('prompt'))

  const included = prepareRecordsForExport([withText], { includePrompts: true })
  assert.equal(included[0].prompt.redacted, false)
  assert.equal(included[0].prompt.text, 'prompt')

 // A prompt that was stored redacted stays redacted even when inclusion is requested.
  const stillRedacted = prepareRecordsForExport([plain], { includePrompts: true })
  assert.equal(stillRedacted[0].prompt.redacted, true)
  assert.equal('text' in stillRedacted[0].prompt, false)

  assert.throws(
    () => prepareRecordsForExport([{ ...plain, schemaVersion: 2 } as unknown as RunRecord]),
    /Refusing to export invalid run record/,
  )
})

test('export redacts local user paths in error messages and telemetry notes', () => {
  assert.equal(
    redactText('Failed to read C:\\Users\\Example\\secret\\model.gguf'),
    'Failed to read <redacted-path>\\secret\\model.gguf',
  )
  assert.equal(redactText('open /home/alice/models/x failed'), 'open <redacted-path>/models/x failed')
  assert.equal(redactText('open /Users/bob/x failed'), 'open <redacted-path>/x failed')

  const record = makeRecord({
    error: {
      code: 'upstream_http_error',
      message: 'Cannot read C:\\Users\\Example\\private\\file.bin',
      retryable: true,
    },
  })
  const prepared = prepareRecordsForExport([record])
  assert.equal(prepared[0].error?.message, 'Provider failed during generation.')
  assert.equal(prepared[0].error?.code, 'upstream_http_error')

  const noRedact = prepareRecordsForExport([record], { redactPaths: false })
  assert.match(noRedact[0].error?.message ?? '', /Example/)
})

test('JSON export is versioned, deterministic, redacted and free of reasoning content', () => {
  const record = makeRecord({ runId: 'run-1', recordedAt: '2026-12-29T00:00:02.000Z' })
  const prepared = prepareRecordsForExport([record])
  const json = serialiseRunsJson(prepared, { generatedAt: '2026-12-29T01:00:00.000Z', generator: 'test-generator' })
  const parsed = JSON.parse(json) as {
    schemaVersion: string
    generatedAt: string
    generator: string
    redaction: { prompts: string; pathsRedacted: boolean; reasoningExcluded: boolean }
    recordCount: number
    records: RunRecord[]
  }
  assert.equal(parsed.schemaVersion, 'runs-export-v2')
  assert.equal(parsed.generatedAt, '2026-12-29T01:00:00.000Z')
  assert.equal(parsed.generator, `custom-${sha256Hex('test-generator')}`)
  assert.equal(parsed.recordCount, 1)
  assert.deepEqual(parsed.redaction, { prompts: 'redacted', pathsRedacted: true, reasoningExcluded: true })
  assert.equal(parsed.records[0].runId, `run-${sha256Hex('run:run-1')}`)
  assert.equal(parsed.records[0].prompt.redacted, true)
  assert.equal('text' in parsed.records[0].prompt, false)
  assert.equal(json.includes('diferența'), false)
  assert.equal(json.includes('generează'), false)
  assert.equal(/reasoningText|reasoning_content|thinking/.test(json), false)
  assert.equal(validateRunRecord(parsed.records[0]).ok, true)
  assert.equal(serialiseRunsJson(prepared, { generatedAt: '2026-12-29T01:00:00.000Z', generator: 'test-generator' }), json)
  assert.equal(sha256HexOf(json).length, 64)

  const included = prepareRecordsForExport(
    [makeRecord({ prompt: { redacted: false, sha256: sha256Hex('secret prompt'), characters: 13, text: 'secret prompt' } })],
    { includePrompts: true },
  )
  const includedJson = serialiseRunsJson(included, { generatedAt: '2026-12-29T01:00:00.000Z' })
  assert.equal(includedJson.includes('secret prompt'), false)
  assert.ok(serialiseRunsJson(included, {includePrompts: true}).includes('secret prompt'))
})

test('CSV export has stable columns, RFC 4180 escaping, explicit nulls and provenance', () => {
  assert.equal(escapeCsvField('plain'), 'plain')
  assert.equal(escapeCsvField('a,b'), '"a,b"')
  assert.equal(escapeCsvField('say "hi"'), '"say ""hi"""')
  assert.equal(escapeCsvField('line1\nline2'), '"line1\nline2"')
  assert.equal(escapeCsvField(null), '')
  assert.equal(escapeCsvField(false), 'false')

  const special = makeRecord({
    runId: 'run-csv,1',
    error: { code: 'invalid_request', message: 'Bad "value", with comma and\nnewline', retryable: false },
    telemetry: null,
  })
  const truncated = makeRecord({
    runId: 'run-csv-2',
    status: 'truncated',
    finishReason: 'length',
    truncated: true,
    recordedAt: '2026-12-29T00:00:01.000Z',
  })
  const prepared = prepareRecordsForExport([truncated, special])
  const csv = serialiseRunsCsv(prepared)
  assert.ok(csv.endsWith('\r\n'))
  const lines = csv.split('\r\n').filter((line) => line !== '')
  assert.equal(lines[0], CSV_COLUMNS.join(','))
  assert.equal(lines.length, 3)

  const first = parseCsvLine(lines[1])
  assert.equal(first.length, CSV_COLUMNS.length)
  const valueAt = (row: string[], column: string): string => row[CSV_COLUMNS.indexOf(column as (typeof CSV_COLUMNS)[number])]
  assert.equal(valueAt(first, 'runId'), `run-${sha256Hex('run:run-csv-2')}`)
  assert.equal(valueAt(first, 'status'), 'truncated')
  assert.equal(valueAt(first, 'truncated'), 'true')
  assert.equal(valueAt(first, 'finishReason'), 'length')
  assert.equal(valueAt(first, 'outputTokens'), '120')
  assert.equal(valueAt(first, 'outputTokensProvenance'), 'provider-reported')
  assert.equal(valueAt(first, 'gpuAdapterPeakMb'), '14423')
  assert.equal(valueAt(first, 'gpuAdapterProvenance'), 'gateway-observed')
  assert.equal(valueAt(first, 'seed'), '')
  assert.equal(valueAt(first, 'errorCode'), '')

 // Raw error details must never enter the row.
  const specialRowText = lines.slice(2).join('\r\n')
  const second = parseCsvLine(specialRowText)
  assert.equal(second.length, CSV_COLUMNS.length)
  assert.equal(valueAt(second, 'runId'), `run-${sha256Hex('run:run-csv,1')}`)
  assert.equal(valueAt(second, 'errorMessage'), 'The gateway rejected the request parameters.')
  assert.equal(valueAt(second, 'timeToFirstTokenMs'), '')
  assert.equal(valueAt(second, 'timeToFirstTokenMsProvenance'), '')
  assert.equal(valueAt(second, 'gpuAdapterProvenance'), '')
 // Deterministic serialisation
  assert.equal(serialiseRunsCsv(prepared), csv)
})

test('British-English HTML report includes provenance, methodology, limitations and escapes content', () => {
  const record = makeRecord({
    runId: 'run-html-1',
    error: { code: 'upstream_http_error', message: '<script>alert("x")</script> A & B', retryable: true },
    status: 'failed',
    outcome: null,
    finishReason: null,
  })
  const prepared = prepareRecordsForExport([record])
  const html = buildReportHtml(prepared, {
    generatedAt: '2026-12-29T01:00:00.000Z',
    evidenceHashes: [{ name: 'runs.json', sha256: 'a'.repeat(64) }],
    grading: [
      trustedGradingOutcome('ro-logic-series-01', 'PASS', {
        rationale: 'PRIVATE_RATIONALE_MARKER_0.001',
      }),
    ],
  })
  assert.ok(html.startsWith('<!DOCTYPE html>'))
  assert.ok(html.includes('lang="en-GB"'))
  assert.ok(html.includes('Quantisation'))
  assert.ok(html.includes('Methodology and provenance'))
  assert.ok(html.includes('Limitations'))
  assert.ok(html.includes(`run-${sha256Hex('run:run-html-1')}`))
  assert.ok(html.includes('Provider-reported'))
  assert.ok(html.includes('System counter'))
  assert.ok(html.includes('Unavailable'))
  assert.equal(html.includes('&lt;script&gt;'), false)
  assert.equal(html.includes('<script>alert'), false)
  assert.equal(html.includes('A &amp; B'), false)
  assert.ok(html.includes('Provider failed during generation.'))
  assert.ok(html.includes('ro-logic-series-01@1'))
  assert.ok(html.includes('PASS'))
  assert.ok(html.includes('Deterministic grading passed for the supplied output against the pinned definition.'))
  assert.equal(html.includes('PRIVATE_RATIONALE_MARKER_0.001'), false)
  assert.equal(html.includes('0.001'), false)
  assert.ok(html.includes(sha256HexOf('42')))
  assert.ok(html.includes('2 chars'))
  assert.ok(html.includes('a'.repeat(64)))
  assert.ok(html.includes('Prompts are redacted'))
  assert.equal(html.includes('http://'), false)
  assert.equal(html.includes('https://'), false)
  assert.equal(/reasoningText|reasoning_content/.test(html), false)
  assert.equal(escapeHtml('<&>"\''), '&lt;&amp;&gt;&quot;&#39;')

  const noGrading = buildReportHtml(prepared, { generatedAt: '2026-12-29T01:00:00.000Z' })
  assert.ok(noGrading.includes('No grading outcomes are included in this export.'))
})

test('PDF helpers build a local headless command and validate PDF headers', () => {
  const command = buildPdfCommand(
    'C:\\browser\\chrome.exe',
    'C:\\out\\report.html',
    'C:\\out\\report.pdf',
    'C:\\temp\\profile',
  )
  assert.equal(command.command, 'C:\\browser\\chrome.exe')
  assert.ok(command.args.includes('--headless=new'))
  assert.ok(command.args.includes('--no-pdf-header-footer'))
  assert.ok(command.args.includes('--print-to-pdf=C:\\out\\report.pdf'))
  assert.ok(command.args.some((arg) => arg.startsWith('--user-data-dir=')))
  assert.ok(command.args.some((arg) => arg.startsWith('file:///') && arg.endsWith('report.html')))
  assert.equal(isPdfBuffer(Buffer.from('%PDF-1.4\n...')), true)
  assert.equal(isPdfBuffer(Buffer.from('not a pdf')), false)
  assert.equal(isPdfBuffer(Buffer.from('%PDF')), false)

  const browser = findPdfBrowser({ RAI_BROWSER_PATH: process.execPath })
  assert.equal(browser, process.execPath)
  assert.doesNotThrow(() => findPdfBrowser({}))
  assert.equal(findPdfBrowser({ RAI_BROWSER_PATH: 'C:\\definitely\\missing\\browser.exe' }) === undefined, false)
})

test('export bundle writes local evidence files with matching manifest hashes and stored-record fidelity', async (t) => {
  const dataDir = tempDir(t)
  const outDir = join(tempDir(t), 'bundle')
  const store = new RunRecordStore(dataDir)
  const first = makeRecord({ runId: 'run-store-1', recordedAt: '2026-12-29T00:00:01.000Z' })
  const second = makeRecord({
    runId: 'run-store-2',
    recordedAt: '2026-12-29T00:00:02.000Z',
    status: 'truncated',
    finishReason: 'length',
    truncated: true,
    output: { sha256: sha256Hex('cut'), characters: 3 },
  })
  await store.append(first)
  await store.append(second)
  const stored = await store.readAll()
  assert.equal(stored.errors.length, 0)

  const result = writeExportsBundle(stored.records, {
    outDir,
    generatePdf: false,
    generatedAt: '2026-12-29T01:00:00.000Z',
    grading: [trustedGradingOutcome('ro-logic-series-01', 'PASS')],
  })
  const files = readdirSync(outDir).sort()
  assert.deepEqual(files, ['grading.json', 'manifest.json', 'report.html', 'runs.csv', 'runs.json'])
  assert.equal(result.manifest.recordCount, 2)
  assert.deepEqual(result.manifest.runIds, ['run-store-1', 'run-store-2'].map(id => `run-${sha256Hex(`run:${id}`)}`))
  assert.deepEqual(result.manifest.redaction, {
    prompts: 'redacted',
    pathsRedacted: true,
    reasoningExcluded: true,
  })

  const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8')) as typeof result.manifest
  assert.equal(manifest.files.length, 4)
  for (const file of manifest.files) {
    const bytes = readFileSync(join(outDir, file.name))
    assert.equal(file.bytes, bytes.length, file.name)
    assert.equal(file.sha256, sha256HexOf(bytes), file.name)
  }

  const exported = JSON.parse(readFileSync(join(outDir, 'runs.json'), 'utf8')) as {
    records: RunRecord[]
    recordCount: number
  }
  assert.equal(exported.recordCount, 2)
  assert.deepEqual(
    exported.records.map((record) => [record.runId, record.status, record.truncated, record.prompt.sha256]),
    stored.records.map((record) => [`run-${sha256Hex(`run:${record.runId}`)}`, record.status, record.truncated, record.prompt.sha256]),
  )
  const csv = readFileSync(join(outDir, 'runs.csv'), 'utf8')
  assert.ok(csv.includes(result.manifest.runIds[0]))
  assert.ok(csv.includes(result.manifest.runIds[1]))
  assert.ok(csv.includes('truncated'))
  const html = readFileSync(join(outDir, 'report.html'), 'utf8')
  assert.ok(html.includes(result.manifest.runIds[1]))
  assert.ok(html.includes('ro-logic-series-01@1'))
  assert.ok(html.includes(manifest.files.find((file) => file.name === 'runs.json')?.sha256 ?? 'missing'))

 // Without grading outcomes, grading.json is not written.
  const outDir2 = join(tempDir(t), 'bundle2')
  writeExportsBundle(stored.records, { outDir: outDir2, generatePdf: false })
  assert.deepEqual(readdirSync(outDir2).sort(), ['manifest.json', 'report.html', 'runs.csv', 'runs.json'])
})

test('export CLI writes a bundle from the local store and refuses to fabricate when empty', (t) => {
  const cliPath = fileURLToPath(new URL('../scripts/export-runs.ts', import.meta.url))
  const dataDir = tempDir(t)
  const outDir = join(tempDir(t), 'cli-bundle')
  const emptyOut = join(tempDir(t), 'empty-bundle')

  const empty = spawnSync(
    process.execPath,
    [cliPath, '--data-dir', dataDir, '--out', emptyOut, '--no-pdf'],
    { encoding: 'utf8', timeout: 20000 },
  )
  assert.notEqual(empty.status, 0)
  assert.match(empty.stderr, /No matching run records/)
  assert.equal(existsSync(emptyOut), false)

 // Populate via the store synchronously through a tiny helper process-free path.
  const store = new RunRecordStore(dataDir)
  const record = makeRecord({ runId: 'run-cli-1' })
  return store.append(record).then(() => {
    const benchmarkFile = join(dataDir, 'benchmark-summary.json')
    writeFileSync(
      benchmarkFile,
      JSON.stringify({
        results: [trustedGradingOutcome('ro-logic-series-01', 'PASS', { rationale: 'ok' })],
      }),
    )
    const run = spawnSync(
      process.execPath,
      [
        cliPath,
        '--data-dir',
        dataDir,
        '--out',
        outDir,
        '--no-pdf',
        '--benchmark-results',
        benchmarkFile,
        '--generated-at',
        '2026-12-29T01:00:00.000Z',
      ],
      { encoding: 'utf8', timeout: 20000 },
    )
    assert.equal(run.status, 0, run.stderr)
    const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8')) as {
      recordCount: number
      files: Array<{ name: string }>
    }
    assert.equal(manifest.recordCount, 1)
    assert.deepEqual(manifest.files.map((file) => file.name), ['runs.json', 'runs.csv', 'grading.json', 'report.html'])
    assert.ok(readFileSync(join(outDir, 'report.html'), 'utf8').includes('ro-logic-series-01@1'))
  })
})

test('real local PDF generation produces a valid PDF when a browser is available', (t) => {
  const browser = findPdfBrowser()
  if (browser === null) {
    t.skip('No local Chromium-based browser available on this host.')
    return
  }
  const dir = tempDir(t)
  const outDir = join(dir, 'pdf-bundle')
  const result = writeExportsBundle([makeRecord({ runId: 'run-pdf-1' })], {
    outDir,
    generatePdf: true,
    generatedAt: '2026-12-29T01:00:00.000Z',
  })
  const pdfEntry = result.manifest.files.find((file) => file.name === 'report.pdf')
  assert.ok(pdfEntry, 'manifest should include report.pdf')
  const bytes = readFileSync(join(outDir, 'report.pdf'))
  assert.equal(isPdfBuffer(bytes), true)
  assert.ok(bytes.length > 1000)
  assert.equal(pdfEntry.bytes, bytes.length)
  assert.equal(pdfEntry.sha256, sha256HexOf(bytes))

 // A configured browser override is honoured directly by the helper.
  const helperResult = generatePdfFromHtml(join(outDir, 'report.html'), join(outDir, 'helper.pdf'), {
    RAI_BROWSER_PATH: browser,
  })
  assert.ok(helperResult.bytes > 1000)
  assert.equal(isPdfBuffer(readFileSync(join(outDir, 'helper.pdf'))), true)
})

test('Report, bundle and import boundaries enforce immutable trusted grading identity', (t) => {
  const dir = tempDir(t)
  const incompatible = [trustedGradingOutcome('en-coding-sumeven-01', 'PASS', { rationale: 'phrase matched' })]
  assert.throws(
    () => buildReportHtml([], { grading: incompatible }),
    /Incompatible or invalid grading evidence.*coding-category/,
  )
  const outDir = join(dir, 'rejected-bundle')
  assert.throws(
    () => writeExportsBundle([makeRecord({ runId: 'run-c1' })], { outDir, generatePdf: false, grading: incompatible }),
    /Incompatible or invalid grading evidence.*coding-category/,
  )
  assert.equal(existsSync(outDir), false)

  const allowed = buildReportHtml([], {
    grading: [
      trustedGradingOutcome('en-coding-sumeven-01', 'NEEDS_REVIEW', { rationale: 'manual' }),
      trustedGradingOutcome('en-logic-series-01', 'PASS', { rationale: 'matched' }),
    ],
  })
  assert.ok(allowed.includes('NEEDS_REVIEW'))
  assert.ok(allowed.includes('PASS'))

  const goodFile = join(dir, 'good-grading.json')
  const codingPassFile = join(dir, 'coding-pass-grading.json')
  const invalidStatusFile = join(dir, 'invalid-status-grading.json')
  writeFileSync(
    goodFile,
    JSON.stringify({
      results: [
        trustedGradingOutcome('en-coding-sumeven-01', 'NEEDS_REVIEW', { rationale: 'manual' }),
        trustedGradingOutcome('en-logic-series-01', 'PASS', { rationale: 'matched' }),
      ],
    }),
  )
  writeFileSync(
    codingPassFile,
    JSON.stringify({ results: [trustedGradingOutcome('en-coding-sumeven-01', 'PASS', { rationale: 'false positive' })] }),
  )
  writeFileSync(
    invalidStatusFile,
    JSON.stringify({ results: [trustedGradingOutcome('en-logic-series-01', 'PASSED')] }),
  )
  assert.equal(loadGradingOutcomes(goodFile).length, 2)
  assert.throws(() => loadGradingOutcomes(codingPassFile), /Incompatible or invalid benchmark grading evidence.*coding-category/)
  assert.throws(() => loadGradingOutcomes(invalidStatusFile), /status must be one of/)

 // Relabelled trusted coding case (logic category + deterministic PASS) is rejected.
  const relabelled = [
    trustedGradingOutcome('en-coding-sumeven-01', 'PASS', { category: 'logic', gradingMode: 'deterministic' }),
  ]
  assert.throws(() => loadGradingOutcomes(writeTemp(dir, 'relabelled.json', relabelled)), /Inconsistent category|Inconsistent grading mode|coding-category/)
 // Digest / provenance / mode / language mismatches are rejected.
  assert.throws(() => buildReportHtml([], { grading: [trustedGradingOutcome('en-logic-series-01', 'PASS', { caseDigest: 'f'.repeat(64) })] }), /Inconsistent case definition digest/)
  assert.throws(() => buildReportHtml([], { grading: [trustedGradingOutcome('en-logic-series-01', 'PASS', { corpusVersion: '9.9' })] }), /Inconsistent corpus provenance/)
  assert.throws(() => buildReportHtml([], { grading: [trustedGradingOutcome('en-logic-series-01', 'PASS', { gradingMode: 'human' })] }), /Inconsistent grading mode/)
  assert.throws(() => buildReportHtml([], { grading: [trustedGradingOutcome('en-logic-series-01', 'PASS', { language: 'ro' })] }), /Inconsistent language/)
 // Unbound custom evidence is quarantined.
  assert.throws(
    () => buildReportHtml([], { grading: [{ caseId: 'custom-logic-01', caseVersion: 1, language: 'en', category: 'logic', gradingMode: 'deterministic', corpusVersion: '0.1', caseDigest: 'a'.repeat(64), status: 'PASS' }] }),
    /Unbound grading evidence is quarantined/,
  )
 // Duplicate/conflicting case keys in one summary are rejected.
  const duplicate = [
    trustedGradingOutcome('en-coding-sumeven-01', 'NEEDS_REVIEW'),
    trustedGradingOutcome('en-coding-sumeven-01', 'FAIL', { category: 'logic' }),
  ]
  assert.throws(() => loadGradingOutcomes(writeTemp(dir, 'duplicate.json', duplicate)), /Duplicate or conflicting grading evidence|Inconsistent category/)
 // Missing binding fields are rejected.
  assert.throws(
    () => buildReportHtml([], { grading: [{ caseId: 'en-logic-series-01', caseVersion: 1, language: 'en', category: 'logic', gradingMode: 'deterministic', corpusVersion: '0.1', status: 'PASS' }] }),
    /caseDigest must be/,
  )
})

test('Export CLI refuses incompatible coding PASS grading evidence without creating a bundle', async (t) => {
  const cliPath = fileURLToPath(new URL('../scripts/export-runs.ts', import.meta.url))
  const dir = tempDir(t)
  const dataDir = join(dir, 'data')
  const store = new RunRecordStore(dataDir)
  await store.append(makeRecord({ runId: 'run-export-c1' }))
  const gradingFile = join(dir, 'coding-pass.json')
  writeFileSync(
    gradingFile,
    JSON.stringify({ results: [trustedGradingOutcome('en-coding-sumeven-01', 'PASS', { rationale: 'false positive' })] }),
  )
  const outDir = join(dir, 'cli-bundle-rejected')
  const run = spawnSync(
    process.execPath,
    [cliPath, '--data-dir', dataDir, '--out', outDir, '--no-pdf', '--benchmark-results', gradingFile],
    { encoding: 'utf8', timeout: 20000 },
  )
  assert.notEqual(run.status, 0)
  assert.match(run.stderr, /Incompatible or invalid benchmark grading evidence/)
  assert.equal(existsSync(outDir), false)
})
