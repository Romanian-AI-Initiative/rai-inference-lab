import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeLmStudioMetadata } from '../server/adapters/openaiCompatible.ts'
import { MAX_CONTEXT_TOKENS, parseStrictProviderJson } from '../server/adapters/strictJson.ts'
import {
  basicChatBody,
  makeConfig,
  mockOllamaDigest,
  postChat,
  readSse,
  startGateway,
  startOllamaMock,
  startOpenAiMock,
  type MockProvider,
} from './helpers.ts'

interface ErrorShape {
  error: { code: string; message: string; retryable: boolean }
}

async function expectRejectedEverywhere(
  provider: MockProvider,
  modelRef: string,
  expectedStatus: number,
  label: string,
): Promise<void> {
  const gateway = await startGateway(
    makeConfig([provider.config], { requireResidentModel: true }),
  )
  try {
    const chat = await postChat(gateway.baseUrl, basicChatBody(modelRef))
    assert.equal(chat.status, expectedStatus, `${label}: chat status`)
    const chatText = await chat.text()
    if (expectedStatus === 409) {
      assert.equal(
        (JSON.parse(chatText) as ErrorShape).error.code,
        'model_not_ready',
        `${label}: chat code`,
      )
    }
    const lab = await fetch(`${gateway.baseUrl}/api/lab/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelRef, prompt: 'Synthetic residency integrity probe' }),
    })
    assert.equal(lab.status, expectedStatus, `${label}: lab status`)
    const labText = await lab.text()
    if (expectedStatus === 409) {
      assert.equal(
        (JSON.parse(labText) as ErrorShape).error.code,
        'model_not_ready',
        `${label}: lab code`,
      )
    }
    assert.equal(provider.state.chatRequests.length, 0, `${label}: provider completion requests`)
  } finally {
    await gateway.close()
    await provider.close()
  }
}

async function expectAcceptedEverywhere(
  provider: MockProvider,
  modelRef: string,
  label: string,
): Promise<void> {
  const gateway = await startGateway(
    makeConfig([provider.config], { requireResidentModel: true }),
  )
  try {
    const chat = await postChat(gateway.baseUrl, basicChatBody(modelRef))
    assert.equal(chat.status, 200, `${label}: chat status`)
    await readSse(chat)
    const lab = await fetch(`${gateway.baseUrl}/api/lab/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelRef, prompt: 'Synthetic residency integrity probe' }),
    })
    assert.equal(lab.status, 200, `${label}: lab status`)
    await readSse(lab)
    assert.equal(provider.state.chatRequests.length, 2, `${label}: provider completion requests`)
  } finally {
    await gateway.close()
    await provider.close()
  }
}

function expectStrictJsonRejected(text: string): void {
  const result = parseStrictProviderJson(text)
  assert.equal(result.ok, false, `expected strict rejection: ${text}`)
}

function expectStrictJsonAccepted(text: string): unknown {
  const result = parseStrictProviderJson(text)
  if (!result.ok) throw new Error(`expected strict acceptance: ${text}: ${result.reason}`)
  return result.value
}

test('Strict JSON parser rejects duplicate keys (both orders), escaped duplicates, invalid context literals and unsafe values', () => {
  const duplicatePayloads = [
    '{"state":"loaded","state":"not-loaded"}',
    '{"state":"not-loaded","state":"loaded"}',
    '{"loaded_instances":[{"id":"m"}],"loaded_instances":[]}',
    '{"loaded_instances":[],"loaded_instances":[{"id":"m"}]}',
    '{"name":"alpha:latest","name":"alpha:latest"}',
    '{"details":{"context_length":1024,"context_length":4096}}',
    '{"a":1,"\\u0061":2}',
    '{"outer":{"duplicate":1,"duplicate":2}}',
  ]
  for (const payload of duplicatePayloads) expectStrictJsonRejected(payload)

  const invalidContextPayloads = [
    '{"context_length":4096.0}',
    '{"context_length":4096.0000000000001}',
    '{"context_length":4e3}',
    '{"max_context_length":1e30}',
    '{"loaded_context_length":0}',
    '{"loaded_context_length":-1}',
    '{"context_length":100000001}',
    '{"context_length":9007199254740992}',
    '{"config":{"context_length":4096.0}}',
    '{"config":{"context_length":100000001}}',
    '{"models":[{"details":{"context_length":4e3}}]}',
  ]
  for (const payload of invalidContextPayloads) expectStrictJsonRejected(payload)

  for (const payload of [
    '',
    '{',
    '{"a":1,}',
    '{"a":1} trailing',
    '{"a":Infinity}',
    '{"a":NaN}',
    '{"a":1e400}',
  ]) {
    expectStrictJsonRejected(payload)
  }

  assert.deepEqual(expectStrictJsonAccepted('{"context_length":4096}'), { context_length: 4096 })
  assert.deepEqual(expectStrictJsonAccepted('{"max_context_length":100000000}'), {
    max_context_length: 100000000,
  })
  assert.deepEqual(expectStrictJsonAccepted('{"loaded_context_length":1}'), {
    loaded_context_length: 1,
  })
  assert.deepEqual(
    expectStrictJsonAccepted('{"size_bytes":1e12,"ratio":1.5,"temperature":-0.5}'),
    { size_bytes: 1e12, ratio: 1.5, temperature: -0.5 },
  )
  const prototypePayload = '{"__proto__":{"polluted":true},"id":"m"}'
  const prototypeParsed = expectStrictJsonAccepted(prototypePayload) as Record<string, unknown>
  assert.equal(Object.getPrototypeOf(prototypeParsed), Object.prototype)
  assert.equal(Object.prototype.hasOwnProperty.call(prototypeParsed, '__proto__'), true)
  assert.equal(
    Object.prototype.hasOwnProperty.call(prototypeParsed, 'polluted'),
    false,
    'prototype pollution',
  )
  const leaked = parseStrictProviderJson('{"secret_marker_abc":1,"secret_marker_abc":2}')
  assert.equal(leaked.ok, false)
  if (!leaked.ok) assert.equal(leaked.reason.includes('secret_marker_abc'), false)
})

test('Duplicate LM Studio metadata members are rejected in both orders with zero Chat/Lab completions', async () => {
  const modelId = 'm-dup'
  const modelRef = `lmstudio:${modelId}`
  const v0Loaded = {
    id: modelId,
    state: 'loaded',
    max_context_length: 8192,
    loaded_context_length: 4096,
  }
  const v1Loaded = {
    key: modelId,
    loaded_instances: [{ id: modelId, engine: 'llama.cpp', config: { context_length: 4096 } }],
    max_context_length: 8192,
  }
  const loadedInstance = `{"id":"${modelId}","config":{"context_length":4096}}`
  const variants: Array<Parameters<typeof startOpenAiMock>[0]> = [
    {
      models: [modelId],
      v0RawText: `{"data":[{"id":"${modelId}","state":"loaded","state":"not-loaded","max_context_length":8192,"loaded_context_length":4096}]}`,
      v1Models: [v1Loaded],
    },
    {
      models: [modelId],
      v0RawText: `{"data":[{"id":"${modelId}","state":"not-loaded","state":"loaded","max_context_length":8192,"loaded_context_length":4096}]}`,
      v1Models: [v1Loaded],
    },
    {
      models: [modelId],
      v0Models: [v0Loaded],
      v1RawText: `{"models":[{"key":"${modelId}","loaded_instances":[${loadedInstance}],"loaded_instances":[],"max_context_length":8192}]}`,
    },
    {
      models: [modelId],
      v0Models: [v0Loaded],
      v1RawText: `{"models":[{"key":"${modelId}","loaded_instances":[],"loaded_instances":[${loadedInstance}],"max_context_length":8192}]}`,
    },
    {
      models: [modelId],
      v0RawText: `{"data":[{"id":"${modelId}","state":"loaded","loaded_context_length":2048,"loaded_context_length":4096,"max_context_length":8192}]}`,
      v1Models: [v1Loaded],
    },
    {
      models: [modelId],
      v0RawText: `{"data":[{"id":"${modelId}","state":"loaded","loaded_context_length":4096,"loaded_context_length":2048,"max_context_length":8192}]}`,
      v1Models: [v1Loaded],
    },
    {
      models: [modelId],
      v0Models: [v0Loaded],
      v1RawText: `{"models":[{"key":"${modelId}","loaded_instances":[{"id":"${modelId}","config":{"context_length":2048,"context_length":4096}}],"max_context_length":8192}]}`,
    },
    {
      models: [modelId],
      v0Models: [v0Loaded],
      v1RawText: `{"models":[{"key":"${modelId}","loaded_instances":[{"id":"${modelId}","config":{"context_length":4096,"context_length":2048}}],"max_context_length":8192}]}`,
    },
    {
      models: [modelId],
      v0RawText: `{"data":[{"id":"${modelId}","state":"loaded","max_context_length":4096,"max_context_length":8192,"loaded_context_length":4096}]}`,
      v1Models: [v1Loaded],
    },
    {
      models: [modelId],
      v0RawText: `{"data":[{"id":"${modelId}","state":"loaded","max_context_length":8192,"max_context_length":4096,"loaded_context_length":4096}]}`,
      v1Models: [v1Loaded],
    },
  ]
  for (let index = 0; index < variants.length; index += 1) {
    const provider = await startOpenAiMock(variants[index])
    await expectRejectedEverywhere(provider, modelRef, 409, `lm duplicate variant ${index}`)
  }

  for (const modelsRawText of [
    `{"data":[{"id":"${modelId}","id":"${modelId}","object":"model"}]}`,
    `{"data":[{"id":"${modelId}","id":"other-model","object":"model"}]}`,
    `{"data":[{"id":"other-model","id":"${modelId}","object":"model"}]}`,
  ]) {
    const discoveryDuplicate = await startOpenAiMock({
      modelsRawText,
      v0Models: [v0Loaded],
      v1Models: [v1Loaded],
    })
    await expectRejectedEverywhere(discoveryDuplicate, modelRef, 502, 'lm discovery duplicate key')
  }
})

test('Duplicate Ollama metadata members are rejected in both orders with zero Chat/Lab completions', async () => {
  const name = 'mock-chat:latest'
  const modelRef = `ollama:${name}`
  const digest = mockOllamaDigest(name)
  const tags = { models: [{ name, digest, details: { context_length: 8192 } }] }
  const psVariants = [
    `{"models":[{"name":"${name}","name":"other:latest","digest":"${digest}","context_length":4096}]}`,
    `{"models":[{"name":"other:latest","name":"${name}","digest":"${digest}","context_length":4096}]}`,
    `{"models":[{"name":"${name}","digest":"${digest}","context_length":2048,"context_length":4096}]}`,
    `{"models":[{"name":"${name}","digest":"${digest}","context_length":4096,"context_length":2048}]}`,
    `{"models":[{"name":"${name}","digest":"${digest}","digest":"${'f'.repeat(64)}","context_length":4096}]}`,
    `{"models":[{"name":"${name}","digest":"${'f'.repeat(64)}","digest":"${digest}","context_length":4096}]}`,
  ]
  for (let index = 0; index < psVariants.length; index += 1) {
    const provider = await startOllamaMock({
      models: [name],
      tagsRaw: tags,
      psRawText: psVariants[index],
    })
    await expectRejectedEverywhere(provider, modelRef, 409, `ollama ps duplicate variant ${index}`)
  }

  const tagVariants = [
    `{"models":[{"name":"${name}","name":"other:latest","digest":"${digest}","details":{"context_length":8192}}]}`,
    `{"models":[{"name":"other:latest","name":"${name}","digest":"${digest}","details":{"context_length":8192}}]}`,
    `{"models":[{"name":"${name}","digest":"${digest}","digest":"${'f'.repeat(64)}","details":{"context_length":8192}}]}`,
    `{"models":[{"name":"${name}","digest":"${'f'.repeat(64)}","digest":"${digest}","details":{"context_length":8192}}]}`,
    `{"models":[{"name":"${name}","digest":"${digest}","details":{"context_length":1024,"context_length":8192}}]}`,
    `{"models":[{"name":"${name}","digest":"${digest}","details":{"context_length":8192,"context_length":1024}}]}`,
  ]
  for (let index = 0; index < tagVariants.length; index += 1) {
    const provider = await startOllamaMock({
      models: [name],
      tagsRawText: tagVariants[index],
      psRaw: {
        models: [{ name, model: name, digest, context_length: 4096 }],
      },
    })
    await expectRejectedEverywhere(
      provider,
      modelRef,
      502,
      `ollama tags duplicate variant ${index}`,
    )
  }
})

test('Ollama conflicting, missing or malformed artifact digests fail closed with zero completions; matching digests stay positive', async () => {
  const name = 'mock-chat:latest'
  const modelRef = `ollama:${name}`
  const digestA = 'a'.repeat(64)
  const digestB = 'b'.repeat(64)
  const tagsFor = (digest?: string | null): string => {
    const digestField = digest === undefined ? '' : `,"digest":"${digest}"`
    return `{"models":[{"name":"${name}"${digestField},"details":{"context_length":8192}}]}`
  }
  const psFor = (digest?: string | null): string => {
    const digestField = digest === undefined ? '' : `,"digest":"${digest}"`
    return `{"models":[{"name":"${name}","model":"${name}"${digestField},"context_length":4096}]}`
  }

  const rejected: Array<{ label: string; tags: string; ps: string; status: number }> = [
    { label: 'conflicting digests tags A ps B', tags: tagsFor(digestA), ps: psFor(digestB), status: 409 },
    { label: 'conflicting digests tags B ps A', tags: tagsFor(digestB), ps: psFor(digestA), status: 409 },
    { label: 'missing tags digest', tags: tagsFor(), ps: psFor(digestA), status: 409 },
    { label: 'missing ps digest', tags: tagsFor(digestA), ps: psFor(), status: 409 },
    { label: 'malformed tags digest length', tags: tagsFor('abc'), ps: psFor(digestA), status: 502 },
    { label: 'malformed tags digest non-hex', tags: tagsFor('z'.repeat(64)), ps: psFor(digestA), status: 502 },
    { label: 'uppercase tags digest', tags: tagsFor('A'.repeat(64)), ps: psFor(digestA), status: 502 },
    { label: 'malformed ps digest', tags: tagsFor(digestA), ps: psFor('not-a-digest'), status: 409 },
    { label: 'uppercase ps digest', tags: tagsFor(digestA), ps: psFor('A'.repeat(64)), status: 409 },
    { label: 'empty tags digest', tags: tagsFor(''), ps: psFor(digestA), status: 502 },
    { label: 'empty ps digest', tags: tagsFor(digestA), ps: psFor(''), status: 409 },
  ]
  for (const variant of rejected) {
    const provider = await startOllamaMock({
      models: [name],
      tagsRawText: variant.tags,
      psRawText: variant.ps,
    })
    await expectRejectedEverywhere(provider, modelRef, variant.status, variant.label)
  }

  const positive = await startOllamaMock({
    models: [name],
    tagsRawText: tagsFor(digestA),
    psRawText: psFor(digestA),
  })
  await expectAcceptedEverywhere(positive, modelRef, 'ollama matching digest positive')

  const helperPositive = await startOllamaMock({
    models: [name],
    psModels: [{ name, context_length: 4096 }],
  })
  await expectAcceptedEverywhere(helperPositive, modelRef, 'ollama helper digest positive')
})

test('LM Studio non-integral, scientific, unbounded and unsafe context values reject before fallback; valid values stay positive', async () => {
  const modelId = 'm-bounds'
  const modelRef = `lmstudio:${modelId}`
  const v0Loaded = {
    id: modelId,
    state: 'loaded',
    max_context_length: 8192,
    loaded_context_length: 4096,
  }
  const v1Loaded = {
    key: modelId,
    loaded_instances: [{ id: modelId, engine: 'llama.cpp', config: { context_length: 4096 } }],
    max_context_length: 8192,
  }
  const variants: Array<{ label: string; options: Parameters<typeof startOpenAiMock>[0] }> = [
    {
      label: 'v0 raw fraction that rounds to 4096',
      options: {
        models: [modelId],
        v0RawText: `{"data":[{"id":"${modelId}","state":"loaded","max_context_length":8192,"loaded_context_length":4096.0000000000001}]}`,
        v1Models: [v1Loaded],
      },
    },
    {
      label: 'v0 raw 1e30 context',
      options: {
        models: [modelId],
        v0RawText: `{"data":[{"id":"${modelId}","state":"loaded","max_context_length":1e30,"loaded_context_length":4096}]}`,
        v1Models: [v1Loaded],
      },
    },
    {
      label: 'v0 object 1e30 context',
      options: {
        models: [modelId],
        v0Models: [{ ...v0Loaded, loaded_context_length: 1e30 }],
        v1Models: [v1Loaded],
      },
    },
    {
      label: 'v0 object above context bound',
      options: {
        models: [modelId],
        v0Models: [{ ...v0Loaded, loaded_context_length: MAX_CONTEXT_TOKENS + 1 }],
        v1Models: [v1Loaded],
      },
    },
    {
      label: 'v1 raw scientific max context',
      options: {
        models: [modelId],
        v0Models: [v0Loaded],
        v1RawText: `{"models":[{"key":"${modelId}","loaded_instances":[{"id":"${modelId}","config":{"context_length":4096}}],"max_context_length":1e30}]}`,
      },
    },
    {
      label: 'v1 raw fractional max context',
      options: {
        models: [modelId],
        v0Models: [v0Loaded],
        v1RawText: `{"models":[{"key":"${modelId}","loaded_instances":[{"id":"${modelId}","config":{"context_length":4096}}],"max_context_length":8192.0}]}`,
      },
    },
    {
      label: 'v1 object above context bound',
      options: {
        models: [modelId],
        v0Models: [v0Loaded],
        v1Models: [
          {
            ...v1Loaded,
            loaded_instances: [
              { id: modelId, engine: 'llama.cpp', config: { context_length: MAX_CONTEXT_TOKENS + 1 } },
            ],
          },
        ],
      },
    },
  ]
  for (const variant of variants) {
    const provider = await startOpenAiMock(variant.options)
    await expectRejectedEverywhere(provider, modelRef, 409, variant.label)
  }

  const positive = await startOpenAiMock({ models: [modelId], v0Models: [v0Loaded], v1Models: [v1Loaded] })
  await expectAcceptedEverywhere(positive, modelRef, 'lm valid context positive')
})

test('Direct LM Studio merge bounds reject non-safe, non-finite and out-of-range context values', () => {
  const modelId = 'm-direct'
  const v0 = {
    id: modelId,
    state: 'loaded',
    max_context_length: 8192,
    loaded_context_length: 4096,
  }
  const v1 = {
    key: modelId,
    loaded_instances: [{ id: modelId, engine: 'llama.cpp', config: { context_length: 4096 } }],
    max_context_length: 8192,
  }
  const valid = mergeLmStudioMetadata(v0, v1, modelId)
  assert.equal(valid.metadata.resident, true)
  assert.equal(valid.metadata.loadedContextLength, 4096)
  assert.equal(valid.metadata.maxContextLength, 8192)

  const invalidValues: unknown[] = [
    1e30,
    MAX_CONTEXT_TOKENS + 1,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER + 1,
    Infinity,
    Number.NaN,
    0,
    -1,
    4096.5,
  ]
  for (const invalid of invalidValues) {
    const v0LoadedBad = mergeLmStudioMetadata(
      { ...v0, loaded_context_length: invalid },
      v1,
      modelId,
    )
    assert.equal(v0LoadedBad.metadata.resident, null, `v0 loaded ${String(invalid)}`)
    const v0MaxBad = mergeLmStudioMetadata({ ...v0, max_context_length: invalid }, v1, modelId)
    assert.equal(v0MaxBad.metadata.resident, null, `v0 max ${String(invalid)}`)
    const v1MaxBad = mergeLmStudioMetadata(v0, { ...v1, max_context_length: invalid }, modelId)
    assert.equal(v1MaxBad.metadata.resident, null, `v1 max ${String(invalid)}`)
    const v1InstanceBad = mergeLmStudioMetadata(
      v0,
      {
        ...v1,
        loaded_instances: [{ id: modelId, engine: 'llama.cpp', config: { context_length: invalid } }],
      },
      modelId,
    )
    assert.equal(v1InstanceBad.metadata.resident, null, `v1 instance ${String(invalid)}`)
  }
})

test('Ollama context precision/bounds fail closed in metadata with zero Chat/Lab completions', async () => {
  const name = 'mock-chat:latest'
  const modelRef = `ollama:${name}`
  const digest = mockOllamaDigest(name)
  const tagsFor = (context: string): string =>
    `{"models":[{"name":"${name}","digest":"${digest}","details":{"context_length":${context}}}]}`
  const psFor = (context: string): string =>
    `{"models":[{"name":"${name}","model":"${name}","digest":"${digest}","context_length":${context}}]}`
  const validTags = tagsFor('8192')

  const psVariants = [
    '4096.0000000000001',
    '4e3',
    '1e30',
    '0',
    '-1',
    String(MAX_CONTEXT_TOKENS + 1),
    '9007199254740992',
  ]
  for (const context of psVariants) {
    const provider = await startOllamaMock({
      models: [name],
      tagsRawText: validTags,
      psRawText: psFor(context),
    })
    await expectRejectedEverywhere(provider, modelRef, 409, `ollama ps context ${context}`)
  }

  const tagContextVariants = [
    '8192.0000000000001',
    '8e3',
    '1e30',
    '0',
    String(MAX_CONTEXT_TOKENS + 1),
  ]
  for (const context of tagContextVariants) {
    const provider = await startOllamaMock({
      models: [name],
      tagsRawText: tagsFor(context),
      psRawText: psFor('4096'),
    })
    await expectRejectedEverywhere(provider, modelRef, 502, `ollama tag context ${context}`)
  }

 // Positive boundary: the maximum permitted context value is accepted.
  const boundary = await startOllamaMock({
    models: [name],
    tagsRawText: tagsFor(String(MAX_CONTEXT_TOKENS)),
    psRawText: psFor(String(MAX_CONTEXT_TOKENS)),
  })
  await expectAcceptedEverywhere(boundary, modelRef, 'ollama max context boundary positive')
})

for (const reverse of [true, false]) {
  test(`Astra strict residency rejects cross-model instance ownership, reversed=${reverse}`, async () => {
    const rows = ['m', 'sibling'].map(key => ({ key, loaded_instances: [{ id: 'm' }] }))
    await expectRejectedEverywhere(await startOpenAiMock({ models: ['m', 'sibling'],
      v1Models: reverse ? rows.reverse() : rows }), 'lmstudio:m', 409, 'ownership')
  })
}
for (const optional of [true, false]) {
  test(`Astra strict residency rejects invalid UTF-8 before JSON, optional=${optional}`, async () => {
    const invalid = (start: string, end: string) => Buffer.concat([Buffer.from(start), Buffer.from([0xff]), Buffer.from(end)])
    await expectRejectedEverywhere(await startOpenAiMock({ models: ['m'],
      modelsRawText: optional ? undefined : invalid('{"data":[{"id":"m","name":"', '"}]}'),
      v0Models: [{ id: 'm', state: 'loaded' }],
      v1RawText: optional ? invalid('{"models":[{"key":"m","loaded_instances":[{"id":"m","engine":"', '"}]}]}') : undefined,
    }), 'lmstudio:m', optional ? 409 : 502, 'invalid encoding')
  })
}
test('Astra strict residency allows distinct instance owners', async () => {
  await expectAcceptedEverywhere(await startOpenAiMock({ models: ['m', 'sibling'],
    v1Models: ['m', 'sibling'].map(key => ({ key, loaded_instances: [{ id: key }] })),
  }), 'lmstudio:m', 'unique owners')
})
