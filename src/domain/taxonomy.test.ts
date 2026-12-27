import { describe, expect, it } from "vitest"
import {
  buildDirectoryCentroids,
  getParentIdFromDoc,
  isMoveCreatingCycle,
  recallTopCandidateDirectories,
  selectNextFilingBatch,
  selectRelevantExemplars,
} from "./taxonomy"
import type { DirectoryNode, DocExtendedRow } from "./types"
import type { FilingExemplar } from "../storage/GovernanceStore"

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

const makeNode = (overrides: Partial<DirectoryNode> & { id: string; title: string; path: string }): DirectoryNode => ({
  box: "box1",
  hpath: `/${overrides.title}`,
  depth: 1,
  childDocCount: 0,
  ...overrides,
})

const vec = (...vals: number[]): Float32Array => new Float32Array(vals)

describe("Phase 4A: taxonomy pure domain algorithms", () => {
  it("extracts parent document ID or notebook box from SiYuan path", () => {
    expect(getParentIdFromDoc({ box: "boxA", path: "/parent1/child1.sy" })).toBe("parent1")
    expect(getParentIdFromDoc({ box: "boxA", path: "/root/mid/leaf.sy" })).toBe("mid")
    expect(getParentIdFromDoc({ box: "boxA", path: "/topdoc.sy" })).toBe("boxA")
    expect(getParentIdFromDoc({ box: "boxA", path: "" })).toBe("boxA")
  })

  it("blocks moving a document into itself or any descendant to prevent directory cycles", () => {
    expect(
      isMoveCreatingCycle({
        sourceDocId: "d1",
        sourcePath: "/d1.sy",
        targetNodeId: "d1",
        targetPath: "/d1.sy",
      })
    ).toBe(true)

    expect(
      isMoveCreatingCycle({
        sourceDocId: "d1",
        sourcePath: "/d1.sy",
        targetNodeId: "d2",
        targetPath: "/d1/d2.sy",
      })
    ).toBe(true)

    expect(
      isMoveCreatingCycle({
        sourceDocId: "d1",
        sourcePath: "/d1.sy",
        targetNodeId: "d3",
        targetPath: "/d1/d2/d3.sy",
      })
    ).toBe(true)

    expect(
      isMoveCreatingCycle({
        sourceDocId: "d1",
        sourcePath: "/d1.sy",
        targetNodeId: "d10",
        targetPath: "/d10.sy",
      })
    ).toBe(false)
  })

  it("builds dynamic directory centroids combining the directory doc and its subtree children", () => {
    const dirAI = makeNode({ id: "dir-ai", title: "AI", path: "/dir-ai.sy", hpath: "/AI" })
    const dirFin = makeNode({ id: "dir-fin", title: "Finance", path: "/dir-fin.sy", hpath: "/Finance" })

    const docs: DocExtendedRow[] = [
      makeDoc({ id: "child-1", title: "Transformers", path: "/dir-ai/child-1.sy" }),
      makeDoc({ id: "child-2", title: "RAG", path: "/dir-ai/sub/child-2.sy" }),
      makeDoc({ id: "other", title: "Stocks", path: "/dir-fin/other.sy" }),
    ]

    const vectors = new Map<string, Float32Array>([
      ["dir-ai", vec(1, 0, 0)],
      ["child-1", vec(0.9, 0.1, 0)],
      ["child-2", vec(0.8, 0.2, 0)],
      ["dir-fin", vec(0, 1, 0)],
      ["other", vec(0, 0.95, 0.05)],
    ])

    const centroids = buildDirectoryCentroids({
      skeletonNodes: [dirAI, dirFin],
      allDocs: docs,
      vectors,
    })

    expect(centroids).toHaveLength(2)
    expect(centroids[0].memberCount).toBe(2)
    expect(centroids[0].sampleChildTitles).toEqual(["Transformers", "RAG"])
    expect(centroids[0].centroid).not.toBeNull()
    expect(centroids[0].centroid![0]).toBeGreaterThan(0.9)

    expect(centroids[1].memberCount).toBe(1)
    expect(centroids[1].centroid![1]).toBeGreaterThan(0.9)
  })

  it("selects a diverse calibration batch spanning multiple topic clusters", () => {
    const docs: DocExtendedRow[] = [
      makeDoc({ id: "a1", title: "A1" }),
      makeDoc({ id: "a2", title: "A2" }),
      makeDoc({ id: "a3", title: "A3" }),
      makeDoc({ id: "b1", title: "B1" }),
      makeDoc({ id: "b2", title: "B2" }),
      makeDoc({ id: "b3", title: "B3" }),
      makeDoc({ id: "c1", title: "C1" }),
      makeDoc({ id: "c2", title: "C2" }),
    ]
    const vectors = new Map<string, Float32Array>([
      ["a1", vec(1, 0, 0)],
      ["a2", vec(0.98, 0.02, 0)],
      ["a3", vec(0.95, 0.05, 0)],
      ["b1", vec(0, 1, 0)],
      ["b2", vec(0.02, 0.98, 0)],
      ["b3", vec(0.05, 0.95, 0)],
      ["c1", vec(0, 0, 1)],
      ["c2", vec(0, 0.03, 0.97)],
    ])

    const batch = selectNextFilingBatch({
      unfiledDocs: docs,
      vectors,
      batchSize: 3,
      roundNumber: 1,
    })

    expect(batch).toHaveLength(3)
    const prefixes = new Set(batch.map((d) => d.id[0]))
    expect(prefixes.size).toBe(3)
  })

  it("recalls top candidate directories while filtering out current parent, cycles, and rejected targets", () => {
    const dirCurr = makeNode({ id: "dir-curr", title: "Inbox", path: "/dir-curr.sy" })
    const dirDesc = makeNode({ id: "dir-desc", title: "Child", path: "/dir-curr/doc1/dir-desc.sy" })
    const dirRej = makeNode({ id: "dir-rej", title: "Rejected", path: "/dir-rej.sy" })
    const dirBest = makeNode({ id: "dir-best", title: "AI", path: "/dir-best.sy" })
    const dirSecond = makeNode({ id: "dir-second", title: "Math", path: "/dir-second.sy" })

    const doc = makeDoc({
      id: "doc1",
      title: "LLM Note",
      path: "/dir-curr/doc1.sy",
    })

    const centroids = [
      { node: dirCurr, centroid: vec(1, 0), sampleChildTitles: [], memberCount: 5 },
      { node: dirDesc, centroid: vec(1, 0), sampleChildTitles: [], memberCount: 1 },
      { node: dirRej, centroid: vec(1, 0), sampleChildTitles: [], memberCount: 2 },
      { node: dirBest, centroid: vec(0.95, 0.05), sampleChildTitles: ["GPT"], memberCount: 3 },
      { node: dirSecond, centroid: vec(0.4, 0.9), sampleChildTitles: ["Calculus"], memberCount: 1 },
    ]

    const matches = recallTopCandidateDirectories({
      doc,
      docVector: vec(1, 0),
      directoryCentroids: centroids,
      rejectedTargetIds: ["dir-rej"],
      topK: 5,
    })

    expect(matches.map((m) => m.node.id)).toEqual(["dir-best", "dir-second"])
    expect(matches[0].similarity).toBeGreaterThan(matches[1].similarity)
  })

  it("ranks semantically relevant exemplars and boosts user corrections over simple approvals", () => {
    const exemplars: FilingExemplar[] = [
      {
        docId: "ex-approve",
        docTitle: "Approved Doc",
        docSnippet: "snippet",
        suggestedTargetId: "t1",
        suggestedTargetPath: "/T1",
        actualTargetId: "t1",
        actualTargetPath: "/T1",
        kind: "approved",
        timestamp: "2026-01-01T00:00:00Z",
      },
      {
        docId: "ex-correct",
        docTitle: "Corrected Doc",
        docSnippet: "snippet",
        suggestedTargetId: "t1",
        suggestedTargetPath: "/T1",
        actualTargetId: "t2",
        actualTargetPath: "/T2",
        kind: "corrected",
        timestamp: "2026-01-01T00:00:00Z",
      },
      {
        docId: "ex-unrelated",
        docTitle: "Unrelated Doc",
        docSnippet: "snippet",
        suggestedTargetId: "t3",
        suggestedTargetPath: "/T3",
        actualTargetId: "t3",
        actualTargetPath: "/T3",
        kind: "corrected",
        timestamp: "2026-01-01T00:00:00Z",
      },
    ]

    const vectors = new Map<string, Float32Array>([
      ["ex-approve", vec(1, 0)],
      ["ex-correct", vec(0.99, 0.01)],
      ["ex-unrelated", vec(0, 1)],
    ])

    const picked = selectRelevantExemplars({
      docVector: vec(1, 0),
      exemplars,
      vectors,
      topK: 2,
    })

    expect(picked.map((e) => e.docId)).toEqual(["ex-correct", "ex-approve"])
  })
})
