import { describe, expect, it, vi } from "vitest"
import GovernanceStore from "../storage/GovernanceStore"
import UndoSnapshotStore from "../storage/UndoSnapshotStore"
import { TaxonomyFilingService, type FilingProposalItem } from "./TaxonomyFilingService"
import type { DirectoryNode, DocExtendedRow } from "../domain/types"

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
  path: `/inbox/${overrides.id}.sy`,
  hpath: `/Inbox/${overrides.title}`,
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

describe("Phase 4A: TaxonomyFilingService", () => {
  const skeleton: DirectoryNode[] = [
    { id: "dir-ai", box: "box1", path: "/dir-ai.sy", hpath: "/AI", title: "AI", depth: 1, childDocCount: 2 },
    { id: "dir-fin", box: "box1", path: "/dir-fin.sy", hpath: "/Finance", title: "Finance", depth: 1, childDocCount: 1 },
  ]

  it("generates a filing round using Embedding centroids + LLM classification", async () => {
    const storage = makeMemoryStorage()
    const governanceStore = new GovernanceStore(storage)
    const undoStore = new UndoSnapshotStore(storage)

    const docs = [
      makeDoc({ id: "doc-llm", title: "LLM Agents" }),
      makeDoc({ id: "doc-etf", title: "Index ETF Guide" }),
    ]

    const vectors = new Map<string, any>([
      ["dir-ai", { docId: "dir-ai", vector: new Float32Array([1, 0]), sampleText: "AI", charCount: 100 }],
      ["dir-fin", { docId: "dir-fin", vector: new Float32Array([0, 1]), sampleText: "Finance", charCount: 100 }],
      ["doc-llm", { docId: "doc-llm", vector: new Float32Array([0.98, 0.02]), sampleText: "Agent reasoning", charCount: 200 }],
      ["doc-etf", { docId: "doc-etf", vector: new Float32Array([0.05, 0.95]), sampleText: "Portfolio ETF", charCount: 200 }],
    ])

    const service = new TaxonomyFilingService({
      kernelApi: {
        sql: vi.fn(),
        moveDocsByID: vi.fn(),
      } as any,
      docRepo: {
        listDocsExtended: vi.fn(async () => docs),
        getDirectorySkeleton: vi.fn(async () => skeleton),
        getDocsBasicInfo: vi.fn(async () => skeleton.map((s) => ({ id: s.id, title: s.title, box: s.box, path: s.path, hpath: s.hpath }))),
        getDirectChildDocIds: vi.fn(async () => []),
      } as any,
      aiAdapter: {
        assertEmbeddingConfigured: vi.fn(),
        getStatus: vi.fn(() => ({ hasEmbeddingConfig: true, hasChatConfig: true })),
      } as any,
      vectorStore: {
        getMany: vi.fn(async () => new Map()),
      } as any,
      embeddingSync: {
        ensureDocVectors: vi.fn(async () => ({ records: vectors })),
      } as any,
      llmFiling: {
        classifyBatch: vi.fn(async () =>
          new Map([
            ["doc-llm", { docId: "doc-llm", targetId: "dir-ai", confidence: 0.92, reason: "属于人工智能主题" }],
            ["doc-etf", { docId: "doc-etf", targetId: "dir-fin", confidence: 0.65, reason: "属于金融理财主题" }],
          ])
        ),
        induceFilingRules: vi.fn(async () => ["AI/Agent 文档归入 /AI"]),
      } as any,
      governanceStore,
      undoStore,
    })

    const round = await service.generateNextRound({
      sourceFilterCondition: "",
      batchSize: 6,
      roundNumber: 1,
    })

    expect(round.totalUnfiled).toBe(2)
    expect(round.proposals).toHaveLength(2)
    expect(round.proposals[0].docId).toBe("doc-llm")
    expect(round.proposals[0].suggestedTargetId).toBe("dir-ai")
    expect(round.proposals[0].action).toBe("approve")
    expect(round.proposals[1].docId).toBe("doc-etf")
    expect(round.proposals[1].action).toBe("skip")
  })

  it("commits approve/correct/reject decisions, creates new folders when approved, records UndoSnapshot, and rolls back cleanly", async () => {
    const storage = makeMemoryStorage()
    const governanceStore = new GovernanceStore(storage)
    const undoStore = new UndoSnapshotStore(storage)

    const moveDocsByID = vi.fn(async () => ({ code: 0, msg: "", data: null }))
    const createDocWithMd = vi.fn(async () => ({ code: 0, msg: "", data: "dir-new-agents" }))
    const induceFilingRules = vi.fn(async () => ["所有 Agent 笔记归入 /AI/Agents"])

    const service = new TaxonomyFilingService({
      kernelApi: {
        sql: vi.fn(),
        moveDocsByID,
        createDocWithMd,
      } as any,
      docRepo: {} as any,
      aiAdapter: {} as any,
      vectorStore: {} as any,
      embeddingSync: {} as any,
      llmFiling: {
        induceFilingRules,
      } as any,
      governanceStore,
      undoStore,
    })

    const proposals: FilingProposalItem[] = [
      {
        docId: "d-approve",
        title: "Agent Patterns",
        box: "box1",
        currentPath: "/inbox/d-approve.sy",
        currentHpath: "/Inbox/Agent Patterns",
        snippet: "agent snippet",
        childDocCount: 0,
        suggestedTargetId: "dir-ai",
        suggestedTargetHpath: "/AI",
        proposedNewPath: "/AI/Agents",
        confidence: 0.91,
        reason: "AI topic",
        action: "approve",
        chosenTargetId: "dir-ai",
        approveNewFolder: true,
      },
      {
        docId: "d-correct",
        title: "Quant Trading",
        box: "box1",
        currentPath: "/inbox/d-correct.sy",
        currentHpath: "/Inbox/Quant Trading",
        snippet: "quant snippet",
        childDocCount: 0,
        suggestedTargetId: "dir-ai",
        suggestedTargetHpath: "/AI",
        confidence: 0.8,
        reason: "AI guess",
        action: "correct",
        chosenTargetId: "dir-fin",
        correctionNote: "量化交易放金融",
      },
      {
        docId: "d-reject",
        title: "Misc Note",
        box: "box1",
        currentPath: "/inbox/d-reject.sy",
        currentHpath: "/Inbox/Misc Note",
        snippet: "misc",
        childDocCount: 0,
        suggestedTargetId: "dir-ai",
        suggestedTargetHpath: "/AI",
        confidence: 0.7,
        reason: "weak guess",
        action: "reject",
        chosenTargetId: "dir-ai",
      },
    ]

    const commitRes = await service.commitReviewRound({
      proposals,
      availableTargets: skeleton,
      roundNumber: 1,
    })

    expect(commitRes.movedCount).toBe(2)
    expect(commitRes.approvedCount).toBe(1)
    expect(commitRes.correctedCount).toBe(1)
    expect(commitRes.rejectedCount).toBe(1)
    expect(commitRes.createdFoldersCount).toBe(1)
    expect(commitRes.snapshot).not.toBeNull()
    expect(commitRes.snapshot!.moveEntries).toHaveLength(2)

    // Verify new folder creation and move calls
    expect(createDocWithMd).toHaveBeenCalledWith("box1", "/AI/Agents", "")
    expect(moveDocsByID).toHaveBeenNthCalledWith(1, ["d-approve"], "dir-new-agents")
    expect(moveDocsByID).toHaveBeenNthCalledWith(2, ["d-correct"], "dir-fin")

    // Verify governance memory persistence (exemplars, blacklist, filedDocs)
    const memory = await governanceStore.getFilingMemory()
    expect(memory.exemplars).toHaveLength(2)
    expect(memory.exemplars.some((e) => e.docId === "d-correct" && e.kind === "corrected" && e.note === "量化交易放金融")).toBe(true)
    expect(memory.rejectedTargetsByDoc["d-reject"]).toEqual(["dir-ai"])
    expect(Object.keys(memory.filedDocs).sort()).toEqual(["d-approve", "d-correct"])

    // Verify rulebook induction
    const rules = await service.induceAndSaveRulebook()
    expect(induceFilingRules).toHaveBeenCalledTimes(1)
    expect(rules).toEqual(["所有 Agent 笔记归入 /AI/Agents"])

    // Verify one-click rollback moves documents back to original parent ("inbox") and unmarks filedDocs
    moveDocsByID.mockClear()
    const undoRes = await service.undoFilingSnapshot(commitRes.snapshot!.id)
    expect(undoRes.restoredCount).toBe(2)
    expect(moveDocsByID).toHaveBeenCalledWith(["d-correct"], "inbox")
    expect(moveDocsByID).toHaveBeenCalledWith(["d-approve"], "inbox")

    const afterUndo = await governanceStore.getFilingMemory()
    expect(Object.keys(afterUndo.filedDocs)).toHaveLength(0)
  })
})
