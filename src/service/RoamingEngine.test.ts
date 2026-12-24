import { describe, expect, it, vi } from "vitest"
import RoamingEngine from "./RoamingEngine"
import { SiyuanAIAdapter } from "../ai/SiyuanAIAdapter"
import { DocVectorStore } from "../storage/DocVectorStore"
import { SiyuanDocRepository } from "../storage/SiyuanDocRepository"
import { BanditStore } from "../storage/BanditStore"
import RandomDocConfig from "../models/RandomDocConfig"
import { EmbeddingNotConfiguredError } from "../domain/types"

describe("RoamingEngine Phase 1 五路召回、图谱 PPR、MMR 与 Softmax 集成测试", () => {
  const buildMockPluginAndRepo = (hasEmbedding: boolean) => {
    const docs = [
      { id: "anchor", content: "Rust 异步运行时", box: "nb1", path: "/anchor.sy", updated: "20260110", priorityValue: "8.0", roamingCountValue: "5", roamingLastValue: "2026-12-24T10:00:00.000Z", visitCountValue: "1", roamStateValue: "reading", priorityMetaValue: "" },
      { id: "linked", content: "Tokio 任务调度", box: "nb1", path: "/linked.sy", updated: "20260109", priorityValue: "7.5", roamingCountValue: "0", roamingLastValue: "", visitCountValue: "", roamStateValue: "inbox", priorityMetaValue: "" },
      { id: "dormant", content: "沉睡老笔记", box: "nb1", path: "/dormant.sy", updated: "20250101", priorityValue: "6.5", roamingCountValue: "1", roamingLastValue: "2025-06-01T00:00:00.000Z", visitCountValue: "", roamStateValue: "reading", priorityMetaValue: "" },
      { id: "done-doc", content: "已归档文档", box: "nb1", path: "/done.sy", updated: "20260108", priorityValue: "10.0", roamingCountValue: "10", roamingLastValue: "2026-12-01T00:00:00.000Z", visitCountValue: "", roamStateValue: "done", priorityMetaValue: "" },
    ]

    const kernelApi = {
      sql: vi.fn(async (stmt: string) => {
        if (stmt.includes("FROM refs")) {
          return { code: 0, msg: "", data: [{ sourceDocId: "anchor", targetDocId: "linked", weight: 3 }] }
        }
        if (stmt.includes("LEFT JOIN attributes p")) {
          const excludeDone = stmt.includes("custom-roam-state") && stmt.includes("'done'")
          return {
            code: 0,
            msg: "",
            data: docs.filter((d) => !(excludeDone && d.roamStateValue === "done")),
          }
        }
        return { code: 0, msg: "", data: [] }
      }),
      getDocMarkdown: vi.fn(async (id: string) => `# ${id}\n\n测试内容 ${id}`),
      fullTextSearchBlock: vi.fn(async () => ({ code: 0, msg: "", data: { blocks: [] } })),
    }

    const aiAdapter = new SiyuanAIAdapter({
      kernelApi,
      configReader: () =>
        hasEmbedding
          ? {
              embedding: {
                enabled: true,
                baseURL: "https://api.example.com/v1",
                apiKey: "sk-test",
                name: "text-embedding-3-small",
              },
            }
          : { embedding: { enabled: false } },
      fetchImpl: vi.fn(async (_url: any, init: any) => {
        const body = JSON.parse(init.body)
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              data: (body.input as string[]).map((text, index) => ({
                index,
                embedding: text.includes("linked") || text.includes("anchor") ? [0.95, 0.31] : [0.2, 0.98],
              })),
            }),
        } as unknown as Response
      }),
    })

    const docRepo = new SiyuanDocRepository(kernelApi)
    const vectorStore = new DocVectorStore({ forceMemory: true })
    const banditStore = new BanditStore()
    const plugin: any = {
      kernelApi,
      docRepository: docRepo,
      aiAdapter,
      docVectorStore: vectorStore,
      banditStore,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    }
    const reviewer: any = {
      buildFilterCondition: vi.fn(async () => ""),
      markDocVisited: vi.fn(async () => {}),
      resetVisited: vi.fn(async () => {}),
    }

    return { plugin, reviewer, engine: new RoamingEngine(plugin) }
  }

  it("已配置思源 Embedding 时：排除 done 归档文档，双链 + 语义命中 linked 排第一且带可解释徽章", async () => {
    const { engine, reviewer } = buildMockPluginAndRepo(true)
    const recs = await engine.getRecommendations({
      reviewer,
      presetId: "follow",
    })

    expect(recs.some((r) => r.id === "done-doc")).toBe(false)
    expect(recs[0].id).toBe("linked")
    expect(recs[0].isDirectGraphLink).toBe(true)
    expect(recs[0].chips.some((c) => c.type === "graph")).toBe(true)
  })

  it("未配置思源 Embedding 时：智能推荐明确抛错引导，但基础漫游 selectNextDoc 仍可用其余 4 路流畅选文", async () => {
    const { engine, reviewer } = buildMockPluginAndRepo(false)

    await expect(engine.getRecommendations({ reviewer })).rejects.toBeInstanceOf(EmbeddingNotConfiguredError)

    const cfg = new RandomDocConfig()
    cfg.roamPreset = "focus"
    cfg.roamTemperature = 0.05
    const next = await engine.selectNextDoc({ reviewer, mainConfig: cfg })

    expect(next.docId).toBe("linked")
    expect(reviewer.markDocVisited).toHaveBeenCalledWith("linked")
  })
})
