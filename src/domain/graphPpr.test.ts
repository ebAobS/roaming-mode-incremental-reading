import { describe, expect, it } from "vitest"
import { computeGraphPprScores } from "./graphPpr"

describe("graphPpr 思源双链图谱 PPR 与枢纽中心度测试", () => {
  it("1跳直链文档 > 2跳间接文档 > 孤立文档，并准确标记 directLinkedIds", () => {
    const docs = [
      { id: "seed", path: "/seed.sy" },
      { id: "hop1", path: "/hop1.sy" },
      { id: "hop2", path: "/hop2.sy" },
      { id: "isolated", path: "/isolated.sy" },
    ]
    const edges = [
      { sourceDocId: "seed", targetDocId: "hop1", weight: 2 },
      { sourceDocId: "hop1", targetDocId: "hop2", weight: 1 },
    ]

    const res = computeGraphPprScores({
      docs,
      edges,
      seedWeights: new Map([["seed", 1]]),
    })

    expect(res.directLinkedIds.has("hop1")).toBe(true)
    expect(res.directLinkedIds.has("hop2")).toBe(false)
    expect(res.scores.get("hop1")!).toBeGreaterThan(res.scores.get("hop2")!)
    expect(res.scores.get("hop2")!).toBeGreaterThan(res.scores.get("isolated")!)
    expect(res.scores.get("isolated")).toBe(0)
  })

  it("高入度枢纽文档在无直接种子连接时也获得全局 authority 加分", () => {
    const docs = [
      { id: "hub", path: "/hub.sy" },
      { id: "a", path: "/a.sy" },
      { id: "b", path: "/b.sy" },
      { id: "c", path: "/c.sy" },
      { id: "leaf", path: "/leaf.sy" },
    ]
    const edges = [
      { sourceDocId: "a", targetDocId: "hub", weight: 2 },
      { sourceDocId: "b", targetDocId: "hub", weight: 2 },
      { sourceDocId: "c", targetDocId: "hub", weight: 2 },
    ]

    const res = computeGraphPprScores({
      docs,
      edges,
      seedWeights: new Map(),
    })

    expect(res.authorityScores.get("hub")!).toBeCloseTo(1, 5)
    expect(res.scores.get("hub")!).toBeGreaterThan(res.scores.get("leaf")!)
  })
})
