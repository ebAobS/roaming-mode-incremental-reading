import { describe, expect, it, vi } from "vitest"
import { ReadingProfileService } from "../ai/ReadingProfileService"
import { VibeStore } from "../storage/VibeStore"
import { VibeLearningService } from "./VibeLearningService"

describe("Phase 6 & 7: VibeLearningService", () => {
  it("prepares topic, streams grounded Q&A with [S1], runs retell evolution extraction, and saves QA with SVG asset + block refs", async () => {
    const uploadAsset = vi.fn(async () => ({
      code: 0,
      msg: "",
      data: { succMap: { "vl-test.svg": "assets/vibe-learning/vl-test.svg" } },
    }))
    const createDocWithMd = vi.fn(async () => ({ code: 0, msg: "", data: "new-saved-doc" }))

    const aiAdapter = {
      getStatus: vi.fn(() => ({ hasChatConfig: true, hasEmbeddingConfig: true })),
      chatCompletion: vi
        .fn()
        .mockResolvedValueOnce(
          JSON.stringify({
            title: "Rust 所有权模型",
            scope: "理解内存安全背后的所有权与借用规律",
            brief: "核心部件：所有者、借用、生命周期",
            starters: ["为什么需要所有权？", "可变借用为什么只能有一个？"],
          })
        )
        .mockResolvedValueOnce(
          JSON.stringify({
            domain: "Rust 语言",
            addKnownConcepts: ["单一所有者规则"],
            resolveWeakConcepts: [],
            addWeakOrMisconceptions: ["借用作用域结束时机"],
            addExcludeScope: [],
            reason: "复述掌握了所有权，但漏了 NLL 借用结束时机",
          })
        ),
      streamChatCompletion: vi.fn(async (_msgs: any, opts: any) => {
        const ndjson =
          '{"t":"text","md":"**所有权**让每个值有唯一主人 [S1]，离开作用域即释放。"}\n' +
          '{"t":"view","kind":"draw","title":"所有权转移","alt":"值从a移到b","svg":"<svg viewBox=\\"0 0 600 240\\"><rect x=\\"10\\" y=\\"10\\" width=\\"120\\" height=\\"40\\" style=\\"fill:var(--accent-soft)\\"/></svg>"}'
        opts?.onDelta?.(ndjson, ndjson)
        return ndjson
      }),
    } as any

    const service = new VibeLearningService({
      kernelApi: {
        sql: vi.fn(async () => ({ code: 0, msg: "", data: [] })),
        uploadAsset,
        createDocWithMd,
      } as any,
      docRepo: {
        listDocsExtended: vi.fn(async () => []),
        getDirectorySkeleton: vi.fn(async () => []),
      } as any,
      aiAdapter,
      vectorStore: { getMany: vi.fn(async () => new Map()) } as any,
      embeddingSync: {} as any,
      clusterService: {} as any,
      profileService: new ReadingProfileService({ aiAdapter }),
      retriever: {
        retrieveBlocks: vi.fn(async () => [
          {
            citeId: "S1",
            blockId: "blk-rust-1",
            docId: "doc-rust",
            docTitle: "Rust笔记",
            hpath: "/语言/Rust笔记",
            excerpt: "每个值在 Rust 中都有一个被称为其所有者的变量。",
          },
        ]),
      } as any,
      vibeStore: new VibeStore(),
    })

    const topic = await service.createAndPrepareTopic({
      title: "Rust 所有权",
      userInput: "只讲所有权设计原理，不讲语法细节",
      mode: "thematic_goal",
      targetDepth: "L2_principles",
      sourceDocIds: ["doc-rust"],
    })
    expect(topic.brief).toContain("所有者")
    expect(topic.starters).toHaveLength(2)

    const qa = await service.askInTopic({
      topicId: topic.id,
      question: "为什么 Rust 不需要 GC？",
    })
    expect(qa.blocks).toHaveLength(2)
    expect(qa.sources[0].citeId).toBe("S1")

    const evo = await service.extractSkillEvolutionFromRetell({
      topic,
      retellQa: qa,
    })
    expect(evo?.addKnownConcepts).toContain("单一所有者规则")
    expect(evo?.addWeakOrMisconceptions).toContain("借用作用域结束时机")

    const saved = await service.saveQAToSiyuanNote({
      topic,
      qa,
      mode: "new_child_doc",
      targetNotebookId: "nb-1",
      targetParentHpath: "/语言",
      newDocTitle: "Rust为什么不需要GC",
    })
    expect(saved.docId).toBe("new-saved-doc")
    expect(saved.uploadedAssets).toBe(1)
    expect(uploadAsset).toHaveBeenCalledTimes(1)
    expect(createDocWithMd).toHaveBeenCalledWith(
      "nb-1",
      "/语言/Rust为什么不需要GC",
      expect.stringContaining('((blk-rust-1 "Rust笔记"))')
    )
  })
})
