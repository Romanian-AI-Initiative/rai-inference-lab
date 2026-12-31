import { createConnection } from 'node:net'
import { GatewayError } from '../errors.ts'
import { parseStreamFrame } from './shared.ts'
import { MAX_PRIVATE_STREAM_BYTES } from '../privateOllamaPolicy.ts'

// One request per Unix socket. The local path is never taken from environment or HTTP.
export async function* exchange(path: string, payload: object, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const socket = createConnection({ path, signal })
  try {
    socket.write(JSON.stringify(payload) + '\n')
    let buffer = ''
    let bytes = 0
    const decoder = new TextDecoder('utf-8', { fatal: true })
    for await (const chunk of socket) {
      bytes += chunk.length
      if (bytes > MAX_PRIVATE_STREAM_BYTES) throw new GatewayError('malformed_stream', 'Oversized private response.')
      buffer += decoder.decode(chunk, { stream: true })
      let end: number
      while ((end = buffer.indexOf('\n')) >= 0) {
        yield parseStreamFrame(buffer.slice(0, end))
        buffer = buffer.slice(end + 1)
      }
    }
    throw new GatewayError('upstream_disconnected', 'Private response ended prematurely.')
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof GatewayError) throw error
    throw new GatewayError('backend_unreachable', 'Private service unavailable.')
  } finally {
    socket.destroy()
  }
}
