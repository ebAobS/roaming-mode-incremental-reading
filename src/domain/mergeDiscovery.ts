/**
 * Pure domain discovery algorithms for Phase 4B:
 * Dual-channel Merge Proposal Discovery (Similar/Duplicate Docs + Small Fragment Consolidation).
 *
 * Uses SiYuan Embedding vectors + refs graph + document structure (zero TF-IDF/BM25).
 * Explicitly protects intentional atomic notes, flashcards, diaries, and folder containers.
 */

import type { DocExtendedRow, DocRefEdge } from "./types"
import { cosineSimilarity } from "./vectorMath"
import { getParentIdFromDoc } from "./taxonomy"

export type MergeProposalKind = "duplicate_or_similar" | "small_into_hub" | "bundle_small"

export interface RawMergeProposal {
  id: string
  groupKey: string
  kind: MergeProposalKind
  docIds: string[]
  similarity: number
  reason: string
}

export const DEFAULT_PROTECTED_SMALL_TAGS = [
  "原子笔记",
  "闪卡",
  "索引",
  "日记",
  "模板",
  "atomic",
  "flashcard",
  "moc",
  "daily",
]

export const makeMergeGroupKey = (docIds: string[]): string => {
  return Array.from(new Set(docIds)).sort().join("::")
}

const parseDocTags = (rawTag?: string): Set<string> => {
  const set = new Set<string>()
  if (!rawTag) return set
  for (const part of rawTag.split(/\s+/)) {
    const clean = part.replace(/^#+|#+$/g, "").trim().toLowerCase()
    if (clean) set.add(clean)
  }
  return set
}

/**
 * Guard: never propose merging intentional atomic notes, flashcards, daily notes, or folder parents.
 */
export const isProtectedSmallDoc = (params: {
  doc: DocExtendedRow
  childDocCount: number
  protectedTags?: string[]
}): boolean => {
  if (params.childDocCount > 0) return true
  if (params.doc.state === "done") return true
  const tags = parseDocTags(params.doc.tag)
  const blockList = params.protectedTags ?? DEFAULT_PROTECTED_SMALL_TAGS
  for (const b of blockList) {
    if (tags.has(b.replace(/^#+|#+$/g, "").trim().toLowerCase())) {
      return true
    }
  }
  return false
}

/**
 * Channel 1: Discover groups of 2..5 highly similar / overlapping documents via Embedding cosine similarity.
 */
export const discoverSimilarDocGroups = (params: {
  docs: DocExtendedRow[]
  vectors: Map<string, Float32Array>
  rejectedGroupKeys?: Set<string>
  similarityThreshold?: number
  maxGroupSize?: number
  maxProposals?: number
}): RawMergeProposal[] => {
  const {
    docs,
    vectors,
    rejectedGroupKeys = new Set(),
    similarityThreshold = 0.80,
    maxGroupSize = 5,
    maxProposals = 20,
  } = params

  const active = docs.filter((d) => d.state !== "done" && vectors.has(d.id))
  if (active.length < 2) return []

  // Collect all high-similarity pairs
  const pairs: Array<{ a: string; b: string; sim: number }> = []
  for (let i = 0; i < active.length; i++) {
    const va = vectors.get(active[i].id)!
    for (let j = i + 1; j < active.length; j++) {
      const vb = vectors.get(active[j].id)!
      const sim = cosineSimilarity(va, vb)
      if (sim >= similarityThreshold) {
        pairs.push({ a: active[i].id, b: active[j].id, sim })
      }
    }
  }

  pairs.sort((x, y) => y.sim - x.sim)

  // Greedy clustering into bounded groups (avoids single-linkage mega-chains)
  const assigned = new Set<string>()
  const proposals: RawMergeProposal[] = []

  for (const pair of pairs) {
    if (proposals.length >= maxProposals) break
    if (assigned.has(pair.a) || assigned.has(pair.b)) continue

    const groupIds = [pair.a, pair.b]
    const va = vectors.get(pair.a)!
    const vb = vectors.get(pair.b)!

    // Try expanding group with other unassigned docs strongly similar to BOTH seed docs
    for (const candidate of active) {
      if (groupIds.length >= maxGroupSize) break
      if (assigned.has(candidate.id) || groupIds.includes(candidate.id)) continue
      const vc = vectors.get(candidate.id)!
      const simA = cosineSimilarity(vc, va)
      const simB = cosineSimilarity(vc, vb)
      if (Math.min(simA, simB) >= similarityThreshold - 0.03) {
        groupIds.push(candidate.id)
      }
    }

    const groupKey = makeMergeGroupKey(groupIds)
    if (rejectedGroupKeys.has(groupKey)) continue

    groupIds.forEach((id) => assigned.add(id))
    proposals.push({
      id: `sim-${proposals.length + 1}`,
      groupKey,
      kind: "duplicate_or_similar",
      docIds: groupIds,
      similarity: parseFloat(pair.sim.toFixed(4)),
      reason: `思源 Embedding 语义相似度 ${(pair.sim * 100).toFixed(1)}%`,
    })
  }

  return proposals
}

/**
 * Channel 2: Discover consolidation proposals for short fragment documents (< maxSmallCharCount):
 *  - `small_into_hub`: attach a fragment to its strongest related hub document (via refs + folder + Embedding)
 *  - `bundle_small`: bundle 2..5 topically close orphan fragments into a single coherent note
 */
export const discoverSmallDocProposals = (params: {
  docs: DocExtendedRow[]
  vectors: Map<string, Float32Array>
  charCounts: Map<string, number>
  childDocCounts: Map<string, number>
  edges: DocRefEdge[]
  rejectedGroupKeys?: Set<string>
  alreadyProposedDocIds?: Set<string>
  maxSmallCharCount?: number
  protectedTags?: string[]
  maxProposals?: number
}): RawMergeProposal[] => {
  const {
    docs,
    vectors,
    charCounts,
    childDocCounts,
    edges,
    rejectedGroupKeys = new Set(),
    alreadyProposedDocIds = new Set(),
    maxSmallCharCount = 300,
    protectedTags = DEFAULT_PROTECTED_SMALL_TAGS,
    maxProposals = 15,
  } = params

  const activeDocs = docs.filter((d) => d.state !== "done" && vectors.has(d.id))
  const refPairs = new Set<string>()
  for (const e of edges) {
    refPairs.add(makeMergeGroupKey([e.sourceDocId, e.targetDocId]))
  }

  const smallDocs: DocExtendedRow[] = []
  const hubDocs: DocExtendedRow[] = []

  for (const doc of activeDocs) {
    if (alreadyProposedDocIds.has(doc.id)) continue
    const len = charCounts.get(doc.id) ?? 0
    const children = childDocCounts.get(doc.id) ?? 0
    if (len > 0 && len < maxSmallCharCount) {
      if (!isProtectedSmallDoc({ doc, childDocCount: children, protectedTags })) {
        smallDocs.push(doc)
      }
    } else if (len >= maxSmallCharCount) {
      hubDocs.push(doc)
    }
  }

  const proposals: RawMergeProposal[] = []
  const usedSmallIds = new Set<string>()

  // 2A: Small-into-Hub matching (group multiple fragments pointing to the same hub!)
  const fragmentsByHub = new Map<string, Array<{ doc: DocExtendedRow; score: number; linked: boolean }>>()

  for (const small of smallDocs) {
    const vs = vectors.get(small.id)!
    const smallParent = getParentIdFromDoc(small)
    let bestHub: DocExtendedRow | null = null
    let bestScore = 0
    let bestLinked = false

    for (const hub of hubDocs) {
      const vh = vectors.get(hub.id)!
      const sim = cosineSimilarity(vs, vh)
      const linked = refPairs.has(makeMergeGroupKey([small.id, hub.id]))
      const sameFolder = smallParent && smallParent === getParentIdFromDoc(hub)
      const combined = sim + (linked ? 0.16 : 0) + (sameFolder ? 0.05 : 0)

      if (sim >= 0.62 && combined >= 0.72 && combined > bestScore) {
        bestScore = combined
        bestHub = hub
        bestLinked = linked
      }
    }

    if (bestHub) {
      const arr = fragmentsByHub.get(bestHub.id) || []
      arr.push({ doc: small, score: bestScore, linked: bestLinked })
      fragmentsByHub.set(bestHub.id, arr)
    }
  }

  for (const [hubId, frags] of fragmentsByHub.entries()) {
    if (proposals.length >= maxProposals) break
    const picked = frags.sort((a, b) => b.score - a.score).slice(0, 4)
    const docIds = [hubId, ...picked.map((f) => f.doc.id)]
    const groupKey = makeMergeGroupKey(docIds)
    if (rejectedGroupKeys.has(groupKey)) continue

    picked.forEach((f) => usedSmallIds.add(f.doc.id))
    const hasLink = picked.some((f) => f.linked)
    proposals.push({
      id: `hub-${proposals.length + 1}`,
      groupKey,
      kind: "small_into_hub",
      docIds,
      similarity: parseFloat(Math.min(1, picked[0].score).toFixed(4)),
      reason: hasLink ? "短碎片与母文档存在双链且语义相近" : "短碎片与母文档主题高度相关",
    })
  }

  // 2B: Bundle remaining orphan short fragments that share high semantic similarity
  const remainingSmall = smallDocs.filter((d) => !usedSmallIds.has(d.id))
  const bundledIds = new Set<string>()

  for (let i = 0; i < remainingSmall.length && proposals.length < maxProposals; i++) {
    const seed = remainingSmall[i]
    if (bundledIds.has(seed.id)) continue
    const vSeed = vectors.get(seed.id)!
    const group = [seed.id]
    let topSim = 0

    for (let j = i + 1; j < remainingSmall.length && group.length < 5; j++) {
      const cand = remainingSmall[j]
      if (bundledIds.has(cand.id)) continue
      const sim = cosineSimilarity(vSeed, vectors.get(cand.id)!)
      if (sim >= 0.74) {
        group.push(cand.id)
        if (sim > topSim) topSim = sim
      }
    }

    if (group.length >= 2) {
      const groupKey = makeMergeGroupKey(group)
      if (rejectedGroupKeys.has(groupKey)) continue
      group.forEach((id) => bundledIds.add(id))
      proposals.push({
        id: `bundle-${proposals.length + 1}`,
        groupKey,
        kind: "bundle_small",
        docIds: group,
        similarity: parseFloat(topSim.toFixed(4)),
        reason: `${group.length} 篇短碎片笔记主题相近（${(topSim * 100).toFixed(1)}%）`,
      })
    }
  }

  return proposals
}
