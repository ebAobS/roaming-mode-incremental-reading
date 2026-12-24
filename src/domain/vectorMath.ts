/**
 * Pure TypeScript dense vector math utilities for SiYuan Embedding vectors.
 * Zero external dependencies; optimized for Float32Array on desktop & mobile WebViews.
 */

import type { VectorLike } from "./types"

export const toFloat32Array = (vec: VectorLike): Float32Array => {
  if (vec instanceof Float32Array) {
    return vec
  }
  return Float32Array.from(vec)
}

export const l2Norm = (vec: VectorLike): number => {
  let sum = 0
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]
    sum += v * v
  }
  return Math.sqrt(sum)
}

export const normalizeVector = (vec: VectorLike): Float32Array => {
  const norm = l2Norm(vec)
  const out = new Float32Array(vec.length)
  if (norm === 0 || !Number.isFinite(norm)) {
    return out
  }
  const inv = 1 / norm
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i] * inv
  }
  return out
}

export const dotProduct = (a: VectorLike, b: VectorLike): number => {
  const len = Math.min(a.length, b.length)
  if (len === 0) return 0
  let dot = 0
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i]
  }
  return dot
}

/**
 * Cosine similarity in [-1, 1]. Returns 0 if either vector is empty, mismatched, or zero-norm.
 */
export const cosineSimilarity = (a: VectorLike, b: VectorLike): number => {
  if (!a || !b || a.length === 0 || a.length !== b.length) {
    return 0
  }
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    const va = a[i]
    const vb = b[i]
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  if (normA === 0 || normB === 0) {
    return 0
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  if (!Number.isFinite(denom) || denom === 0) {
    return 0
  }
  return Math.max(-1, Math.min(1, dot / denom))
}

/**
 * Compute L2-normalized weighted centroid of multiple vectors.
 * Vectors are individually unit-normalized before weighting so magnitude differences don't skew the centroid.
 */
export const weightedCentroid = (
  items: Array<{ vector: VectorLike; weight?: number }>
): Float32Array | null => {
  const valid = items.filter((item) => item.vector && item.vector.length > 0 && (item.weight ?? 1) > 0)
  if (valid.length === 0) return null

  const dim = valid[0].vector.length
  const acc = new Float32Array(dim)
  let totalWeight = 0

  for (const item of valid) {
    if (item.vector.length !== dim) continue
    const w = item.weight ?? 1
    const unit = normalizeVector(item.vector)
    for (let i = 0; i < dim; i++) {
      acc[i] += unit[i] * w
    }
    totalWeight += w
  }

  if (totalWeight === 0) return null
  return normalizeVector(acc)
}
