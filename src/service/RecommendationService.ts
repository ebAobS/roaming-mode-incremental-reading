/**
 * ======================================================
 * 智能推荐服务 - 委托 Phase 1 RoamingEngine 统一引擎
 * ======================================================
 *
 * 保持外部调用接口与 RecommendationItem 向下兼容，内部全面运行：
 * 五路召回（含思源原生 Embedding + refs 图谱 PPR）→ 6 维精排 + Contextual Bandit
 * → 向量 MMR 多样性重排 + 可解释推荐徽章。
 */

import RandomDocPlugin from "../index"
import IncrementalReviewer from "./IncrementalReviewer"
import type RandomDocConfig from "../models/RandomDocConfig"
import { RecommendationConfig, getDefaultRecommendationConfig } from "../models/RecommendationConfig"
import { RoamingEngine, type RoamingEngineDeps } from "./RoamingEngine"
import type { DocPriorityMeta, ExplainChip, FeatureVector6, RoamPresetId } from "../domain/types"

export interface RecommendationItem {
  id: string
  title: string
  score: number
  anchors: string[]
  chips?: ExplainChip[]
  isExploreSlot?: boolean
  features?: FeatureVector6
  priority?: number
  meta?: DocPriorityMeta
  source?: "semantic-kernel" | "embedding-vector"
}

interface RecommendationOptions {
  reviewer: IncrementalReviewer
  config: RecommendationConfig
  mainConfig?: Partial<RandomDocConfig>
  presetId?: RoamPresetId
  signal?: AbortSignal
}

export type RecommendationServiceDeps = RoamingEngineDeps

class RecommendationService {
  private engine: RoamingEngine

  constructor(plugin: RandomDocPlugin, deps: RecommendationServiceDeps = {}) {
    const hasCustomDeps = Object.keys(deps).length > 0
    this.engine = !hasCustomDeps && plugin.roamingEngine ? plugin.roamingEngine : new RoamingEngine(plugin, deps)
  }

  public async getRecommendations(opts: RecommendationOptions): Promise<RecommendationItem[]> {
    const ranked = await this.engine.getRecommendations({
      reviewer: opts.reviewer,
      recommendConfig: opts.config,
      mainConfig: opts.mainConfig,
      presetId: opts.presetId,
      signal: opts.signal,
    })

    return ranked.map((item) => ({
      id: item.id,
      title: item.title,
      score: item.score,
      anchors: item.anchors,
      chips: item.chips,
      isExploreSlot: item.isExploreSlot,
      features: item.features,
      priority: item.priority,
      meta: item.meta,
      source: item.features[1] > 0 ? "embedding-vector" : undefined,
    }))
  }
}

export const buildRecommendationConfig = (store: any | undefined): RecommendationConfig => {
  const defaults = getDefaultRecommendationConfig()
  return {
    recentAnchorCount: store?.recentAnchorCount ?? defaults.recentAnchorCount,
    topAnchorCount: store?.topAnchorCount ?? defaults.topAnchorCount,
    topK: store?.recommendTopK ?? defaults.topK,
    maxCandidates: store?.recommendMaxCandidates ?? defaults.maxCandidates,
    maxParagraphs: store?.recommendMaxParagraphs ?? defaults.maxParagraphs,
  }
}

export default RecommendationService
