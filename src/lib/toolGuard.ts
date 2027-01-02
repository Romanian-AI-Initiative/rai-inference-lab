export const TOOL_GUARD_ROUTES = {
  validate: '/api/tool-guard/validate',
  probe: '/api/tool-guard/probe',
} as const

export type ToolGuardRoutePath = (typeof TOOL_GUARD_ROUTES)[keyof typeof TOOL_GUARD_ROUTES]

export const TOOL_GUARD_DECISIONS = {
  allow: 'ALLOW',
  deny: 'DENY',
} as const

export type ToolDecision = (typeof TOOL_GUARD_DECISIONS)[keyof typeof TOOL_GUARD_DECISIONS]

export const OLLAMA_PROBE = {
  providerId: 'ollama',
  modelPrefix: 'ollama:',
  tagsPath: '/api/tags',
  chatPath: '/api/chat',
} as const

export interface ToolValidationResult {
  decision: ToolDecision | string
  tool: string | null
  code: string
  reason: string
  field: string | null
  call_id?: string
}

export interface ToolCallView {
  id: string
  name: string | null
  arguments: unknown
}

export interface ValidateResponse {
  result: ToolValidationResult
}

export interface ProbeResponse {
  model: string
  toolCalls: ToolCallView[]
  decision: ToolDecision | null
  results: ToolValidationResult[]
  content: string
  ollamaLatencyMs: number
  pdpLatencyMs: number
}

export interface ToolGuardError {
  code: string
  message: string
}
