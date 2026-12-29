import { describe, expect, it, vi } from "vitest"
import { QuickSummarizeService } from "./QuickSummarizeService"
import { ReadingProfileService } from "../ai/ReadingProfileService"

describe("Phase 5: QuickSummarizeService", () => {
  it("streams summary, backfills DocVectorStore.aiSummary for full docs, and inserts block cleanly", async () => {
    const putManyMock = vi.fn(async () => {})
    const insertBlockMock = vi.fn(async () => ({ code: 0, msg: "", data: [] }))
    const aiAdapter = {
      streamChatCompletion: vi.fn(async (_msgs: any, opts: any) => {
        opts?.onDelta?.("核心结论：", "核心结论：")
        opts?.onDelta?.("所有权消除悬垂指针。", "核心结论：所有权消除悬垂指针。")
        return "核心结论：所有权消除悬垂指针。"
      }),
    } as any

    const profileService = new ReadingProfileService({ aiAdapter })
    const vectorStore = {
      get: vi.fn(async () => ({
        docId: "doc-1",
        updatedHash: "h1",
        modelFingerprint: "m1",
        title: "Rust",
        box: "b1",
        path: "/doc-1.sy",
        sampleText: "sample",
        charCount: 500,
        vector: new Float32Array([1, 0]),
        cachedAt: "2026-01-01",
      })),
      putMany: putManyMock,
    } as any

    const service = new QuickSummarizeService({
      aiAdapter,
      profileService,
      vectorStore,
      kernelApi: { sql: vi.fn(), insertBlock: insertBlockMock } as any,
    })

    const chunks: string[] = []
    const res = await service.summarize({
      text: "Rust 通过编译期所有权检查保证内存安全。",
      style: "tldr",
      title: "Rust",
      docId: "doc-1",
      isFullDoc: true,
      onDelta: (d) => chunks.push(d),
    })

    expect(res).toBe("核心结论：所有权消除悬垂指针。")
    expect(chunks).toHaveLength(2)
    expect(putManyMock).toHaveBeenCalledWith([
      expect.objectContaining({
        docId: "doc-1",
        aiSummary: "核心结论：所有权消除悬垂指针。",
      }),
    ])

    await service.insertSummaryIntoSiyuan({
      summaryMarkdown: res,
      style: "tldr",
      position: "after_block",
      blockId: "blk-99",
    })
    expect(insertBlockMock).toHaveBeenCalledWith(
      expect.objectContaining({
        previousID: "blk-99",
        data: expect.stringContaining("核心结论：所有权消除悬垂指针。"),
      })
    )
  })
})
