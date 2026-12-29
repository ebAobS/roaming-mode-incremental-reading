import { describe, expect, it, vi } from "vitest"
import { buildSiyuanFlashcardMarkdown, ensureClozeSyntax } from "../domain/flashcardBuilder"
import { LlmFlashcardService } from "../ai/LlmFlashcardService"
import { ReadingProfileService } from "../ai/ReadingProfileService"
import { FlashcardStudioService } from "./FlashcardStudioService"

describe("Phase 8: flashcardBuilder & FlashcardStudioService", () => {
  it("builds native SiYuan Q/A list-item and ==cloze== flashcards with block backlinks", () => {
    const qaMd = buildSiyuanFlashcardMarkdown({
      id: "1",
      type: "qa",
      front: "为什么 Transformer 需要位置编码？",
      back: "自注意力机制本身对词序置换不变。",
      sourceBlockId: "blk-tr-1",
      sourceDocTitle: "Attention论文",
      tags: ["大模型"],
      selected: true,
    })
    expect(qaMd).toContain('- **Q：** 为什么 Transformer 需要位置编码？ ((blk-tr-1 "Attention论文")) #大模型#')
    expect(qaMd).toContain("  - 自注意力机制本身对词序置换不变。")

    const clozeMd = buildSiyuanFlashcardMarkdown({
      id: "2",
      type: "cloze",
      front: "KV Cache 通过缓存历史 ==Key 和 Value== 矩阵避免自回归解码重复计算。",
      back: "",
      sourceDocId: "doc-kv",
      sourceDocTitle: "推理优化",
      tags: [],
      selected: true,
    })
    expect(ensureClozeSyntax(clozeMd)).toBe(true)
    expect(clozeMd).toContain('((doc-kv "推理优化"))')
  })

  it("generates drafts, writes approved cards via appendBlock, registers via addRiffCards, and marks saturation", async () => {
    let seq = 0
    const appendBlock = vi.fn(async () => ({
      code: 0,
      msg: "",
      data: [{ doOperations: [{ id: `new-blk-${++seq}` }] }],
    }))
    const addRiffCards = vi.fn(async () => ({ code: 0, msg: "", data: {} }))
    const updateDocLifecycleAttrs = vi.fn(async () => {})

    const aiAdapter = {
      chatCompletion: vi.fn(async () =>
        JSON.stringify({
          cards: [
            {
              type: "qa",
              front: "Raft 中任期号 Term 的核心作用是什么？",
              back: "充当分布式逻辑时钟，用于识别过期领导者与过时请求。",
              tags: ["分布式"],
            },
            {
              type: "cloze",
              front: "在 Raft 中，只有包含 ==最新已提交日志== 的候选者才能赢得选举。",
              back: "",
              tags: ["分布式"],
            },
          ],
        })
      ),
    } as any

    const service = new FlashcardStudioService({
      kernelApi: {
        sql: vi.fn(),
        getRiffDecks: vi.fn(async () => ({
          code: 0,
          msg: "",
          data: [{ id: "deck-1", name: "脑图闪卡", size: 1 }],
        })),
        createRiffDeck: vi.fn(async (name: string) => ({
          code: 0,
          msg: "",
          data: { deck: { id: "deck-new", name, size: 0 } },
        })),
        appendBlock,
        addRiffCards,
      } as any,
      docRepo: {
        getDocsBasicInfo: vi.fn(async () => []),
        getDocLifecycleAttrs: vi.fn(async () => ({ priority: 7, state: "reading", meta: { deepReadCount: 2 } })),
        updateDocLifecycleAttrs,
      } as any,
      profileService: new ReadingProfileService({ aiAdapter }),
      llmFlashcard: new LlmFlashcardService(aiAdapter),
    })

    const decks = await service.listDecks()
    expect(decks[0].id).toBe("deck-1")

    const drafts = await service.generateDrafts({
      sourceText: "Raft 通过 Term 和日志完整性约束保证共识安全。",
      sourceDocIds: ["doc-raft"],
      topicTitle: "Raft 共识",
      count: 2,
    })
    expect(drafts).toHaveLength(2)

    const res = await service.commitApprovedCards({
      cards: drafts,
      deckId: "deck-1",
      destinationMode: "append_source_doc",
      targetDocId: "doc-raft",
      markSourceDocsSaturated: true,
      sourceDocIds: ["doc-raft"],
    })

    expect(res.createdCardCount).toBe(2)
    expect(addRiffCards).toHaveBeenCalledWith("deck-1", ["new-blk-2", "new-blk-3"])
    expect(updateDocLifecycleAttrs).toHaveBeenCalledWith("doc-raft", {
      meta: { deepReadCount: 4 },
    })
  })
})
