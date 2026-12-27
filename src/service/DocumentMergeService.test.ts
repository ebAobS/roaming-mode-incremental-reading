import { describe, expect, it, vi } from "vitest"
import GovernanceStore from "../storage/GovernanceStore"
import { DocumentMergeService } from "./DocumentMergeService"
import type { DocExtendedRow } from "../domain/types"

const makeMemoryStorage = () => {
  const store = new Map<string, any>()
  return {
    loadData: vi.fn(async (key: string) => store.get(key) ?? null),
    saveData: vi.fn(async (key: string, val: any) => {
      store.set(key, JSON.parse(JSON.stringify(val)))
    }),
  }
}

const makeDoc = (overrides: Partial<DocExtendedRow> & { id: string; title: string }): DocExtendedRow => ({
  box: "box1",
  path: `/${overrides.id}.sy`,
  hpath: `/${overrides.title}`,
  priority: 5,
  needsRepair: false,
  roamingCount: 0,
  roamingLast: "",
  visited: false,
  state: "reading",
  meta: {},
  updated: "20260101000000",
  created: "20260101000000",
  ...overrides,
})

describe("Phase 4B: DocumentMergeService", () => {
  it("scans proposals across both channels and filters LLM false positives", async () => {
    const storage = makeMemoryStorage()
    const governanceStore = new GovernanceStore(storage)

    const docs = [
      makeDoc({ id: "a1", title: "Docker Compose Guide" }),
      makeDoc({ id: "a2", title: "Docker Compose Notes" }),
      makeDoc({ id: "b1", title: "2024 Q1 Review" }),
      makeDoc({ id: "b2", title: "2025 Q1 Review" }),
    ]

    const vectors = new Map<string, any>([
      ["a1", { docId: "a1", vector: new Float32Array([1, 0]), sampleText: "docker compose", charCount: 800 }],
      ["a2", { docId: "a2", vector: new Float32Array([0.99, 0.03]), sampleText: "docker compose yaml", charCount: 400 }],
      ["b1", { docId: "b1", vector: new Float32Array([0, 1]), sampleText: "2024 q1 review", charCount: 700 }],
      ["b2", { docId: "b2", vector: new Float32Array([0.02, 0.99]), sampleText: "2025 q1 review", charCount: 720 }],
    ])

    const service = new DocumentMergeService({
      kernelApi: { sql: vi.fn() } as any,
      docRepo: {
        listDocsExtended: vi.fn(async () => docs),
        getDocumentRefsGraph: vi.fn(async () => []),
        getIncomingDocRefsCount: vi.fn(async () => new Map([["a2", 2]])),
      } as any,
      aiAdapter: {
        assertEmbeddingConfigured: vi.fn(),
        getStatus: vi.fn(() => ({ hasEmbeddingConfig: true, hasChatConfig: true })),
      } as any,
      embeddingSync: {
        ensureDocVectors: vi.fn(async () => ({ records: vectors })),
      } as any,
      llmMerge: {
        enrichProposal: vi.fn(async (cards: any[]) => {
          const ids = cards.map((c) => c.docId)
          if (ids.includes("b1")) {
            return {
              isFalsePositive: true,
              relationLabel: "duplicate" as const,
              suggestedOrder: ids,
              suggestedTitles: [cards[0].title],
              reason: "不同年份复盘不应合并",
            }
          }
          return {
            isFalsePositive: false,
            relationLabel: "complementary" as const,
            suggestedOrder: ["a1", "a2"],
            suggestedTitles: ["Docker Compose 完整指南"],
            reason: "两篇笔记均讲解 Docker Compose 配置",
          }
        }),
      } as any,
      governanceStore,
    })

    const res = await service.scanProposals({
      filterCondition: "",
      similarityThreshold: 0.85,
      enableLlmEnrich: true,
    })

    expect(res.filteredFalsePositives).toBe(1)
    expect(res.proposals).toHaveLength(1)
    expect(res.proposals[0].relationLabel).toBe("complementary")
    expect(res.proposals[0].suggestedTitles).toEqual(["Docker Compose 完整指南"])
    expect(res.proposals[0].docs.find((d) => d.docId === "a2")?.incomingDocRefs).toBe(2)
  })

  it("executes lossless_move merge with full backup, native moveBlock preserving Block IDs, priority fusion, child reparenting, redirect stub, and soft archive", async () => {
    const storage = makeMemoryStorage()
    const governanceStore = new GovernanceStore(storage)

    const renameDoc = vi.fn(async () => ({ code: 0, msg: "", data: null }))
    const appendBlock = vi.fn(async (parentId: string) => ({
      code: 0,
      msg: "",
      data: [{ doOperations: [{ id: `inserted-${parentId}` }] }],
    }))
    const getChildBlocks = vi.fn(async (docId: string) => {
      if (docId === "host1") return { code: 0, msg: "", data: [{ id: "h-blk-1" }] }
      if (docId === "src1") return { code: 0, msg: "", data: [{ id: "s-blk-1" }, { id: "s-blk-2" }] }
      return { code: 0, msg: "", data: [] }
    })
    const moveBlock = vi.fn(async () => ({ code: 0, msg: "", data: null }))
    const moveDocsByID = vi.fn(async () => ({ code: 0, msg: "", data: null }))
    const getDocMarkdown = vi.fn(async (id: string) => `# Markdown of ${id}`)

    const updateDocLifecycleAttrs = vi.fn(async () => {})

    const service = new DocumentMergeService({
      kernelApi: {
        sql: vi.fn(),
        getDocMarkdown,
        renameDoc,
        appendBlock,
        getChildBlocks,
        moveBlock,
        moveDocsByID,
      } as any,
      docRepo: {
        getDocsBasicInfo: vi.fn(async () => [
          { id: "host1", title: "Old Host", box: "box1", path: "/host1.sy", hpath: "/Old Host" },
          { id: "src1", title: "Fragment Note", box: "box1", path: "/src1.sy", hpath: "/Fragment Note" },
        ]),
        getDocLifecycleAttrs: vi.fn(async (id: string) =>
          id === "host1" ? { priority: 5.5, state: "reading" } : { priority: 8.2, state: "reading" }
        ),
        updateDocLifecycleAttrs,
        getDirectChildDocIds: vi.fn(async (id: string) => (id === "src1" ? ["child-of-src1"] : [])),
        getIncomingDocRefsCount: vi.fn(async () => new Map([["src1", 3]])),
        ensureArchiveParentDoc: vi.fn(async () => "archive-folder-id"),
      } as any,
      aiAdapter: {} as any,
      embeddingSync: {} as any,
      llmMerge: {} as any,
      governanceStore,
    })

    const res = await service.executeMerge({
      orderedDocIds: ["host1", "src1"],
      targetTitle: "Unified Guide",
      mode: "lossless_move",
      insertSectionHeadings: true,
      softArchiveSources: true,
    })

    expect(res.hostDocId).toBe("host1")
    expect(res.hostTitle).toBe("Unified Guide")
    expect(res.movedBlockCount).toBe(2)
    expect(res.reparentedChildDocCount).toBe(1)
    expect(res.archivedSourceCount).toBe(1)

    // 1. Pre-merge Markdown backup persisted
    const mem = await governanceStore.getMergeMemory()
    expect(mem.backups).toHaveLength(1)
    expect(mem.backups[0].id).toBe(res.backupId)
    expect(mem.backups[0].sources).toHaveLength(2)

    // 2. Host renamed
    expect(renameDoc).toHaveBeenCalledWith("box1", "/host1.sy", "Unified Guide")

    // 3. Section heading inserted & source blocks moved in exact order preserving Block IDs
    expect(appendBlock).toHaveBeenCalledWith("host1", "## Fragment Note", "markdown")
    expect(moveBlock).toHaveBeenNthCalledWith(1, "s-blk-1", "inserted-host1", "host1")
    expect(moveBlock).toHaveBeenNthCalledWith(2, "s-blk-2", "s-blk-1", "host1")

    // 4. Priority fused to max (8.2) on host; source marked state = done
    expect(updateDocLifecycleAttrs).toHaveBeenCalledWith("host1", { priority: 8.2, state: "reading" })
    expect(updateDocLifecycleAttrs).toHaveBeenCalledWith("src1", { state: "done" })

    // 5. Child doc reparented onto host
    expect(moveDocsByID).toHaveBeenCalledWith(["child-of-src1"], "host1")

    // 6. Redirect stub appended because incomingDocRefs = 3, then soft-archived
    expect(appendBlock).toHaveBeenCalledWith(
      "src1",
      expect.stringContaining('((host1 "Unified Guide"))'),
      "markdown"
    )
    expect(moveDocsByID).toHaveBeenCalledWith(["src1"], "archive-folder-id")
  })

  it("executes ai_synthesize mode and persists rejected merge proposals", async () => {
    const storage = makeMemoryStorage()
    const governanceStore = new GovernanceStore(storage)
    const appendBlock = vi.fn(async () => ({ code: 0, msg: "", data: [] }))

    const service = new DocumentMergeService({
      kernelApi: {
        sql: vi.fn(),
        getDocMarkdown: vi.fn(async () => "raw"),
        appendBlock,
        moveDocsByID: vi.fn(async () => ({ code: 0, msg: "", data: null })),
      } as any,
      docRepo: {
        getDocsBasicInfo: vi.fn(async () => [
          { id: "h1", title: "H1", box: "box1", path: "/h1.sy", hpath: "/H1" },
          { id: "s1", title: "S1", box: "box1", path: "/s1.sy", hpath: "/S1" },
        ]),
        getDocLifecycleAttrs: vi.fn(async () => ({ priority: 6, state: "reading" })),
        updateDocLifecycleAttrs: vi.fn(async () => {}),
        getDirectChildDocIds: vi.fn(async () => []),
        getIncomingDocRefsCount: vi.fn(async () => new Map()),
        ensureArchiveParentDoc: vi.fn(async () => "archive-id"),
      } as any,
      aiAdapter: {} as any,
      embeddingSync: {} as any,
      llmMerge: {} as any,
      governanceStore,
    })

    const res = await service.executeMerge({
      orderedDocIds: ["h1", "s1"],
      targetTitle: "H1",
      mode: "ai_synthesize",
      synthesizedMarkdown: "## 整理后的精华\n- 要点 1",
    })

    expect(res.movedBlockCount).toBe(1)
    expect(appendBlock).toHaveBeenCalledWith("h1", expect.stringContaining("## 整理后的精华"), "markdown")

    await service.rejectProposal(["s1", "h1"])
    const mem = await governanceStore.getMergeMemory()
    expect(mem.rejectedGroupKeys).toEqual(["h1::s1"])
  })
})
