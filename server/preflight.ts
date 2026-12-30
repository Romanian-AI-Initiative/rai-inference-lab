export type PreflightStatus = 'PASS' | 'WARN' | 'FAIL'

export interface PreflightCheck {
  id: string
  status: PreflightStatus
  detail: string
}

export interface PreflightReport {
  ok: boolean
  generatedAt: string
  checks: PreflightCheck[]
}

export interface PreflightHealth {
  inferenceEnabled: boolean
  requireResidentModel?: boolean
  providers: Array<{ id: string; reachable: boolean; error?: string }>
}

export interface PreflightModel {
  id: string
  provider: string
  availability: string
  resident?: boolean | null
  quantisation?: string | null
  loadedContextLength?: number | null
  maxContextLength?: number | null
  engine?: string | null
}

export interface PreflightInput {
  gatewayUrl: string
  model?: string | null
  requireGateway?: boolean
  allowLive?: boolean
  gpuLimitMb?: number | null
  minFreeRamBytes?: number
  dataDir: string
}

export interface PortBinding {
  port: number
  address: string
}

export interface GitState {
  branch: string | null
  head: string | null
  dirtyFiles: string[]
}

export interface PreflightDeps {
  now: () => Date
  getGatewayHealth: (gatewayUrl: string) => Promise<PreflightHealth | null>
  getGatewayModels: (gatewayUrl: string) => Promise<PreflightModel[] | null>
  getGitState: () => Promise<GitState | { error: string }>
  getPortBindings: () => Promise<PortBinding[] | null>
  getGpuMemoryMb: () => Promise<number | null>
  getRam: () => { freeBytes: number; totalBytes: number }
}

const PROVIDER_PORTS: Array<{ port: number; name: string }> = [
  { port: 1234, name: 'LM Studio' },
  { port: 11434, name: 'Ollama' },
]

function isLoopbackAddress(address: string): boolean {
  const normalised = address.replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase()
  return normalised === '127.0.0.1' || normalised === '::1' || normalised === 'localhost'
}

function gb(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

/**
 * Read-only preflight. Never loads/unloads models, never changes services,
 * never posts inference. Any FAIL makes the report unsafe (ok: false).
 */
export async function runPreflight(
  input: PreflightInput,
  deps: PreflightDeps,
): Promise<PreflightReport> {
  const checks: PreflightCheck[] = []
  const add = (id: string, status: PreflightStatus, detail: string): void => {
    checks.push({ id, status, detail })
  }

 // 1. Git state (informational)
  try {
    const git = await deps.getGitState()
    if ('error' in git) {
      add('git-state', 'WARN', `Could not read git state: ${git.error}`)
    } else if (git.dirtyFiles.length === 0) {
      add('git-state', 'PASS', `Branch ${git.branch ?? 'detached'} at ${(git.head ?? 'unknown').slice(0, 10)}; working tree clean.`)
    } else {
      add(
        'git-state',
        'WARN',
        `Branch ${git.branch ?? 'detached'} at ${(git.head ?? 'unknown').slice(0, 10)}; ${git.dirtyFiles.length} uncommitted change(s) present.`,
      )
    }
  } catch (error) {
    add('git-state', 'WARN', `Could not read git state: ${error instanceof Error ? error.message : 'unknown error'}`)
  }

 // 2. Gateway reachability and model readiness (read-only GETs)
  const health = await deps.getGatewayHealth(input.gatewayUrl)
  if (health === null) {
    add(
      'gateway-reachability',
      input.requireGateway === true ? 'FAIL' : 'WARN',
      input.requireGateway === true
        ? `Gateway is not reachable at ${input.gatewayUrl} (required).`
        : `Gateway is not reachable at ${input.gatewayUrl}; start it on 127.0.0.1 when ready (nothing was changed).`,
    )
  } else {
    const reachableProviders = health.providers.filter((provider) => provider.reachable).length
    add(
      'gateway-reachability',
      'PASS',
      `Gateway reachable at ${input.gatewayUrl}; providers reachable ${reachableProviders}/${health.providers.length}.`,
    )
    if (health.inferenceEnabled && input.allowLive !== true) {
      add(
        'inference-gate',
        'FAIL',
        'Live inference is enabled on the gateway. Start it with inference disabled unless explicit operator approval for a live run has been recorded (use --allow-live only for an approved session).',
      )
    } else {
      add(
        'inference-gate',
        'PASS',
        health.inferenceEnabled
          ? 'Live inference is enabled and explicitly allowed for this preflight.'
          : 'Live inference is disabled (safe default).',
      )
    }
    if (health.providers.length === 0) {
      add('providers', 'WARN', 'No providers are configured on the gateway.')
    } else if (reachableProviders === 0) {
      add('providers', 'FAIL', 'No configured provider is reachable.')
    } else if (reachableProviders < health.providers.length) {
      add('providers', 'WARN', 'Some configured providers are unreachable.')
    } else {
      add('providers', 'PASS', 'All configured providers are reachable (read-only health check).')
    }
  }

  if (input.model !== undefined && input.model !== null && input.model !== '') {
    if (health === null) {
      add('model-readiness', 'FAIL', `Cannot verify requested model ${input.model}: gateway unreachable.`)
    } else {
      const models = await deps.getGatewayModels(input.gatewayUrl)
      if (models === null) {
        add('model-readiness', 'FAIL', 'Could not read /api/models from the gateway.')
      } else {
        const match = models.find((candidate) => candidate.id === input.model)
        if (match === undefined) {
          add('model-readiness', 'FAIL', `Model ${input.model} is not discovered by the gateway.`)
        } else if (health.requireResidentModel === true && match.resident !== true) {
          add(
            'model-readiness',
            'FAIL',
            `Model ${input.model} is not confirmed resident by the provider; load it in the provider first (the gateway never loads models).`,
          )
        } else {
          const residentLabel =
            match.resident === null || match.resident === undefined
              ? 'unknown'
              : match.resident
                ? 'resident'
                : 'not confirmed resident'
          add(
            'model-readiness',
            'PASS',
            `Model ${input.model} discovered (${residentLabel}); quantisation ${match.quantisation ?? 'unknown'}; loaded context ${match.loadedContextLength ?? 'unknown'}; engine ${match.engine ?? 'unknown'}.`,
          )
        }
      }
    }
  }

 // 3. Provider LAN-binding exposure (read-only socket inspection)
  try {
    const bindings = await deps.getPortBindings()
    if (bindings === null) {
      add(
        'provider-binding-exposure',
        'WARN',
        'Listening socket bindings could not be inspected on this platform; verify provider bindings manually.',
      )
    } else {
      const exposed: string[] = []
      for (const providerPort of PROVIDER_PORTS) {
        const matching = bindings.filter((binding) => binding.port === providerPort.port)
        for (const binding of matching) {
          if (!isLoopbackAddress(binding.address)) {
            exposed.push(`${providerPort.name} port ${providerPort.port} is bound to ${binding.address} (not loopback only)`)
          }
        }
      }
      const unique = [...new Set(exposed)]
      if (unique.length > 0) {
        add(
          'provider-binding-exposure',
          'WARN',
          `High environmental risk: ${unique.join('; ')}. Provider APIs are unauthenticated; the operator should bind them to 127.0.0.1 or firewall-scope them (not changed by this tool).`,
        )
      } else {
        add('provider-binding-exposure', 'PASS', 'Provider ports 1234 and 11434 are not exposed beyond loopback (or not listening).')
      }
    }
  } catch (error) {
    add('provider-binding-exposure', 'WARN', `Socket inspection failed: ${error instanceof Error ? error.message : 'unknown error'}`)
  }

 // 4. Memory headroom
  const ram = deps.getRam()
  const minFree = input.minFreeRamBytes ?? 2 * 1024 ** 3
  if (ram.freeBytes < minFree) {
    add(
      'memory-ram',
      'FAIL',
      `Free RAM ${gb(ram.freeBytes)} is below the required minimum ${gb(minFree)} of ${gb(ram.totalBytes)} total.`,
    )
  } else {
    add('memory-ram', 'PASS', `Free RAM ${gb(ram.freeBytes)} of ${gb(ram.totalBytes)} total.`)
  }
  try {
    const gpuMb = await deps.getGpuMemoryMb()
    if (input.gpuLimitMb !== undefined && input.gpuLimitMb !== null) {
      if (gpuMb === null) {
        add('memory-gpu', 'WARN', 'GPU adapter memory counter unavailable; cannot verify the configured GPU limit.')
      } else if (gpuMb > input.gpuLimitMb) {
        add('memory-gpu', 'FAIL', `Whole-adapter GPU memory usage ${gpuMb} MB exceeds the configured limit ${input.gpuLimitMb} MB.`)
      } else {
        add('memory-gpu', 'PASS', `Whole-adapter GPU memory usage ${gpuMb} MB is within the configured limit ${input.gpuLimitMb} MB.`)
      }
    } else if (gpuMb === null) {
      add('memory-gpu', 'PASS', 'Whole-adapter GPU memory counter unavailable; no GPU limit configured.')
    } else {
      add('memory-gpu', 'PASS', `Whole-adapter GPU memory usage ${gpuMb} MB (includes all GPU consumers; no limit configured).`)
    }
  } catch {
    add('memory-gpu', 'WARN', 'GPU adapter memory check failed.')
  }

  return {
    ok: checks.every((check) => check.status !== 'FAIL'),
    generatedAt: deps.now().toISOString(),
    checks,
  }
}
