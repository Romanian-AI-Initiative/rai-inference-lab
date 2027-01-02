import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { performance } from 'node:perf_hooks'
import { TOOL_GUARD_ROUTES } from '../src/lib/toolGuard.ts'
import { PrivateOllamaAdapter } from './adapters/privateOllama.ts'
import { MemberQuota } from './memberQuota.ts'
import { MAX_PREFIX_BYTES, RAI_150M_MODEL_REF, validPrefix } from './privateOllamaPolicy.ts'
import { CpuAdapter, CPU_MODEL } from './adapters/cpu.ts'
import { createAdapters } from './adapters/registry.ts'
import { createGitHubAuthClient, type GitHubAuthClient } from './auth/github.ts'
import { AuthService } from './auth/service.ts'
import { normaliseModelMetadata } from './adapters/shared.ts'
import type { AdapterModelCapabilities, AdapterModelInfo, AdapterModelMetadata, AdapterStreamEvent, InferenceAdapter } from './adapters/types.ts'
import { GATEWAY_VERSION, type GatewayConfig } from './config.ts'
import { GatewayError, isAbortError, type GatewayErrorCode } from './errors.ts'
import { readJsonBody, sendJson, SSE_HEADERS, writeSse } from './http.ts'
import { buildTelemetry, type GpuAdapterMemorySample, type TelemetryBundle } from './telemetry.ts'
import { compareRuns } from './comparison.ts'
import {
  buildRunRecord,
  captureHardwareSnapshot,
  detectGitCommit,
  type RunRecord,
} from './runRecord.ts'
import { resolveDefaultRunDataDir, RunRecordStore } from './runStore.ts'
import { createWindowsGpuMemorySampler, type GpuMemorySampler } from './gpuMemory.ts'
import { validateChatRequest, validateCompletionRequest, validateLabRequest, type NormalisedChatRequest } from './validation.ts'
import { MODEL_CATALOGUE } from './modelCatalogue.ts'
import { buildSettingsPayload } from './settings.ts'
import {
  BenchmarkRequestError,
  buildBenchmarkPlanResponse,
  buildBenchmarkSuitePayload,
  validateBenchmarkPlanRequest,
} from './benchmarkService.ts'
import {
  buildReportArtifact,
  ReportRequestError,
  validateReportRequest,
  type ReportArtifact,
  type ReportFormat,
} from './reportService.ts'
import { handleToolGuardProbe, handleToolGuardValidate } from './toolGuard.ts'

export interface GatewayDependencies {
  adapters?: InferenceAdapter[]
  logger?: (line: string) => void
  now?: () => number
 /** Test seam: overrides the default sampler factory. */
  gpuMemorySamplerFactory?: () => GpuMemorySampler | null
 /** Test seam: injects a run record store (null disables persistence). */
  runStore?: RunRecordStore | null
 /** Test seam: overrides report artifact generation (defaults to the sanitised export pipeline). */
  reportArtifactBuilder?: (
    records: readonly RunRecord[],
    format: ReportFormat,
    generatedAt?: string,
  ) => ReportArtifact
 /** Test seam: injects the GitHub OAuth client used in github/github-basic modes. */
  githubAuthClient?: GitHubAuthClient
 /** Test seam: wall-clock for OAuth state/session expiry (defaults to Date.now). */
  authNow?: () => number
}

interface ProviderHealth {
  id: string
  reachable: boolean
  latencyMs?: number
  error?: string
  generationAllowed?: boolean
  modelAvailable?: boolean
  revision?: string | null
}

interface DiscoveredProvider {
  id: string
  status: 'ok' | 'unavailable'
  error?: string
}

interface PublicModel {
  id: string
  label: string
  provider: string
  capabilities: AdapterModelCapabilities
  availability: AdapterModelInfo['availability']
  resident: AdapterModelMetadata['resident']
  loadedContextLength: AdapterModelMetadata['loadedContextLength']
  maxContextLength: AdapterModelMetadata['maxContextLength']
  quantisation: AdapterModelMetadata['quantisation']
  engine: AdapterModelMetadata['engine']
  reasoning: AdapterModelMetadata['reasoning']
  providerVersion: AdapterModelMetadata['providerVersion']
}

const LOOPBACK_HOST_PATTERN = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i

/**
 * Host header hardening: the hostname must be loopback and the port must match
 * the actual bound socket port, the configured gateway port, or a port from the
 * explicit allowed-origin list (the Vite dev/preview proxy forwards the
 * browser's original Host header). Arbitrary loopback ports are rejected.
 */
function allowedHostPorts(config: GatewayConfig, req: IncomingMessage): Set<number> {
  const ports = new Set<number>()
  ports.add(config.port)
  const socketPort = req.socket.localPort
  if (typeof socketPort === 'number' && Number.isInteger(socketPort) && socketPort > 0) {
    ports.add(socketPort)
  }
  for (const origin of config.allowedOrigins) {
    try {
      const url = new URL(origin)
      if (url.port !== '' && /^\d+$/.test(url.port)) ports.add(Number(url.port))
    } catch {
 /* allowed origins are validated at configuration load */
    }
  }
  return ports
}

function isAllowedHostHeader(hostHeader: string | undefined, allowedPorts: ReadonlySet<number>): boolean {
  if (typeof hostHeader !== 'string') return false
  const match = LOOPBACK_HOST_PATTERN.exec(hostHeader.trim())
  if (match === null) return false
  const portText = match[2]
  if (portText === undefined) return false
  const port = Number(portText)
  return Number.isInteger(port) && port >= 1 && port <= 65535 && allowedPorts.has(port)
}

function errorCodeFrom(error: unknown): GatewayErrorCode {
  if (error instanceof GatewayError) return error.code
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout'
  return 'backend_unreachable'
}

function roundMs(value: number): number {
  return Math.round(value * 10) / 10
}

export function createGateway(config: GatewayConfig, deps: GatewayDependencies = {}): Server {
  if (config.privateOllama && !config.auth) throw new Error('GitHub authentication required.')
  const quota = new MemberQuota()
  const adapters =
    deps.adapters ?? (config.privateOllama ? [new PrivateOllamaAdapter()] : config.cpuEnabled ? [new CpuAdapter()] :
    createAdapters(config.providers, {
      lmstudioReasoningOffModels: config.lmstudioReasoningOffModels,
    }))
  const logger = deps.logger ?? ((line: string) => console.log(line))
  const now = deps.now ?? (() => performance.now())
  const authService =
    config.auth !== null
      ? new AuthService(config.auth, {
          githubClient: deps.githubAuthClient ?? createGitHubAuthClient(),
          now: deps.authNow,
          logger,
        })
      : null
  const gpuMemorySamplerFactory =
    deps.gpuMemorySamplerFactory ??
    (() => (config.gpuMemorySamplerEnabled ? createWindowsGpuMemorySampler() : null))
  const validationLimits = {
    maxOutputTokens: config.maxOutputTokens,
    defaultMaxTokens: config.defaultMaxTokens,
  }
  const runStore =
    deps.runStore !== undefined
      ? deps.runStore
      : config.recordRuns
        ? new RunRecordStore(config.runDataDir ?? resolveDefaultRunDataDir())
        : null
  const hardwareSnapshot = captureHardwareSnapshot()
  const gitCommit = detectGitCommit()
  const nodeVersion = process.version
  let activeRuns = 0
  const reportArtifactBuilder = deps.reportArtifactBuilder ?? buildReportArtifact

  async function probeHealth(adapter: InferenceAdapter): Promise<ProviderHealth> {
    const startedAt = now()
    try {
      if (adapter instanceof PrivateOllamaAdapter) {
        const info = await adapter.discover(AbortSignal.timeout(config.discoveryTimeoutMs))
        const preferredRef = config.allowedModels?.find((ref) => ref === RAI_150M_MODEL_REF) ??
          config.allowedModels?.[0] ?? RAI_150M_MODEL_REF
        const preferredRaw = preferredRef.startsWith('ollama:') ? preferredRef.slice('ollama:'.length) : null
        const preferredModel = info.models.find((model) => model.id === preferredRaw) ?? info.models[0]
        return { id: adapter.id, reachable: true, latencyMs: roundMs(now() - startedAt),
          revision: preferredModel?.revision ?? null, generationAllowed: info.enabled, modelAvailable: info.models.length > 0 }
      }
      await adapter.health(AbortSignal.timeout(config.discoveryTimeoutMs))
      return { id: adapter.id, reachable: true, latencyMs: roundMs(now() - startedAt) }
    } catch (error) {
      return { id: adapter.id, reachable: false, error: errorCodeFrom(error) }
    }
  }

  async function discoverProviderModels(
    adapter: InferenceAdapter,
  ): Promise<{ provider: DiscoveredProvider; models: PublicModel[] }> {
    try {
      const discovered = await adapter.listModels(AbortSignal.timeout(config.discoveryTimeoutMs))
      const allowed = config.allowedModels
      const visible =
        allowed === null
          ? discovered
          : discovered.filter((model) => allowed.includes(`${adapter.id}:${model.id}`))
      return {
        provider: { id: adapter.id, status: 'ok' },
        models: visible.map((model) => {
          const metadata = normaliseModelMetadata(model.metadata)
          return {
            id: `${adapter.id}:${model.id}`,
            label: model.label ?? model.id,
            provider: adapter.id,
            capabilities: model.capabilities,
            availability: model.availability,
            resident: metadata.resident,
            loadedContextLength: metadata.loadedContextLength,
            maxContextLength: metadata.maxContextLength,
            quantisation: metadata.quantisation,
            engine: metadata.engine,
            reasoning: metadata.reasoning,
            providerVersion: metadata.providerVersion,
            revision: typeof model.revision === 'string' && model.revision.trim() !== '' ? model.revision : null,
          }
        }),
      }
    } catch (error) {
      return {
        provider: { id: adapter.id, status: 'unavailable', error: errorCodeFrom(error) },
        models: [],
      }
    }
  }

  async function handleHealth(res: ServerResponse, cors: Record<string, string>): Promise<void> {
    const providers = await Promise.all(adapters.map((adapter) => probeHealth(adapter)))
    const offline = providers.length === 0 || providers.every((provider) => !provider.reachable)
    sendJson(
      res,
      200,
      {
        ok: true,
        service: 'rai-inference-gateway',
        version: GATEWAY_VERSION,
        inferenceEnabled: config.inferenceEnabled && (!config.privateOllama || providers[0]?.generationAllowed === true),
        requireResidentModel: config.requireResidentModel,
        ...(config.privateOllama ? {
          defaultCompletionModel: config.allowedModels?.includes(RAI_150M_MODEL_REF) ? RAI_150M_MODEL_REF : null,
        } : {}),
        limits: {
          ...(config.privateOllama ? { maxPrefixBytes: MAX_PREFIX_BYTES } : {}),
          maxOutputTokens: config.maxOutputTokens,
          defaultMaxTokens: config.defaultMaxTokens,
        },
        offline,
        providers: providers.map(({ id, reachable, latencyMs, error }) => ({ id, reachable, latencyMs, error })),
        checkedAt: new Date().toISOString(),
      },
      cors,
    )
  }

  async function handleModels(res: ServerResponse, cors: Record<string, string>): Promise<void> {
    const results = await Promise.all(adapters.map((adapter) => discoverProviderModels(adapter)))
    sendJson(
      res,
      200,
      {
        models: results.flatMap((result) => result.models),
        providers: results.map((result) => result.provider),
        catalogue: results.some((r) => r.models.some((m) =>
          m.id === `cpu:${CPU_MODEL}` || m.id === RAI_150M_MODEL_REF)) ? [] : MODEL_CATALOGUE,
        fetchedAt: new Date().toISOString(),
      },
      cors,
    )
  }

  async function handleInference(
    req: IncomingMessage,
    res: ServerResponse,
    cors: Record<string, string>,
    kind: 'chat' | 'lab' | 'completion',
    memberId: number | undefined,
  ): Promise<void> {
    const contentType = req.headers['content-type']
    if (
      typeof contentType !== 'string' ||
      !/^application\/json(?:\s*;|$)/i.test(contentType.trim())
    ) {
      throw new GatewayError('unsupported_media_type', 'Content-Type must be application/json.')
    }
    const declared = req.headers['content-length']
    if (declared !== undefined && Number.isFinite(Number(declared)) && Number(declared) > config.maxBodyBytes) {
      req.resume()
      throw new GatewayError('payload_too_large', `Request body must not exceed ${config.maxBodyBytes} bytes.`)
    }
    if (!config.inferenceEnabled) {
      throw new GatewayError(
        'inference_disabled',
        'Live inference is disabled. Set RAI_GATEWAY_ENABLE_INFERENCE=true only after explicit operator approval.',
      )
    }

    const body = await readJsonBody(req, config.maxBodyBytes, kind === 'completion')
    let modelRef: string
    let params: NormalisedChatRequest['params']
    let messages: NormalisedChatRequest['messages'] | null = null
    let completionPrompt: string | null = null
    if (kind === 'completion') {
      const request = validateCompletionRequest(body, validationLimits)
      modelRef = request.model
      params = request.params
      completionPrompt = request.prompt
    } else {
      const request = kind === 'chat'
        ? validateChatRequest(body, validationLimits)
        : validateLabRequest(body, validationLimits)
      modelRef = request.model
      params = request.params
      messages = request.messages
    }
    if (config.allowedModels !== null && !config.allowedModels.includes(modelRef)) {
      throw new GatewayError('model_not_found', 'The requested model is not available.')
    }

    if (config.privateOllama) {
      if (memberId === undefined) throw new GatewayError('unauthenticated', 'Sign in is required.')
      if (kind !== 'completion') throw new GatewayError('capability_mismatch', 'Completion only.')
      if (!validPrefix(completionPrompt)) throw new GatewayError('payload_too_large', 'Private prefix exceeds 512 UTF-8 bytes.')
      quota.take(memberId, now())
      if (activeRuns >= 1) throw new GatewayError('overloaded', 'Gateway busy.')
    }
    const separator = modelRef.indexOf(':')
    const providerId = modelRef.slice(0, separator)
    const rawModelId = modelRef.slice(separator + 1)
    const adapter = adapters.find((candidate) => candidate.id === providerId)
    if (adapter === undefined) {
      throw new GatewayError('model_not_found', 'The requested model is not available.')
    }

 // Model must have been discovered through read-only listing; this never loads it.
    let discovered: AdapterModelInfo[]
    try {
      discovered = await adapter.listModels(AbortSignal.timeout(config.discoveryTimeoutMs))
    } catch (error) {
      const code = errorCodeFrom(error)
      throw new GatewayError(code, 'The provider could not be reached for model verification.', {
        retryable: code === 'timeout' || code === 'backend_unreachable' || code === 'upstream_http_error',
      })
    }
    const discoveredModel = discovered.find((model) => model.id === rawModelId)
    if (discoveredModel === undefined) {
      throw new GatewayError('model_not_found', 'The requested model is not available.')
    }
    if (kind === 'completion') {
      if (
        discoveredModel.capabilities.streaming !== true ||
        discoveredModel.capabilities.textCompletion !== true ||
        typeof adapter.streamCompletion !== 'function'
      ) {
        throw new GatewayError(
          'capability_mismatch',
          'The requested model does not support text completion.',
        )
      }
    } else if (discoveredModel.capabilities.chat !== true) {
      throw new GatewayError(
        'capability_mismatch',
        'The requested model does not support chat inference.',
      )
    }
    const modelMetadata = normaliseModelMetadata(discoveredModel.metadata)
    const modelRevision =
      typeof discoveredModel.revision === 'string' && discoveredModel.revision.trim() !== ''
        ? discoveredModel.revision
        : null
    if (config.requireResidentModel) {
 // Fail-closed residency requirement (default off): requires structurally
 // valid provider metadata that positively identifies a matching loaded
 // instance. The gateway itself never loads or unloads models, but this
 // metadata check cannot guarantee that a provider will never auto-load a
 // model on inference in every runtime; the operator loads models first.
      if (modelMetadata.resident !== true) {
        throw new GatewayError(
          'model_not_ready',
          'The requested model is not confirmed resident by a positively matched loaded provider instance. Load it in the provider first; the gateway never loads models.',
          { retryable: false },
        )
      }
    }

    if (activeRuns >= config.maxConcurrentRuns) {
      throw new GatewayError(
        'overloaded',
        'The gateway is already processing the maximum number of concurrent runs.',
      )
    }

    // A disconnect during asynchronous discovery predates the close listener.
    if (res.destroyed || req.socket.destroyed) return
    activeRuns += 1
    const runId = randomUUID()
    const controller = new AbortController()
    let clientClosed = false
    let gpuSampler: GpuMemorySampler | null = null
    let runStartedAt = 0
    let runStartedAtIso = ''
    let timeoutStage: 'first-token' | 'idle' | 'total' | null = null
    let firstDeltaAt: number | null = null
    let sawContent = false
    let visibleText = ''
    let recordWritten = false
    const reasoningMode: 'off' | 'provider-default' =
      adapter.id === 'lmstudio' && config.lmstudioReasoningOffModels.includes(rawModelId)
        ? 'off'
        : 'provider-default'
    const promptText = completionPrompt ?? (messages ?? []).map((message) => `${message.role}:${message.content}`).join('\n')

    const persistRunRecord = async (input: {
      error: { code: string; message: string; retryable: boolean } | null
      cancelled: boolean
      finishReason: string | null
      truncated: boolean
      outcome: 'final-answer' | 'no-final-answer' | null
      telemetry: TelemetryBundle | null
    }): Promise<void> => {
      if (runStore === null || recordWritten || runStartedAt === 0) return
      recordWritten = true
      try {
        const record: RunRecord = buildRunRecord({
          runId,
          recordedAt: new Date().toISOString(),
          startedAt: runStartedAtIso,
          completedAt: new Date().toISOString(),
          kind,
          error: input.error,
          cancelled: input.cancelled,
          finishReason: input.finishReason,
          truncated: input.truncated,
          outcome: input.outcome,
          provider: { id: adapter.id, version: modelMetadata.providerVersion },
          model: {
            id: modelRef,
            rawId: rawModelId,
            provider: adapter.id,
            quantisation: modelMetadata.quantisation,
            loadedContextLength: modelMetadata.loadedContextLength,
            maxContextLength: modelMetadata.maxContextLength,
            engine: modelMetadata.engine,
            providerVersion: modelMetadata.providerVersion,
            resident: modelMetadata.resident,
          },
          generation: {
            temperature: params.temperature,
            topP: params.topP,
            maxTokens: params.maxTokens,
            seed: params.seed ?? null,
            reasoning: reasoningMode,
          },
          limits: {
            maxOutputTokens: config.maxOutputTokens,
            defaultMaxTokens: config.defaultMaxTokens,
            requireResidentModel: config.requireResidentModel,
          },
          promptText,
          outputText: visibleText,
          includePromptText: config.includePromptsInRecords,
          telemetry: input.telemetry,
          hardware: hardwareSnapshot,
          software: { gatewayVersion: GATEWAY_VERSION, nodeVersion, gitCommit },
        })
        await runStore.append(record)
      } catch {
 // Persistence is best-effort and must never fail the streaming run.
        logger('run_record_write_failed')
      }
    }
    let totalTimer: ReturnType<typeof setTimeout> | undefined
    let firstTokenTimer: ReturnType<typeof setTimeout> | undefined
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let iterator: AsyncIterator<AdapterStreamEvent> | undefined

    const clearTimers = () => {
      if (totalTimer !== undefined) clearTimeout(totalTimer)
      if (firstTokenTimer !== undefined) clearTimeout(firstTokenTimer)
      if (idleTimer !== undefined) clearTimeout(idleTimer)
    }
    const onClose = () => {
      if (!res.writableEnded) {
        clientClosed = true
        controller.abort()
      }
    }
 // Registered before any await so a client disconnect during optional GPU
 // sampler startup is still observed and prevents upstream inference.
    res.on('close', onClose)

    try {
      try {
        gpuSampler = gpuMemorySamplerFactory()
        if (gpuSampler !== null) await gpuSampler.start()
      } catch {
        gpuSampler = null
      }
      if (clientClosed || res.destroyed) {
 // Client disconnected while the optional sampler collected its baseline.
        return
      }
      runStartedAt = now()
      runStartedAtIso = new Date().toISOString()
      totalTimer = setTimeout(() => {
        timeoutStage = 'total'
        controller.abort()
      }, config.totalTimeoutMs)
      firstTokenTimer = setTimeout(() => {
        timeoutStage = 'first-token'
        controller.abort()
      }, config.firstTokenTimeoutMs)

      const stream =
        kind === 'completion'
          ? adapter.streamCompletion!(
              { model: rawModelId, prompt: completionPrompt ?? '', params },
              { signal: controller.signal, runId },
            )
          : adapter.streamChat(
              { model: rawModelId, messages: messages ?? [], params },
              { signal: controller.signal, runId },
            )
      iterator = stream[Symbol.asyncIterator]()

      const startSse = () => {
        res.writeHead(200, { ...SSE_HEADERS, ...cors })
        writeSse(res, 'start', {
          runId,
          kind,
          provider: adapter.id,
          model: modelRef,
          revision: modelRevision,
          startedAt: new Date().toISOString(),
 // Effective request parameters (never prompts or message content).
          params: {
            temperature: params.temperature,
            topP: params.topP,
            maxTokens: params.maxTokens,
            ...(params.seed !== undefined ? { seed: params.seed } : {}),
          },
          reasoning: reasoningMode,
        })
      }

      while (true) {
        const step = await iterator.next()
        if (step.done === true) break
        if (clientClosed || res.destroyed) {
          throw new GatewayError('cancelled', 'The client cancelled the request.')
        }
        const event = step.value
        const resetIdleTimer = () => {
          if (idleTimer !== undefined) clearTimeout(idleTimer)
          idleTimer = setTimeout(() => {
            timeoutStage = 'idle'
            controller.abort()
          }, config.idleTimeoutMs)
        }
        if (event.type === 'reasoning') {
 // Reasoning activity is non-sensitive (boolean only). It counts as provider
 // activity for timeout purposes but never as visible answer content.
          if (!res.headersSent) startSse()
          if (firstTokenTimer !== undefined) {
            clearTimeout(firstTokenTimer)
            firstTokenTimer = undefined
          }
          writeSse(res, 'reasoning', { active: event.active })
          resetIdleTimer()
        } else if (event.type === 'delta') {
          if (!res.headersSent) startSse()
          if (firstDeltaAt === null) {
            firstDeltaAt = now()
            if (firstTokenTimer !== undefined) {
              clearTimeout(firstTokenTimer)
              firstTokenTimer = undefined
            }
          }
          if (event.text.trim() !== '') sawContent = true
          visibleText += event.text
          writeSse(res, 'delta', { text: event.text })
          resetIdleTimer()
        } else {
          if (!res.headersSent) startSse()
          if (firstTokenTimer !== undefined) clearTimeout(firstTokenTimer)
          if (idleTimer !== undefined) clearTimeout(idleTimer)
          let observedMemory: GpuAdapterMemorySample | null = null
          if (gpuSampler !== null) {
            try {
              observedMemory = await gpuSampler.stop()
            } catch {
              observedMemory = null
            }
            gpuSampler = null
          }
          const telemetry = buildTelemetry({
            startedAt: runStartedAt,
            firstDeltaAt,
            finishedAt: now(),
            provider: event.providerTelemetry,
            gpuAdapterMemory: observedMemory,
          })
          writeSse(res, 'telemetry', { telemetry })
          const doneOutcome = sawContent ? 'final-answer' : 'no-final-answer'
          writeSse(res, 'done', {
            finishReason: event.finishReason,
            truncated: event.finishReason === 'length',
            outcome: doneOutcome,
          })
          await persistRunRecord({
            error: null,
            cancelled: false,
            finishReason: event.finishReason,
            truncated: event.finishReason === 'length',
            outcome: doneOutcome,
            telemetry,
          })
          res.end()
          return
        }
      }
      throw new GatewayError('upstream_disconnected', 'Provider stream ended before completion.', {
        retryable: true,
      })
    } catch (error) {
      let gatewayError: GatewayError
      if (clientClosed) {
        gatewayError = new GatewayError('cancelled', 'The client cancelled the request.')
      } else if (timeoutStage !== null) {
        const message =
          timeoutStage === 'first-token'
            ? 'The provider did not produce a first token within the timeout.'
            : timeoutStage === 'idle'
              ? 'The provider stopped producing tokens within the idle timeout.'
              : 'The run exceeded the total time limit.'
        gatewayError = new GatewayError('timeout', message, { retryable: true })
      } else if (error instanceof GatewayError) {
        gatewayError = error
      } else if (isAbortError(error)) {
        gatewayError = new GatewayError('upstream_disconnected', 'Provider stream was interrupted.', {
          retryable: true,
        })
      } else {
        gatewayError = new GatewayError('internal_error', 'Unexpected gateway error.')
      }

      await persistRunRecord({
        error: {
          code: gatewayError.code,
          message: gatewayError.message,
          retryable: gatewayError.retryable,
        },
        cancelled: gatewayError.code === 'cancelled',
        finishReason: null,
        truncated: false,
        outcome: null,
        telemetry: null,
      })
      if (!res.headersSent) throw gatewayError
      if (!res.writableEnded && !res.destroyed) {
        writeSse(res, 'error', gatewayError.toBody())
        res.end()
      }
    } finally {
      clearTimers()
      res.off('close', onClose)
      if (gpuSampler !== null) {
        try {
          await gpuSampler.stop()
        } catch {
 /* sampler cleanup is best effort */
        }
        gpuSampler = null
      }
      activeRuns -= 1
      controller.abort()
      if (iterator !== undefined) {
        try {
          await iterator.return?.()
        } catch {
 /* iterator already closed */
        }
      }
    }
  }

  const RUN_STATUSES = ['completed', 'truncated', 'incomplete', 'no-answer', 'cancelled', 'failed'] as const
  const RUN_KINDS = ['chat', 'lab', 'completion', 'benchmark'] as const

  function parseRunsQuery(req: IncomingMessage): URL {
    try {
      return new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      throw new GatewayError('invalid_request', 'Malformed query string.')
    }
  }

  async function handleRunsList(req: IncomingMessage, res: ServerResponse, cors: Record<string, string>): Promise<void> {
    const url = parseRunsQuery(req)
    const status = url.searchParams.get('status') ?? undefined
    const model = url.searchParams.get('model') ?? undefined
    const kind = url.searchParams.get('kind') ?? undefined
    const limitRaw = url.searchParams.get('limit')
    if (status !== undefined && !(RUN_STATUSES as readonly string[]).includes(status)) {
      throw new GatewayError('invalid_request', `status must be one of: ${RUN_STATUSES.join(', ')}.`)
    }
    if (kind !== undefined && !(RUN_KINDS as readonly string[]).includes(kind)) {
      throw new GatewayError('invalid_request', `kind must be one of: ${RUN_KINDS.join(', ')}.`)
    }
    if (model !== undefined && (model.trim() === '' || model.length > 200)) {
      throw new GatewayError('invalid_request', 'model filter must be 1..200 characters.')
    }
    let limit: number | undefined
    if (limitRaw !== null) {
      if (!/^\d+$/.test(limitRaw)) {
        throw new GatewayError('invalid_request', 'limit must be an integer between 1 and 200.')
      }
      limit = Number(limitRaw)
      if (limit < 1 || limit > 200) {
        throw new GatewayError('invalid_request', 'limit must be an integer between 1 and 200.')
      }
    }
    if (runStore === null) {
      sendJson(res, 200, { schemaVersion: 1, recordingEnabled: false, runs: [], total: 0, errors: [] }, cors)
      return
    }
    const result = await runStore.list({ status, model, kind, limit })
    sendJson(
      res,
      200,
      {
        schemaVersion: 1,
        recordingEnabled: true,
        runs: result.records,
        total: result.total,
        errors: result.errors,
      },
      cors,
    )
  }

  async function handleRunDetail(pathname: string, res: ServerResponse, cors: Record<string, string>): Promise<void> {
    let runId: string
    try {
      runId = decodeURIComponent(pathname.slice('/api/runs/'.length))
    } catch {
      throw new GatewayError('invalid_request', 'Malformed run id.')
    }
    if (runId === '' || runId.length > 128) {
      throw new GatewayError('invalid_request', 'Malformed run id.')
    }
    if (runStore === null) throw new GatewayError('not_found', 'Run not found.')
    const record = await runStore.get(runId)
    if (record === null) throw new GatewayError('not_found', 'Run not found.')
    sendJson(res, 200, { schemaVersion: 1, run: record }, cors)
  }

  async function handleRunsCompare(req: IncomingMessage, res: ServerResponse, cors: Record<string, string>): Promise<void> {
    const url = parseRunsQuery(req)
    const ids = (url.searchParams.get('ids') ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '')
    if (ids.length === 0) {
      throw new GatewayError('invalid_request', 'ids query parameter is required (comma-separated run IDs).')
    }
    if (ids.length > 8) {
      throw new GatewayError('invalid_request', 'At most 8 runs can be compared at once.')
    }
    if (runStore === null) {
      throw new GatewayError('not_found', 'Run recording is disabled; no recorded runs are available.')
    }
    const records: RunRecord[] = []
    for (const id of ids) {
      const record = await runStore.get(id)
      if (record === null) throw new GatewayError('not_found', `Run not found: ${id}`)
      records.push(record)
    }
    sendJson(res, 200, { schemaVersion: 1, ...compareRuns(records) }, cors)
  }

  async function handleRunsClear(req: IncomingMessage, res: ServerResponse, cors: Record<string, string>): Promise<void> {
    const contentType = req.headers['content-type']
    if (
      typeof contentType !== 'string' ||
      !/^application\/json(?:\s*;|$)/i.test(contentType.trim())
    ) {
      throw new GatewayError('unsupported_media_type', 'Content-Type must be application/json.')
    }
    const body = await readJsonBody(req, config.maxBodyBytes)
    if (
      typeof body !== 'object' ||
      body === null ||
      Array.isArray(body) ||
      (body as Record<string, unknown>).confirm !== true ||
      Object.keys(body as Record<string, unknown>).some((key) => key !== 'confirm')
    ) {
      throw new GatewayError('invalid_request', 'Body must be {"confirm": true}.')
    }
    if (runStore === null) {
      sendJson(res, 200, { cleared: 0, recordingEnabled: false }, cors)
      return
    }
    const cleared = await runStore.clear()
    sendJson(res, 200, { cleared, recordingEnabled: true }, cors)
  }

  function requireJsonContentType(req: IncomingMessage): void {
    const contentType = req.headers['content-type']
    if (
      typeof contentType !== 'string' ||
      !/^application\/json(?:\s*;|$)/i.test(contentType.trim())
    ) {
      throw new GatewayError('unsupported_media_type', 'Content-Type must be application/json.')
    }
  }

  async function handleSettings(res: ServerResponse, cors: Record<string, string>, admin: boolean): Promise<void> {
    const providers = await Promise.all(adapters.map((adapter) => probeHealth(adapter)))
    const payload = buildSettingsPayload(config, providers, {
      admin,
      checkedAt: new Date().toISOString(),
      nodeVersion: process.version,
    })
    sendJson(res, 200, payload, cors)
  }

  function handleBenchmarkSuite(res: ServerResponse, cors: Record<string, string>): void {
    try {
      sendJson(res, 200, buildBenchmarkSuitePayload(), cors)
    } catch {
      throw new GatewayError('internal_error', 'The trusted benchmark corpus could not be loaded.')
    }
  }

  async function handleBenchmarkPlan(
    req: IncomingMessage,
    res: ServerResponse,
    cors: Record<string, string>,
  ): Promise<void> {
    requireJsonContentType(req)
    const body = await readJsonBody(req, config.maxBodyBytes)
    let planResponse
    try {
      const input = validateBenchmarkPlanRequest(body)
      planResponse = buildBenchmarkPlanResponse(input, {
        inferenceEnabled: config.inferenceEnabled,
        requireResidentModel: config.requireResidentModel,
      })
    } catch (error) {
      if (error instanceof BenchmarkRequestError) {
        throw new GatewayError('invalid_request', error.message)
      }
      if (error instanceof GatewayError) throw error
      throw new GatewayError('internal_error', 'The benchmark plan could not be created.')
    }
    sendJson(res, 200, planResponse, cors)
  }

  async function handleReportExport(
    req: IncomingMessage,
    res: ServerResponse,
    cors: Record<string, string>,
  ): Promise<void> {
    requireJsonContentType(req)
    const body = await readJsonBody(req, config.maxBodyBytes)
    let request
    try {
      request = validateReportRequest(body)
    } catch (error) {
      if (error instanceof ReportRequestError) {
        throw new GatewayError('invalid_request', error.message)
      }
      throw error
    }
    if (runStore === null) {
      throw new GatewayError('not_found', 'Run recording is disabled; no recorded runs are available.')
    }
    const records: RunRecord[] = []
    for (const runId of request.runIds) {
      const record = await runStore.get(runId)
      if (record === null) throw new GatewayError('not_found', `Run not found: ${runId}`)
      records.push(record)
    }
    let artifact: ReportArtifact
    try {
      artifact = reportArtifactBuilder(records, request.format)
    } catch {
      throw new GatewayError(
        'internal_error',
        request.format === 'pdf'
          ? 'PDF report generation failed. A local Chromium-based browser is required.'
          : 'Report generation failed.',
      )
    }
    if (res.headersSent || res.destroyed) return
    res.writeHead(200, {
      'Content-Type': artifact.mediaType,
      'Content-Length': String(artifact.content.length),
      'Content-Disposition': `attachment; filename="${artifact.filename}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      ...cors,
    })
    res.end(artifact.content)
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const startedAt = now()
    let errorCode: string | undefined
    const pathname = (req.url ?? '/').split('?')[0] || '/'
    res.on('finish', () => {
      const route = ['/api/chat', '/api/lab/run', '/api/completion'].includes(pathname) ? pathname : '[other]'
      const base = `${req.method ?? '-'} ${route} ${res.statusCode} ${Math.round(now() - startedAt)}ms`
      logger(errorCode === undefined ? base : `${base} error=${errorCode}`)
    })

    const cors: Record<string, string> = {}
    try {
      if (!isAllowedHostHeader(req.headers.host, allowedHostPorts(config, req))) {
        throw new GatewayError(
          'forbidden_host',
          'Host header must reference the loopback interface on an allowed port.',
        )
      }

      const rawOrigin = req.headers.origin
      if (rawOrigin !== undefined) {
        if (typeof rawOrigin !== 'string' || !config.allowedOrigins.includes(rawOrigin)) {
          throw new GatewayError('forbidden_origin', 'Origin is not allowed.')
        }
        cors['Access-Control-Allow-Origin'] = rawOrigin
        cors['Vary'] = 'Origin'
      }

      if (req.method === 'OPTIONS') {
        const headers: Record<string, string> = { ...cors }
        if (rawOrigin !== undefined) {
          headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS'
          headers['Access-Control-Allow-Headers'] = 'Content-Type'
          headers['Access-Control-Max-Age'] = '600'
        }
        res.writeHead(204, headers)
        res.end()
        return
      }

      if (pathname === '/api/internal/health') {
        if (req.method !== 'GET') {
          throw new GatewayError('method_not_allowed', 'Use GET for /api/internal/health.')
        }
        sendJson(res, 200, { ok: true, service: 'rai-inference-gateway' }, cors)
        return
      }

      let memberId: number | undefined
      let admin = false
      if (authService !== null) {
        if (pathname.startsWith('/api/auth/')) {
          const handled = await authService.handleRequest(req, res, pathname, cors)
          if (!handled) throw new GatewayError('not_found', 'Route not found.')
          return
        }
 // Every remaining API route requires a verified GitHub OAuth session in
 // github / github-basic modes. The check lives in the gateway itself, so it
 // cannot be bypassed by calling the loopback API directly.
        const member = await authService.authenticateRequest(req, res)
        memberId = member.githubUserId
        admin = member.role === 'admin'
      }

      if (pathname === '/api/health') {
        if (req.method !== 'GET') throw new GatewayError('method_not_allowed', 'Use GET for /api/health.')
        await handleHealth(res, cors)
        return
      }
      if (pathname === '/api/models') {
        if (req.method !== 'GET') throw new GatewayError('method_not_allowed', 'Use GET for /api/models.')
        await handleModels(res, cors)
        return
      }
      if (pathname === '/api/settings') {
        if (req.method !== 'GET') throw new GatewayError('method_not_allowed', 'Use GET for /api/settings.')
        await handleSettings(res, cors, admin)
        return
      }
      if (pathname === TOOL_GUARD_ROUTES.validate) {
        if (req.method !== 'POST') throw new GatewayError('method_not_allowed', `Use POST for ${TOOL_GUARD_ROUTES.validate}.`)
        await handleToolGuardValidate(req, res, cors, config)
        return
      }
      if (pathname === TOOL_GUARD_ROUTES.probe) {
        if (req.method !== 'POST') throw new GatewayError('method_not_allowed', `Use POST for ${TOOL_GUARD_ROUTES.probe}.`)
        await handleToolGuardProbe(req, res, cors, config)
        return
      }
      if (pathname === '/api/benchmarks') {
        if (req.method !== 'GET') throw new GatewayError('method_not_allowed', 'Use GET for /api/benchmarks.')
        handleBenchmarkSuite(res, cors)
        return
      }
      if (pathname === '/api/benchmarks/plan') {
        if (req.method !== 'POST') throw new GatewayError('method_not_allowed', 'Use POST for /api/benchmarks/plan.')
        await handleBenchmarkPlan(req, res, cors)
        return
      }
      if (pathname === '/api/reports/export') {
        if (req.method !== 'POST') throw new GatewayError('method_not_allowed', 'Use POST for /api/reports/export.')
        await handleReportExport(req, res, cors)
        return
      }
      if (pathname === '/api/runs') {
        if (req.method !== 'GET') throw new GatewayError('method_not_allowed', 'Use GET for /api/runs.')
        await handleRunsList(req, res, cors)
        return
      }
      if (pathname === '/api/runs/compare') {
        if (req.method !== 'GET') throw new GatewayError('method_not_allowed', 'Use GET for /api/runs/compare.')
        await handleRunsCompare(req, res, cors)
        return
      }
      if (pathname === '/api/runs/clear') {
        if (req.method !== 'POST') throw new GatewayError('method_not_allowed', 'Use POST for /api/runs/clear.')
        await handleRunsClear(req, res, cors)
        return
      }
      if (pathname.startsWith('/api/runs/')) {
        if (req.method !== 'GET') throw new GatewayError('method_not_allowed', 'Use GET for /api/runs/:id.')
        await handleRunDetail(pathname, res, cors)
        return
      }
      if (pathname === '/api/chat') {
        if (req.method !== 'POST') throw new GatewayError('method_not_allowed', 'Use POST for /api/chat.')
        await handleInference(req, res, cors, 'chat', memberId)
        return
      }
      if (pathname === '/api/completion') {
        if (req.method !== 'POST') throw new GatewayError('method_not_allowed', 'Use POST for /api/completion.')
        await handleInference(req, res, cors, 'completion', memberId)
        return
      }
      if (pathname === '/api/lab/run') {
        if (req.method !== 'POST') throw new GatewayError('method_not_allowed', 'Use POST for /api/lab/run.')
        await handleInference(req, res, cors, 'lab', memberId)
        return
      }
      throw new GatewayError('not_found', 'Route not found.')
    } catch (error) {
      const gatewayError =
        error instanceof GatewayError
          ? error
          : new GatewayError('internal_error', 'Unexpected gateway error.')
      errorCode = gatewayError.code
      if (!res.headersSent) {
        sendJson(res, gatewayError.status, gatewayError.toBody(), cors)
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  }

  return createServer((req, res) => {
    void handleRequest(req, res)
  })
}
