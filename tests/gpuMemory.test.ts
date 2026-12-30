import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import {
  buildWindowsGpuMemoryScript,
  createWindowsGpuMemorySampler,
  parseGpuMemorySampleLine,
  type GpuSamplerChild,
} from '../server/gpuMemory.ts'

class FakeChild extends EventEmitter {
  stdout: NodeJS.ReadableStream | null
  killCalls = 0
  constructor() {
    super()
    this.stdout = new EventEmitter() as unknown as NodeJS.ReadableStream
  }
  kill(): boolean {
    this.killCalls += 1
    this.emit('exit', null, 'SIGTERM')
    return true
  }
  push(text: string): void {
    ;(this.stdout as unknown as EventEmitter).emit('data', text)
  }
}

function fakeFactory(child: FakeChild): {
  calls: Array<{ command: string; args: string[] }>
  spawnProcess: (command: string, args: string[]) => GpuSamplerChild
} {
  const calls: Array<{ command: string; args: string[] }> = []
  return {
    calls,
    spawnProcess: (command, args) => {
      calls.push({ command, args })
      return child as unknown as GpuSamplerChild
    },
  }
}

test('parseGpuMemorySampleLine parses sampler lines and ignores noise', () => {
  assert.equal(parseGpuMemorySampleLine('gpuMb=8245'), 8245)
  assert.equal(parseGpuMemorySampleLine('gpuMb=0\r'), 0)
  assert.equal(parseGpuMemorySampleLine('noise'), null)
  assert.equal(parseGpuMemorySampleLine('gpuMb=-1'), null)
  assert.equal(parseGpuMemorySampleLine(''), null)
})

test('Windows sampler script uses the language-neutral GPU adapter counter and a bounded loop', () => {
  const script = buildWindowsGpuMemoryScript(500, 60)
  assert.match(script, /Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory/)
  assert.match(script, /gpuMb=/)
  assert.match(script, /AddSeconds\(60\)/)
  assert.match(script, /Start-Sleep -Milliseconds 500/)
})

test('sampler factory returns null on non-Windows platforms', () => {
  assert.equal(createWindowsGpuMemorySampler({ platform: 'linux' }), null)
  assert.equal(createWindowsGpuMemorySampler({ platform: 'darwin' }), null)
})

test('Windows sampler collects baseline, peak and post and kills its child exactly once on stop', async () => {
  const child = new FakeChild()
  const factory = fakeFactory(child)
  const sampler = createWindowsGpuMemorySampler({
    platform: 'win32',
    startupTimeoutMs: 500,
    stopTimeoutMs: 50,
    ...factory,
  })
  assert.ok(sampler)
  assert.equal(factory.calls.length, 0)
  const startPromise = sampler.start()
  child.push('gpuMb=5700\r\n')
  await startPromise
  child.push('gpuMb=8245\ngpuMb=7900\npartial')
  const sample = await sampler.stop()
  assert.deepEqual(sample, { baselineMb: 5700, peakMb: 8245, postMb: 7900 })
  assert.equal(child.killCalls, 1)
  assert.equal(factory.calls[0].command, 'powershell.exe')
  assert.match(factory.calls[0].args.join(' '), /Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory/)

  const again = await sampler.stop()
  assert.deepEqual(again, sample)
  assert.equal(child.killCalls, 1)
})

test('Windows sampler returns null samples and still cleans up when no data arrives', async () => {
  const child = new FakeChild()
  const sampler = createWindowsGpuMemorySampler({
    platform: 'win32',
    startupTimeoutMs: 20,
    stopTimeoutMs: 30,
    ...fakeFactory(child),
  })
  assert.ok(sampler)
  await sampler.start()
  const sample = await sampler.stop()
  assert.deepEqual(sample, { baselineMb: null, peakMb: null, postMb: null })
  assert.equal(child.killCalls, 1)
})

test('Windows sampler tolerates spawn errors and early child exit', async () => {
  const errorChild = new FakeChild()
  const errored = createWindowsGpuMemorySampler({
    platform: 'win32',
    startupTimeoutMs: 500,
    stopTimeoutMs: 30,
    ...fakeFactory(errorChild),
  })
  assert.ok(errored)
  const errorStart = errored.start()
  errorChild.emit('error', new Error('spawn failed'))
  await errorStart
  assert.deepEqual(await errored.stop(), { baselineMb: null, peakMb: null, postMb: null })
  assert.equal(errorChild.killCalls, 1)

  const exitChild = new FakeChild()
  const exited = createWindowsGpuMemorySampler({
    platform: 'win32',
    startupTimeoutMs: 500,
    stopTimeoutMs: 30,
    ...fakeFactory(exitChild),
  })
  assert.ok(exited)
  const exitStart = exited.start()
  exitChild.emit('exit', 1, null)
  await exitStart
  assert.deepEqual(await exited.stop(), { baselineMb: null, peakMb: null, postMb: null })
})

test('stopping before starting does not spawn a child and returns empty samples', async () => {
  const child = new FakeChild()
  const factory = fakeFactory(child)
  const sampler = createWindowsGpuMemorySampler({ platform: 'win32', ...factory })
  assert.ok(sampler)
  const sample = await sampler.stop()
  assert.deepEqual(sample, { baselineMb: null, peakMb: null, postMb: null })
  assert.equal(factory.calls.length, 0)
  assert.equal(child.killCalls, 0)
})
