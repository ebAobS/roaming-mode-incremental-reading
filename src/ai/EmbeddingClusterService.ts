/**
 * Workflow A: Large-scale, ultra-low-cost AI Priority Organization via SiYuan Embedding:
 * 1) Spherical K-Means++ automatic topic clustering + 1-shot LLM cluster naming
 *    -> Users adjust ~10-20 topic sliders instead of 3,000 individual documents!
 * 2) Embedding anchor + Reading Profile semantic priority propagation (Rocchio / k-NN).
 */

import {
  propagateEmbeddingPriorities,
  sphericalKMeansCluster,
} from "../domain/clustering"
import { filterDocsByPrivacy } from "../domain/privacyFilter"
import { cosineSimilarity } from "../domain/vectorMath"
import type {
  AIPrivacyConfig,
  DocExtendedRow,
  PriorityChangeEntry,
  ReadingProfile,
  TopicCluster,
} from "../domain/types"
import type EmbeddingSyncService from "./EmbeddingSyncService"
import type SiyuanAIAdapter from "./SiyuanAIAdapter"
import { parseLlmJson } from "./llmJsonUtil"

export interface ClusterAnalysisResult {
  clusters: TopicCluster[]
  totalProcessed: number
  privacyExcludedCount: number
  cacheHits: number
  newlyEmbedded: number
}

export class EmbeddingClusterService {
  private aiAdapter: SiyuanAIAdapter
  private embeddingSync: EmbeddingSyncService

  constructor(deps: {
    aiAdapter: SiyuanAIAdapter
    embeddingSync: EmbeddingSyncService
  }) {
    this.aiAdapter = deps.aiAdapter
    this.embeddingSync = deps.embeddingSync
  }

  /**
   * Cluster documents within the current filter scope into semantic topic clusters
   * and name all clusters in a single lightweight LLM call.
   */
  public async clusterDocuments(
    docs: DocExtendedRow[],
    options: {
      privacy?: AIPrivacyConfig
      clusterCount?: number
      maxDocs?: number
      signal?: AbortSignal
    } = {}
  ): Promise<ClusterAnalysisResult> {
    this.aiAdapter.assertEmbeddingConfigured()

    const { allowed, excludedCount } = filterDocsByPrivacy(docs, options.privacy)
    const activeDocs = allowed.filter((d) => d.state !== "done").slice(0, options.maxDocs ?? 600)

    if (activeDocs.length === 0) {
      return {
        clusters: [],
        totalProcessed: 0,
        privacyExcludedCount: excludedCount,
        cacheHits: 0,
        newlyEmbedded: 0,
      }
    }

    const syncRes = await this.embeddingSync.ensureDocVectors(activeDocs, {
      maxParagraphs: 6,
      signal: options.signal,
    })

    const docById = new Map(activeDocs.map((d) => [d.id, d]))
    const vectorItems = activeDocs
      .map((d) => {
        const rec = syncRes.records.get(d.id)
        return rec ? { id: d.id, vector: rec.vector } : null
      })
      .filter((x): x is { id: string; vector: Float32Array } => Boolean(x))

    const rawClusters = sphericalKMeansCluster(vectorItems, options.clusterCount, {
      representativesPerCluster: 5,
    })

    const initialClusters: TopicCluster[] = rawClusters.map((rc) => {
      const members = rc.memberIds.map((id) => docById.get(id)).filter((d): d is DocExtendedRow => Boolean(d))
      const avgP =
        members.length > 0
          ? parseFloat((members.reduce((s, d) => s + d.priority, 0) / members.length).toFixed(2))
          : 5.0
      const repTitles = rc.representativeIds.map((id) => docById.get(id)?.title || id)
      return {
        id: `cluster-${rc.clusterId}`,
        name: repTitles[0]?.slice(0, 16) || `主题簇 ${rc.clusterId + 1}`,
        description: `包含 ${rc.memberIds.length} 篇相关文档`,
        memberDocIds: rc.memberIds,
        representativeDocIds: rc.representativeIds,
        representativeTitles: repTitles,
        avgPriority: avgP,
        targetPriority: avgP,
        centroid: rc.centroid,
      }
    })

    // Single lightweight LLM call to give human-friendly topic names to all clusters at once
    if (this.aiAdapter.getStatus().hasChatConfig && initialClusters.length > 0) {
      try {
        const promptLines = initialClusters
          .map(
            (c) =>
              `- id: "${c.id}" (${c.memberDocIds.length}篇) 代表标题：${c.representativeTitles.join(" | ")}`
          )
          .join("\n")

        const raw = await this.aiAdapter.chatCompletion(
          [
            {
              role: "system",
              content:
                "你是知识库整理专家。请为每个文档主题簇起一个简短准确的中文主题名（4~12字）和一句话概括（10~22字）。严格返回 JSON 对象：{\"clusters\":[{\"id\":\"cluster-0\",\"name\":\"...\",\"description\":\"...\"}]}。",
            },
            {
              role: "user",
              content: `请为以下文档聚类命名：\n${promptLines}`,
            },
          ],
          { temperature: 0.2, responseFormatJson: true, signal: options.signal }
        )

        const parsed = parseLlmJson<{ clusters?: Array<{ id: string; name?: string; description?: string }> }>(raw)
        const nameMap = new Map((parsed.clusters || []).map((c) => [c.id, c]))
        for (const cluster of initialClusters) {
          const named = nameMap.get(cluster.id)
          if (named?.name && named.name.trim()) {
            cluster.name = named.name.trim()
          }
          if (named?.description && named.description.trim()) {
            cluster.description = named.description.trim()
          }
        }
      } catch {
        // Keep fallback representative titles if chat naming fails
      }
    }

    return {
      clusters: initialClusters,
      totalProcessed: vectorItems.length,
      privacyExcludedCount: excludedCount,
      cacheHits: syncRes.cacheHits,
      newlyEmbedded: syncRes.computed,
    }
  }

  /**
   * Convert user-adjusted cluster target priorities into Dry-Run document proposals.
   * Uses subtle intra-cluster centroid similarity gradient (+/-0.4) so documents inside
   * a topic cluster remain gracefully differentiated.
   */
  public async buildClusterPriorityProposals(
    clusters: TopicCluster[],
    docs: DocExtendedRow[],
    vectors?: Map<string, Float32Array>
  ): Promise<PriorityChangeEntry[]> {
    const docById = new Map(docs.map((d) => [d.id, d]))
    const proposals: PriorityChangeEntry[] = []

    for (const cluster of clusters) {
      if (Math.abs(cluster.targetPriority - cluster.avgPriority) < 0.05) {
        continue
      }

      for (const docId of cluster.memberDocIds) {
        const doc = docById.get(docId)
        if (!doc) continue

        let simOffset = 0
        const vec = vectors?.get(docId)
        if (vec && cluster.centroid && vec.length === cluster.centroid.length) {
          const sim = cosineSimilarity(vec, cluster.centroid)
          // Gentle +/- 0.35 intra-cluster spread around cluster target
          simOffset = Math.max(-0.35, Math.min(0.35, (sim - 0.65) * 1.2))
        }

        const nextPriority = parseFloat(
          Math.max(0, Math.min(10, cluster.targetPriority + simOffset)).toFixed(4)
        )
        if (Math.abs(nextPriority - doc.priority) < 0.1) continue

        proposals.push({
          docId: doc.id,
          title: doc.title,
          beforePriority: doc.priority,
          afterPriority: nextPriority,
          beforeMeta: doc.meta,
          afterMeta: { ...doc.meta, mu: nextPriority, sigma: 1.4 },
          reason: `主题簇「${cluster.name}」定调 ${cluster.targetPriority.toFixed(1)}`,
          locked: Boolean(doc.meta?.lock),
          selected: !doc.meta?.lock,
        })
      }
    }

    proposals.sort((a, b) => Math.abs(b.afterPriority - b.beforePriority) - Math.abs(a.afterPriority - a.beforePriority))
    return proposals
  }

  /**
   * Propagate priorities across untouched documents using Embedding k-NN anchors
   * and the user's Reading Profile goal vector.
   */
  public async buildAnchorPropagationProposals(
    docs: DocExtendedRow[],
    profile: ReadingProfile,
    options: {
      privacy?: AIPrivacyConfig
      onlyDefaultPriority?: boolean
      maxDocs?: number
      signal?: AbortSignal
    } = {}
  ): Promise<{
    proposals: PriorityChangeEntry[]
    privacyExcludedCount: number
    cacheHits: number
    newlyEmbedded: number
  }> {
    this.aiAdapter.assertEmbeddingConfigured()
    const { allowed, excludedCount } = filterDocsByPrivacy(docs, options.privacy)
    const activeDocs = allowed.filter((d) => d.state !== "done").slice(0, options.maxDocs ?? 600)

    const syncRes = await this.embeddingSync.ensureDocVectors(activeDocs, {
      maxParagraphs: 6,
      signal: options.signal,
    })

    const vectorMap = new Map<string, Float32Array>()
    for (const [id, rec] of syncRes.records.entries()) {
      vectorMap.set(id, rec.vector)
    }

    let goalVector: Float32Array | null = null
    let lowVector: Float32Array | null = null
    const profileTexts: string[] = []
    if (profile.goalText.trim()) profileTexts.push(profile.goalText.trim())
    if (profile.lowPriorityText.trim()) profileTexts.push(profile.lowPriorityText.trim())

    if (profileTexts.length > 0) {
      const profileVecs = await this.aiAdapter.embedTexts(profileTexts, { signal: options.signal })
      let idx = 0
      if (profile.goalText.trim()) goalVector = profileVecs[idx++]
      if (profile.lowPriorityText.trim()) lowVector = profileVecs[idx++]
    }

    const proposals = propagateEmbeddingPriorities({
      docs: activeDocs,
      vectors: vectorMap,
      goalVector,
      lowPriorityVector: lowVector,
      onlyDefaultPriority: options.onlyDefaultPriority !== false,
    })

    return {
      proposals,
      privacyExcludedCount: excludedCount,
      cacheHits: syncRes.cacheHits,
      newlyEmbedded: syncRes.computed,
    }
  }
}

export default EmbeddingClusterService
