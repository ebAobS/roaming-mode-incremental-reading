import { describe, expect, it } from "vitest"
import {
  discoverSimilarDocGroups,
  discoverSmallDocProposals,
  isProtectedSmallDoc,
  makeMergeGroupKey,
} from "./mergeDiscovery"
import type { DocExtendedRow, DocRefEdge } from "./types"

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

const vec = (...vals: number[]): Float32Array => new Float32Array(vals)

describe("Phase 4B: mergeDiscovery pure domain algorithms", () => {
  it("protects intentional atomic notes, flashcards, diaries, folder parents, and done docs", () => {
    expect(
      isProtectedSmallDoc({
        doc: makeDoc({ id: "d1", title: "Card", tag: "#闪卡# #算法#" }),
        childDocCount: 0,
      })
    ).toBe(true)

    expect(
      isProtectedSmallDoc({
        doc: makeDoc({ id: "d2", title: "Atomic", tag: "#原子笔记#" }),
        childDocCount: 0,
      })
    ).toBe(true)

    expect(
      isProtectedSmallDoc({
        doc: makeDoc({ id: "d3", title: "Folder" }),
        childDocCount: 2,
      })
    ).toBe(true)

    expect(
      isProtectedSmallDoc({
        doc: makeDoc({ id: "d4", title: "Archived", state: "done" }),
        childDocCount: 0,
      })
    ).toBe(true)

    expect(
      isProtectedSmallDoc({
        doc: makeDoc({ id: "d5", title: "Random snippet", tag: "#草稿#" }),
        childDocCount: 0,
      })
    ).toBe(false)
  })

  it("discovers high-similarity document groups and respects rejectedGroupKeys", () => {
    const docs = [
      makeDoc({ id: "d1", title: "Vector DB Intro" }),
      makeDoc({ id: "d2", title: "Vector DB Notes" }),
      makeDoc({ id: "d3", title: "Vector DB Summary" }),
      makeDoc({ id: "d4", title: "Cooking Recipe" }),
      makeDoc({ id: "d5", title: "Cooking Pasta" }),
    ]
    const vectors = new Map<string, Float32Array>([
      ["d1", vec(1, 0)],
      ["d2", vec(0.99, 0.05)],
      ["d3", vec(0.98, 0.08)],
      ["d4", vec(0, 1)],
      ["d5", vec(0.05, 0.99)],
    ])

    const allProposals = discoverSimilarDocGroups({
      docs,
      vectors,
      similarityThreshold: 0.85,
    })
    expect(allProposals).toHaveLength(2)
    expect(allProposals[0].docIds.sort()).toEqual(["d1", "d2", "d3"])
    expect(allProposals[1].docIds.sort()).toEqual(["d4", "d5"])

    const filtered = discoverSimilarDocGroups({
      docs,
      vectors,
      similarityThreshold: 0.85,
      rejectedGroupKeys: new Set([makeMergeGroupKey(["d4", "d5"])]),
    })
    expect(filtered).toHaveLength(1)
    expect(filtered[0].docIds.sort()).toEqual(["d1", "d2", "d3"])
  })

  it("discovers small_into_hub proposals boosted by refs and bundle_small proposals for orphan fragments", () => {
    const docs = [
      makeDoc({ id: "hub1", title: "Distributed Systems Guide", path: "/dirA/hub1.sy" }),
      makeDoc({ id: "frag-linked", title: "Raft Quote", path: "/dirB/frag-linked.sy" }),
      makeDoc({ id: "frag-protected", title: "Atomic Card", tag: "#原子笔记#" }),
      makeDoc({ id: "orphan1", title: "Coffee Bean Note 1" }),
      makeDoc({ id: "orphan2", title: "Coffee Bean Note 2" }),
    ]

    const vectors = new Map<string, Float32Array>([
      ["hub1", vec(1, 0, 0)],
      // Cosine similarity with hub1 is ~0.65 (below 0.72 alone, crosses threshold thanks to +0.16 ref bonus!)
      ["frag-linked", vec(0.65, 0.76, 0)],
      ["frag-protected", vec(0.99, 0.01, 0)],
      ["orphan1", vec(0, 0, 1)],
      ["orphan2", vec(0, 0.1, 0.995)],
    ])

    const charCounts = new Map<string, number>([
      ["hub1", 1200],
      ["frag-linked", 120],
      ["frag-protected", 90],
      ["orphan1", 110],
      ["orphan2", 140],
    ])

    const edges: DocRefEdge[] = [{ sourceDocId: "frag-linked", targetDocId: "hub1", weight: 1 }]

    const proposals = discoverSmallDocProposals({
      docs,
      vectors,
      charCounts,
      childDocCounts: new Map(),
      edges,
      maxSmallCharCount: 300,
    })

    const hubProp = proposals.find((p) => p.kind === "small_into_hub")
    expect(hubProp).toBeDefined()
    expect(hubProp!.docIds).toEqual(["hub1", "frag-linked"])
    expect(hubProp!.reason).toContain("双链")

    const bundleProp = proposals.find((p) => p.kind === "bundle_small")
    expect(bundleProp).toBeDefined()
    expect(bundleProp!.docIds.sort()).toEqual(["orphan1", "orphan2"])

    // Protected atomic note must never appear in any proposal
    const allProposedIds = proposals.flatMap((p) => p.docIds)
    expect(allProposedIds).not.toContain("frag-protected")
  })
})
