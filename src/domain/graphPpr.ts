/**
 * Lightweight Personalized PageRank (PPR) & Authority Centrality over SiYuan's
 * bidirectional reference graph (`refs` table) plus mild directory-tree proximity edges.
 *
 * Pure TypeScript, zero external dependencies, runs in < 2ms for thousands of documents.
 */

import type { DocRefEdge } from "./types"

export interface GraphDocNode {
  id: string
  path?: string
}

export interface GraphScoreResult {
  /** Combined score in [0, 1] per document */
  scores: Map<string, number>
  /** Raw normalized PPR score in [0, 1] */
  pprScores: Map<string, number>
  /** Global authority (log in-degree) score in [0, 1] */
  authorityScores: Map<string, number>
  /** Documents directly linked to any seed anchor via explicit refs */
  directLinkedIds: Set<string>
}

export interface ComputeGraphPprOptions {
  docs: GraphDocNode[]
  edges: DocRefEdge[]
  seedWeights: Map<string, number>
  damping?: number
  iterations?: number
  includeTreeProximity?: boolean
}

const getParentDocIdFromPath = (path?: string): string | null => {
  if (!path) return null
  const segments = path.replace(/\.sy$/i, "").split("/").filter(Boolean)
  if (segments.length < 2) return null
  return segments[segments.length - 2]
}

export const computeGraphPprScores = (options: ComputeGraphPprOptions): GraphScoreResult => {
  const {
    docs,
    edges,
    seedWeights,
    damping = 0.85,
    iterations = 12,
    includeTreeProximity = true,
  } = options

  const scores = new Map<string, number>()
  const pprScores = new Map<string, number>()
  const authorityScores = new Map<string, number>()
  const directLinkedIds = new Set<string>()

  if (!docs || docs.length === 0) {
    return { scores, pprScores, authorityScores, directLinkedIds }
  }

  const nodeIds = new Set<string>(docs.map((d) => d.id))
  const adjacency = new Map<string, Map<string, number>>()
  const inDegree = new Map<string, number>()

  const addUndirectedEdge = (u: string, v: string, w: number) => {
    if (u === v || w <= 0 || !nodeIds.has(u) || !nodeIds.has(v)) return
    let mapU = adjacency.get(u)
    if (!mapU) {
      mapU = new Map()
      adjacency.set(u, mapU)
    }
    mapU.set(v, (mapU.get(v) || 0) + w)

    let mapV = adjacency.get(v)
    if (!mapV) {
      mapV = new Map()
      adjacency.set(v, mapV)
    }
    mapV.set(u, (mapV.get(u) || 0) + w)
  }

  // 1) Explicit bidirectional refs (strong weight)
  for (const edge of edges) {
    if (!nodeIds.has(edge.sourceDocId) || !nodeIds.has(edge.targetDocId)) continue
    if (edge.sourceDocId === edge.targetDocId) continue
    const weight = Math.max(1, edge.weight || 1)
    addUndirectedEdge(edge.sourceDocId, edge.targetDocId, weight * 2.0)
    inDegree.set(edge.targetDocId, (inDegree.get(edge.targetDocId) || 0) + weight)

    if (seedWeights.has(edge.sourceDocId) && !seedWeights.has(edge.targetDocId)) {
      directLinkedIds.add(edge.targetDocId)
    }
    if (seedWeights.has(edge.targetDocId) && !seedWeights.has(edge.sourceDocId)) {
      directLinkedIds.add(edge.sourceDocId)
    }
  }

  // 2) Mild document-tree parent-child & sibling proximity edges
  if (includeTreeProximity) {
    const childrenByParent = new Map<string, string[]>()
    for (const doc of docs) {
      const parentId = getParentDocIdFromPath(doc.path)
      if (!parentId) continue
      if (nodeIds.has(parentId)) {
        addUndirectedEdge(doc.id, parentId, 0.45)
      }
      let siblings = childrenByParent.get(parentId)
      if (!siblings) {
        siblings = []
        childrenByParent.set(parentId, siblings)
      }
      siblings.push(doc.id)
    }

    // Connect siblings only when a folder is reasonably compact (avoid O(N^2) blowup on giant flat folders)
    for (const siblings of childrenByParent.values()) {
      if (siblings.length < 2 || siblings.length > 24) continue
      for (let i = 0; i < siblings.length; i++) {
        for (let j = i + 1; j < siblings.length; j++) {
          addUndirectedEdge(siblings[i], siblings[j], 0.2)
        }
      }
    }
  }

  // 3) Global authority score based on log in-degree
  let maxInDegree = 0
  for (const deg of inDegree.values()) {
    if (deg > maxInDegree) maxInDegree = deg
  }
  const logDenom = maxInDegree > 0 ? Math.log1p(maxInDegree) : 1
  for (const id of nodeIds) {
    const deg = inDegree.get(id) || 0
    authorityScores.set(id, maxInDegree > 0 ? Math.log1p(deg) / logDenom : 0)
  }

  // 4) Personalized PageRank power iteration seeded at anchors
  const teleport = new Map<string, number>()
  let seedTotal = 0
  for (const [id, w] of seedWeights.entries()) {
    if (nodeIds.has(id) && w > 0) {
      teleport.set(id, w)
      seedTotal += w
    }
  }

  if (seedTotal > 0) {
    for (const [id, w] of teleport.entries()) {
      teleport.set(id, w / seedTotal)
    }

    // Precompute outgoing total weights
    const outSum = new Map<string, number>()
    for (const [u, neighbors] of adjacency.entries()) {
      let s = 0
      for (const w of neighbors.values()) s += w
      outSum.set(u, s)
    }

    let rank = new Map<string, number>(teleport)
    const alpha = Math.max(0.1, Math.min(0.95, damping))

    for (let iter = 0; iter < iterations; iter++) {
      const next = new Map<string, number>()
      for (const [seedId, prob] of teleport.entries()) {
        next.set(seedId, (1 - alpha) * prob)
      }

      let danglingMass = 0
      for (const [u, prob] of rank.entries()) {
        if (prob <= 0) continue
        const neighbors = adjacency.get(u)
        const totalW = outSum.get(u) || 0
        if (!neighbors || totalW <= 0) {
          danglingMass += prob
          continue
        }
        const scale = (alpha * prob) / totalW
        for (const [v, w] of neighbors.entries()) {
          next.set(v, (next.get(v) || 0) + scale * w)
        }
      }

      if (danglingMass > 0) {
        for (const [seedId, prob] of teleport.entries()) {
          next.set(seedId, (next.get(seedId) || 0) + alpha * danglingMass * prob)
        }
      }

      rank = next
    }

    // Normalize non-seed PPR scores to [0, 1] using log compression so 1-hop & 2-hop are both distinct
    let maxNonSeed = 0
    for (const [id, val] of rank.entries()) {
      if (!teleport.has(id) && val > maxNonSeed) {
        maxNonSeed = val
      }
    }

    const pprDenom = maxNonSeed > 0 ? Math.log1p(maxNonSeed * 100) : 1
    for (const id of nodeIds) {
      const raw = rank.get(id) || 0
      const norm = maxNonSeed > 0 ? Math.min(1, Math.log1p(raw * 100) / pprDenom) : 0
      pprScores.set(id, norm)
    }
  } else {
    for (const id of nodeIds) {
      pprScores.set(id, 0)
    }
  }

  // 5) Combine PPR + Authority
  for (const id of nodeIds) {
    const ppr = pprScores.get(id) || 0
    const auth = authorityScores.get(id) || 0
    scores.set(id, Math.min(1, 0.75 * ppr + 0.25 * auth))
  }

  return { scores, pprScores, authorityScores, directLinkedIds }
}
