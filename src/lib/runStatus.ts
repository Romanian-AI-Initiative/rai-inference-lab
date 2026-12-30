import { messages } from '../i18n/messages.ts'
import type { Language } from './uiPreferences.ts'

/**
 * Shared, truthful completion labels. A stream that hit the length limit or
 * stopped for a non-standard provider reason is never labelled "Complete".
 * Cancelled ('stopped') and failed ('error') states are handled by the
 * workspace components that own those run states.
 */
export type CompletionState = 'completed' | 'truncated' | 'no-final-answer' | 'incomplete'

export interface CompletionDescription {
  state: CompletionState
  label: string
}

export const LENGTH_LIMIT_LABEL = messages.en.completion.length

export function describeCompletion(
  finishReason: string | null | undefined,
  truncated?: boolean | null,
  outcome?: string | null,
  language: Language = 'en',
): CompletionDescription {
  const { completion } = messages[language]
  const hitLength = truncated === true || finishReason === 'length'
  if (outcome === 'no-final-answer') {
    return {
      state: 'no-final-answer',
      label: hitLength
        ? completion.noAnswerLimit
        : completion.noAnswer,
    }
  }
  if (hitLength) {
    return { state: 'truncated', label: completion.length }
  }
  switch (finishReason) {
    case 'content_filter':
      return { state: 'incomplete', label: completion.contentFilter }
    case 'tool_calls':
      return { state: 'incomplete', label: completion.toolCalls }
    case 'other':
      return { state: 'incomplete', label: completion.other }
    case 'stop':
    case undefined:
    case null:
    case '':
      return { state: 'completed', label: completion.complete }
    default:
      return { state: 'incomplete', label: completion.other }
  }
}
