import { spawn } from 'node:child_process'
import type { GpuAdapterMemorySample } from './telemetry.ts'

/**
 * Opt-in, bounded whole-adapter GPU memory sampler for Windows. It reads the
 * built-in GPU performance counters through a single short-lived PowerShell
 * child process. Values are adapter-level (all GPU consumers), never
 * model-specific VRAM.
 */
export interface GpuMemorySampler {
 /** Starts sampling; resolves when a baseline sample arrives or the startup bound elapses. Never rejects. */
  start(): Promise<void>
 /** Stops sampling, terminates the child process and resolves collected samples. Idempotent; never rejects. */
  stop(): Promise<GpuAdapterMemorySample>
}

export interface GpuSamplerChild {
  stdout: NodeJS.ReadableStream | null
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  kill(signal?: NodeJS.Signals | number): boolean
}

export interface GpuMemorySamplerOptions {
  platform?: NodeJS.Platform
  pollIntervalMs?: number
  maxDurationSeconds?: number
  startupTimeoutMs?: number
  stopTimeoutMs?: number
  spawnProcess?: (command: string, args: string[]) => GpuSamplerChild
}

export const DEFAULT_GPU_POLL_INTERVAL_MS = 500
export const DEFAULT_GPU_MAX_DURATION_SECONDS = 240
const DEFAULT_STARTUP_TIMEOUT_MS = 2500
const DEFAULT_STOP_TIMEOUT_MS = 1500

export function parseGpuMemorySampleLine(line: string): number | null {
  const match = /gpuMb=(\d+)/.exec(line)
  if (match === null) return null
  const value = Number(match[1])
  return Number.isFinite(value) && value >= 0 ? value : null
}

/** Builds the bounded PowerShell sampler loop (language-neutral CIM performance class). */
export function buildWindowsGpuMemoryScript(
  pollIntervalMs: number = DEFAULT_GPU_POLL_INTERVAL_MS,
  maxDurationSeconds: number = DEFAULT_GPU_MAX_DURATION_SECONDS,
): string {
  const interval = Math.max(100, Math.round(pollIntervalMs))
  const loops = Math.max(1, Math.ceil((maxDurationSeconds * 1000) / interval))
  return [
    "$ErrorActionPreference='SilentlyContinue'",
    `$end=(Get-Date).AddSeconds(${maxDurationSeconds})`,
    `for($i=0; $i -lt ${loops} -and (Get-Date) -lt $end; $i++){`,
    "  $sum=(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory | Measure-Object -Property DedicatedUsage -Sum).Sum",
    "  if($null -ne $sum){ [Console]::Out.WriteLine('gpuMb=' + [math]::Round($sum/1MB)); [Console]::Out.Flush() }",
    `  Start-Sleep -Milliseconds ${interval}`,
    '}',
  ].join('\n')
}

export function createWindowsGpuMemorySampler(
  options: GpuMemorySamplerOptions = {},
): GpuMemorySampler | null {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return null

  const pollIntervalMs = Math.max(100, Math.round(options.pollIntervalMs ?? DEFAULT_GPU_POLL_INTERVAL_MS))
  const maxDurationSeconds = Math.max(
    1,
    Math.round(options.maxDurationSeconds ?? DEFAULT_GPU_MAX_DURATION_SECONDS),
  )
  const startupTimeoutMs = Math.max(10, options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS)
  const stopTimeoutMs = Math.max(10, options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS)
  const spawnProcess =
    options.spawnProcess ??
    ((command: string, args: string[]): GpuSamplerChild =>
      spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }) as unknown as GpuSamplerChild)

  let child: GpuSamplerChild | null = null
  let started = false
  let stopped = false
  let baselineMb: number | null = null
  let peakMb: number | null = null
  let postMb: number | null = null
  let lineBuffer = ''
  let releaseFirstSample: (() => void) | null = null
  let exitPromise: Promise<void> | null = null
  let resolveExit: (() => void) | null = null

  const record = (value: number): void => {
    if (baselineMb === null) baselineMb = value
    peakMb = peakMb === null ? value : Math.max(peakMb, value)
    postMb = value
    releaseFirstSample?.()
  }
  const handleStdout = (chunk: Buffer | string): void => {
    lineBuffer += String(chunk)
    let newline = lineBuffer.indexOf('\n')
    while (newline !== -1) {
      const line = lineBuffer.slice(0, newline).trim()
      lineBuffer = lineBuffer.slice(newline + 1)
      const value = parseGpuMemorySampleLine(line)
      if (value !== null) record(value)
      newline = lineBuffer.indexOf('\n')
    }
  }
  const snapshot = (): GpuAdapterMemorySample => ({
    baselineMb,
    peakMb,
    postMb,
  })
  const killChild = (): void => {
    if (child !== null) {
      try {
        child.kill()
      } catch {
 /* child already gone */
      }
    }
  }
  const onProcessExit = (): void => {
    killChild()
  }

  async function start(): Promise<void> {
    if (started || stopped) return
    started = true
    try {
      const script = buildWindowsGpuMemoryScript(pollIntervalMs, maxDurationSeconds)
      child = spawnProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
      exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve
      })
      child.stdout?.on('data', handleStdout)
      child.on('error', () => resolveExit?.())
      child.on('exit', () => resolveExit?.())
      process.once('exit', onProcessExit)
      await new Promise<void>((resolve) => {
        if (baselineMb !== null) {
          resolve()
          return
        }
        let settled = false
        const done = (): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          releaseFirstSample = null
          resolve()
        }
        const timer = setTimeout(done, startupTimeoutMs)
        timer.unref?.()
        releaseFirstSample = done
        void exitPromise?.then(done)
      })
    } catch {
 /* sampling unavailable → empty sample */
    }
  }

  async function stop(): Promise<GpuAdapterMemorySample> {
    if (stopped) return snapshot()
    stopped = true
    try {
      releaseFirstSample?.()
      killChild()
      if (exitPromise !== null) {
        await Promise.race([
          exitPromise,
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, stopTimeoutMs)
            timer.unref?.()
          }),
        ])
      }
    } catch {
 /* cleanup best effort */
    }
    try {
      process.off('exit', onProcessExit)
    } catch {
 /* ignore */
    }
    return snapshot()
  }

  return { start, stop }
}
