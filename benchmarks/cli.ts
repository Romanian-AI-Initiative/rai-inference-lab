#!/usr/bin/env node
import { deriveRunStatus } from '../server/runRecord.ts'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildPlan,
  runBenchmark,
  verifyGatewayModelForBenchmark,
  type BenchmarkExecutionOutcome,
  type BenchmarkExecutionRequest,
  type BenchmarkMode,
  type BenchmarkRunExecutor,
} from './lib/runner.ts'
import { loadCorpusDirectory, type BenchmarkCase } from './lib/caseSchema.ts'
import { validateGatewayBaseUrl } from '../src/lib/networkBoundary.ts'
import {
  streamInferenceRun,
  type StreamDoneInfo,
  type StreamStartInfo,
  type TelemetryBundle,
} from '../src/lib/inferenceClient.ts'

export interface CliArgs {
  command: 'plan' | 'run' | 'help'
  corpus: string
  model: string | null
  gateway: string
  mode: BenchmarkMode
  confirmLive: boolean
  out: string | null
  cases: string[] | null
}

const USAGE = `RAI Inference Lab benchmark CLI

Usage:
  node benchmarks/cli.ts plan --model <provider:model> [--corpus <dir>] [--case <id,id>]
  node benchmarks/cli.ts run  --model <provider:model> [--corpus <dir>] [--mode <chat|completion>] [--gateway <url>] [--case <id,id>] [--out <file>] --confirm-live

plan  Dry-run only: validates the corpus and prints the effective parameters.
      It sends NO inference and makes no network calls.
run   Live execution is refused unless BOTH RAI_BENCHMARK_ALLOW_LIVE=true is set in the
      environment AND --confirm-live is passed. Live execution also requires the gateway to
      report inferenceEnabled=true; the gateway's residency rules remain enforced.

Defaults: --corpus benchmarks/cases/v0.1 --gateway http://127.0.0.1:8787 --mode chat
--mode affects run only. chat sends each prompt as one user message (/api/lab/run);
completion sends it unchanged, without a chat template (/api/completion), for base models.
--gateway must be an explicit loopback http:// base URL with no path, query, fragment or
credentials. Gateway redirects are rejected and never followed.

`

export function parseCliArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    command: 'help',
    corpus: 'benchmarks/cases/v0.1',
    model: null,
    gateway: 'http://127.0.0.1:8787',
    mode: 'chat',
    confirmLive: false,
    out: null,
    cases: null,
  }
  let commandSet = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = (): string => {
      index += 1
      const value = argv[index]
      if (value === undefined) throw new Error(`Missing value for ${arg}.`)
      return value
    }
    if (arg === 'plan' || arg === 'run') {
      if (!commandSet) {
        args.command = arg
        commandSet = true
      }
    } else if (arg === '--help' || arg === '-h') {
      args.command = 'help'
    } else if (arg === '--corpus') {
      args.corpus = next()
    } else if (arg === '--model') {
      args.model = next()
    } else if (arg === '--gateway') {
      args.gateway = next()
    } else if (arg === '--mode') {
      const mode = next()
      if (mode !== 'chat' && mode !== 'completion') {
        throw new Error('--mode must be chat or completion.')
      }
      args.mode = mode
    } else if (arg === '--out') {
      args.out = next()
    } else if (arg === '--case') {
      const ids = next()
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '')
      args.cases = [...(args.cases ?? []), ...ids]
    } else if (arg === '--confirm-live') {
      args.confirmLive = true
    } else {
      throw new Error(`Unknown argument: ${arg}.`)
    }
  }
  return args
}

export function filterCases(cases: readonly BenchmarkCase[], ids: readonly string[] | null): BenchmarkCase[] {
  if (ids === null) return [...cases]
  const wanted = new Set(ids)
  return cases.filter((benchmarkCase) => wanted.has(benchmarkCase.caseId))
}

/** The model itself is compared by the runner, in both modes. */
function startMismatchesRequest(
  start: StreamStartInfo,
  request: BenchmarkExecutionRequest,
  discoveredRevision: string | null,
): boolean {
  const revision = start.revision?.trim() ? start.revision : null
  return (
    start.provider !== request.model.slice(0, request.model.indexOf(':')) ||
    (revision !== null && discoveredRevision !== null && revision !== discoveredRevision) ||
    start.params?.temperature !== request.params.temperature ||
    start.params.topP !== request.params.topP ||
    start.params.maxTokens !== request.params.maxTokens ||
    start.params.seed !== request.params.seed
  )
}

/**
 * Live executor backed by the local gateway SSE contract: /api/lab/run for chat
 * or /api/completion for raw text completion.
 * It never calls provider load/unload endpoints and never retries.
 * Completion runs fail when their start frame contradicts the requested provider or
 * parameters, or `discoveredRevision`. An unknown revision is not a contradiction.
 */
export function createGatewayExecutor(
  gatewayUrl: string,
  mode: BenchmarkMode,
  discoveredRevision: string | null = null,
): BenchmarkRunExecutor {
  const validated = validateGatewayBaseUrl(gatewayUrl)
  if (!validated.ok) {
    throw new Error(`Invalid gateway URL: ${validated.reason}`)
  }
  const base = validated.baseUrl
  const completionMode = mode === 'completion'
  return {
    async execute(request, signal): Promise<BenchmarkExecutionOutcome> {
      const startedAt = new Date().toISOString()
      let output = ''
      let telemetry: TelemetryBundle | null = null
      const state: {
        runId: string | null
        done: StreamDoneInfo | null
        errorCode: string | null
        provider: string | null
        model: string | null
        revision: string | null
      } = { runId: null, done: null, errorCode: null, provider: null, model: null, revision: null }
      let started = false
      let rejected = false
 // Completion streams must open with exactly one valid start frame.
      const rejectStream = (): void => {
        rejected = true
        state.errorCode ??= 'malformed_response'
      }
      const outcome = await streamInferenceRun(
        completionMode ? `${base}/api/completion` : `${base}/api/lab/run`,
        completionMode
          ? {
              model: request.model,
              prompt: request.case.prompt,
              parameters: {
                max_new_tokens: request.params.maxTokens,
                temperature: request.params.temperature,
                top_p: request.params.topP,
                ...(request.params.seed !== undefined ? { seed: request.params.seed } : {}),
              },
            }
          : {
              model: request.model,
              prompt: request.case.prompt,
              params: request.params,
            },
        {
          onStart: (start) => {
            if (
              completionMode &&
              (started ||
                start.runId.trim() === '' ||
                start.kind !== 'completion' ||
                start.params === undefined)
            ) {
              rejectStream()
              return
            }
            started = true
            state.runId = start.runId
            state.provider = start.provider
            state.model = start.model
            state.revision = start.revision?.trim() ? start.revision : null
            if (completionMode && startMismatchesRequest(start, request, discoveredRevision)) {
              rejected = true
              state.errorCode ??= 'metadata_mismatch'
            }
          },
          onMalformedStart: () => {
            if (completionMode) rejectStream()
          },
          onDelta: (text) => {
            if (completionMode && !started) {
              rejectStream()
              return
            }
            output += text
          },
          onTelemetry: (bundle) => {
            telemetry = bundle
          },
          onDone: (doneInfo) => {
            state.done = doneInfo
          },
          onError: (error) => {
            state.errorCode = error.code
          },
        },
        signal,
      )
      if (completionMode && outcome === 'completed' && !started) rejectStream()
      let technicalStatus: BenchmarkExecutionOutcome['technicalStatus']
      if (outcome === 'aborted') technicalStatus = 'cancelled'
      else if (outcome === 'failed' || state.errorCode !== null || state.done === null) {
        technicalStatus = 'failed'
      } else {
        const terminal = deriveRunStatus({ ...state.done, error: false, cancelled: false })
        technicalStatus = terminal === 'no-answer' ? 'no-final-answer' : terminal
      }
      return {
        runId: rejected ? null : state.runId,
        output,
        technicalStatus,
        finishReason: state.done?.finishReason ?? null,
        truncated: state.done?.truncated ?? false,
        errorCode: state.errorCode ?? (outcome === 'aborted' ? 'cancelled' : null),
        telemetry,
        provider: state.provider,
        model: state.model,
        revision: state.revision,
        startedAt,
        completedAt: new Date().toISOString(),
      }
    },
  }
}

function fail(message: string, code = 1): never {
  console.error(`[benchmark] ${message}`)
  process.exit(code)
}

async function main(): Promise<void> {
  let args: CliArgs
  try {
    args = parseCliArgs(process.argv.slice(2))
  } catch (error) {
    fail(error instanceof Error ? error.message : 'Invalid arguments.', 2)
  }
  if (args.command === 'help') {
    console.log(USAGE)
    return
  }
  if (args.model === null || !/^[a-z0-9-]+:.+$/.test(args.model)) {
    fail('Provide --model as a namespaced provider:model reference (e.g. lmstudio:qwen/qwen3-14b).', 2)
  }
  const gatewayCheck = validateGatewayBaseUrl(args.gateway)
  if (!gatewayCheck.ok) {
    fail(`Invalid --gateway override: ${gatewayCheck.reason} Only an explicit loopback http:// base URL with no path, query, fragment or credentials is allowed.`, 2)
  }
  args.gateway = gatewayCheck.baseUrl

  if (args.command === 'run') {
    const envApproved = process.env.RAI_BENCHMARK_ALLOW_LIVE === 'true'
    if (!envApproved || !args.confirmLive) {
      fail(
        'Refusing to start a live benchmark. Live execution requires explicit operator approval: set RAI_BENCHMARK_ALLOW_LIVE=true AND pass --confirm-live. Use `plan` for a dry-run (no inference, no network).',
        2,
      )
    }
  }

  const corpus = loadCorpusDirectory(resolve(args.corpus))
  if (corpus.errors.length > 0) {
    fail(`Corpus validation failed:\n${corpus.errors.join('\n')}`, 1)
  }
  const cases = filterCases(corpus.cases, args.cases)
  if (cases.length === 0) fail('No cases matched the selected corpus/filter.', 1)

  if (args.command === 'plan') {
    const plan = buildPlan(cases, { model: args.model })
    console.log(JSON.stringify(plan, null, 2))
    return
  }

  const controller = new AbortController()
  process.on('SIGINT', () => controller.abort())
  process.on('SIGTERM', () => controller.abort())
  try {
    const verified = await verifyGatewayModelForBenchmark(
      { gatewayUrl: args.gateway, model: args.model, mode: args.mode },
      AbortSignal.timeout(5000),
    )
    const executor = createGatewayExecutor(
      args.gateway,
      args.mode,
      verified.discoveredRevision,
    )
    const summary = await runBenchmark({
      cases,
      model: args.model,
      executor,
      signal: controller.signal,
      configuration: {
        ...(args.mode === 'completion' ? { mode: args.mode } : {}),
        gatewayUrl: args.gateway,
        gateway: verified.health,
        gatewayModel: verified.model,
        corpusDirectory: args.corpus,
        cliVersion: 'benchmark-cli-v1',
      },
    })
    const serialised = JSON.stringify(summary, null, 2)
    if (args.out !== null) {
      writeFileSync(resolve(args.out), `${serialised}\n`, 'utf8')
      console.log(`[benchmark] wrote ${summary.results.length} results to ${args.out}`)
    } else {
      console.log(serialised)
    }
    if (summary.status === 'cancelled') process.exitCode = 130
    else if (summary.status === 'failed') process.exitCode = 1
  } catch (error) {
    fail(error instanceof Error ? error.message : 'Benchmark execution failed.', 1)
  }
}

const isMain =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (isMain) {
  void main()
}
