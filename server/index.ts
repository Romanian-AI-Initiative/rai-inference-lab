import { GATEWAY_HOST, loadConfigFromEnv, type GatewayConfig } from './config.ts'
import { createGateway } from './gateway.ts'

function main(): void {
  let config: GatewayConfig
  try {
    config = loadConfigFromEnv(process.env)
  } catch {
    console.error('[gateway] invalid configuration; check deployment settings.')
    process.exitCode = 1
    return
  }

  const server = createGateway(config)

  server.on('error', (error: NodeJS.ErrnoException) => {
    console.error(`[gateway] failed to start: ${error.code ?? error.message}`)
    process.exitCode = 1
  })

  server.listen(config.port, GATEWAY_HOST, () => {
    const providers = config.privateOllama ? 'private Ollama' : config.cpuEnabled ? 'cpu' : config.providers.map((provider) => `${provider.id}=${provider.baseUrl}`).join(', ') || 'none'
    console.log(`[gateway] listening on http://127.0.0.1:${config.port}`)
    console.log(`[gateway] inference=${config.inferenceEnabled ? 'enabled' : 'disabled (default)'} providers: ${providers}`)
    console.log('[gateway] read-only endpoints: GET /api/health, GET /api/models, GET /api/settings, GET /api/benchmarks, GET /api/runs')
  })

  const shutdown = (): void => {
    console.log('[gateway] shutting down')
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(1), 3000).unref()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main()
