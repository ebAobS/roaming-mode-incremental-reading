/**
 * Single-user Contextual Bandit (Discounted Linear Thompson Sampling).
 *
 * Operates over a compact 6D feature space, requiring only a 6x6 matrix inverse
 * and Cholesky factor (< 0.1ms in pure TypeScript on desktop & mobile WebViews).
 * Adapts continuously to implicit/explicit reading rewards with forgetting factor gamma.
 */

import type { BanditModelState, FeatureVector6 } from "./types"

export const BANDIT_DIM = 6
export const DEFAULT_BANDIT_LAMBDA = 1.0
export const DEFAULT_BANDIT_GAMMA = 0.985

export const createIdentityMatrix = (dim: number, scale = 1): number[][] => {
  return Array.from({ length: dim }, (_, i) =>
    Array.from({ length: dim }, (_, j) => (i === j ? scale : 0))
  )
}

export const createInitialBanditState = (
  dim = BANDIT_DIM,
  lambda = DEFAULT_BANDIT_LAMBDA,
  decayGamma = DEFAULT_BANDIT_GAMMA
): BanditModelState => ({
  dim,
  A: createIdentityMatrix(dim, lambda),
  b: Array.from({ length: dim }, () => 0),
  decayGamma,
  totalUpdates: 0,
  updatedAt: new Date().toISOString(),
})

export const normalizeBanditState = (raw: unknown): BanditModelState => {
  if (!raw || typeof raw !== "object") {
    return createInitialBanditState()
  }
  const obj = raw as Partial<BanditModelState>
  const dim = obj.dim === BANDIT_DIM ? BANDIT_DIM : BANDIT_DIM
  const validA =
    Array.isArray(obj.A) &&
    obj.A.length === dim &&
    obj.A.every((row) => Array.isArray(row) && row.length === dim && row.every((v) => Number.isFinite(v)))
  const validB =
    Array.isArray(obj.b) && obj.b.length === dim && obj.b.every((v) => Number.isFinite(v))

  if (!validA || !validB) {
    return createInitialBanditState()
  }

  return {
    dim,
    A: obj.A!.map((row) => [...row]),
    b: [...obj.b!],
    decayGamma:
      typeof obj.decayGamma === "number" && obj.decayGamma > 0.5 && obj.decayGamma <= 1
        ? obj.decayGamma
        : DEFAULT_BANDIT_GAMMA,
    totalUpdates: typeof obj.totalUpdates === "number" && obj.totalUpdates >= 0 ? Math.floor(obj.totalUpdates) : 0,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : new Date().toISOString(),
  }
}

/**
 * Gauss-Jordan matrix inversion for small positive-definite matrices (6x6).
 */
export const invertMatrix = (matrix: number[][]): number[][] | null => {
  const n = matrix.length
  const aug = matrix.map((row, i) => [
    ...row,
    ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
  ])

  for (let col = 0; col < n; col++) {
    let pivotRow = col
    let maxAbs = Math.abs(aug[col][col])
    for (let r = col + 1; r < n; r++) {
      const val = Math.abs(aug[r][col])
      if (val > maxAbs) {
        maxAbs = val
        pivotRow = r
      }
    }
    if (maxAbs < 1e-10) {
      return null
    }
    if (pivotRow !== col) {
      const tmp = aug[col]
      aug[col] = aug[pivotRow]
      aug[pivotRow] = tmp
    }

    const pivot = aug[col][col]
    for (let j = 0; j < 2 * n; j++) {
      aug[col][j] /= pivot
    }

    for (let r = 0; r < n; r++) {
      if (r === col) continue
      const factor = aug[r][col]
      if (factor === 0) continue
      for (let j = 0; j < 2 * n; j++) {
        aug[r][j] -= factor * aug[col][j]
      }
    }
  }

  return aug.map((row) => row.slice(n))
}

const matVecMul = (mat: number[][], vec: number[]): number[] => {
  return mat.map((row) => row.reduce((sum, val, idx) => sum + val * vec[idx], 0))
}

/**
 * Cholesky decomposition L such that L * L^T = mat (with small diagonal jitter for numerical stability).
 */
const choleskyLower = (mat: number[][]): number[][] => {
  const n = mat.length
  const L = Array.from({ length: n }, () => Array.from({ length: n }, () => 0))

  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = 0
      for (let k = 0; k < j; k++) {
        sum += L[i][k] * L[j][k]
      }
      if (i === j) {
        const diag = Math.max(1e-8, mat[i][i] - sum)
        L[i][j] = Math.sqrt(diag)
      } else {
        L[i][j] = L[j][j] > 1e-8 ? (mat[i][j] - sum) / L[j][j] : 0
      }
    }
  }
  return L
}

const sampleStandardNormal = (rng: () => number): number => {
  const u1 = Math.max(1e-12, rng())
  const u2 = rng()
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2)
}

/**
 * Compute posterior mean theta_hat = A^{-1} b.
 */
export const computePosteriorMean = (state: BanditModelState): number[] => {
  const invA = invertMatrix(state.A)
  if (!invA) {
    return Array.from({ length: state.dim }, () => 0)
  }
  return matVecMul(invA, state.b)
}

/**
 * Sample parameter vector theta_tilde ~ N(theta_hat, v^2 * A^{-1}) for Linear Thompson Sampling.
 */
export const sampleThompsonTheta = (
  state: BanditModelState,
  explorationScale = 0.25,
  rng: () => number = Math.random
): number[] => {
  const invA = invertMatrix(state.A)
  if (!invA) {
    return Array.from({ length: state.dim }, () => 0)
  }
  const mean = matVecMul(invA, state.b)
  if (explorationScale <= 0) {
    return mean
  }
  const L = choleskyLower(invA)
  const z = Array.from({ length: state.dim }, () => sampleStandardNormal(rng))
  const noise = matVecMul(L, z)
  return mean.map((m, idx) => m + explorationScale * noise[idx])
}

/**
 * Predict normalized preference score in [0, 1] from a sampled theta and feature vector.
 */
export const predictBanditScore = (theta: readonly number[], features: FeatureVector6): number => {
  let dot = 0
  const len = Math.min(theta.length, features.length)
  for (let i = 0; i < len; i++) {
    dot += theta[i] * features[i]
  }
  // Logistic squash maps unbounded linear payoff cleanly into (0, 1)
  return 1 / (1 + Math.exp(-dot * 2.0))
}

/**
 * Online discounted posterior update given observed context features and reward in [-1, 1].
 */
export const updateBanditState = (
  state: BanditModelState,
  features: FeatureVector6,
  reward: number
): BanditModelState => {
  const clampedReward = Math.max(-1, Math.min(1, Number.isFinite(reward) ? reward : 0))
  const gamma = state.decayGamma
  const dim = state.dim
  const minPriorDiag = (1 - gamma) * DEFAULT_BANDIT_LAMBDA

  const nextA = state.A.map((row, i) =>
    row.map((val, j) => {
      const decayed = val * gamma + (i === j ? minPriorDiag : 0)
      return decayed + features[i] * features[j]
    })
  )

  const nextB = state.b.map((val, i) => val * gamma + clampedReward * features[i])

  return {
    dim,
    A: nextA,
    b: nextB,
    decayGamma: gamma,
    totalUpdates: state.totalUpdates + 1,
    updatedAt: new Date().toISOString(),
  }
}
