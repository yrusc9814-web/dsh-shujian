import {
  createLearningAiClient, LearningAiError,
  type LearningAiClient, type LearningAiRequest, type LearningAiResponse, type LearningModelSelection,
} from '../../backend/src/modules/learning/ai-client.js'

export const AI_NOTICE_VERSION = 1
export const AI_NOTICE_TEXT = '知识点提取、出题、评分和灵感功能会将所需的书籍原文片段及你的作答发送到 DSH 中所选的模型服务。除所选模型服务外，书见不会向其他第三方发送书籍内容或学习数据。模型调用可能产生费用。确认后仅对当前 Profile 生效。'

export type DshChunk = {
  type: string
  index?: number
  text?: string
  blockType?: string
  block?: { type: string; text?: string }
  reason?: { kind: string; failure?: { code?: string; status?: number } }
  usage?: { inputTokens: number; outputTokens: number }
}

type CallConfig = LearningModelSelection & { temperature?: number; maxTokens?: number }
export type DshAiServices = {
  llm: {
    prepareCall: (config: CallConfig, signal?: AbortSignal) => Promise<{
      config: CallConfig
      stream: (options: CallConfig & { messages: Array<{ role: 'user'; content: Array<{ type: 'text'; text: string }> }>; system?: string; signal: AbortSignal }) => AsyncIterable<DshChunk>
    }>
  }
  agentDefaultModel: { currentSelection: () => LearningModelSelection }
}

export type AiNoticeStore = {
  version: () => number
  writable: () => boolean
  acknowledge: (version: number) => Promise<void>
}

/** One completed model call, reported without any prompt or answer text. */
export type AiCallTrace = { kind?: string; ok: boolean; ms: number; model?: string; code?: string }

function modelSelection(services: DshAiServices | null): LearningModelSelection | null {
  try {
    const value = services?.agentDefaultModel.currentSelection()
    if (!value || typeof value.provider !== 'string' || !value.provider.trim() || typeof value.model !== 'string' || !value.model.trim()) return null
    return { provider: value.provider, model: value.model, ...(typeof value.reasoningEffort === 'string' ? { reasoningEffort: value.reasoningEffort } : {}) }
  } catch { return null }
}

function providerFailure(failure: { code?: string; status?: number } | undefined): LearningAiError {
  if (failure?.code === 'MISSING_CREDENTIAL') return new LearningAiError('AI_CREDENTIAL_MISSING')
  if (failure?.status === 401 || failure?.status === 403 || failure?.code === 'AUTH' || failure?.code === 'INVALID_CREDENTIAL') return new LearningAiError('AI_AUTH_FAILED')
  if (failure?.status === 429 || failure?.code === 'RATE_LIMIT') return new LearningAiError('AI_RATE_LIMITED')
  if (failure?.code === 'NO_ADAPTER' || failure?.code === 'MODEL_NOT_FOUND' || failure?.code === 'UNKNOWN_MODEL') return new LearningAiError('AI_MODEL_MISSING')
  if (failure?.code === 'INVALID_CONFIG' || failure?.code === 'UNSUPPORTED_REASONING_EFFORT') return new LearningAiError('AI_REQUEST_REJECTED')
  if (failure?.code === 'ABORTED') return new LearningAiError('AI_CANCELLED')
  if (failure?.code === 'TIMEOUT') return new LearningAiError('AI_TIMEOUT')
  if (failure?.code === 'TRANSPORT' || failure?.code === 'NETWORK') return new LearningAiError('AI_NETWORK_ERROR')
  if (failure?.status === 400 || failure?.status === 422) return new LearningAiError('AI_REQUEST_REJECTED')
  return new LearningAiError('AI_UPSTREAM_ERROR')
}

export class DshAi {
  readonly client: LearningAiClient
  private services: DshAiServices | null = null
  private scope = new AbortController()
  private shutdown = new AbortController()
  private pending = new Set<Promise<unknown>>()

  constructor(private readonly notice: AiNoticeStore, private readonly trace?: (info: AiCallTrace) => void, private readonly pinned?: () => LearningModelSelection | null) {
    this.client = createLearningAiClient((request) => this.call(request))
  }

  /**
   * The model 书见 runs on: an explicitly pinned route wins, otherwise the DSH
   * default follows. The pinned value is re-read per call, so changing it takes
   * effect on the next request without reloading the plugin.
   */
  private pickSelection(services: DshAiServices | null): { selection: LearningModelSelection | null; source: 'book' | 'default' | null } {
    try {
      const pinned = this.pinned?.()
      if (pinned) return { selection: pinned, source: 'book' }
    } catch { /* a broken pin falls back to the default rather than failing calls */ }
    const selection = modelSelection(services)
    return { selection, source: selection ? 'default' : null }
  }

  /** Optional service scopes can disappear independently of the book/import host. */
  attach(services: DshAiServices): () => Promise<void> {
    this.scope.abort(new LearningAiError('AI_SERVICE_UNAVAILABLE'))
    const scope = new AbortController()
    this.scope = scope
    this.services = services
    return async () => {
      scope.abort(new LearningAiError('AI_SERVICE_UNAVAILABLE'))
      if (this.scope === scope) this.services = null
      await this.drain()
    }
  }

  status() {
    const picked = this.pickSelection(this.services)
    const selection = picked.selection
    const acknowledged = this.notice.version() === AI_NOTICE_VERSION
    const code = this.shutdown.signal.aborted ? 'AI_STOPPED'
      : !acknowledged ? 'AI_NOTICE_REQUIRED'
      : !this.services ? 'AI_SERVICE_UNAVAILABLE'
      : !selection ? 'AI_MODEL_MISSING' : null
    const error = code === null ? null : new LearningAiError(code)
    return {
      notice: { version: AI_NOTICE_VERSION, text: AI_NOTICE_TEXT, acknowledged, writable: this.notice.writable() },
      serviceAvailable: this.services !== null,
      selection,
      selectionSource: picked.source,
      state: error?.state ?? 'ready',
      code,
      message: error?.message ?? '已连接 DSH 默认模型；凭据在实际调用时由宿主验证。',
      credentialStatus: 'unchecked',
      activeRequests: this.pending.size,
    }
  }

  async acknowledge(version: number) {
    if (this.shutdown.signal.aborted) throw new LearningAiError('AI_STOPPED')
    if (version !== AI_NOTICE_VERSION || !this.notice.writable()) throw new LearningAiError('AI_NOTICE_UNAVAILABLE')
    try { await this.notice.acknowledge(version) } catch { throw new LearningAiError('AI_NOTICE_UNAVAILABLE') }
    if (this.notice.version() !== AI_NOTICE_VERSION) throw new LearningAiError('AI_NOTICE_UNAVAILABLE')
    return this.status()
  }

  stop() { this.shutdown.abort(new LearningAiError('AI_STOPPED')) }

  async drain() {
    const pending = [...this.pending]
    await Promise.allSettled(pending)
    return { waited: pending.length, active: this.pending.size }
  }

  private call(request: LearningAiRequest): Promise<LearningAiResponse> {
    const pending = this.run(request)
    this.pending.add(pending)
    void pending.then(() => this.pending.delete(pending), () => this.pending.delete(pending))
    return pending
  }

  private async run(request: LearningAiRequest): Promise<LearningAiResponse> {
    const startedAt = Date.now()
    try {
      const response = await this.runOnce(request)
      this.trace?.({ kind: request.kind, ok: true, ms: Date.now() - startedAt, model: response.selection?.model })
      return response
    } catch (error) {
      this.trace?.({ kind: request.kind, ok: false, ms: Date.now() - startedAt, code: error instanceof LearningAiError ? error.code : 'AI_UNEXPECTED_RESPONSE' })
      throw error
    }
  }

  private async runOnce(request: LearningAiRequest): Promise<LearningAiResponse> {
    if (this.shutdown.signal.aborted) throw new LearningAiError('AI_STOPPED')
    if (this.notice.version() !== AI_NOTICE_VERSION) throw new LearningAiError('AI_NOTICE_REQUIRED')
    const services = this.services
    if (!services) throw new LearningAiError('AI_SERVICE_UNAVAILABLE')
    const selection = this.pickSelection(services).selection
    if (!selection) throw new LearningAiError('AI_MODEL_MISSING')
    const limit = request.kind === 'knowledge' ? 90_000 : 45_000
    const timeoutMs = Number.isFinite(request.timeout) && request.timeout! > 0 ? Math.min(request.timeout!, limit) : Math.min(45_000, limit)
    const timeout = new AbortController()
    const signal = AbortSignal.any([this.shutdown.signal, this.scope.signal, timeout.signal, ...(request.signal ? [request.signal] : [])])
    const timer = setTimeout(() => timeout.abort(new LearningAiError('AI_TIMEOUT')), timeoutMs)
    const checkAbort = () => {
      if (signal.aborted) throw signal.reason instanceof LearningAiError ? signal.reason : new LearningAiError('AI_CANCELLED')
    }
    try {
      checkAbort()
      const prepared = await services.llm.prepareCall({
        ...selection,
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
      }, signal)
      checkAbort()
      const texts = new Map<number, string>()
      let finish: DshChunk['reason']
      let usage: DshChunk['usage']
      let unexpected = false
      for await (const chunk of prepared.stream({
        ...prepared.config,
        messages: [{ role: 'user', content: [{ type: 'text', text: request.prompt }] }],
        ...(request.systemPrompt === undefined ? {} : { system: request.systemPrompt }),
        signal,
      })) {
        checkAbort()
        if (finish) throw new LearningAiError('AI_UNEXPECTED_RESPONSE')
        if (chunk.type === 'finish') { finish = chunk.reason; continue }
        if (chunk.type === 'usage') { usage = chunk.usage; continue }
        if (chunk.type === 'tool-call-delta' || chunk.blockType === 'tool-call' || chunk.block?.type === 'tool-call') unexpected = true
        if (chunk.type === 'text-delta' || chunk.type === 'block-end' && chunk.block?.type === 'text') {
          if (!Number.isSafeInteger(chunk.index) || chunk.index! < 0) throw new LearningAiError('AI_UNEXPECTED_RESPONSE')
          const text = chunk.type === 'text-delta' ? chunk.text : chunk.block?.text
          if (typeof text !== 'string') throw new LearningAiError('AI_UNEXPECTED_RESPONSE')
          texts.set(chunk.index!, chunk.type === 'text-delta' ? (texts.get(chunk.index!) ?? '') + text : text)
        }
      }
      checkAbort()
      if (!finish) throw new LearningAiError('AI_INCOMPLETE_RESPONSE')
      if (finish.kind === 'aborted') throw new LearningAiError('AI_CANCELLED')
      if (finish.kind === 'error') throw providerFailure(finish.failure)
      if (finish.kind === 'max-tokens') throw new LearningAiError('AI_TRUNCATED')
      if (finish.kind !== 'stop' || unexpected) throw new LearningAiError('AI_UNEXPECTED_RESPONSE')
      const content = [...texts.entries()].sort(([a], [b]) => a - b).map(([, text]) => text).join('')
      if (!content.trim()) throw new LearningAiError('AI_EMPTY_RESPONSE')
      return { content, protocol: 'dsh', selection: { provider: prepared.config.provider, model: prepared.config.model, ...(prepared.config.reasoningEffort ? { reasoningEffort: prepared.config.reasoningEffort } : {}) }, ...(usage ? { usage } : {}) }
    } catch (error) {
      checkAbort()
      if (error instanceof LearningAiError) throw error
      const failure = error as { code?: string; status?: number; failure?: { code?: string; status?: number }; name?: string }
      if (failure?.name === 'AbortError') throw new LearningAiError('AI_CANCELLED')
      throw providerFailure(failure?.failure ?? failure)
    } finally { clearTimeout(timer) }
  }
}
