import { describe, expect, it } from "vitest"
import {
  buildShuffledTournamentWindows,
  propagateEmbeddingPriorities,
  rankedListToPairwiseWins,
  solveBradleyTerryScores,
  sphericalKMeansCluster,
} from "./clustering"
import type { DocExtendedRow } from "./types"

const makeDoc = (id: string, priority = 5.0, lock = false): DocExtendedRow => ({
  id,
  title: id,
  box: "nb1",
  path: `/${id}.sy`,
  hpath: `/${id}`,
  updated: "20260101",
  created: "20260101",
  tag: "",
  priority,
  needsRepair: false,
  roamingCount: 0,
  roamingLast: "",
  visited: false,
  state: "reading",
  meta: lock ? { lock: true } : {},
})

describe("clustering Spherical K-Means++、锚点传播与 Bradley-Terry 测试", () => {
  it("sphericalKMeansCluster 精准分离两个正交语义簇", () => {
    const items = [
      { id: "ai-1", vector: Float32Array.from([0.99, 0.1, 0]) },
      { id: "ai-2", vector: Float32Array.from([0.95, 0.2, 0]) },
      { id: "ai-3", vector: Float32Array.from([0.97, 0.15, 0]) },
      { id: "cook-1", vector: Float32Array.from([0.05, 0.99, 0]) },
      { id: "cook-2", vector: Float32Array.from([0.1, 0.98, 0]) },
    ]

    const clusters = sphericalKMeansCluster(items, 2, { seed: 7 })
    expect(clusters).toHaveLength(2)
    const sets = clusters.map((c) => new Set(c.memberIds))
    const aiCluster = sets.find((s) => s.has("ai-1"))!
    const cookCluster = sets.find((s) => s.has("cook-1"))!
    expect(aiCluster.has("ai-2")).toBe(true)
    expect(aiCluster.has("ai-3")).toBe(true)
    expect(aiCluster.has("cook-1")).toBe(false)
    expect(cookCluster.has("cook-2")).toBe(true)
  })

  it("propagateEmbeddingPriorities 结合北极星与锚点为未评文档传播区分度优先级，并跳过锁定文档", () => {
    const docs = [
      makeDoc("seed-high", 9.0),
      makeDoc("seed-low", 1.5),
      makeDoc("new-ai", 5.0),
      makeDoc("new-trash", 5.0),
      makeDoc("locked-ai", 5.0, true),
    ]
    const vectors = new Map<string, Float32Array>([
      ["seed-high", Float32Array.from([1, 0])],
      ["seed-low", Float32Array.from([0, 1])],
      ["new-ai", Float32Array.from([0.98, 0.2])],
      ["new-trash", Float32Array.from([0.15, 0.98])],
      ["locked-ai", Float32Array.from([0.99, 0.1])],
    ])

    const proposals = propagateEmbeddingPriorities({
      docs,
      vectors,
      goalVector: Float32Array.from([1, 0]),
      lowPriorityVector: Float32Array.from([0, 1]),
    })

    const byId = new Map(proposals.map((p) => [p.docId, p]))
    expect(byId.has("locked-ai")).toBe(false)
    expect(byId.get("new-ai")!.afterPriority).toBeGreaterThan(7.0)
    expect(byId.get("new-trash")!.afterPriority).toBeLessThan(3.5)
  })

  it("solveBradleyTerryScores 从重叠锦标赛胜负边恢复全局一致严格排序", () => {
    const ids = ["best", "good", "mid", "weak"]
    const wins = [
      ...rankedListToPairwiseWins(["best", "good", "mid"]),
      ...rankedListToPairwiseWins(["good", "mid", "weak"]),
      ...rankedListToPairwiseWins(["best", "weak"]),
    ]

    const scores = solveBradleyTerryScores(ids, wins, { minTarget: 3.5, maxTarget: 9.5 })
    expect(scores.get("best")!).toBeCloseTo(9.5, 2)
    expect(scores.get("weak")!).toBeCloseTo(3.5, 2)
    expect(scores.get("best")!).toBeGreaterThan(scores.get("good")!)
    expect(scores.get("good")!).toBeGreaterThan(scores.get("mid")!)
    expect(scores.get("mid")!).toBeGreaterThan(scores.get("weak")!)
  })

  it("buildShuffledTournamentWindows 覆盖全部文档并生成跨区桥接窗口", () => {
    const ids = Array.from({ length: 16 }, (_, i) => `d${i}`)
    const windows = buildShuffledTournamentWindows(ids, 6, 3, 99)
    expect(windows.length).toBeGreaterThanOrEqual(4)
    const covered = new Set(windows.flat())
    expect(covered.size).toBe(16)
  })
})
