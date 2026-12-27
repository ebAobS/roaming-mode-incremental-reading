import { describe, expect, it, vi } from "vitest"
import { parseLlmJson } from "./llmJsonUtil"
import LlmPriorityService from "./LlmPriorityService"
import SiyuanAIAdapter from "./SiyuanAIAdapter"
import DocVectorStore from "../storage/DocVectorStore"
import SiyuanDocRepository from "../storage/SiyuanDocRepository"
import EmbeddingSyncService from "./EmbeddingSyncService"
import type { DocExtendedRow } from "../domain/types"

const makeDoc = (id: string, title: string, priority = 5.0): DocExtendedRow => ({
  id,
  title,
  box: "nb1",
  path: `/${id}.sy`,
  hpath: `/${title}`,
  updated: "20260101",
  created: "20260101",
  tag: "",
  priority,
  needsRepair: false,
  roamingCount: 0,
  roamingLast: "",
  visited: false,
  state: "inbox",
  meta: {},
})

describe("llmJsonUtil 与 LlmPriorityService 锦标赛/初筛/对话调权测试", () => {
  it("parseLlmJson 剥离 <think> 思考块与 Markdown 代码围栏", () => {
    const raw = `<think>先分析一下</think>\n这里给你结果：\n\`\`\`json\n{"ok":true,"items":[1,2]}\n\`\`\``
    expect(parseLlmJson(raw)).toEqual({ ok: true, items: [1, 2] })
  })

  it("runSetwiseTournament 调用 LLM 相对排序并通过 Bradley-Terry 生成高区分度提案", async () => {
    const aiAdapter = new SiyuanAIAdapter({
      configReader: () => ({
        apiBaseURL: "https://api.example.com/v1",
        apiKey: "sk-test",
        apiModel: "deepseek-chat",
        embeddingAPIBaseURL: "https://api.example.com/v1",
        embeddingAPIKey: "sk-test",
        embeddingAPIModel: "text-embedding-3-small",
      }),
      fetchImpl: vi.fn(async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    ranking: [
                      { id: "d1", reason: "最契合核心重心" },
                      { id: "d2", reason: "次重要参考" },
                      { id: "d3", reason: "信息密度较低" },
                    ],
                  }),
                },
              },
            ],
          }),
      })) as any,
    })

    const vectorStore = new DocVectorStore({ forceMemory: true })
    const docRepo = new SiyuanDocRepository({ sql: vi.fn() })
    const embeddingSync = new EmbeddingSyncService({
      aiAdapter,
      vectorStore,
      getDocMarkdown: async () => "正文内容",
    })
    const service = new LlmPriorityService({
      aiAdapter,
      docRepo,
      vectorStore,
      embeddingSync,
      getDocMarkdown: async () => "正文内容",
    })

    const res = await service.runSetwiseTournament(
      [makeDoc("d1", "核心架构"), makeDoc("d2", "工程笔记"), makeDoc("d3", "闲聊摘录")],
      { goalText: "系统架构", lowPriorityText: "闲聊", updatedAt: "" }
    )

    expect(res.windowsExecuted).toBe(1)
    expect(res.proposals[0].docId).toBe("d1")
    expect(res.proposals[0].afterPriority).toBeGreaterThan(8.5)
    expect(res.proposals[res.proposals.length - 1].docId).toBe("d3")
  })

  it("runRubricTriage 按三维度打分并将 AI 摘要缓存写回 DocVectorStore", async () => {
    const vectorStore = new DocVectorStore({ forceMemory: true })
    await vectorStore.putMany([
      {
        docId: "d1",
        updatedHash: "20260101",
        modelFingerprint: "m",
        title: "Raft 笔记",
        box: "nb1",
        path: "/d1.sy",
        sampleText: "Raft 共识算法",
        charCount: 500,
        vector: Float32Array.from([1, 0]),
        cachedAt: "",
      },
    ])

    const aiAdapter = new SiyuanAIAdapter({
      configReader: () => ({
        apiBaseURL: "https://api.example.com/v1",
        apiKey: "sk-test",
        apiModel: "deepseek-chat",
      }),
      fetchImpl: vi.fn(async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    items: [
                      {
                        id: "d1",
                        goalAlignment: 5,
                        infoDensity: 5,
                        urgency: 4,
                        summary: "详解 Raft 领导选举与日志复制机制",
                        suggestedState: "reading",
                        reason: "高密度核心技术",
                      },
                    ],
                  }),
                },
              },
            ],
          }),
      })) as any,
    })

    const docRepo = new SiyuanDocRepository({ sql: vi.fn() })
    const embeddingSync = new EmbeddingSyncService({
      aiAdapter,
      vectorStore,
      getDocMarkdown: async () => "",
    })
    const service = new LlmPriorityService({
      aiAdapter,
      docRepo,
      vectorStore,
      embeddingSync,
      getDocMarkdown: async () => "Raft 详细笔记",
    })

    const res = await service.runRubricTriage(
      [makeDoc("d1", "Raft 笔记", 5.0)],
      { goalText: "分布式系统", lowPriorityText: "", updatedAt: "" }
    )

    expect(res.proposals).toHaveLength(1)
    expect(res.proposals[0].afterPriority).toBeGreaterThan(8.5)
    expect((await vectorStore.get("d1"))?.aiSummary).toBe("详解 Raft 领导选举与日志复制机制")
  })

  it("planAndBuildSteeringProposals 解析自然语言并召回匹配文档生成 Dry-Run 预览", async () => {
    const aiAdapter = new SiyuanAIAdapter({
      configReader: () => ({
        apiBaseURL: "https://api.example.com/v1",
        apiKey: "sk-test",
        apiModel: "deepseek-chat",
        embeddingAPIBaseURL: "https://api.example.com/v1",
        embeddingAPIKey: "sk-test",
        embeddingAPIModel: "text-embedding-3-small",
      }),
      fetchImpl: vi.fn(async (url: any) => {
        if (String(url).includes("/embeddings")) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }),
          } as any
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      summary: "提升 Redis 相关文档优先级",
                      rules: [{ query: "Redis", action: "set", value: 8.8, reason: "面试高并发重点" }],
                    }),
                  },
                },
              ],
            }),
        } as any
      }),
    })

    const docRepo = new SiyuanDocRepository({
      sql: vi.fn(),
      fullTextSearchBlock: vi.fn(async () => ({
        code: 0,
        msg: "",
        data: { blocks: [{ id: "b1", rootID: "d-redis", hPath: "/Redis调优", content: "Redis", score: 0.9 }] },
      })),
    })
    const vectorStore = new DocVectorStore({ forceMemory: true })
    const embeddingSync = new EmbeddingSyncService({
      aiAdapter,
      vectorStore,
      getDocMarkdown: async () => "",
    })
    const service = new LlmPriorityService({
      aiAdapter,
      docRepo,
      vectorStore,
      embeddingSync,
      getDocMarkdown: async () => "",
    })

    const res = await service.planAndBuildSteeringProposals(
      "把 Redis 相关文档提到 8.8",
      [makeDoc("d-redis", "Redis 内存淘汰策略", 5.0), makeDoc("d-other", "旅游攻略", 5.0)]
    )

    expect(res.plan.rules).toHaveLength(1)
    expect(res.proposals).toHaveLength(1)
    expect(res.proposals[0].docId).toBe("d-redis")
    expect(res.proposals[0].afterPriority).toBe(8.8)
  })
})
