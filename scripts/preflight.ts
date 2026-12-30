#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { freemem, totalmem } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  runPreflight,
  type PortBinding,
  type PreflightDeps,
  type PreflightHealth,
  type PreflightModel,
} from '../server/preflight.ts'
import { resolveDefaultRunDataDir } from '../server/runStore.ts'
import {
  isRedirectResponse,
  LOCAL_FETCH_REDIRECT,
  validateGatewayBaseUrl,
  validateLocalEndpointUrl,
} from '../src/lib/networkBoundary.ts'
import { directFetch } from '../src/lib/directTransport.ts'

const USAGE = `RAI Inference Lab — read-only preflight / doctor

Usage:
  node scripts/preflight.ts [options]

Options:
  --gateway <url>          Gateway base URL (default http://127.0.0.1:8787)
  --model <provider:model> Verify this model is discovered and (when required) resident
  --require-gateway        Treat an unreachable gateway as FAIL (default: WARN)
  --allow-live             Allow inferenceEnabled=true (only for an approved live session)
  --gpu-limit-mb <n>       FAIL when whole-adapter GPU memory usage exceeds n MB
  --min-free-ram-mb <n>    Minimum free RAM in MB (default 2048)
  --help                   Show this help

This tool is strictly read-only: GET /api/health and GET /api/models only, plus local git,
netstat and GPU performance counter reads on Windows. It never loads/unloads models, never sends
inference and never changes services, provider settings or firewall rules. Exit code 0 = no FAIL
checks; 1 = unsafe/failed preconditions; 2 = invalid arguments.`

interface Options {
  gateway: string
  model: string | null
  requireGateway: boolean
  allowLive: boolean
  gpuLimitMb: number | null
  minFreeRamMb: number
  help: boolean
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = {
    gateway: 'http://127.0.0.1:8787',
    model: null,
    requireGateway: false,
    allowLive: false,
    gpuLimitMb: null,
    minFreeRamMb: 2048,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = (): string => {
      index += 1
      const value = argv[index]
      if (value === undefined) throw new Error(`Missing value for ${arg}.`)
      return value
    }
    switch (arg) {
      case '--gateway':
        options.gateway = next()
        break
      case '--model':
        options.model = next()
        break
      case '--require-gateway':
        options.requireGateway = true
        break
      case '--allow-live':
        options.allowLive = true
        break
      case '--gpu-limit-mb': {
        const raw = next()
        if (!/^\d+$/.test(raw)) throw new Error('--gpu-limit-mb must be an integer.')
        options.gpuLimitMb = Number(raw)
        break
      }
      case '--min-free-ram-mb': {
        const raw = next()
        if (!/^\d+$/.test(raw)) throw new Error('--min-free-ram-mb must be an integer.')
        options.minFreeRamMb = Number(raw)
        break
      }
      case '--help':
      case '-h':
        options.help = true
        break
      default:
        throw new Error(`Unknown argument: ${arg}.`)
    }
  }
  return options
}

async function fetchJson(url: string): Promise<unknown | null> {
  if (!validateLocalEndpointUrl(url, ['/api/health', '/api/models']).ok) return null
  try {
    const response = await directFetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(3000),
      redirect: LOCAL_FETCH_REDIRECT,
    })
    if (isRedirectResponse(response)) {
      try {
        await response.body?.cancel()
      } catch {
 /* body already closed */
      }
      return null
    }
    if (!response.ok) {
      try {
        await response.body?.cancel()
      } catch {
 /* body already closed */
      }
      return null
    }
    try {
      return (await response.json()) as unknown
    } catch {
      try {
        await response.body?.cancel()
      } catch {
 /* body already closed */
      }
      return null
    }
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePortBindingsFromNetstat(output: string): PortBinding[] {
  const bindings: PortBinding[] = []
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!/LISTENING/i.test(line)) continue
    const parts = line.split(/\s+/)
    if (parts.length < 2) continue
    const local = parts[1]
    const lastColon = local.lastIndexOf(':')
    if (lastColon === -1) continue
    const port = Number(local.slice(lastColon + 1))
    const address = local.slice(0, lastColon)
    if (!Number.isInteger(port)) continue
    bindings.push({ port, address })
  }
  return bindings
}

function getPortBindings(): Promise<PortBinding[] | null> {
  if (process.platform !== 'win32') return Promise.resolve(null)
  try {
    const output = execFileSync('netstat', ['-ano', '-p', 'TCP'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return Promise.resolve(parsePortBindingsFromNetstat(output))
  } catch {
    return Promise.resolve(null)
  }
}

function getGpuMemoryMb(): Promise<number | null> {
  if (process.platform !== 'win32') return Promise.resolve(null)
  try {
    const output = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory -ErrorAction SilentlyContinue | Measure-Object -Property DedicatedUsage -Sum).Sum',
      ],
      { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim()
    const bytes = Number(output)
    return Promise.resolve(Number.isFinite(bytes) && bytes >= 0 ? Math.round(bytes / (1024 * 1024)) : null)
  } catch {
    return Promise.resolve(null)
  }
}

function getGitState(): Promise<{ branch: string | null; head: string | null; dirtyFiles: string[] } | { error: string }> {
  try {
    const run = (args: string[]): string =>
      execFileSync('git', args, {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
    const branch = run(['rev-parse', '--abbrev-ref', 'HEAD'])
    const head = run(['rev-parse', 'HEAD'])
    const status = run(['status', '--porcelain'])
    return Promise.resolve({
      branch,
      head,
      dirtyFiles: status === '' ? [] : status.split(/\r?\n/).filter((line) => line !== ''),
    })
  } catch (error) {
    return Promise.resolve({ error: error instanceof Error ? error.message : 'git unavailable' })
  }
}

function buildDeps(): PreflightDeps {
  return {
    now: () => new Date(),
    getGatewayHealth: async (gatewayUrl) => {
      const payload = await fetchJson(`${gatewayUrl.replace(/\/+$/, '')}/api/health`)
      if (!isRecord(payload) || payload.ok !== true || !Array.isArray(payload.providers)) return null
      const health: PreflightHealth = {
        inferenceEnabled: payload.inferenceEnabled === true,
        requireResidentModel: payload.requireResidentModel === true,
        providers: payload.providers
          .filter(isRecord)
          .map((provider) => ({
            id: String(provider.id ?? 'unknown'),
            reachable: provider.reachable === true,
            error: typeof provider.error === 'string' ? provider.error : undefined,
          })),
      }
      return health
    },
    getGatewayModels: async (gatewayUrl) => {
      const payload = await fetchJson(`${gatewayUrl.replace(/\/+$/, '')}/api/models`)
      if (!isRecord(payload) || !Array.isArray(payload.models)) return null
      const models: PreflightModel[] = []
      for (const entry of payload.models) {
        if (!isRecord(entry) || typeof entry.id !== 'string') continue
        models.push({
          id: entry.id,
          provider: typeof entry.provider === 'string' ? entry.provider : 'unknown',
          availability: typeof entry.availability === 'string' ? entry.availability : 'unknown',
          resident: typeof entry.resident === 'boolean' ? entry.resident : null,
          quantisation: typeof entry.quantisation === 'string' ? entry.quantisation : null,
          loadedContextLength: typeof entry.loadedContextLength === 'number' ? entry.loadedContextLength : null,
          maxContextLength: typeof entry.maxContextLength === 'number' ? entry.maxContextLength : null,
          engine: typeof entry.engine === 'string' ? entry.engine : null,
        })
      }
      return models
    },
    getGitState,
    getPortBindings,
    getGpuMemoryMb,
    getRam: () => ({ freeBytes: freemem(), totalBytes: totalmem() }),
  }
}

async function main(): Promise<void> {
  let options: Options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[preflight] ${error instanceof Error ? error.message : 'Invalid arguments.'}`)
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log(USAGE)
    return
  }
  const gatewayCheck = validateGatewayBaseUrl(options.gateway)
  if (!gatewayCheck.ok) {
    console.error(
      `[preflight] Invalid --gateway override: ${gatewayCheck.reason} Only an explicit loopback http:// base URL with no path, query, fragment or credentials is allowed.`,
    )
    process.exitCode = 2
    return
  }
  options.gateway = gatewayCheck.baseUrl
  const report = await runPreflight(
    {
      gatewayUrl: options.gateway,
      model: options.model,
      requireGateway: options.requireGateway,
      allowLive: options.allowLive,
      gpuLimitMb: options.gpuLimitMb,
      minFreeRamBytes: options.minFreeRamMb * 1024 * 1024,
      dataDir: resolve(resolveDefaultRunDataDir()),
    },
    buildDeps(),
  )
  console.log(JSON.stringify(report, null, 2))
  process.exitCode = report.ok ? 0 : 1
}

const isMain =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (isMain) {
  void main()
}
