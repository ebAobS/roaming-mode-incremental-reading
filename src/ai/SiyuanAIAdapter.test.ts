import { describe, expect, it, vi } from "vitest"
import { SiyuanAIAdapter } from "./SiyuanAIAdapter"
import { EMBEDDING_NOT_CONFIGURED_CODE, EmbeddingNotConfiguredError } from "../domain/types"

describe("SiyuanAIAdapter 思源内置 AI 只读适配器测试", () => {
  it("未配置思源 Embedding 时返回清晰引导并抛出 EmbeddingNotConfiguredError", async () => {
    const adapter = new SiyuanAIAdapter({
      configReader: () => ({
        apiBaseURL: "https://api.example.com/v1",
        apiKey: "sk-chat-only",
        apiModel: "deepseek-chat",
        embeddingAPIModel: "",
      }),
    })

    const status = adapter.getStatus()
    expect(status.hasChatConfig).toBe(true)
    expect(status.hasEmbeddingConfig).toBe(false)
    expect(status.embeddingGuideMessage).toContain("思源设置")

    await expect(adapter.embedTexts(["测试文本"])).rejects.toBeInstanceOf(EmbeddingNotConfiguredError)
    await expect(adapter.embedTexts(["测试文本"])).rejects.toMatchObject({
      code: EMBEDDING_NOT_CONFIGURED_CODE,
    })
  })

  it("Embedding 自动继承 Chat BaseURL/Key，且支持本地 Ollama 免 API Key", () => {
    const cloudAdapter = new SiyuanAIAdapter({
      configReader: () => ({
        apiBaseURL: "https://api.example.com/v1/",
        apiKey: "sk-shared",
        apiModel: "gpt-4o-mini",
        embeddingAPIModel: "text-embedding-3-small",
      }),
    })
    const cloudStatus = cloudAdapter.getStatus()
    expect(cloudStatus.hasEmbeddingConfig).toBe(true)
    expect(cloudStatus.embeddingModelFingerprint).toBe("https://api.example.com/v1::text-embedding-3-small")

    const ollamaAdapter = new SiyuanAIAdapter({
      configReader: () => ({
        embeddingAPIBaseURL: "http://127.0.0.1:11434/v1",
        embeddingAPIKey: "",
        embeddingAPIModel: "bge-m3",
      }),
    })
    expect(ollamaAdapter.getStatus().hasEmbeddingConfig).toBe(true)
  })

  it("embedTexts 正确分批请求、按 index 排序并 L2 归一化", async () => {
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      const body = JSON.parse(init.body)
      expect(body.model).toBe("text-embedding-3-small")
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            data: [
              // 故意乱序返回，校验按 index 对齐
              { index: 1, embedding: [0, 4] },
              { index: 0, embedding: [3, 4] },
            ],
          }),
      } as unknown as Response
    })

    const adapter = new SiyuanAIAdapter({
      configReader: () => ({
        embeddingAPIBaseURL: "https://api.example.com/v1",
        embeddingAPIKey: "sk-test",
        embeddingAPIModel: "text-embedding-3-small",
      }),
      fetchImpl: fetchMock,
    })

    const vectors = await adapter.embedTexts(["第一篇", "第二篇"], { batchSize: 2 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(vectors).toHaveLength(2)
    expect(vectors[0][0]).toBeCloseTo(0.6, 5)
    expect(vectors[0][1]).toBeCloseTo(0.8, 5)
    expect(vectors[1][0]).toBeCloseTo(0, 5)
    expect(vectors[1][1]).toBeCloseTo(1, 5)
  })

  it("直连 fetch 遇到 CORS/网络错误时自动降级走思源 forwardProxy", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("Failed to fetch (CORS)")
    })
    const forwardProxyMock = vi.fn(async (params: any) => {
      expect(params.url).toBe("https://api.example.com/v1/embeddings")
      return {
        code: 0,
        msg: "",
        data: {
          status: 200,
          body: JSON.stringify({
            data: [{ index: 0, embedding: [1, 0] }],
          }),
        },
      }
    })

    const adapter = new SiyuanAIAdapter({
      configReader: () => ({
        embeddingAPIBaseURL: "https://api.example.com/v1",
        embeddingAPIKey: "sk-test",
        embeddingAPIModel: "bge-m3",
      }),
      fetchImpl: fetchMock,
      kernelApi: {
        sql: vi.fn(),
        forwardProxy: forwardProxyMock,
      },
    })

    const vectors = await adapter.embedTexts(["跨域测试"])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(forwardProxyMock).toHaveBeenCalledTimes(1)
    expect(Array.from(vectors[0])).toEqual([1, 0])
  })

  it("完整解析思源 v3.9+ 原生 ai.embedding / ai.providers / agent.modelId 结构（兼容单对象 models）", () => {
    const adapter = new SiyuanAIAdapter({
      configReader: () => ({
        embedding: {
          id: "emb-1",
          enabled: true,
          apiKey: "sk-emb",
          baseURL: "https://emb.example.com/v1",
          name: "text-embedding-3-small",
          timeout: 30,
          dimensions: 0,
          batchSize: 10,
        },
        agent: {
          modelId: "model-active",
        },
        providers: [
          {
            id: "prov-disabled",
            enabled: false,
            protocol: "anthropic-messages",
            baseURL: "https://anthropic.example.com",
            apiKey: "sk-anth",
            models: [{ id: "m0", enabled: true, name: "claude" }],
          },
          {
            id: "prov-single-obj",
            enabled: true,
            protocol: "openai",
            baseURL: "https://chat.example.com/v1",
            apiKey: "sk-chat",
            requestTimeout: 120,
            models: { id: "model-active", enabled: true, name: "DeepSeek-V4.1-Flash" },
          },
        ],
      }),
    })

    const status = adapter.getStatus()
    const snapshot = adapter.getConfigSnapshot()
    expect(status.hasEmbeddingConfig).toBe(true)
    expect(status.embeddingModel).toBe("text-embedding-3-small")
    expect(status.embeddingModelFingerprint).toBe("https://emb.example.com/v1::text-embedding-3-small")
    expect(snapshot.embeddingBatchSize).toBe(10)
    expect(snapshot.embeddingAPITimeout).toBe(30000)

    expect(status.hasChatConfig).toBe(true)
    expect(status.chatModel).toBe("DeepSeek-V4.1-Flash")
    expect(snapshot.apiBaseURL).toBe("https://chat.example.com/v1")
    expect(snapshot.apiTimeout).toBe(120000)
  })

  it("思源 v3.9+ ai.embedding.enabled 为 false 时明确判定未启用并抛错", async () => {
    const adapter = new SiyuanAIAdapter({
      configReader: () => ({
        embedding: {
          enabled: false,
          apiKey: "sk-emb",
          baseURL: "https://emb.example.com/v1",
          name: "text-embedding-3-small",
        },
      }),
    })

    expect(adapter.getStatus().hasEmbeddingConfig).toBe(false)
    await expect(adapter.embedTexts(["hello"])).rejects.toBeInstanceOf(EmbeddingNotConfiguredError)
  })

  it("streamChatCompletion 正确解析 OpenAI SSE 增量流并在直连失败时平滑降级到 forwardProxy", async () => {
    const encoder = new TextEncoder()
    const sseChunks = [
      'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"，思源"}}]}\n\n',
      "data: [DONE]\n\n",
    ]
    let idx = 0
    const streamFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => "text/event-stream" },
      body: {
        getReader: () => ({
          read: async () =>
            idx < sseChunks.length
              ? { value: encoder.encode(sseChunks[idx++]), done: false }
              : { value: undefined, done: true },
        }),
      },
    })) as any

    const adapter = new SiyuanAIAdapter({
      configReader: () => ({
        apiBaseURL: "https://api.example.com/v1",
        apiKey: "sk-chat",
        apiModel: "deepseek-chat",
      }),
      fetchImpl: streamFetch,
    })

    const deltas: string[] = []
    const full = await adapter.streamChatCompletion([{ role: "user", content: "hi" }], {
      onDelta: (d) => deltas.push(d),
    })
    expect(full).toBe("你好，思源")
    expect(deltas).toEqual(["你好", "，思源"])

    // Verify fallback to forwardProxy when direct streaming throws CORS error
    const proxyAdapter = new SiyuanAIAdapter({
      configReader: () => ({
        apiBaseURL: "https://api.example.com/v1",
        apiKey: "sk-chat",
        apiModel: "deepseek-chat",
      }),
      fetchImpl: vi.fn(async () => {
        throw new TypeError("Failed to fetch (CORS)")
      }),
      kernelApi: {
        sql: vi.fn(),
        forwardProxy: vi.fn(async () => ({
          code: 0,
          msg: "",
          data: {
            status: 200,
            body: JSON.stringify({ choices: [{ message: { content: "代理兜底成功" } }] }),
          },
        })),
      },
    })
    const fallbackRes = await proxyAdapter.streamChatCompletion([{ role: "user", content: "hi" }])
    expect(fallbackRes).toBe("代理兜底成功")
  })
})
