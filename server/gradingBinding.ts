import { getTrustedBenchmarkCaseDefinition } from '../benchmarks/lib/caseSchema.ts'
import type { GradingOutcomeLike } from '../benchmarks/lib/gradingPolicy.ts'
import { deriveRunStatus, sha256Hex, type RunRecord } from './runRecord.ts'

/** A local consistency check only. Neither input is signed or authenticated. */
export function matchRecordedGrade(grade: GradingOutcomeLike, records: readonly RunRecord[]): string | null {
  if (!grade.runId) return null
  const matches = records.filter(r => r.runId === grade.runId)
  const definition = getTrustedBenchmarkCaseDefinition(grade.caseId, grade.caseVersion)
  if (!definition || matches.length !== 1) throw new Error('Missing or ambiguous benchmark run.')
  const [run] = matches
  const prompt = run.kind === 'completion' ? definition.prompt : `user:${definition.prompt}`
  const output = grade.output ?? ''
  const status = deriveRunStatus({ ...run, cancelled: run.status === 'cancelled', error: run.error !== null })
  const params = definition.parameters
  if (
    (run.kind !== 'lab' && run.kind !== 'completion') || run.provider.id !== grade.provider || run.model.provider !== grade.provider ||
    run.model.id !== grade.model || `${grade.provider}:${run.model.rawId}` !== grade.model ||
    run.generation.maxTokens !== definition.maxOutputTokens || run.generation.seed !== (params.seed ?? null) ||
    run.generation.temperature !== params.temperature || run.generation.topP !== params.topP ||
    run.prompt.characters !== prompt.length || run.prompt.sha256 !== sha256Hex(prompt) ||
    (run.prompt.text !== undefined && run.prompt.text !== prompt) ||
    run.output.characters !== output.length || run.output.sha256 !== (output ? sha256Hex(output) : null) ||
    run.status !== status || (status === 'no-answer' ? 'no-final-answer' : status) !== grade.technicalStatus ||
    run.truncated !== grade.truncated || run.finishReason !== grade.finishReason ||
    (run.error?.code ?? null) !== grade.errorCode
  ) throw new Error('Grading evidence contradicts its selected run.')
  return run.runId
}
