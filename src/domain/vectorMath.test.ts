import { describe, expect, it } from "vitest"
import { cosineSimilarity, l2Norm, normalizeVector, weightedCentroid } from "./vectorMath"

describe("vectorMath 稠密向量运算测试", () => {
  it("normalizeVector 将向量 L2 归一化，零向量安全返回全零", () => {
    const unit = normalizeVector([3, 4])
    expect(unit[0]).toBeCloseTo(0.6, 5)
    expect(unit[1]).toBeCloseTo(0.8, 5)
    expect(l2Norm(unit)).toBeCloseTo(1, 5)

    const zero = normalizeVector([0, 0, 0])
    expect(Array.from(zero)).toEqual([0, 0, 0])
  })

  it("cosineSimilarity 正确计算同向、正交、反向与非法输入", () => {
    expect(cosineSimilarity([1, 2, 3], [2, 4, 6])).toBeCloseTo(1, 5)
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 5)
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 5)
    expect(cosineSimilarity([1, 2], [1, 2, 3])).toBe(0)
    expect(cosineSimilarity([], [])).toBe(0)
  })

  it("weightedCentroid 计算按权重偏向的单位质心向量", () => {
    const centroid = weightedCentroid([
      { vector: [1, 0], weight: 3 },
      { vector: [0, 1], weight: 1 },
    ])
    expect(centroid).not.toBeNull()
    expect(l2Norm(centroid!)).toBeCloseTo(1, 5)
    expect(centroid![0]).toBeGreaterThan(centroid![1])
    expect(weightedCentroid([])).toBeNull()
  })
})
