#!/usr/bin/env node
/**
 * Cross-platform Python launcher for repository-local tooling.
 *
 * npm scripts run through different shells on Windows, macOS and Linux, and the
 * Python executable is not consistently named `python` (clean Linux/macOS often
 * expose only `python3`). This helper finds a supported interpreter, forces
 * UTF-8 mode, runs from the repository root, and forwards the child exit code.
 */
import { spawn, spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const forwardedArgs = process.argv.slice(2)

/** @returns {{ command: string, prefixArgs: string[] }[]} */
function candidateCommands() {
  const explicit = process.env.RAI_PYTHON?.trim()
  if (explicit) return [{ command: explicit, prefixArgs: [] }]

  if (process.platform === 'win32') {
    return [
      { command: 'py', prefixArgs: ['-3'] },
      { command: 'python', prefixArgs: [] },
      { command: 'python3', prefixArgs: [] },
    ]
  }

  return [
    { command: 'python3.12', prefixArgs: [] },
    { command: 'python3', prefixArgs: [] },
    { command: 'python', prefixArgs: [] },
  ]
}

function supportsRequiredVersion(command, prefixArgs) {
  const check =
    'import sys; print("%d.%d.%d" % sys.version_info[:3]); ' +
    'raise SystemExit(0 if sys.version_info >= (3, 12) else 1)'
  const result = spawnSync(command, [...prefixArgs, '-c', check], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
  if (result.error || result.status !== 0) return null
  return result.stdout.trim().split(/\r?\n/).pop()?.trim() ?? null
}

function resolvePython() {
  for (const candidate of candidateCommands()) {
    const version = supportsRequiredVersion(candidate.command, candidate.prefixArgs)
    if (version !== null) return { ...candidate, version }
  }
  return null
}

const python = resolvePython()
if (python === null) {
  console.error(
    'Python 3.12+ was not found. Install Python 3.12 or set RAI_PYTHON to its executable path.',
  )
  process.exit(1)
}

const child = spawn(python.command, [...python.prefixArgs, ...forwardedArgs], {
  cwd: repoRoot,
  stdio: 'inherit',
  windowsHide: true,
  env: {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
  },
})

const forwardSignal = (signal) => {
  if (!child.killed) child.kill(signal)
}
process.on('SIGINT', () => forwardSignal('SIGINT'))
process.on('SIGTERM', () => forwardSignal('SIGTERM'))

child.on('error', (error) => {
  console.error(`Failed to start Python (${python.command}): ${error.message}`)
  process.exit(1)
})

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 1)
})
