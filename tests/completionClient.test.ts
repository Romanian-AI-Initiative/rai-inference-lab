import assert from 'node:assert/strict'
import test from 'node:test'
import {
  COMPLETION_MAX_NEW_TOKENS_CEILING,
  DEFAULT_COMPLETION_MODEL_LABEL,
  DEFAULT_COMPLETION_MODEL_REF,
  DEFAULT_COMPLETION_PARAMS,
  buildCompletionRequest,
  completionMaxNewTokensLimit,
  completionParameters,
  completionParamsAreDefault,
  parseCompletionSeed,
  resolveCompletionSelection,
} from '../src/lib/completion.ts'
import {
  findCompletionEligibleModel,
  isCompletionEligibleModel,
  parseGatewayModel,
  type GatewayModel,
} from '../src/lib/gateway.ts'
import { messages } from '../src/i18n/messages.ts'
import { errorText } from '../src/i18n/errors.ts'
import { knownGatewayError } from '../src/lib/gatewayErrors.ts'
import { parseGatewayLimits } from '../src/lib/gateway.ts'
import { resolveTokenPresets } from '../src/lib/tokenPresets.ts'
import { validateCompletionRequest } from '../server/validation.ts'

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

test('default completion model is used when present and never silently replaced when unavailable', () => {
  const rai = model({ id: DEFAULT_COMPLETION_MODEL_REF, label: DEFAULT_COMPLETION_MODEL_LABEL })
  const ro = model({ id: 'ollama:rai-robaselm-125m-q5:latest', label: 'RoBaseLM 125M Q5' })
  const other = model({ id: 'lmstudio:other-base', label: 'other-base', provider: 'lmstudio' })
  const chatOnly = model({
    id: 'ollama:chat',
    capabilities: { ...model().capabilities, chat: true, textCompletion: false },
  })
  assert.equal(DEFAULT_COMPLETION_MODEL_LABEL, 'RAI 150M Base — Experimental')

  const preferred = resolveCompletionSelection([other, ro, rai], '', DEFAULT_COMPLETION_MODEL_REF)
  assert.equal(preferred.requestedModel, DEFAULT_COMPLETION_MODEL_REF)
  assert.equal(preferred.selectedModel?.id, DEFAULT_COMPLETION_MODEL_REF)
  assert.equal(preferred.defaultUnavailable, false)

  const missing = resolveCompletionSelection([other, ro, chatOnly], '', DEFAULT_COMPLETION_MODEL_REF)
  assert.equal(missing.requestedModel, DEFAULT_COMPLETION_MODEL_REF)
  assert.equal(missing.selectedModel, undefined)
  assert.equal(missing.defaultUnavailable, true)

  const switched = resolveCompletionSelection([other, ro, rai], ro.id, DEFAULT_COMPLETION_MODEL_REF)
  assert.equal(switched.requestedModel, ro.id)
  assert.equal(switched.selectedModel?.id, ro.id)
  assert.equal(switched.defaultUnavailable, false)

  const missingSelection = resolveCompletionSelection([other, ro, rai], 'ollama:missing', DEFAULT_COMPLETION_MODEL_REF)
  assert.equal(missingSelection.requestedModel, 'ollama:missing')
  assert.equal(missingSelection.selectedModel, undefined)
  assert.equal(missingSelection.defaultUnavailable, false)

  const fallback = resolveCompletionSelection([chatOnly, other], '', null)
  assert.equal(fallback.requestedModel, other.id)
  assert.equal(fallback.selectedModel?.id, other.id)
  assert.equal(fallback.defaultUnavailable, false)
  const none = resolveCompletionSelection([chatOnly], '', null)
  assert.equal(none.requestedModel, '')
  assert.equal(none.selectedModel, undefined)
})

test('RO/EN completion unavailable messages exist and include the model identifier', () => {
  for (const language of ['ro', 'en'] as const) {
    const t = messages[language].textCompletion
    const unavailable = t.modelUnavailable(DEFAULT_COMPLETION_MODEL_REF)
    assert.ok(unavailable.includes(DEFAULT_COMPLETION_MODEL_REF))
    assert.ok(t.modelUnavailableHint(DEFAULT_COMPLETION_MODEL_REF).includes(DEFAULT_COMPLETION_MODEL_REF))
  }
})

test('busy error keeps the stable overloaded identifier with localized model-busy messages', () => {
  assert.deepEqual(knownGatewayError('overloaded'), {
    code: 'overloaded',
    message: 'The model is currently busy. Please try again in a few seconds.',
  })
  assert.equal(errorText('The model is currently busy. Please try again in a few seconds.', 'en'),
    'The model is currently busy. Please try again in a few seconds.')
  assert.equal(errorText('The model is currently busy. Please try again in a few seconds.', 'ro'),
    'Modelul este ocupat momentan. Te rugăm să încerci din nou în câteva secunde.')
})

test('browser completion honors the approved 32-token server ceiling instead of submitting 128 (invalid_request regression)', () => {
  const limits = parseGatewayLimits({ maxOutputTokens: 32, defaultMaxTokens: 32, maxPrefixBytes: 512 })
  assert.deepEqual(limits, { maxOutputTokens: 32, defaultMaxTokens: 32, maxPrefixBytes: 512 })
  const limit = completionMaxNewTokensLimit(limits)
  assert.equal(limit, 32)
  const effective = {
    ...DEFAULT_COMPLETION_PARAMS,
    maxNewTokens: Math.min(Math.max(1, DEFAULT_COMPLETION_PARAMS.maxNewTokens), limit),
  }
  assert.equal(effective.maxNewTokens, 32)
  const request = buildCompletionRequest('ollama:rai-150m-base:latest', 'România este o țară situată în', effective)
  assert.equal((request.parameters as Record<string, unknown>).max_new_tokens, 32)
  const accepted = validateCompletionRequest(request, { maxOutputTokens: 32, defaultMaxTokens: 32 })
  assert.equal(accepted.params.maxTokens, 32)
  // The pre-fix browser payload used the client fallback 128 and was rejected by the server.
  const oldRequest = buildCompletionRequest('ollama:rai-150m-base:latest', 'România este o țară situată în', DEFAULT_COMPLETION_PARAMS)
  assert.throws(
    () => validateCompletionRequest(oldRequest, { maxOutputTokens: 32, defaultMaxTokens: 32 }),
    /parameters\.max_new_tokens must be an integer between 1 and 32/,
  )
  const presets = resolveTokenPresets(limits, null)
  assert.equal(presets.ceiling, 32)
  assert.ok(presets.options.every((option) => !option.enabled))
})

test('completion honors the 1,024-token server ceiling and smaller selectable presets', () => {
  const limits = parseGatewayLimits({ maxOutputTokens: 1024, defaultMaxTokens: 128, maxPrefixBytes: 512 })
  assert.deepEqual(limits, { maxOutputTokens: 1024, defaultMaxTokens: 128, maxPrefixBytes: 512 })
  assert.equal(completionMaxNewTokensLimit(limits), 1024)
  const presets = resolveTokenPresets(limits, null)
  assert.equal(presets.ceiling, 1024)
  assert.deepEqual(presets.options.map((option) => [option.value, option.enabled]), [
    [128, true], [256, true], [512, true], [1024, true],
  ])
  const chosen = { ...DEFAULT_COMPLETION_PARAMS, maxNewTokens: 1024 }
  const request = buildCompletionRequest('ollama:rai-150m-base:latest', 'România este o țară situată în', chosen)
  const parsed = validateCompletionRequest(request, { maxOutputTokens: 1024, defaultMaxTokens: 128 })
  assert.equal(parsed.params.maxTokens, 1024)
  const smaller = buildCompletionRequest('ollama:rai-150m-base:latest', 'România este o țară situată în', { ...DEFAULT_COMPLETION_PARAMS, maxNewTokens: 256 })
  assert.equal(validateCompletionRequest(smaller, { maxOutputTokens: 1024, defaultMaxTokens: 128 }).params.maxTokens, 256)
})
