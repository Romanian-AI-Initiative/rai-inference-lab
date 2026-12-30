import { readFileSync } from 'node:fs'
import { parseStrictProviderJson } from '../../server/adapters/strictJson.ts'

/** Reuse the bounded, duplicate-aware decoder for local evidence files too. */
export function readEvidenceText(path: string): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path))
}

export function parseEvidenceJson(text: string): unknown {
  const parsed = parseStrictProviderJson(text)
  if (!parsed.ok) throw new Error(`Invalid evidence JSON: ${parsed.reason}.`)
  return parsed.value
}
