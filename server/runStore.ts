import { parseStrictProviderJson } from './adapters/strictJson.ts'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { validateRunRecord, type RunRecord } from './runRecord.ts'

export const RUN_STORE_FILENAME = 'runs-v1.jsonl'

/** Local, private data directory. Never inside the repository by default. */
export function resolveDefaultRunDataDir(env: Record<string, string | undefined> = process.env): string {
  const configured = env.RAI_GATEWAY_DATA_DIR?.trim()
  if (configured !== undefined && configured !== '') return resolve(configured)
  return join(homedir(), '.rai-inference-lab')
}

export interface RunQueryFilters {
  status?: string
  model?: string
  kind?: string
  limit?: number
}

export interface RunStoreReadResult {
  records: RunRecord[]
  errors: string[]
}

/**
 * Append-only JSONL store of run records. Writes are serialised per instance
 * and atomic rewrites (delete/prune/clear) use a temp file + rename. Records
 * are validated on write and on read; corrupt lines are reported, never
 * silently turned into records.
 */
export class RunRecordStore {
  readonly dataDir: string
  readonly filePath: string
  private queue: Promise<unknown> = Promise.resolve()

  constructor(dataDir: string) {
    this.dataDir = resolve(dataDir)
    this.filePath = join(this.dataDir, RUN_STORE_FILENAME)
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task)
    this.queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async ensureDir(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true })
  }

  private async readLines(): Promise<RunStoreReadResult> {
    let raw: string
    try {
      raw = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(this.filePath))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { records: [], errors: [] }
      throw error
    }
    const records: RunRecord[] = []
    const errors: string[] = []
    const lines = raw.split('\n')
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].trim()
      if (line === '') continue
      const parsed = parseStrictProviderJson(line)
      if (!parsed.ok) {
        errors.push(`line ${index + 1}: invalid JSON`)
        continue
      }
      const result = validateRunRecord(parsed.value)
      if (!result.ok) {
        errors.push(`line ${index + 1}: ${result.errors[0] ?? 'invalid record'}`)
        continue
      }
      records.push(result.value)
    }
    return { records, errors }
  }

  private async writeAtomically(content: string): Promise<void> {
    await this.ensureDir()
    const temp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
    await writeFile(temp, content, 'utf8')
    await rename(temp, this.filePath)
  }

  async append(record: RunRecord): Promise<void> {
    const validation = validateRunRecord(record)
    if (!validation.ok) {
      throw new Error(`Invalid run record: ${validation.errors.join(' ')}`)
    }
    await this.enqueue(async () => {
      await this.ensureDir()
      await appendFile(this.filePath, `${JSON.stringify(record)}\n`, 'utf8')
    })
  }

  async readAll(): Promise<RunStoreReadResult> {
    return this.enqueue(() => this.readLines())
  }

 /** Returns records newest-first, with optional status/model/kind filters and limit. */
  async list(
    filters: RunQueryFilters = {},
  ): Promise<RunStoreReadResult & { total: number }> {
    const { records, errors } = await this.readAll()
    let filtered = [...records].reverse()
    if (filters.status !== undefined) {
      filtered = filtered.filter((record) => record.status === filters.status)
    }
    if (filters.model !== undefined) {
      filtered = filtered.filter(
        (record) => record.model.id === filters.model || record.model.rawId === filters.model,
      )
    }
    if (filters.kind !== undefined) {
      filtered = filtered.filter((record) => record.kind === filters.kind)
    }
    const total = filtered.length
    if (filters.limit !== undefined) filtered = filtered.slice(0, filters.limit)
    return { records: filtered, errors, total }
  }

  async get(runId: string): Promise<RunRecord | null> {
    const { records } = await this.readAll()
    for (let index = records.length - 1; index >= 0; index -= 1) {
      if (records[index].runId === runId) return records[index]
    }
    return null
  }

  async delete(runId: string): Promise<boolean> {
    return this.enqueue(async () => {
      const { records } = await this.readLines()
      const remaining = records.filter((record) => record.runId !== runId)
      if (remaining.length === records.length) return false
      await this.writeAtomically(
        remaining.map((record) => `${JSON.stringify(record)}\n`).join(''),
      )
      return true
    })
  }

 /** Removes all records. Returns the number of removed valid records. */
  async clear(): Promise<number> {
    return this.enqueue(async () => {
      const { records } = await this.readLines()
      await this.writeAtomically('')
      return records.length
    })
  }

 /** Retention helper: keeps the newest `maxRecords` records. Returns removed count. */
  async prune(maxRecords: number): Promise<number> {
    if (!Number.isInteger(maxRecords) || maxRecords < 0) {
      throw new Error('maxRecords must be a non-negative integer.')
    }
    return this.enqueue(async () => {
      const { records } = await this.readLines()
      if (records.length <= maxRecords) return 0
      const kept = records.slice(records.length - maxRecords)
      await this.writeAtomically(kept.map((record) => `${JSON.stringify(record)}\n`).join(''))
      return records.length - kept.length
    })
  }
}
