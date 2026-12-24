/**
 * Phase 1 Unified Roaming & Recommendation Engine.
 *
 * Implements the 4-stage personal knowledge base recommendation funnel:
 *   Stage 1: 5-Channel Complementary Recall
 *            (Priority Backbone + SiYuan Native Embedding + SiYuan `refs` PPR Graph
 *             + Dormant/Inbox Freshness + High-Uncertainty Exploration)
 *   Stage 2: 6-Dimensional Multi-Factor Ranking + Single-User Contextual Bandit (Linear TS)
 *   Stage 3: Vector MMR Diversity Reranking (sidebar list) / Softmax Temperature Sampling (next-doc roam)
 *   Stage 4: Implicit & Explicit Feedback Loop (via FeedbackTracker & BanditStore)
 */

import type RandomDocPlugin from "../index"
import type IncrementalReviewer from "./IncrementalReviewer"
import type RandomDocConfig from "../models/RandomDocConfig"
import { getDefaultRecommendationConfig, type RecommendationConfig } from "../models/RecommendationConfig"
import { SiyuanAIAdapter } from "../ai/SiyuanAIAdapter"
import { EmbeddingSyncService } from "../ai/EmbeddingSyncService"
import { DocVectorStore } from "../storage/DocVectorStore"
import { SiyuanDocRepository } from "../storage/SiyuanDocRepository"
import { BanditStore } from "../storage/BanditStore"
import { computeGraphPprScores } from "../domain/graphPpr"
import { predictBanditScore, sampleThompsonTheta } from "../domain/bandit"
import {
  computeDaysSince,
  computeEffortMatchScore,
  computeExploreScore,
  computeFreshnessScore,
} from "../domain/lifecycle"
import {
  buildExplainChips,
  computeLinearPresetScore,
  getRoamPreset,
  rerankWithMMR,
  sampleBySoftmax,
} from "../domain/reranker"
import { cosineSimilarity, weightedCentroid } from "../domain/vectorMath"
import { sampleDocumentText } from "../domain/docSampler"
import type {
  DocExtendedRow,
  FeatureVector6,
  RankedDocCandidate,
  RoamPresetId,
} from "../domain/types"

export interface RoamingEngineDeps {
  docRepo?: SiyuanDocRepository
  aiAdapter?: SiyuanAIAdapter
  vectorStore?: DocVectorStore
  embeddingSync?: EmbeddingSyncService
  banditStore?: BanditStore
}

export interface NextDocSelectionResult {
  docId: string
  title: string
  isAbsolutePriority: boolean
  probability: number
  presetId: RoamPresetId
  score: number
  features: FeatureVector6
  chips: RankedDocCandidate["chips"]
}

interface AnchorWithWeight {
  doc: DocExtendedRow
  weight: number
}

export class RoamingEngine {
  private plugin: RandomDocPlugin
  private docRepo: SiyuanDocRepository
  private aiAdapter: SiyuanAIAdapter
  private vectorStore: DocVectorStore
  private embeddingSync: EmbeddingSyncService
  private banditStore: BanditStore

  constructor(plugin: RandomDocPlugin, deps: RoamingEngineDeps = {}) {
    this.plugin = plugin
    this.docRepo = deps.docRepo ?? plugin.docRepository ?? new SiyuanDocRepository(plugin.kernelApi)
    this.aiAdapter = deps.aiAdapter ?? plugin.aiAdapter ?? new SiyuanAIAdapter({ kernelApi: plugin.kernelApi })
    this.vectorStore = deps.vectorStore ?? plugin.docVectorStore ?? new DocVectorStore()
    this.banditStore = deps.banditStore ?? plugin.banditStore ?? new BanditStore(plugin)
    this.embeddingSync =
      deps.embeddingSync ??
      new EmbeddingSyncService({
        aiAdapter: this.aiAdapter,
        vectorStore: this.vectorStore,
        getDocMarkdown: (docId) => this.plugin.kernelApi.getDocMarkdown(docId),
      })
  }

  /**
   * Generate diversified Top-K semantic + multi-factor recommendations for the sidebar.
   * Strictly requires SiYuan built-in Embedding (never falls back to TF-IDF/BM25).
   */
  public async getRecommendations(params: {
    reviewer: IncrementalReviewer
    recommendConfig?: RecommendationConfig
    mainConfig?: Partial<RandomDocConfig>
    presetId?: RoamPresetId
    signal?: AbortSignal
  }): Promise<RankedDocCandidate[]> {
    this.aiAdapter.assertEmbeddingConfigured()

    const recCfg = params.recommendConfig ?? getDefaultRecommendationConfig()
    const preset = getRoamPreset(params.presetId ?? params.mainConfig?.roamPreset)
    const ranked = await this.rankCandidates({
      reviewer: params.reviewer,
      mainConfig: params.mainConfig,
      recConfig: recCfg,
      presetId: preset.id,
      excludeVisited: false,
      excludeAnchors: true,
      requireEmbedding: true,
      signal: params.signal,
    })

    if (ranked.length === 0) {
      return []
    }

    return rerankWithMMR(ranked, recCfg.topK, preset.mmrLambda, preset.exploreSlots)
  }

  /**
   * Select the next document to roam using 5-channel recall, 6D ranking + Bandit,
   * and temperature-controlled Softmax sampling.
   */
  public async selectNextDoc(params: {
    reviewer: IncrementalReviewer
    mainConfig: RandomDocConfig
    recommendConfig?: RecommendationConfig
    rng?: () => number
    signal?: AbortSignal
  }): Promise<NextDocSelectionResult> {
    const { reviewer, mainConfig } = params
    const recCfg = params.recommendConfig ?? {
      recentAnchorCount: mainConfig.recentAnchorCount ?? 3,
      topAnchorCount: mainConfig.topAnchorCount ?? 2,
      topK: mainConfig.recommendTopK ?? 8,
      maxCandidates: mainConfig.recommendMaxCandidates ?? 120,
      maxParagraphs: mainConfig.recommendMaxParagraphs ?? 8,
    }

    const preset = getRoamPreset(mainConfig.roamPreset)
    const temperature =
      typeof mainConfig.roamTemperature === "number" && Number.isFinite(mainConfig.roamTemperature)
        ? mainConfig.roamTemperature
        : preset.defaultTemperature

    let ranked = await this.rankCandidates({
      reviewer,
      mainConfig,
      recConfig: recCfg,
      presetId: preset.id,
      excludeVisited: mainConfig.excludeVisited !== false,
      excludeAnchors: false,
      requireEmbedding: false,
      signal: params.signal,
    })

    // Auto-reload when all eligible documents in scope have been visited
    if (ranked.length === 0 && mainConfig.excludeVisited !== false && mainConfig.autoReloadWhenEmpty) {
      const filterCondition = await reviewer.buildFilterCondition(mainConfig)
      await reviewer.resetVisited(filterCondition)
      ranked = await this.rankCandidates({
        reviewer,
        mainConfig,
        recConfig: recCfg,
        presetId: preset.id,
        excludeVisited: true,
        excludeAnchors: false,
        requireEmbedding: false,
        signal: params.signal,
      })
    }

    if (ranked.length === 0) {
      const errorMsg = mainConfig.excludeVisited !== false
        ? "所有文档都已访问过，可以重置访问记录或关闭排除已访问选项"
        : "没有找到符合条件的文档"
      throw new Error(errorMsg)
    }

    const rng = params.rng ?? Math.random
    const absProb = Math.max(0, Math.min(1, mainConfig.absolutePriorityProb ?? 0))

    let picked: RankedDocCandidate
    let probability: number
    let isAbsolutePriority = false

    if (absProb > 0 && rng() < absProb) {
      // Respect legacy absolutePriorityProb: pick highest priority (tie-break by composite score)
      picked = [...ranked].sort((a, b) => b.priority - a.priority || b.score - a.score)[0]
      probability = 100
      isAbsolutePriority = true
    } else {
      const sampled = sampleBySoftmax(ranked, temperature, Math.min(60, ranked.length), rng)
      picked = sampled.candidate
      probability = sampled.probability
      isAbsolutePriority = sampled.isDeterministicTop
    }

    // Mark visited in SiYuan so excludeVisited stays consistent
    await reviewer.markDocVisited(picked.id)

    return {
      docId: picked.id,
      title: picked.title,
      isAbsolutePriority,
      probability,
      presetId: preset.id,
      score: picked.score,
      features: picked.features,
      chips: picked.chips,
    }
  }

  /**
   * Core 5-channel recall + 6D multi-factor ranking pipeline.
   */
  public async rankCandidates(params: {
    reviewer: IncrementalReviewer
    mainConfig?: Partial<RandomDocConfig>
    recConfig: RecommendationConfig
    presetId: RoamPresetId
    excludeVisited: boolean
    excludeAnchors: boolean
    requireEmbedding: boolean
    signal?: AbortSignal
  }): Promise<RankedDocCandidate[]> {
    const now = new Date()
    const preset = getRoamPreset(params.presetId)
    const excludeDone = params.mainConfig?.excludeDoneDocs !== false
    const filterCondition = await params.reviewer.buildFilterCondition(params.mainConfig as RandomDocConfig | undefined)

    // Load all documents in scope via single paginated SQL LEFT JOIN
    const allScopeDocs = await this.docRepo.listDocsExtended({
      filterCondition,
      excludeVisited: false,
      excludeDone,
    })

    if (allScopeDocs.length === 0) {
      return []
    }

    // 1) Pick decayed multi-anchors across full scope (including visited docs)
    const anchors = this.pickDecayedAnchors(allScopeDocs, params.recConfig)
    const anchorIds = anchors.map((a) => a.doc.id)
    const anchorIdSet = new Set(anchorIds)

    // Eligible candidate universe
    const eligibleDocs = allScopeDocs.filter((doc) => {
      if (params.excludeVisited && doc.visited) return false
      if (params.excludeAnchors && anchorIdSet.has(doc.id)) return false
      return true
    })

    if (eligibleDocs.length === 0) {
      return []
    }

    const eligibleById = new Map<string, DocExtendedRow>(eligibleDocs.map((d) => [d.id, d]))

    // 2) Compute SiYuan `refs` + tree proximity Personalized PageRank
    const scopeIdSet = new Set(allScopeDocs.map((d) => d.id))
    const refEdges = await this.docRepo.getDocumentRefsGraph(scopeIdSet)
    const seedWeights = new Map<string, number>(anchors.map((a) => [a.doc.id, a.weight]))
    const graphResult = computeGraphPprScores({
      docs: allScopeDocs.map((d) => ({ id: d.id, path: d.path })),
      edges: refEdges,
      seedWeights,
    })

    // 3) 5-Channel Complementary Recall
    const candidateCap = Math.max(20, params.recConfig.maxCandidates || 120)
    const poolMap = new Map<string, DocExtendedRow>()
    const addToPool = (docs: DocExtendedRow[], limit: number) => {
      for (const doc of docs.slice(0, limit)) {
        if (!poolMap.has(doc.id)) {
          poolMap.set(doc.id, doc)
        }
      }
    }

    // Channel 1: Priority backbone
    addToPool(
      [...eligibleDocs].sort((a, b) => b.priority - a.priority),
      Math.ceil(candidateCap * 0.38)
    )

    // Channel 2: SiYuan native semantic search (method = 4) when Embedding is configured
    const aiStatus = this.aiAdapter.getStatus()
    const canUseEmbedding = aiStatus.hasEmbeddingConfig
    if (params.requireEmbedding && !canUseEmbedding) {
      this.aiAdapter.assertEmbeddingConfigured()
    }

    const kernelScoreMap = new Map<string, number>()
    if (canUseEmbedding && anchors.length > 0) {
      await this.runKernelSemanticRecall(
        anchors.slice(0, 2),
        new Set(eligibleDocs.map((d) => d.id)),
        anchorIdSet,
        params.recConfig,
        kernelScoreMap
      )
      const kernelDocs = Array.from(kernelScoreMap.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([id]) => eligibleById.get(id))
        .filter((d): d is DocExtendedRow => Boolean(d))
      addToPool(kernelDocs, Math.ceil(candidateCap * 0.3))
    }

    // Channel 3: Graph PPR neighborhood & high-authority hubs
    addToPool(
      [...eligibleDocs].sort(
        (a, b) => (graphResult.scores.get(b.id) || 0) - (graphResult.scores.get(a.id) || 0)
      ),
      Math.ceil(candidateCap * 0.25)
    )

    // Channel 4: Dormancy & Inbox freshness recall
    addToPool(
      [...eligibleDocs].sort(
        (a, b) =>
          computeFreshnessScore({ roamingCount: b.roamingCount, roamingLast: b.roamingLast, state: b.state, meta: b.meta, now }) -
          computeFreshnessScore({ roamingCount: a.roamingCount, roamingLast: a.roamingLast, state: a.state, meta: a.meta, now })
      ),
      Math.ceil(candidateCap * 0.22)
    )

    // Channel 5: High-uncertainty / low-exposure exploration recall
    addToPool(
      [...eligibleDocs].sort(
        (a, b) =>
          computeExploreScore({ roamingCount: b.roamingCount, meta: b.meta }) -
          computeExploreScore({ roamingCount: a.roamingCount, meta: a.meta })
      ),
      Math.ceil(candidateCap * 0.18)
    )

    // Trim pool cleanly if it exceeds candidateCap while keeping top semantic & priority docs
    const recallPool = Array.from(poolMap.values()).slice(0, candidateCap)

    // 4) Incremental Embedding vector sync for anchors + recall pool
    const vectorById = new Map<string, Float32Array>()
    const charCountById = new Map<string, number>()

    if (canUseEmbedding && anchors.length > 0) {
      try {
        const docsToSync = [...anchors.map((a) => a.doc), ...recallPool]
        const syncRes = await this.embeddingSync.ensureDocVectors(docsToSync, {
          maxParagraphs: params.recConfig.maxParagraphs,
          signal: params.signal,
        })
        for (const [id, rec] of syncRes.records.entries()) {
          vectorById.set(id, rec.vector)
          charCountById.set(id, rec.charCount)
        }
      } catch (err) {
        if (params.requireEmbedding) {
          throw err
        }
        this.plugin.logger.warn("漫游阶段增量同步 Embedding 失败，本轮使用其余 4 路信号完成选文", err)
      }
    }

    const anchorVectors = anchors
      .map((a) => {
        const vec = vectorById.get(a.doc.id)
        return vec ? { vector: vec, weight: a.weight } : null
      })
      .filter((entry): entry is { vector: Float32Array; weight: number } => Boolean(entry))

    const anchorCentroid = weightedCentroid(anchorVectors)

    // 5) Load Contextual Bandit & sample Thompson parameter vector
    const banditState = await this.banditStore.getState()
    const useBandit = banditState.totalUpdates >= 3
    const sampledTheta = useBandit ? sampleThompsonTheta(banditState, 0.25) : null

    // 6) Score every candidate in recall pool across 6 normalized features
    const ranked: RankedDocCandidate[] = []

    for (const doc of recallPool) {
      const fPriority = Math.max(0, Math.min(1, doc.priority / 10))

      let fSemantic = 0
      const docVec = vectorById.get(doc.id)
      if (docVec && anchorVectors.length > 0) {
        let weightedSim = 0
        let totalW = 0
        for (const a of anchorVectors) {
          const sim = cosineSimilarity(a.vector, docVec)
          if (sim > 0) {
            weightedSim += sim * a.weight
            totalW += a.weight
          }
        }
        const anchorAvg = totalW > 0 ? weightedSim / totalW : 0
        const centroidSim = anchorCentroid ? Math.max(0, cosineSimilarity(anchorCentroid, docVec)) : 0
        const vecSim = 0.65 * anchorAvg + 0.35 * centroidSim
        const kScore = kernelScoreMap.get(doc.id) ?? 0
        fSemantic = kScore > 0 ? Math.min(1, 0.8 * vecSim + 0.2 * kScore) : vecSim
      } else if (kernelScoreMap.has(doc.id)) {
        fSemantic = kernelScoreMap.get(doc.id) ?? 0
      }

      const fGraph = graphResult.scores.get(doc.id) ?? 0
      const fFreshness = computeFreshnessScore({
        roamingCount: doc.roamingCount,
        roamingLast: doc.roamingLast,
        state: doc.state,
        meta: doc.meta,
        now,
      })
      const fExplore = computeExploreScore({
        roamingCount: doc.roamingCount,
        meta: doc.meta,
      })
      const charCount = charCountById.get(doc.id) ?? doc.meta.lastCharCount ?? 0
      const fEffort = computeEffortMatchScore(charCount, preset.preferredEffort)

      const features: FeatureVector6 = [fPriority, fSemantic, fGraph, fFreshness, fExplore, fEffort]
      const presetScore = computeLinearPresetScore(preset.weights, features)
      const finalScore =
        sampledTheta !== null
          ? (1 - preset.banditBlend) * presetScore + preset.banditBlend * predictBanditScore(sampledTheta, features)
          : presetScore

      const isDirectGraphLink = graphResult.directLinkedIds.has(doc.id)
      const daysSinceLastRoam = computeDaysSince(doc.roamingLast, now)
      const chips = buildExplainChips({
        priority: doc.priority,
        features,
        isDirectGraphLink,
        roamingCount: doc.roamingCount,
        daysSinceLastRoam,
      })

      ranked.push({
        id: doc.id,
        title: doc.title,
        box: doc.box || "",
        path: doc.path || "",
        priority: doc.priority,
        score: finalScore,
        features,
        chips,
        anchors: anchorIds,
        isDirectGraphLink,
        vector: docVec,
        state: doc.state,
        meta: doc.meta,
        roamingCount: doc.roamingCount,
        roamingLast: doc.roamingLast,
      })
    }

    ranked.sort((a, b) => b.score - a.score)
    return ranked
  }

  private pickDecayedAnchors(docs: DocExtendedRow[], config: RecommendationConfig): AnchorWithWeight[] {
    const recents = [...docs]
      .filter((d) => Boolean(d.roamingLast))
      .sort((a, b) => b.roamingLast.localeCompare(a.roamingLast))
      .slice(0, Math.max(1, config.recentAnchorCount || 3))

    const tops = [...docs]
      .filter((d) => d.roamingCount > 0)
      .sort((a, b) => b.roamingCount - a.roamingCount)
      .slice(0, Math.max(1, config.topAnchorCount || 2))

    const merged = new Map<string, AnchorWithWeight>()
    recents.forEach((doc, index) => {
      merged.set(doc.id, { doc, weight: Math.pow(0.75, index) })
    })
    tops.forEach((doc) => {
      const existing = merged.get(doc.id)
      if (existing) {
        existing.weight = Math.max(existing.weight, 0.85)
      } else {
        merged.set(doc.id, { doc, weight: 0.85 })
      }
    })

    return Array.from(merged.values()).sort((a, b) => b.weight - a.weight)
  }

  private async runKernelSemanticRecall(
    seedAnchors: AnchorWithWeight[],
    allowedDocIds: Set<string>,
    excludeDocIds: Set<string>,
    config: RecommendationConfig,
    scoreMap: Map<string, number>
  ): Promise<void> {
    for (const anchor of seedAnchors) {
      try {
        let queryText = anchor.doc.title
        try {
          const md = await this.plugin.kernelApi.getDocMarkdown(anchor.doc.id)
          const compact = sampleDocumentText(md, anchor.doc.title, 2, 160).replace(/\s+/g, " ").trim()
          queryText = compact || anchor.doc.title
        } catch {
          queryText = anchor.doc.title
        }

        const hits = await this.docRepo.searchSemanticDocs({
          query: queryText,
          pageSize: Math.min(40, Math.max(16, config.topK * 3)),
          allowedDocIds,
          excludeDocIds,
        })

        for (const hit of hits) {
          const weightedHit = hit.score * anchor.weight
          const prev = scoreMap.get(hit.docId) ?? 0
          if (weightedHit > prev) {
            scoreMap.set(hit.docId, weightedHit)
          }
        }
      } catch (error) {
        this.plugin.logger.warn("调用思源内核语义搜索失败，继续使用其余通道", {
          anchorId: anchor.doc.id,
          error,
        })
      }
    }
  }
}

export default RoamingEngine
