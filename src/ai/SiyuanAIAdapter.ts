/**
 * Read-only adapter for SiYuan's built-in AI settings.
 *
 * Supports BOTH:
 * - SiYuan v3.9+ multi-provider schema:
 *   `window.siyuan.config.ai.embedding`, `ai.rerank`, `ai.providers` + `ai.agent.modelId` / `ai.editing.modelId`
 * - SiYuan v3.8 legacy schema:
 *   `window.siyuan.config.ai.openAI`
 *
 * Design rules:
 * - Strictly read-only access to `window.siyuan.config.ai` (never mutates global config).
 * - Direct `fetch` first, with automatic fallback to SiYuan's `/api/network/forwardProxy` on CORS/network errors.
 * - Throws `EmbeddingNotConfiguredError` cleanly if Embedding is missing or disabled (never falls back to TF-IDF/BM25).
 */

import {
  EmbeddingNotConfiguredError,
  type SiyuanAIStatus,
  type SiyuanOpenAIConfigSnapshot,
} from "../domain/types"
import { normalizeVector } from "../domain/vectorMath"
import type { KernelApiLike } from "../storage/SiyuanDocRepository"

export interface ChatMessage {
  role: "system" | "user" | "assistant"
  content: string
}

export interface ChatCompletionOptions {
  temperature?: number
  maxTokens?: number
  responseFormatJson?: boolean
  signal?: AbortSignal
}

export interface StreamChatCompletionOptions extends ChatCompletionOptions {
  onDelta?: (delta: string, accumulated: string) => void
}

export interface EmbedTextsOptions {
  batchSize?: number
  signal?: AbortSignal
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface SiyuanAIAdapterOptions {
  kernelApi?: KernelApiLike
  /**
   * Optional custom reader for testing or non-browser environments.
   * May return either a normalized snapshot partial or a raw SiYuan `conf.ai` object.
   */
  configReader?: () => Record<string, any> | null
  fetchImpl?: FetchLike
}

const DEFAULT_TIMEOUT_MS = 30000
const DEFAULT_EMBED_BATCH_SIZE = 16

const trimSlash = (url: string): string => url.trim().replace(/\/+$/, "")

const isLocalEndpoint = (url: string): boolean => {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0"
  } catch {
    return false
  }
}

const buildEndpointUrl = (baseURL: string, suffixPath: string): string => {
  const cleanBase = trimSlash(baseURL)
  const cleanSuffix = suffixPath.startsWith("/") ? suffixPath : `/${suffixPath}`
  if (cleanBase.toLowerCase().endsWith(cleanSuffix.toLowerCase())) {
    return cleanBase
  }
  return `${cleanBase}${cleanSuffix}`
}

const normalizeProviderModels = (models: unknown): Array<{ id: string; enabled: boolean; name: string }> => {
  if (!models) return []
  const list = Array.isArray(models) ? models : [models]
  return list
    .filter((m): m is Record<string, any> => Boolean(m && typeof m === "object"))
    .map((m) => ({
      id: String(m.id || ""),
      enabled: m.enabled !== false,
      name: String(m.name || ""),
    }))
    .filter((m) => m.name.length > 0)
}

/**
 * Parse raw `window.siyuan.config.ai` (supports both v3.9+ and v3.8 schemas)
 * into a unified normalized snapshot.
 */
export const parseRawSiyuanAIConfig = (rawAI: Record<string, any> | null | undefined): Partial<SiyuanOpenAIConfigSnapshot> => {
  if (!rawAI || typeof rawAI !== "object") {
    return {}
  }

  // Case 1: Already looks like a flat normalized snapshot (e.g. from unit test mocks)
  const isAlreadyFlat =
    "embeddingAPIModel" in rawAI ||
    "embeddingAPIBaseURL" in rawAI ||
    "embeddingAPIKey" in rawAI ||
    "apiBaseURL" in rawAI ||
    "apiModel" in rawAI

  if (isAlreadyFlat && !rawAI.embedding && !rawAI.providers && !rawAI.openAI) {
    return {
      apiBaseURL: String(rawAI.apiBaseURL || ""),
      apiKey: String(rawAI.apiKey || ""),
      apiModel: String(rawAI.apiModel || ""),
      apiTimeout: Number(rawAI.apiTimeout) || DEFAULT_TIMEOUT_MS,
      apiMaxTokens: Number(rawAI.apiMaxTokens) || 0,
      embeddingEnabled: rawAI.embeddingEnabled !== false,
      embeddingAPIBaseURL: String(rawAI.embeddingAPIBaseURL || ""),
      embeddingAPIKey: String(rawAI.embeddingAPIKey || ""),
      embeddingAPIModel: String(rawAI.embeddingAPIModel || ""),
      embeddingAPITimeout: Number(rawAI.embeddingAPITimeout) || DEFAULT_TIMEOUT_MS,
      embeddingDimensions: Number(rawAI.embeddingDimensions) || 0,
      embeddingBatchSize: Number(rawAI.embeddingBatchSize) || 0,
      rerankEnabled: rawAI.rerankEnabled !== false,
      rerankAPIBaseURL: String(rawAI.rerankAPIBaseURL || ""),
      rerankAPIKey: String(rawAI.rerankAPIKey || ""),
      rerankAPIModel: String(rawAI.rerankAPIModel || ""),
    }
  }

  // Case 2: SiYuan v3.9+ schema (`ai.embedding`, `ai.rerank`, `ai.providers`, `ai.agent`, `ai.editing`)
  if (rawAI.embedding || rawAI.providers || rawAI.rerank) {
    const emb = rawAI.embedding && typeof rawAI.embedding === "object" ? rawAI.embedding : {}
    const rrk = rawAI.rerank && typeof rawAI.rerank === "object" ? rawAI.rerank : {}

    const preferredModelIds = [
      rawAI.agent?.modelId,
      rawAI.editing?.modelId,
      rawAI.memory?.modelId,
    ].filter((id): id is string => typeof id === "string" && id.trim().length > 0)

    const providers = Array.isArray(rawAI.providers) ? rawAI.providers : []
    const enabledOpenAIProviders = providers.filter(
      (p: any) =>
        p &&
        typeof p === "object" &&
        p.enabled !== false &&
        (!p.protocol || String(p.protocol).toLowerCase().includes("openai"))
    )

    let resolvedChat: { baseURL: string; apiKey: string; model: string; timeout: number } | null = null

    // Prefer exact match by active agent/editing modelId
    for (const targetModelId of preferredModelIds) {
      for (const provider of enabledOpenAIProviders) {
        const models = normalizeProviderModels(provider.models)
        const matched = models.find((m) => m.id === targetModelId && m.enabled)
        if (matched && provider.baseURL) {
          resolvedChat = {
            baseURL: String(provider.baseURL),
            apiKey: String(provider.apiKey || ""),
            model: matched.name,
            timeout: Number(provider.requestTimeout) || DEFAULT_TIMEOUT_MS,
          }
          break
        }
      }
      if (resolvedChat) break
    }

    // Fallback to the first enabled OpenAI-compatible provider with an enabled non-embedding model
    if (!resolvedChat) {
      for (const provider of enabledOpenAIProviders) {
        const models = normalizeProviderModels(provider.models)
        const matched = models.find(
          (m) => m.enabled && !/embedding|rerank|seedream|dall-e/i.test(m.name)
        )
        if (matched && provider.baseURL) {
          resolvedChat = {
            baseURL: String(provider.baseURL),
            apiKey: String(provider.apiKey || ""),
            model: matched.name,
            timeout: Number(provider.requestTimeout) || DEFAULT_TIMEOUT_MS,
          }
          break
        }
      }
    }

    return {
      apiBaseURL: resolvedChat?.baseURL || "",
      apiKey: resolvedChat?.apiKey || "",
      apiModel: resolvedChat?.model || "",
      apiTimeout: resolvedChat?.timeout || DEFAULT_TIMEOUT_MS,
      apiMaxTokens: Number(rawAI.agent?.maxCompletionTokens || rawAI.editing?.maxCompletionTokens) || 0,
      embeddingEnabled: emb.enabled !== false,
      embeddingAPIBaseURL: String(emb.baseURL || emb.apiBaseURL || ""),
      embeddingAPIKey: String(emb.apiKey || emb.embeddingAPIKey || ""),
      embeddingAPIModel: String(emb.name || emb.model || emb.embeddingAPIModel || ""),
      embeddingAPITimeout: Number(emb.timeout) || DEFAULT_TIMEOUT_MS,
      embeddingDimensions: Number(emb.dimensions) || 0,
      embeddingBatchSize: Number(emb.batchSize) || 0,
      rerankEnabled: rrk.enabled !== false,
      rerankAPIBaseURL: String(rrk.endpoint || rrk.baseURL || ""),
      rerankAPIKey: String(rrk.apiKey || ""),
      rerankAPIModel: String(rrk.name || rrk.model || ""),
    }
  }

  // Case 3: SiYuan v3.8 legacy `ai.openAI` schema
  const openAI = rawAI.openAI && typeof rawAI.openAI === "object" ? rawAI.openAI : {}
  return {
    apiBaseURL: String(openAI.apiBaseURL || ""),
    apiKey: String(openAI.apiKey || ""),
    apiModel: String(openAI.apiModel || openAI.model || ""),
    apiTimeout: Number(openAI.apiTimeout) || DEFAULT_TIMEOUT_MS,
    apiMaxTokens: Number(openAI.apiMaxTokens) || 0,
    embeddingEnabled: openAI.embeddingEnabled !== false,
    embeddingAPIBaseURL: String(openAI.embeddingAPIBaseURL || openAI.embeddingBaseURL || ""),
    embeddingAPIKey: String(openAI.embeddingAPIKey || ""),
    embeddingAPIModel: String(openAI.embeddingAPIModel || openAI.embeddingModel || ""),
    embeddingAPITimeout: Number(openAI.embeddingAPITimeout) || DEFAULT_TIMEOUT_MS,
    embeddingDimensions: Number(openAI.embeddingDimensions) || 0,
    embeddingBatchSize: Number(openAI.embeddingBatchSize) || 0,
    rerankEnabled: openAI.rerankEnabled !== false,
    rerankAPIBaseURL: String(openAI.rerankAPIBaseURL || openAI.rerankBaseURL || ""),
    rerankAPIKey: String(openAI.rerankAPIKey || ""),
    rerankAPIModel: String(openAI.rerankAPIModel || openAI.rerankModel || ""),
  }
}

const defaultReadSiyuanAIConfig = (): Record<string, any> | null => {
  const g = typeof window !== "undefined" ? (window as any) : (globalThis as any)
  const ai = g?.siyuan?.config?.ai
  if (!ai || typeof ai !== "object") {
    return null
  }
  return ai
}

export class SiyuanAIAdapter {
  private kernelApi?: KernelApiLike
  private configReader: () => Record<string, any> | null
  private fetchImpl: FetchLike

  constructor(options: SiyuanAIAdapterOptions = {}) {
    this.kernelApi = options.kernelApi
    this.configReader = options.configReader ?? defaultReadSiyuanAIConfig
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
  }

  /**
   * Read and normalize a fresh snapshot of SiYuan's built-in AI configuration.
   */
  public getConfigSnapshot(): SiyuanOpenAIConfigSnapshot {
    const raw = parseRawSiyuanAIConfig(this.configReader())
    const apiBaseURL = trimSlash(raw.apiBaseURL || "")
    const apiKey = (raw.apiKey || "").trim()
    const apiModel = (raw.apiModel || "").trim()
    const embeddingEnabled = raw.embeddingEnabled !== false
    const embeddingAPIBaseURL = trimSlash(raw.embeddingAPIBaseURL || apiBaseURL)
    const embeddingAPIKey = (raw.embeddingAPIKey || apiKey).trim()
    const embeddingAPIModel = (raw.embeddingAPIModel || "").trim()
    const rerankEnabled = raw.rerankEnabled !== false
    const rerankAPIBaseURL = trimSlash(raw.rerankAPIBaseURL || "")
    const rerankAPIKey = (raw.rerankAPIKey || "").trim()
    const rerankAPIModel = (raw.rerankAPIModel || "").trim()

    return {
      apiBaseURL,
      apiKey,
      apiModel,
      apiTimeout: this.normalizeTimeoutMs(raw.apiTimeout),
      apiMaxTokens: Number(raw.apiMaxTokens) || 0,
      embeddingEnabled,
      embeddingAPIBaseURL,
      embeddingAPIKey,
      embeddingAPIModel,
      embeddingAPITimeout: this.normalizeTimeoutMs(raw.embeddingAPITimeout ?? raw.apiTimeout),
      embeddingDimensions: Math.max(0, Math.floor(Number(raw.embeddingDimensions) || 0)),
      embeddingBatchSize: Math.max(0, Math.floor(Number(raw.embeddingBatchSize) || 0)),
      rerankEnabled,
      rerankAPIBaseURL,
      rerankAPIKey,
      rerankAPIModel,
    }
  }

  /**
   * Inspect readiness of SiYuan's built-in Chat / Embedding / Rerank settings.
   */
  public getStatus(): SiyuanAIStatus {
    const cfg = this.getConfigSnapshot()
    const hasChatAuth = Boolean(cfg.apiKey) || isLocalEndpoint(cfg.apiBaseURL)
    const hasChatConfig = Boolean(cfg.apiBaseURL && cfg.apiModel && hasChatAuth)

    const hasEmbeddingAuth = Boolean(cfg.embeddingAPIKey) || isLocalEndpoint(cfg.embeddingAPIBaseURL)
    const hasEmbeddingConfig = Boolean(
      cfg.embeddingEnabled && cfg.embeddingAPIBaseURL && cfg.embeddingAPIModel && hasEmbeddingAuth
    )

    const hasRerankAuth = Boolean(cfg.rerankAPIKey) || isLocalEndpoint(cfg.rerankAPIBaseURL)
    const hasRerankConfig = Boolean(
      cfg.rerankEnabled && cfg.rerankAPIBaseURL && cfg.rerankAPIModel && hasRerankAuth
    )

    const dimSuffix = cfg.embeddingDimensions > 0 ? `::${cfg.embeddingDimensions}` : ""
    const embeddingModelFingerprint = hasEmbeddingConfig
      ? `${cfg.embeddingAPIBaseURL}::${cfg.embeddingAPIModel}${dimSuffix}`
      : ""

    const guideMsg = !cfg.embeddingEnabled
      ? "思源内置 Embedding 当前未启用，请前往「思源设置 → AI → 语义搜索 / Embedding」开启并配置模型"
      : "未检测到思源内置 Embedding 配置，请先前往「思源设置 → AI → 语义搜索 / Embedding」配置模型"

    return {
      hasChatConfig,
      hasEmbeddingConfig,
      hasRerankConfig,
      chatModel: cfg.apiModel,
      embeddingModel: cfg.embeddingAPIModel,
      embeddingModelFingerprint,
      embeddingGuideMessage: hasEmbeddingConfig
        ? `已连接思源内置 Embedding：${cfg.embeddingAPIModel}`
        : guideMsg,
    }
  }

  public assertEmbeddingConfigured(): SiyuanOpenAIConfigSnapshot {
    const status = this.getStatus()
    if (!status.hasEmbeddingConfig) {
      throw new EmbeddingNotConfiguredError(status.embeddingGuideMessage)
    }
    return this.getConfigSnapshot()
  }

  /**
   * Batch compute L2-normalized Float32Array embeddings using SiYuan's configured Embedding API.
   */
  public async embedTexts(
    texts: string[],
    options: EmbedTextsOptions = {}
  ): Promise<Float32Array[]> {
    if (!texts || texts.length === 0) {
      return []
    }

    const cfg = this.assertEmbeddingConfigured()
    const configuredBatch = cfg.embeddingBatchSize > 0 ? cfg.embeddingBatchSize : DEFAULT_EMBED_BATCH_SIZE
    const batchSize = Math.max(1, Math.min(64, options.batchSize ?? configuredBatch))
    const endpoint = buildEndpointUrl(cfg.embeddingAPIBaseURL, "/embeddings")
    const allVectors: Float32Array[] = []

    for (let i = 0; i < texts.length; i += batchSize) {
      if (options.signal?.aborted) {
        throw new Error("Embedding 请求已取消")
      }
      const batch = texts.slice(i, i + batchSize).map((t) => (t && t.trim().length > 0 ? t.trim() : " "))
      const payload: Record<string, any> = {
        model: cfg.embeddingAPIModel,
        input: batch,
      }
      if (cfg.embeddingDimensions > 0) {
        payload.dimensions = cfg.embeddingDimensions
      }

      const json = await this.postJsonWithProxyFallback({
        url: endpoint,
        apiKey: cfg.embeddingAPIKey,
        payload,
        timeoutMs: cfg.embeddingAPITimeout,
        signal: options.signal,
      })

      const dataItems = Array.isArray(json?.data) ? json.data : null
      if (!dataItems || dataItems.length !== batch.length) {
        throw new Error(`思源 Embedding 接口返回数量异常（期望 ${batch.length}，实际 ${dataItems?.length ?? 0}）`)
      }

      const ordered = [...dataItems].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      for (const item of ordered) {
        if (!Array.isArray(item?.embedding) || item.embedding.length === 0) {
          throw new Error("思源 Embedding 接口返回了空向量")
        }
        allVectors.push(normalizeVector(item.embedding))
      }
    }

    return allVectors
  }

  /**
   * Call SiYuan's configured OpenAI-compatible Chat Completions endpoint.
   */
  public async chatCompletion(
    messages: ChatMessage[],
    options: ChatCompletionOptions = {}
  ): Promise<string> {
    const status = this.getStatus()
    if (!status.hasChatConfig) {
      throw new Error("未检测到思源内置 AI 对话配置，请先前往「思源设置 → AI」配置模型")
    }

    const cfg = this.getConfigSnapshot()
    const endpoint = buildEndpointUrl(cfg.apiBaseURL, "/chat/completions")
    const payload: Record<string, any> = {
      model: cfg.apiModel,
      messages,
      temperature: options.temperature ?? 0.2,
    }
    if (options.maxTokens && options.maxTokens > 0) {
      payload.max_tokens = options.maxTokens
    } else if (cfg.apiMaxTokens > 0) {
      payload.max_tokens = cfg.apiMaxTokens
    }
    if (options.responseFormatJson) {
      payload.response_format = { type: "json_object" }
    }

    const json = await this.postJsonWithProxyFallback({
      url: endpoint,
      apiKey: cfg.apiKey,
      payload,
      timeoutMs: cfg.apiTimeout,
      signal: options.signal,
    })

    const content = json?.choices?.[0]?.message?.content
    if (typeof content !== "string") {
      throw new Error("思源 AI 对话接口未返回有效文本内容")
    }
    return content
  }

  /**
   * Streaming Chat Completions over standard OpenAI SSE (`stream: true`).
   * Automatically falls back to non-streaming `chatCompletion` (via forwardProxy) if direct fetch hits CORS/network limits.
   */
  public async streamChatCompletion(
    messages: ChatMessage[],
    options: StreamChatCompletionOptions = {}
  ): Promise<string> {
    const status = this.getStatus()
    if (!status.hasChatConfig) {
      throw new Error("未检测到思源内置 AI 对话配置，请先前往「思源设置 → AI」配置模型")
    }

    const cfg = this.getConfigSnapshot()
    const endpoint = buildEndpointUrl(cfg.apiBaseURL, "/chat/completions")
    const payload: Record<string, any> = {
      model: cfg.apiModel,
      messages,
      temperature: options.temperature ?? 0.25,
      stream: true,
    }
    if (options.maxTokens && options.maxTokens > 0) {
      payload.max_tokens = options.maxTokens
    } else if (cfg.apiMaxTokens > 0) {
      payload.max_tokens = cfg.apiMaxTokens
    }
    if (options.responseFormatJson) {
      payload.response_format = { type: "json_object" }
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    }
    if (cfg.apiKey) {
      headers["Authorization"] = `Bearer ${cfg.apiKey}`
    }

    const controller = new AbortController()
    const timeoutMs = Math.max(cfg.apiTimeout, 60000)
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const onExternalAbort = () => controller.abort()
    options.signal?.addEventListener("abort", onExternalAbort, { once: true })

    try {
      const response = await this.fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      })

      if (!response.ok) {
        const errText = await response.text().catch(() => "")
        throw new Error(`HTTP ${response.status}: ${errText.slice(0, 200)}`)
      }

      const contentType = response.headers?.get?.("content-type") || ""
      // Some OpenAI-compatible gateways ignore stream:true and return a normal JSON body
      if (contentType.includes("application/json") || !response.body || typeof response.body.getReader !== "function") {
        const text = await response.text()
        const json = JSON.parse(text)
        const content = json?.choices?.[0]?.message?.content
        if (typeof content !== "string") {
          throw new Error("思源 AI 流式接口未返回有效内容")
        }
        options.onDelta?.(content, content)
        return content
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      let accumulated = ""

      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        let nlIdx: number
        while ((nlIdx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nlIdx).trim()
          buffer = buffer.slice(nlIdx + 1)
          if (!line || !line.startsWith("data:")) continue
          const dataStr = line.slice(5).trim()
          if (dataStr === "[DONE]") continue
          try {
            const parsed = JSON.parse(dataStr)
            const delta = parsed?.choices?.[0]?.delta?.content
            if (typeof delta === "string" && delta.length > 0) {
              accumulated += delta
              options.onDelta?.(delta, accumulated)
            }
          } catch {
            // Ignore malformed keepalive chunk
          }
        }
      }

      if (!accumulated) {
        throw new Error("流式响应为空")
      }
      return accumulated
    } catch (directError: any) {
      if (options.signal?.aborted || /^HTTP \d+/.test(directError?.message || "")) {
        throw directError
      }
      // Graceful fallback to proxy-backed non-streaming completion
      const full = await this.chatCompletion(messages, options)
      options.onDelta?.(full, full)
      return full
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", onExternalAbort)
    }
  }

  private normalizeTimeoutMs(raw?: number): number {
    if (!raw || !Number.isFinite(raw) || raw <= 0) {
      return DEFAULT_TIMEOUT_MS
    }
    // SiYuan stores timeout in seconds (e.g. 30, 120); convert values < 1000 to ms.
    return raw < 1000 ? raw * 1000 : raw
  }

  private async postJsonWithProxyFallback(params: {
    url: string
    apiKey: string
    payload: Record<string, any>
    timeoutMs: number
    signal?: AbortSignal
  }): Promise<any> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    }
    if (params.apiKey) {
      headers["Authorization"] = `Bearer ${params.apiKey}`
    }

    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), params.timeoutMs)
      const onExternalAbort = () => controller.abort()
      params.signal?.addEventListener("abort", onExternalAbort, { once: true })

      try {
        const response = await this.fetchImpl(params.url, {
          method: "POST",
          headers,
          body: JSON.stringify(params.payload),
          signal: controller.signal,
        })

        const text = await response.text()
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`)
        }
        return JSON.parse(text)
      } finally {
        clearTimeout(timer)
        params.signal?.removeEventListener("abort", onExternalAbort)
      }
    } catch (directError: any) {
      if (params.signal?.aborted || /^HTTP \d+/.test(directError?.message || "")) {
        throw directError
      }

      if (typeof this.kernelApi?.forwardProxy !== "function") {
        throw directError
      }

      const proxyHeaders: Array<Record<string, string>> = [{ "Content-Type": "application/json" }]
      if (params.apiKey) {
        proxyHeaders.push({ Authorization: `Bearer ${params.apiKey}` })
      }

      const proxyRes = await this.kernelApi.forwardProxy({
        url: params.url,
        method: "POST",
        timeout: params.timeoutMs,
        contentType: "application/json",
        headers: proxyHeaders,
        payload: params.payload,
      })

      if (!proxyRes || proxyRes.code !== 0) {
        throw new Error(proxyRes?.msg || directError?.message || "通过思源内核代理调用 AI 接口失败")
      }

      const proxyData = proxyRes.data as any
      const status = Number(proxyData?.status ?? 200)
      const bodyStr = typeof proxyData?.body === "string" ? proxyData.body : JSON.stringify(proxyData?.body ?? {})
      if (status < 200 || status >= 300) {
        throw new Error(`HTTP ${status}: ${bodyStr.slice(0, 200)}`)
      }
      return JSON.parse(bodyStr)
    }
  }
}

export default SiyuanAIAdapter
