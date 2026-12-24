import { describe, expect, it } from "vitest"
import {
  computePosteriorMean,
  createInitialBanditState,
  invertMatrix,
  predictBanditScore,
  sampleThompsonTheta,
  updateBanditState,
} from "./bandit"
import type { FeatureVector6 } from "./types"

describe("bandit 单用户 Contextual Bandit (Linear Thompson Sampling) 测试", () => {
  it("invertMatrix 精确求逆正定矩阵", () => {
    const A = [
      [2, 0.5],
      [0.5, 3],
    ]
    const inv = invertMatrix(A)!
    expect(inv).not.toBeNull()
    expect(A[0][0] * inv[0][0] + A[0][1] * inv[1][0]).toBeCloseTo(1, 6)
    expect(A[0][0] * inv[0][1] + A[0][1] * inv[1][1]).toBeCloseTo(0, 6)
    expect(A[1][0] * inv[0][1] + A[1][1] * inv[1][1]).toBeCloseTo(1, 6)
  })

  it("持续正向反馈使 Bandit 学会偏好该特征维度，负向反馈压低对应维度", () => {
    let state = createInitialBanditState()
    const semanticFeature: FeatureVector6 = [0.2, 0.95, 0.8, 0.3, 0.2, 0.5]
    const randomFeature: FeatureVector6 = [0.2, 0.05, 0.05, 0.9, 0.9, 0.5]

    for (let i = 0; i < 12; i++) {
      state = updateBanditState(state, semanticFeature, 1.0)
      state = updateBanditState(state, randomFeature, -0.6)
    }

    const meanTheta = computePosteriorMean(state)
    const semanticScore = predictBanditScore(meanTheta, semanticFeature)
    const randomScore = predictBanditScore(meanTheta, randomFeature)

    expect(state.totalUpdates).toBe(24)
    expect(semanticScore).toBeGreaterThan(0.75)
    expect(randomScore).toBeLessThan(0.35)

    const sampled = sampleThompsonTheta(state, 0.15, () => 0.5)
    expect(sampled).toHaveLength(6)
    expect(predictBanditScore(sampled, semanticFeature)).toBeGreaterThan(
      predictBanditScore(sampled, randomFeature)
    )
  })
})
