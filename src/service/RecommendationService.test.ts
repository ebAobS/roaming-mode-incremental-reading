import { describe, expect, it, vi } from "vitest"
import RecommendationService from "./RecommendationService"
import { SiyuanAIAdapter } from "../ai/SiyuanAIAdapter"
import { DocVectorStore } from "../storage/DocVectorStore"
import { SiyuanDocRepository } from "../storage/SiyuanDocRepository"
import { EmbeddingNotConfiguredError } from "../domain/types"
import { getDefaultRecommendationConfig } from "../models/RecommendationConfig"

describe("RecommendationService 纯思源 Embedding 语义推荐测试", () => {
  it("未配置思源 Embedding 时直接抛错引导，绝不退回 TF-IDF/BM25", async () => {
    const aiAdapter = new SiyuanAIAdapter({
      configReader: () => ({ embeddingAPIModel: "" }),
    })
    const plugin = {
      kernelApi: { sql: vi.fn(), getDocMarkdown: vi.fn() },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    }
    const reviewer = { buildFilterCondition: vi.fn(async () => "") }
    const service = new RecommendationService(plugin as any, {
      aiAdapter,
      vectorStore: new DocVectorStore({ forceMemory: true }),
    })

    await expect(
      service.getRecommendations({
        reviewer: reviewer as any,
        config: getDefaultRecommendationConfig(),
      })
    ).rejects.toBeInstanceOf(EmbeddingNotConfiguredError)
  })

  it("融合思源 method=4 语义召回与文档向量相似度，并命中增量缓存实现第二次 0 Embedding 请求", async () => {
    const markdownByDoc: Record<string, string> = {
      anchor1: "# Rust 异步编程\n\nTokio 运行时与 Future 调度原理。",
      cand1: "# Rust 并发实战\n\n深入理解 async/await 和异步任务调度。",
      cand2: "# 意大利面食谱\n\n番茄肉酱与罗勒叶的经典做法。",
      dormant1: "# Tokio 源码剖析\n\n沉睡的老笔记，详细记录异步 executor 实现。",
    }

    const vectorByKeyword = (text: string): number[] => {
      if (text.includes("Rust") || text.includes("Tokio") || text.includes("异步")) {
        return text.includes("源码") ? [0.95, 0.31] : [0.98, 0.19]
      }
      return [0.05, 0.99]
    }

    let embedCallCount = 0
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      embedCallCount += 1
      const body = JSON.parse(init.body)
      const inputs = body.input as string[]
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            data: inputs.map((text, index) => ({
              index,
              embedding: vectorByKeyword(text),
            })),
          }),
      } as unknown as Response
    })

    const kernelApi = {
      sql: vi.fn(async (stmt: string) => {
        if (stmt.includes("FROM refs")) {
          return { code: 0, msg: "", data: [] }
        }
        if (stmt.includes("LEFT JOIN attributes p")) {
          return {
            code: 0,
            msg: "",
            data: [
              { id: "anchor1", content: "Rust 异步编程", box: "nb1", path: "/a1.sy", updated: "20260101", priorityValue: "8.0", roamingCountValue: "5", roamingLastValue: "2026-12-24T10:00:00.000Z", visitCountValue: "1", roamStateValue: "reading", priorityMetaValue: "" },
              { id: "cand1", content: "Rust 并发实战", box: "nb1", path: "/c1.sy", updated: "20260102", priorityValue: "7.0", roamingCountValue: "0", roamingLastValue: "", visitCountValue: "", roamStateValue: "inbox", priorityMetaValue: "" },
              { id: "cand2", content: "意大利面食谱", box: "nb1", path: "/c2.sy", updated: "20260103", priorityValue: "5.0", roamingCountValue: "0", roamingLastValue: "", visitCountValue: "", roamStateValue: "inbox", priorityMetaValue: "" },
              { id: "dormant1", content: "Tokio 源码剖析", box: "nb1", path: "/d1.sy", updated: "20250101", priorityValue: "6.5", roamingCountValue: "1", roamingLastValue: "2025-02-01T00:00:00.000Z", visitCountValue: "", roamStateValue: "reading", priorityMetaValue: "" },
            ],
          }
        }
        return { code: 0, msg: "", data: [] }
      }),
      getDocMarkdown: vi.fn(async (id: string) => markdownByDoc[id] || ""),
      fullTextSearchBlock: vi.fn(async () => ({
        code: 0,
        msg: "",
        data: {
          blocks: [
            {
              id: "blk-dormant",
              rootID: "dormant1",
              hPath: "/技术/Tokio 源码剖析",
              content: "沉睡的老笔记",
              score: 0.92,
            },
          ],
        },
      })),
    }

    const aiAdapter = new SiyuanAIAdapter({
      configReader: () => ({
        embeddingAPIBaseURL: "https://api.example.com/v1",
        embeddingAPIKey: "sk-test",
        embeddingAPIModel: "bge-m3",
      }),
      fetchImpl: fetchMock,
      kernelApi,
    })
    const vectorStore = new DocVectorStore({ forceMemory: true })
    const docRepo = new SiyuanDocRepository(kernelApi)

    const plugin = {
      kernelApi,
      docRepository: docRepo,
      aiAdapter,
      docVectorStore: vectorStore,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    }
    const reviewer = { buildFilterCondition: vi.fn(async () => "") }
    const service = new RecommendationService(plugin as any)

    const testConfig = {
      ...getDefaultRecommendationConfig(),
      recentAnchorCount: 1,
      topAnchorCount: 1,
      topK: 3,
    }

    // 第一次推荐：召回沉睡老文档 dormant1 并计算向量
    const first = await service.getRecommendations({
      reviewer: reviewer as any,
      config: testConfig,
    })

    expect(first.length).toBe(3)
    expect(["dormant1", "cand1"]).toContain(first[0].id)
    const scoreById = new Map(first.map((item) => [item.id, item.score]))
    expect(scoreById.get("cand1")!).toBeGreaterThan(scoreById.get("cand2")!)
    expect(scoreById.get("dormant1")!).toBeGreaterThan(scoreById.get("cand2")!)
    expect(embedCallCount).toBe(1)

    // 第二次推荐：所有文档 updated 未变化，应 100% 命中增量缓存（0 次 Embedding API 调用）
    const second = await service.getRecommendations({
      reviewer: reviewer as any,
      config: testConfig,
    })

    expect(second.map((r) => r.id)).toEqual(first.map((r) => r.id))
    expect(embedCallCount).toBe(1)
  })
})
