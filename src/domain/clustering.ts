/**
 * Phase 3 Pure Mathematical Algorithms for AI-assisted Priority Organization:
 * 1) Spherical K-Means++ clustering over normalized Embedding vectors
 * 2) Embedding anchor + Reading Profile semantic priority propagation (Rocchio / k-NN regression)
 * 3) Bradley-Terry MM global score solver for LLM Setwise tournament rankings
 * 4) Overlapping & order-shuffled sliding windows (mitigates LLM positional bias)
 *
 * Pure TypeScript, zero external dependencies.
 */

import type { DocExtendedRow, PriorityChangeEntry, VectorLike } from "./types"
import { cosineSimilarity, normalizeVector, weightedCentroid } from "./vectorMath"

export interface VectorClusterItem {
  id: string
  vector: Float32Array
}

export interface RawVectorCluster {
  clusterId: number
  centroid: Float32Array
  memberIds: string[]
  representativeIds: string[]
}

const clampPriority = (v: number): number => parseFloat(Math.max(0, Math.min(10, v)).toFixed(4))

/**
 * Deterministic seeded PRNG (mulberry32) so clustering and window shuffling are reproducible in tests.
 */
export const createSeededRng = (seed = 42): (() => number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export const suggestClusterCount = (docCount: number): number => {
  if (docCount <= 4) return Math.max(1, docCount)
  return Math.max(3, Math.min(20, Math.round(Math.sqrt(docCount / 2))))
}

/**
 * Spherical K-Means++ clustering over unit-normalized Embedding vectors.
 */
export const sphericalKMeansCluster = (
  items: VectorClusterItem[],
  requestedK?: number,
  options: { maxIterations?: number; seed?: number; representativesPerCluster?: number } = {}
): RawVectorCluster[] => {
  if (!items || items.length === 0) return []
  const normalized = items
    .filter((i) => i.vector && i.vector.length > 0)
    .map((i) => ({ id: i.id, vector: normalizeVector(i.vector) }))

  if (normalized.length === 0) return []

  const k = Math.max(1, Math.min(normalized.length, requestedK ?? suggestClusterCount(normalized.length)))
  const maxIter = Math.max(5, options.maxIterations ?? 20)
  const repCount = Math.max(1, options.representativesPerCluster ?? 5)
  const rng = createSeededRng(options.seed ?? 2026)

  // 1) K-Means++ initialization using cosine distance d = 1 - cos(u, v)
  const centroids: Float32Array[] = []
  const firstIdx = Math.floor(rng() * normalized.length)
  centroids.push(normalized[firstIdx].vector)

  const minDistSq = new Float64Array(normalized.length)
  for (let c = 1; c < k; c++) {
    let totalWeight = 0
    for (let i = 0; i < normalized.length; i++) {
      let bestSim = -1
      for (const cent of centroids) {
        const sim = cosineSimilarity(normalized[i].vector, cent)
        if (sim > bestSim) bestSim = sim
      }
      const dist = Math.max(0, 1 - bestSim)
      const d2 = dist * dist
      minDistSq[i] = d2
      totalWeight += d2
    }

    let pickedIdx = c % normalized.length
    if (totalWeight > 1e-12) {
      let r = rng() * totalWeight
      for (let i = 0; i < normalized.length; i++) {
        r -= minDistSq[i]
        if (r <= 0) {
          pickedIdx = i
          break
        }
      }
    }
    centroids.push(normalized[pickedIdx].vector)
  }

  // 2) Iterative assignment & spherical centroid update
  const assignments = new Int32Array(normalized.length).fill(-1)

  for (let iter = 0; iter < maxIter; iter++) {
    let changed = false

    for (let i = 0; i < normalized.length; i++) {
      let bestC = 0
      let bestSim = -Infinity
      for (let c = 0; c < centroids.length; c++) {
        const sim = cosineSimilarity(normalized[i].vector, centroids[c])
        if (sim > bestSim) {
          bestSim = sim
          bestC = c
        }
      }
      if (assignments[i] !== bestC) {
        assignments[i] = bestC
        changed = true
      }
    }

    if (!changed && iter > 0) break

    for (let c = 0; c < centroids.length; c++) {
      const members: Array<{ vector: VectorLike; weight: number }> = []
      for (let i = 0; i < normalized.length; i++) {
        if (assignments[i] === c) {
          members.push({ vector: normalized[i].vector, weight: 1 })
        }
      }
      const nextCent = weightedCentroid(members)
      if (nextCent) {
        centroids[c] = nextCent
      }
    }
  }

  // 3) Collect non-empty clusters with representatives sorted by closeness to centroid
  const groups = new Map<number, Array<{ id: string; sim: number }>>()
  for (let i = 0; i < normalized.length; i++) {
    const c = assignments[i]
    const sim = cosineSimilarity(normalized[i].vector, centroids[c])
    const arr = groups.get(c) || []
    arr.push({ id: normalized[i].id, sim })
    groups.set(c, arr)
  }

  const results: RawVectorCluster[] = []
  let clusterIdx = 0
  for (const [c, members] of groups.entries()) {
    if (members.length === 0) continue
    members.sort((a, b) => b.sim - a.sim)
    results.push({
      clusterId: clusterIdx++,
      centroid: centroids[c],
      memberIds: members.map((m) => m.id),
      representativeIds: members.slice(0, repCount).map((m) => m.id),
    })
  }

  results.sort((a, b) => b.memberIds.length - a.memberIds.length)
  return results.map((r, idx) => ({ ...r, clusterId: idx }))
}

/**
 * Embedding Anchor & Reading Profile Semantic Priority Propagation.
 * Combines:
 *  - Weighted k-NN regression over already-rated seed documents (priority far from 5.0)
 *  - Optional cosine alignment with the user's Reading Profile goal vector & low-priority vector
 * Never touches locked documents.
 */
export const propagateEmbeddingPriorities = (params: {
  docs: DocExtendedRow[]
  vectors: Map<string, Float32Array>
  goalVector?: Float32Array | null
  lowPriorityVector?: Float32Array | null
  onlyDefaultPriority?: boolean
  topKNeighbors?: number
  minDelta?: number
}): PriorityChangeEntry[] => {
  const {
    docs,
    vectors,
    goalVector = null,
    lowPriorityVector = null,
    onlyDefaultPriority = true,
    topKNeighbors = 8,
    minDelta = 0.25,
  } = params

  // Seed anchors: documents that already have explicit non-default priorities & vectors
  const seeds = docs
    .filter((d) => Math.abs(d.priority - 5.0) >= 0.4 && vectors.has(d.id))
    .map((d) => ({
      doc: d,
      vector: vectors.get(d.id)!,
    }))

  const hasGoal = Boolean(goalVector && goalVector.length > 0)
  const hasLow = Boolean(lowPriorityVector && lowPriorityVector.length > 0)
  if (seeds.length === 0 && !hasGoal) {
    return []
  }

  const rawTargets: Array<{ doc: DocExtendedRow; rawScore: number; reason: string }> = []

  for (const doc of docs) {
    if (doc.meta?.lock || doc.state === "done") continue
    if (onlyDefaultPriority && Math.abs(doc.priority - 5.0) >= 0.1) continue

    const vec = vectors.get(doc.id)
    if (!vec) continue

    let knnEstimate: number | null = null
    let knnBestAnchorTitle = ""
    if (seeds.length > 0) {
      const sims = seeds
        .filter((s) => s.doc.id !== doc.id)
        .map((s) => ({
          doc: s.doc,
          sim: cosineSimilarity(vec, s.vector),
        }))
        .filter((s) => s.sim > 0.25)
        .sort((a, b) => b.sim - a.sim)
        .slice(0, topKNeighbors)

      if (sims.length > 0) {
        let weightedP = 0
        let weightSum = 0
        for (const s of sims) {
          const w = Math.pow(s.sim, 3)
          weightedP += s.doc.priority * w
          weightSum += w
        }
        if (weightSum > 0) {
          knnEstimate = weightedP / weightSum
          knnBestAnchorTitle = sims[0].doc.title
        }
      }
    }

    let profileEstimate: number | null = null
    if (hasGoal && goalVector) {
      const goalSim = cosineSimilarity(vec, goalVector)
      const lowSim = hasLow && lowPriorityVector ? cosineSimilarity(vec, lowPriorityVector) : 0
      // Map semantic net affinity cleanly into [2.0, 9.2]
      const netAffinity = goalSim - 0.55 * lowSim
      profileEstimate = Math.max(1.5, Math.min(9.2, 4.5 + netAffinity * 6.5))
    }

    let combined: number
    const reasons: string[] = []
    if (knnEstimate !== null && profileEstimate !== null) {
      combined = 0.55 * profileEstimate + 0.45 * knnEstimate
      reasons.push("北极星语义匹配")
      if (knnBestAnchorTitle) reasons.push(`近邻《${knnBestAnchorTitle.slice(0, 12)}》`)
    } else if (profileEstimate !== null) {
      combined = profileEstimate
      reasons.push("阅读北极星语义匹配")
    } else if (knnEstimate !== null) {
      combined = knnEstimate
      reasons.push(`语义近邻传播（《${knnBestAnchorTitle.slice(0, 14)}》）`)
    } else {
      continue
    }

    rawTargets.push({ doc, rawScore: combined, reason: reasons.join(" · ") })
  }

  if (rawTargets.length === 0) return []

  const proposals: PriorityChangeEntry[] = []
  for (const item of rawTargets) {
    const target = clampPriority(item.rawScore)
    if (Math.abs(target - item.doc.priority) < minDelta) continue
    proposals.push({
      docId: item.doc.id,
      title: item.doc.title,
      beforePriority: item.doc.priority,
      afterPriority: target,
      beforeMeta: item.doc.meta,
      afterMeta: { ...item.doc.meta, mu: target, sigma: 1.4 },
      reason: item.reason,
      locked: false,
      selected: true,
    })
  }

  proposals.sort((a, b) => b.afterPriority - a.afterPriority)
  return proposals
}

export interface PairwiseWinEdge {
  winnerId: string
  loserId: string
  weight?: number
}

/**
 * Bradley-Terry MM (Minorization-Maximization) iterative solver.
 * Converts noisy/overlapping pairwise comparisons from LLM Setwise tournaments
 * into globally consistent latent scores mapped cleanly into [minTarget, maxTarget].
 */
export const solveBradleyTerryScores = (
  itemIds: string[],
  wins: PairwiseWinEdge[],
  options: { iterations?: number; minTarget?: number; maxTarget?: number; priorDraws?: number } = {}
): Map<string, number> => {
  const result = new Map<string, number>()
  const uniqueIds = Array.from(new Set(itemIds))
  if (uniqueIds.length === 0) return result
  if (uniqueIds.length === 1) {
    result.set(uniqueIds[0], (options.minTarget ?? 4.0 + (options.maxTarget ?? 9.5)) / 2)
    return result
  }

  const iterations = Math.max(10, options.iterations ?? 40)
  const minTarget = options.minTarget ?? 3.5
  const maxTarget = options.maxTarget ?? 9.5
  const prior = Math.max(0.01, options.priorDraws ?? 0.05)

  const idToIdx = new Map(uniqueIds.map((id, idx) => [id, idx]))
  const n = uniqueIds.length

  const winCounts = new Float64Array(n)
  const matchCounts: Array<Map<number, number>> = Array.from({ length: n }, () => new Map())

  for (const edge of wins) {
    const wi = idToIdx.get(edge.winnerId)
    const li = idToIdx.get(edge.loserId)
    if (wi === undefined || li === undefined || wi === li) continue
    const w = Math.max(0.1, edge.weight ?? 1)
    winCounts[wi] += w
    matchCounts[wi].set(li, (matchCounts[wi].get(li) || 0) + w)
    matchCounts[li].set(wi, (matchCounts[li].get(wi) || 0) + w)
  }

  // Initialize positive strengths p_i = 1
  const p = new Float64Array(n).fill(1.0)

  for (let iter = 0; iter < iterations; iter++) {
    const next = new Float64Array(n)
    let geomLogSum = 0

    for (let i = 0; i < n; i++) {
      // Small regularized prior against a virtual average player of strength 1.0 prevents divergence
      let denom = prior / (p[i] + 1.0)
      for (const [j, nij] of matchCounts[i].entries()) {
        denom += nij / (p[i] + p[j])
      }
      const numer = winCounts[i] + prior * 0.5
      next[i] = denom > 1e-12 ? numer / denom : p[i]
      geomLogSum += Math.log(Math.max(1e-9, next[i]))
    }

    // Normalize geometric mean to 1.0
    const scale = Math.exp(geomLogSum / n)
    for (let i = 0; i < n; i++) {
      p[i] = Math.max(1e-6, next[i] / scale)
    }
  }

  // Convert log-strengths to target range using min-max normalization
  const logScores = Array.from(p, (v) => Math.log(v))
  const minLog = Math.min(...logScores)
  const maxLog = Math.max(...logScores)
  const span = maxLog - minLog

  for (let i = 0; i < n; i++) {
    const norm = span > 1e-6 ? (logScores[i] - minLog) / span : 0.5
    const mapped = clampPriority(minTarget + norm * (maxTarget - minTarget))
    result.set(uniqueIds[i], mapped)
  }

  return result
}

/**
 * Build overlapping sliding windows with randomized intra-window ordering to mitigate
 * LLM positional bias ("lost in the middle").
 */
export const buildShuffledTournamentWindows = (
  ids: string[],
  windowSize = 8,
  stride = 4,
  seed = 2026
): string[][] => {
  if (ids.length <= 1) return []
  const wSize = Math.max(3, Math.min(12, windowSize))
  const step = Math.max(1, Math.min(wSize - 1, stride))
  const rng = createSeededRng(seed)

  const shuffle = (arr: string[]) => {
    const copy = [...arr]
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1))
      const tmp = copy[i]
      copy[i] = copy[j]
      copy[j] = tmp
    }
    return copy
  }

  if (ids.length <= wSize) {
    return [shuffle(ids)]
  }

  const windows: string[][] = []
  for (let start = 0; start < ids.length; start += step) {
    const slice = ids.slice(start, start + wSize)
    if (slice.length >= 2) {
      windows.push(shuffle(slice))
    }
    if (start + wSize >= ids.length) break
  }

  // Add one cross-cutting bridge window connecting top, middle, and tail for global transitivity
  if (windows.length >= 2) {
    const bridgeStep = Math.max(1, Math.floor(ids.length / wSize))
    const bridge: string[] = []
    for (let i = 0; i < ids.length && bridge.length < wSize; i += bridgeStep) {
      bridge.push(ids[i])
    }
    if (bridge.length >= 3) {
      windows.push(shuffle(bridge))
    }
  }

  return windows
}

/**
 * Expand a strict ranked list [top, ..., bottom] into pairwise win edges.
 */
export const rankedListToPairwiseWins = (rankedIds: string[]): PairwiseWinEdge[] => {
  const edges: PairwiseWinEdge[] = []
  for (let i = 0; i < rankedIds.length; i++) {
    for (let j = i + 1; j < rankedIds.length; j++) {
      edges.push({ winnerId: rankedIds[i], loserId: rankedIds[j], weight: 1 })
    }
  }
  return edges
}
