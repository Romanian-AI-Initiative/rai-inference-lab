/**
 * Safe, non-throwing labels for arbitrary untrusted values. Never invokes
 * user-controlled toString/valueOf on objects .
 */
export function safeTypeLabel(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  const type = typeof value
  if (type === 'string') return value as string
  if (type === 'number' || type === 'boolean' || type === 'bigint') return String(value)
  if (type === 'symbol') return 'symbol'
  if (type === 'function') return 'function'
  if (Array.isArray(value)) return 'array'
  return 'object'
}

export function safeErrorMessage(error: unknown): string {
  if (error instanceof Error && typeof error.message === 'string') return error.message
  return safeTypeLabel(error)
}
