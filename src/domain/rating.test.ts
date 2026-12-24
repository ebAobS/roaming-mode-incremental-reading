import { describe, expect, it } from "vitest"
import {
  computeRippleProposals,
  computeStructuralPriorProposals,
  makePairKey,
  pickNextComparisonPair,
  updatePairwiseTrueSkill,
} from "./rating"
import type { DocExtendedRow } from "./types"

const makeDoc = (partial: Partial<DocExtendedRow> & { id: string }): DocExtendedRow => ({
  id: partial.id,
  title: partial.title || partial.id,
  box: partial.box || "nb1",
  path: partial.path || `/${partial.id}.sy`,
  hpath: partial.hpath || `/${partial.id}`,
  updated: "20260101",
  created: "20260101",
  tag: partial.tag || "",
  priority: partial.priority ?? 5.0,
  needsRepair: false,
  roamingCount: partial.roamingCount ?? 0,
  roamingLast: "",
  visited: false,
  state: partial.state || "reading",
  meta: partial.meta || {},
})

describe("rating TrueSkill Pairwise、Active Learning 选对与结构先验测试", () => {
  it("updatePairwiseTrueSkill 胜者升、败者降、双方 sigma 收缩，且爆冷变动大于预期胜出", () => {
    const even = updatePairwiseTrueSkill({ mu: 5.0, sigma: 2.0 }, { mu: 5.0, sigma: 2.0 }, "A")
    expect(even.nextA.mu).toBeGreaterThan(5.0)
    expect(even.nextB.mu).toBeLessThan(5.0)
    expect(even.nextA.sigma).toBeLessThan(2.0)
    expect(even.nextB.sigma).toBeLessThan(2.0)

    // 爆冷：低分(3.0)赢高分(8.0)的涨幅应远大于预期胜出(8.0赢3.0)
    const expectedWin = updatePairwiseTrueSkill({ mu: 8.0, sigma: 1.5 }, { mu: 3.0, sigma: 1.5 }, "A")
    const upsetWin = updatePairwiseTrueSkill({ mu: 3.0, sigma: 1.5 }, { mu: 8.0, sigma: 1.5 }, "A")
    expect(upsetWin.nextA.mu - 3.0).toBeGreaterThan(expectedWin.nextA.mu - 8.0)

    // 平局：双方 mu 靠拢且 sigma 收缩
    const draw = updatePairwiseTrueSkill({ mu: 7.0, sigma: 1.8 }, { mu: 4.0, sigma: 1.8 }, "draw")
    expect(draw.nextA.mu).toBeLessThan(7.0)
    expect(draw.nextB.mu).toBeGreaterThan(4.0)
    expect(draw.nextA.sigma).toBeLessThan(1.8)
  })

  it("pickNextComparisonPair 优先挑选高不确定度且分差接近的文档对，跳过锁定与已比对", () => {
    const items = [
      { id: "a", mu: 5.0, sigma: 2.0 },
      { id: "b", mu: 5.2, sigma: 2.0 },
      { id: "c", mu: 9.5, sigma: 0.4 },
      { id: "locked", mu: 5.0, sigma: 2.5, locked: true },
    ]

    const first = pickNextComparisonPair(items, new Set())
    expect(first).not.toBeNull()
    expect(makePairKey(first![0].id, first![1].id)).toBe(makePairKey("a", "b"))

    // 已比过 (a, b) 后不会重复挑出，且依然跳过 locked
    const second = pickNextComparisonPair(items, new Set([makePairKey("a", "b")]))
    expect(second).not.toBeNull()
    expect(second!.some((x) => x.id === "locked")).toBe(false)
    expect(makePairKey(second![0].id, second![1].id)).not.toBe(makePairKey("a", "b"))
  })

  it("computeStructuralPriorProposals 基于同目录均分、标签与入度为默认 5.0 文档生成先验，跳过已评与锁定文档", () => {
    const docs = [
      makeDoc({ id: "rated1", path: "/core/rated1.sy", priority: 9.0, tag: "#Rust#" }),
      makeDoc({ id: "rated2", path: "/core/rated2.sy", priority: 8.4, tag: "#Rust#" }),
      makeDoc({ id: "untouched", path: "/core/untouched.sy", priority: 5.0, tag: "#Rust#" }),
      makeDoc({ id: "locked5", path: "/core/locked5.sy", priority: 5.0, meta: { lock: true } }),
      makeDoc({ id: "hub5", path: "/other/hub5.sy", priority: 5.0 }),
    ]
    const edges = [
      { sourceDocId: "rated1", targetDocId: "hub5", weight: 3 },
      { sourceDocId: "rated2", targetDocId: "hub5", weight: 2 },
    ]

    const proposals = computeStructuralPriorProposals(docs, edges)
    const byId = new Map(proposals.map((p) => [p.docId, p]))

    expect(byId.has("rated1")).toBe(false)
    expect(byId.has("locked5")).toBe(false)
    expect(byId.get("untouched")!.afterPriority).toBeGreaterThan(7.0)
    expect(byId.get("hub5")!.afterPriority).toBeGreaterThan(5.5)
  })

  it("computeRippleProposals 对双链和直接子文档生成封顶涟漪增量，跳过锁定与 done 文档", () => {
    const docs = [
      makeDoc({ id: "parent", path: "/parent.sy", priority: 9.0 }),
      makeDoc({ id: "child", path: "/parent/child.sy", priority: 5.0 }),
      makeDoc({ id: "linked", path: "/other/linked.sy", priority: 5.0 }),
      makeDoc({ id: "locked", path: "/parent/locked.sy", priority: 5.0, meta: { lock: true } }),
      makeDoc({ id: "done", path: "/parent/done.sy", priority: 5.0, state: "done" }),
    ]
    const edges = [{ sourceDocId: "parent", targetDocId: "linked", weight: 1 }]

    const ripples = computeRippleProposals({
      sourceDocId: "parent",
      delta: 4.0,
      docs,
      edges,
      maxRippleDelta: 0.8,
    })

    const byId = new Map(ripples.map((r) => [r.docId, r]))
    expect(byId.has("locked")).toBe(false)
    expect(byId.has("done")).toBe(false)
    expect(byId.get("linked")!.afterPriority).toBeCloseTo(5.8, 4) // 4.0 * 0.25 = 1.0 -> capped at 0.8
    expect(byId.get("child")!.afterPriority).toBeCloseTo(5.8, 4)
  })
})
