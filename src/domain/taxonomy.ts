/**
 * Pure domain algorithms for Phase 4A: Human-in-the-Loop Iterative Taxonomy Filing.
 * Zero SiYuan dependencies; 100% unit-testable.
 */

import { sphericalKMeansCluster } from "./clustering"
import type { DirectoryNode, DocExtendedRow } from "./types"
import { cosineSimilarity, weightedCentroid } from "./vectorMath"
import type { FilingExemplar } from "../storage/GovernanceStore"

export interface DirectoryCentroid {
  node: DirectoryNode
  centroid: Float32Array | null
  sampleChildTitles: string[]
  memberCount: number
}

export interface DirectoryCandidateMatch {
  node: DirectoryNode
  similarity: number
  sampleChildTitles: string[]
}

export const stripSyExt = (path?: string): string => (path || "").replace(/\.sy$/i, "")

/**
 * Extract the parent document ID from a SiYuan path (returns notebookId if top-level doc).
 */
export const getParentIdFromDoc = (doc: { box?: string; path?: string }): string => {
  const segments = stripSyExt(doc.path).split("/").filter(Boolean)
  if (segments.length >= 2) {
    return segments[segments.length - 2]
  }
  return doc.box || ""
}

/**
 * Guard against directory cycles: prevents moving a document into itself or any of its descendants.
 */
export const isMoveCreatingCycle = (params: {
  sourceDocId: string
  sourcePath: string
  targetNodeId: string
  targetPath: string
}): boolean => {
  if (!params.sourceDocId || !params.targetNodeId) return true
  if (params.sourceDocId === params.targetNodeId) return true
  const srcPrefix = stripSyExt(params.sourcePath)
  const tgtClean = stripSyExt(params.targetPath)
  if (srcPrefix && tgtClean && tgtClean.startsWith(`${srcPrefix}/`)) {
    return true
  }
  return false
}

/**
 * Compute dynamic Embedding centroids for every target directory node
 * using the directory doc itself + all existing/newly-filed docs living inside that subtree.
 */
export const buildDirectoryCentroids = (params: {
  skeletonNodes: DirectoryNode[]
  allDocs: DocExtendedRow[]
  vectors: Map<string, Float32Array>
}): DirectoryCentroid[] => {
  const { skeletonNodes, allDocs, vectors } = params

  return skeletonNodes.map((node) => {
    const dirPrefix = stripSyExt(node.path) + "/"
    const vecInputs: Array<{ vector: Float32Array; weight: number }> = []
    const sampleTitles: string[] = []

    const selfVec = vectors.get(node.id)
    if (selfVec) {
      vecInputs.push({ vector: selfVec, weight: 1.5 })
    }

    let memberCount = 0
    for (const doc of allDocs) {
      if (doc.id === node.id || doc.box !== node.box) continue
      if (stripSyExt(doc.path).startsWith(dirPrefix)) {
        memberCount += 1
        if (sampleTitles.length < 5) {
          sampleTitles.push(doc.title)
        }
        const v = vectors.get(doc.id)
        if (v) {
          vecInputs.push({ vector: v, weight: 1.0 })
        }
      }
    }

    return {
      node,
      centroid: weightedCentroid(vecInputs),
      sampleChildTitles: sampleTitles,
      memberCount,
    }
  })
}

/**
 * Select the next batch of unfiled documents to classify.
 * - Round 1 (calibration batch): picks diverse cluster representatives across the unfiled pool
 *   so reviewing 12-16 docs teaches the system broad category boundaries rapidly.
 * - Subsequent rounds: prioritizes remaining unfiled docs across clusters.
 */
export const selectNextFilingBatch = (params: {
  unfiledDocs: DocExtendedRow[]
  vectors: Map<string, Float32Array>
  batchSize?: number
  roundNumber?: number
}): DocExtendedRow[] => {
  const { unfiledDocs, vectors, batchSize = 12, roundNumber = 1 } = params
  if (unfiledDocs.length <= batchSize) {
    return [...unfiledDocs]
  }

  const withVec = unfiledDocs
    .filter((d) => vectors.has(d.id))
    .map((d) => ({ id: d.id, vector: vectors.get(d.id)! }))

  if (withVec.length < 4) {
    return unfiledDocs.slice(0, batchSize)
  }

  const docById = new Map(unfiledDocs.map((d) => [d.id, d]))
  const k = Math.max(2, Math.min(batchSize, Math.round(Math.sqrt(withVec.length))))
  const clusters = sphericalKMeansCluster(withVec, k, {
    seed: 100 + roundNumber * 31,
    representativesPerCluster: Math.ceil(batchSize / k) + 1,
  })

  const picked: DocExtendedRow[] = []
  const pickedIds = new Set<string>()

  // Round-robin pick representatives across clusters for maximal topical diversity
  let depth = 0
  while (picked.length < batchSize) {
    let addedInPass = false
    for (const cluster of clusters) {
      const candidateId = cluster.representativeIds[depth] ?? cluster.memberIds[depth]
      if (candidateId && !pickedIds.has(candidateId)) {
        const doc = docById.get(candidateId)
        if (doc) {
          picked.push(doc)
          pickedIds.add(candidateId)
          addedInPass = true
          if (picked.length >= batchSize) break
        }
      }
    }
    if (!addedInPass) break
    depth += 1
  }

  // Fill any remaining slots
  for (const doc of unfiledDocs) {
    if (picked.length >= batchSize) break
    if (!pickedIds.has(doc.id)) {
      picked.push(doc)
      pickedIds.add(doc.id)
    }
  }

  return picked
}

/**
 * Retrieve top-K candidate target directories for a single document using Embedding centroid similarity,
 * filtering out cycle-creating paths and user-rejected paths for this document.
 */
export const recallTopCandidateDirectories = (params: {
  doc: DocExtendedRow
  docVector: Float32Array | undefined
  directoryCentroids: DirectoryCentroid[]
  rejectedTargetIds?: string[]
  topK?: number
}): DirectoryCandidateMatch[] => {
  const { doc, docVector, directoryCentroids, rejectedTargetIds = [], topK = 8 } = params
  const rejectedSet = new Set(rejectedTargetIds)
  const currentParentId = getParentIdFromDoc(doc)

  const matches: DirectoryCandidateMatch[] = []

  for (const dir of directoryCentroids) {
    if (rejectedSet.has(dir.node.id)) continue
    if (dir.node.id === currentParentId) continue
    if (
      isMoveCreatingCycle({
        sourceDocId: doc.id,
        sourcePath: doc.path || "",
        targetNodeId: dir.node.id,
        targetPath: dir.node.path,
      })
    ) {
      continue
    }

    const sim = docVector && dir.centroid ? Math.max(0, cosineSimilarity(docVector, dir.centroid)) : 0
    // Slight tie-breaker for directories that already contain child documents
    const containerBonus = dir.memberCount > 0 ? 0.03 : 0
    matches.push({
      node: dir.node,
      similarity: Math.min(1, sim + containerBonus),
      sampleChildTitles: dir.sampleChildTitles,
    })
  }

  matches.sort((a, b) => b.similarity - a.similarity)
  return matches.slice(0, topK)
}

/**
 * Retrieve the most semantically relevant historical filing exemplars (RAG Few-Shot).
 * Gives extra weight to user corrections ("A -> B") since corrections carry the richest boundary signal.
 */
export const selectRelevantExemplars = (params: {
  docVector: Float32Array | undefined
  exemplars: FilingExemplar[]
  vectors: Map<string, Float32Array>
  topK?: number
}): FilingExemplar[] => {
  const { docVector, exemplars, vectors, topK = 4 } = params
  if (!exemplars || exemplars.length === 0) return []

  const scored = exemplars.map((ex, idx) => {
    const exVec = vectors.get(ex.docId)
    const sim = docVector && exVec ? Math.max(0, cosineSimilarity(docVector, exVec)) : 0.2
    const kindBoost = ex.kind === "corrected" ? 1.25 : 1.0
    const recencyBoost = 1 + Math.max(0, 1 - idx / 30) * 0.15
    return { ex, score: sim * kindBoost * recencyBoost }
  })

  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, topK).map((s) => s.ex)
}
