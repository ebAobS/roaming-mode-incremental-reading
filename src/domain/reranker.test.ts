import { describe, expect, it } from "vitest"
import {
  computeDampedPriorityAlignment,
  rerankWithMMR,
  sampleBySoftmax,
} from "./reranker"
import type { RankedDocCandidate } from "./types"

const makeCand = (partial: Partial<RankedDocCandidate> & { id: string; score: number }): RankedDocCandidate => ({
  id: partial.id,
  title: partial.title || partial.id,
  box: "nb1",
  path: partial.path || `/${partial.id}.sy`,
  priority: partial.priority ?? partial.score * 10,
  score: partial.score,
  features: partial.features ?? [partial.score, partial.score, 0.2, 0.5, 0.3, 0.5],
  chips: partial.chips ?? [],
  anchors: ["a1"],
  vector: partial.vector,
  state: "reading",
  meta: {},
  roamingCount: 0,
  roamingLast: "",
})

describe("reranker MMR 多样性重排、Softmax 温度采样与阻尼软对齐测试", () => {
  it("rerankWithMMR 通过向量去冗余打散同质扎堆，并保留探索位", () => {
    const cands = [
      makeCand({ id: "dup1", score: 0.95, vector: Float32Array.from([1, 0, 0, 0]) }),
      makeCand({ id: "dup2", score: 0.93, vector: Float32Array.from([0.99, 0.14, 0, 0]) }),
      makeCand({ id: "diverse1", score: 0.86, vector: Float32Array.from([0, 1, 0, 0]) }),
      makeCand({ id: "diverse2", score: 0.82, vector: Float32Array.from([0, 0, 1, 0]) }),
      makeCand({
        id: "novel",
        score: 0.55,
        features: [0.5, 0.4, 0.2, 0.9, 0.95, 0.5],
        vector: Float32Array.from([0, 0, 0, 1]),
      }),
    ]

    const top = rerankWithMMR(cands, 4, 0.55, 1)
    expect(top[0].id).toBe("dup1")
    // diverse1 / diverse2 应压过几乎完全重复的 dup2 排在主位置
    expect(top[1].id).toBe("diverse1")
    expect(top[2].id).toBe("diverse2")
    // 探索槽应从剩余候选中优先挑出高探索分且低冗余的 novel，而非 dup2
    expect(top[3].isExploreSlot).toBe(true)
    expect(top[3].id).toBe("novel")
  })

  it("sampleBySoftmax 在大库下赋予高优文档可感知优势，低温度退化为确定性最高分", () => {
    const highDocs = Array.from({ length: 10 }, (_, i) => makeCand({ id: `high-${i}`, score: 0.95 }))
    const defaultDocs = Array.from({ length: 990 }, (_, i) => makeCand({ id: `def-${i}`, score: 0.5 }))
    const all = [...highDocs, ...defaultDocs]

    // 极低温度退化为严格选第一
    const det = sampleBySoftmax(all, 0.05, 60)
    expect(det.isDeterministicTop).toBe(true)
    expect(det.candidate.id).toBe("high-0")

    // 常规温度 0.55 下高优文档在截断 Softmax 中占绝对优势（远高于旧线性轮盘赌的 1.98%）
    let highHits = 0
    for (let i = 0; i < 200; i++) {
      const r = sampleBySoftmax(all, 0.55, 60, () => i / 200)
      if (r.candidate.id.startsWith("high-")) highHits++
    }
    expect(highHits / 200).toBeGreaterThan(0.95)
  })

  it("computeDampedPriorityAlignment 保护锁定文档、不惩罚 Top-K 末尾且单步增量封顶", () => {
    const aligned = computeDampedPriorityAlignment(
      [
        { docId: "locked-doc", currentPriority: 9.2, score: 0.4, locked: true },
        { docId: "top-1", currentPriority: 5.0, score: 0.9, locked: false },
        { docId: "top-8", currentPriority: 5.0, score: 0.55, locked: false },
      ],
      { alpha: 0.25, maxDelta: 0.8 }
    )

    const byId = new Map(aligned.map((a) => [a.docId, a]))
    // 锁定文档纹丝不动
    expect(byId.get("locked-doc")!.afterPriority).toBe(9.2)
    expect(byId.get("locked-doc")!.skipped).toBe(true)

    // 第 8 名高相关文档不会被砸到低于 5.0！
    expect(byId.get("top-8")!.afterPriority).toBeGreaterThanOrEqual(5.0)
    // 第 1 名温和上升且不超过 maxDelta
    expect(byId.get("top-1")!.afterPriority).toBeGreaterThan(5.0)
    expect(byId.get("top-1")!.delta).toBeLessThanOrEqual(0.8)
    expect(byId.get("top-1")!.afterPriority).toBeGreaterThan(byId.get("top-8")!.afterPriority)
  })
})
