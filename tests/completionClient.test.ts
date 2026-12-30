import assert from 'node:assert/strict'
import test from 'node:test'
import {
  COMPLETION_MAX_NEW_TOKENS_CEILING,
  DEFAULT_COMPLETION_PARAMS,
  buildCompletionRequest,
  completionMaxNewTokensLimit,
  completionParameters,
  completionParamsAreDefault,
  parseCompletionSeed,
} from '../src/lib/completion.ts'
import {
  findCompletionEligibleModel,
  isCompletionEligibleModel,
  parseGatewayModel,
  type GatewayModel,
} from '../src/lib/gateway.ts'
import { messages } from '../src/i18n/messages.ts'
import { errorText } from '../src/i18n/errors.ts'

function model(overrides: Partial<GatewayModel> = {}): GatewayModel {
  return {
    id: 'ollama:base-model',
    label: 'base-model',
    provider: 'ollama',
    capabilities: {
      chat: false,
      textCompletion: true,
      streaming: true,
      vision: null,
      tools: null,
      contextWindow: null,
    },
    availability: 'listed',
    resident: false,
    ...overrides,
  }
}

test('completion client builds the canonical snake_case request and preserves prompt whitespace', () => {
  const payload = buildCompletionRequest('ollama:base-model', 'Prefix cu spațiu ', {
    temperature: 0.4,
    topP: 0.9,
    maxNewTokens: 64,
    seed: '42',
  })
  assert.deepEqual(payload, {
    model: 'ollama:base-model',
    prompt: 'Prefix cu spațiu ',
    parameters: { max_new_tokens: 64, temperature: 0.4, top_p: 0.9, seed: 42 },
  })
  assert.equal('messages' in payload, false)

  const noSeed = buildCompletionRequest('ollama:base-model', 'Prefix', DEFAULT_COMPLETION_PARAMS)
  assert.deepEqual(noSeed, {
    model: 'ollama:base-model',
    prompt: 'Prefix',
    parameters: {
      max_new_tokens: DEFAULT_COMPLETION_PARAMS.maxNewTokens,
      temperature: DEFAULT_COMPLETION_PARAMS.temperature,
      top_p: DEFAULT_COMPLETION_PARAMS.topP,
    },
  })
  assert.equal('seed' in (noSeed.parameters as Record<string, unknown>), false)
})

test('completion seed and parameter helpers validate bounds and localized definitions', () => {
  assert.equal(parseCompletionSeed(''), undefined)
  assert.equal(parseCompletionSeed('   '), undefined)
  assert.equal(parseCompletionSeed('0'), 0)
  assert.equal(parseCompletionSeed('2147483647'), 2147483647)
  assert.equal(parseCompletionSeed('-1'), null)
  assert.equal(parseCompletionSeed('1.5'), null)
  assert.equal(parseCompletionSeed('2147483648'), null)
  assert.equal(parseCompletionSeed('abc'), null)

  assert.equal(completionParamsAreDefault(DEFAULT_COMPLETION_PARAMS), true)
  assert.equal(completionParamsAreDefault({ ...DEFAULT_COMPLETION_PARAMS, seed: '7' }), false)
  assert.equal(completionMaxNewTokensLimit(null), COMPLETION_MAX_NEW_TOKENS_CEILING)
  assert.equal(completionMaxNewTokensLimit({ maxOutputTokens: 256, defaultMaxTokens: 128 }), 256)
  assert.equal(completionMaxNewTokensLimit({ maxOutputTokens: 0, defaultMaxTokens: 128 }), COMPLETION_MAX_NEW_TOKENS_CEILING)

  const ro = completionParameters('ro')
  const en = completionParameters('en')
  assert.deepEqual(ro.map((entry) => entry.key), ['temperature', 'topP', 'maxNewTokens'])
  assert.equal(ro[0].label, 'Temperatură')
  assert.equal(en[0].label, 'Temperature')
  assert.equal(ro[2].label, 'Număr maxim de tokeni noi')
  assert.equal(en[2].label, 'Maximum new tokens')
  assert.equal(ro[2].min, 1)
})

test('capability parsing distinguishes text-completion from chat and defaults missing capability to false', () => {
  const parsed = parseGatewayModel({
    id: 'ollama:base',
    label: 'base',
    provider: 'ollama',
    capabilities: { chat: false, textCompletion: true, streaming: true },
    availability: 'listed',
    revision: 'rev-1',
  })
  assert.ok(parsed)
  assert.equal(parsed.capabilities.chat, false)
  assert.equal(parsed.capabilities.textCompletion, true)
  assert.equal(parsed.revision, 'rev-1')

  const legacy = parseGatewayModel({
    id: 'ollama:legacy',
    label: 'legacy',
    provider: 'ollama',
    capabilities: { chat: true, streaming: true },
    availability: 'listed',
  })
  assert.ok(legacy)
  assert.equal(legacy.capabilities.chat, true)
  assert.equal(legacy.capabilities.textCompletion, false)
  assert.equal(legacy.revision, null)

  const completionOnly = model()
  const chatModel = model({
    id: 'ollama:chat',
    capabilities: { ...completionOnly.capabilities, chat: true, textCompletion: false },
  })
  assert.equal(isCompletionEligibleModel(completionOnly), true)
  assert.equal(isCompletionEligibleModel(chatModel), false)
  assert.equal(findCompletionEligibleModel([chatModel, completionOnly], completionOnly.id)?.id, completionOnly.id)
  assert.equal(findCompletionEligibleModel([chatModel], chatModel.id), undefined)
})

test('RO/EN completion UI messages and capability mismatch error translations exist', () => {
  for (const language of ['ro', 'en'] as const) {
    const t = messages[language]
    assert.ok(t.pages.completion.length > 0)
    assert.ok(t.textCompletion.promptLabel.length > 0)
    assert.ok(t.textCompletion.catalogueStatus.length > 0)
    assert.ok(t.textCompletion.metadataNote.length > 0)
    assert.ok(t.textCompletion.baseModelBadge.length > 0)
  }
  assert.equal(messages.ro.pages.completion, 'Completare text')
  assert.equal(messages.en.pages.completion, 'Text Completion')
  assert.equal(errorText('The selected model does not support this task.', 'ro'), 'Modelul selectat nu acceptă această sarcină.')
  assert.equal(errorText('The selected model does not support this task.', 'en'), 'The selected model does not support this task.')
})
