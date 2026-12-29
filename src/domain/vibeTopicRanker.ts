/**
 * Phase 6: Pure Topic Candidate Ranker for Vibe Learning.
 *
 * Unifies Phase 3 Embedding topic clusters + Phase 4A directory subtrees +
 * document priorities + LearnerSkillProfile want/don't-want vectors
 * to surface the highest-leverage topics ready for deep Vibe Learning.
 */

import type { DirectoryNode, DocExtendedRow, TopicCluster } from "./types"
import { stripSyExt } from "./taxonomy"
import { cosineSimilarity, weightedCentroid } from "./vectorMath"

export interface VibeTopicCandidate {
  id: string
  sourceType: "directory" | "cluster"
  title: string
  subtitle: string
  docIds: string[]
  docCount: number
  unreadCount: number
  avgPriority: number
  readinessScore: number
  reason: string
}

export const rankVibeTopicCandidates = (params: {
  allDocs: DocExtendedRow[]
  directoryNodes?: DirectoryNode[]
  clusters?: TopicCluster[]
  vectors?: Map<string, Float32Array>
  wantVector?: Float32Array | null
  dontWantVector?: Float32Array | null
  maxCandidates?: number
}): VibeTopicCandidate[] => {
  const {
    allDocs,
    directoryNodes = [],
    clusters = [],
    vectors = new Map(),
    wantVector = null,
    dontWantVector = null,
    maxCandidates = 12,
  } = params

  const activeDocs = allDocs.filter((d) => d.state !== "done")
  const docById = new Map(activeDocs.map((d) => [d.id, d]))
  const candidates: VibeTopicCandidate[] = []

  const scoreGroup = (
    members: DocExtendedRow[],
    centroid: Float32Array | null
  ): { score: number; avgPriority: number; unreadCount: number; reason: string } => {
    const count = members.length
    const avgPriority =
      count > 0 ? parseFloat((members.reduce((s, d) => s + d.priority, 0) / count).toFixed(2)) : 5.0
    const unreadCount = members.filter((d) => d.state === "inbox" || d.state === "reading").length
    const unreadRatio = count > 0 ? unreadCount / count : 0
    // Optimal topic density peaks around 3..15 notes (enough material to synthesize a mental model)
    const density = Math.min(1, Math.log2(1 + count) / Math.log2(12))

    const wantSim = centroid && wantVector ? Math.max(0, cosineSimilarity(centroid, wantVector)) : 0.45
    const dontWantSim = centroid && dontWantVector ? Math.max(0, cosineSimilarity(centroid, dontWantVector)) : 0

    const rawScore =
      0.35 * (avgPriority / 10) +
      0.25 * unreadRatio +
      0.20 * wantSim +
      0.20 * density -
      0.35 * dontWantSim

    const score = Math.max(0, Math.min(1, parseFloat(rawScore.toFixed(4))))

    const reasons: string[] = []
    if (avgPriority >= 6.8) reasons.push(`高优均分 ${avgPriority.toFixed(1)}`)
    if (unreadCount >= 2) reasons.push(`${unreadCount} 篇待深度消化`)
    if (centroid && wantVector && wantSim >= 0.55) reasons.push("高度契合想学方向")
    if (reasons.length === 0) reasons.push(`${count} 篇关联笔记适合聚合建模`)

    return { score, avgPriority, unreadCount, reason: reasons.join(" · ") }
  }

  // 1) Directory subtree candidates
  for (const node of directoryNodes) {
    const prefix = stripSyExt(node.path) + "/"
    const members = activeDocs.filter(
      (d) => d.id === node.id || (d.box === node.box && stripSyExt(d.path).startsWith(prefix))
    )
    if (members.length < 2) continue

    const vecInputs = members
      .map((m) => vectors.get(m.id))
      .filter((v): v is Float32Array => Boolean(v))
      .map((vector) => ({ vector, weight: 1 }))
    const centroid = weightedCentroid(vecInputs)
    const { score, avgPriority, unreadCount, reason } = scoreGroup(members, centroid)

    candidates.push({
      id: `dir:${node.id}`,
      sourceType: "directory",
      title: node.title,
      subtitle: node.hpath || `/${node.title}`,
      docIds: members.map((m) => m.id),
      docCount: members.length,
      unreadCount,
      avgPriority,
      readinessScore: score,
      reason,
    })
  }

  // 2) Semantic Embedding cluster candidates
  for (const cluster of clusters) {
    const members = cluster.memberDocIds
      .map((id) => docById.get(id))
      .filter((d): d is DocExtendedRow => Boolean(d))
    if (members.length < 2) continue

    const { score, avgPriority, unreadCount, reason } = scoreGroup(members, cluster.centroid || null)
    candidates.push({
      id: `cluster:${cluster.id}`,
      sourceType: "cluster",
      title: cluster.name,
      subtitle: cluster.description || `语义聚类（${members.length} 篇）`,
      docIds: members.map((m) => m.id),
      docCount: members.length,
      unreadCount,
      avgPriority,
      readinessScore: score,
      reason,
    })
  }

  candidates.sort((a, b) => b.readinessScore - a.readinessScore)
  return candidates.slice(0, maxCandidates)
}
