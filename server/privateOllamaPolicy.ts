/** Shared by the gateway and the host relay. No request-controlled provider or path. */
export const MODEL = 'rai-robaselm-125m-q5:latest'
export const MODEL_DIGEST = 'cf2e8a114c8a95cb36a621339852d1de3f78dc9679369c195c7f6004d00ac783'
export const MODEL_REF = `ollama:${MODEL}`
export const SOCKET = '/run/rai-ollama/relay.sock'
export const MAX_PREFIX_BYTES = 512
export const MAX_OUTPUT = 128
export const REQUESTS_PER_MINUTE = 6
export const CONTEXT = 1024

export function validPrefix(text: unknown): text is string {
  return typeof text === 'string' && text.trim() !== '' && !/[\uD800-\uDFFF]/u.test(text) &&
    Buffer.byteLength(text) <= MAX_PREFIX_BYTES
}

export function validDigest(value: unknown): value is string {
  return value === MODEL_DIGEST
}
