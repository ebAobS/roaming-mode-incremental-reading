/**
 * Roaming presets, Embedding-based MMR diversity reranking, temperature-controlled
 * Softmax sampling, damped priority alignment (EMA), and explainability chip builder.
 */

import type {
  ExplainChip,
  FeatureVector6,
  RankedDocCandidate,
  RoamPresetConfig,
  RoamPresetId,
} from "./types"
import { cosineSimilarity } from "./vectorMath"

export const ROAM_PRESETS: Record<RoamPresetId, RoamPresetConfig> = {
  focus: {
    id: "focus",
    label: "核心攻坚",
    icon: "🎯",
    description: "重优先级与稳步推进，集中火力啃下最重要文档",
    weights: [0.46, 0.16, 0.12, 0.14, 0.04, 0.08],
    defaultTemperature: 0.25,
    mmrLambda: 0.85,
    banditBlend: 0.15,
    exploreSlots: 0,
    preferredEffort: "any",
  },
  follow: {
    id: "follow",
    label: "顺藤摸瓜",
    icon: "🧭",
    description: "围绕当前主题与双链图谱，保持深度心流连贯",
    weights: [0.16, 0.40, 0.24, 0.10, 0.05, 0.05],
    defaultTemperature: 0.45,
    mmrLambda: 0.72,
    banditBlend: 0.2,
    exploreSlots: 1,
    preferredEffort: "any",
  },
  explore: {
    id: "explore",
    label: "灵感漫游",
    icon: "🎲",
    description: "强探索、唤醒沉睡旧藏与跨主题多样性碰撞",
    weights: [0.14, 0.14, 0.12, 0.26, 0.26, 0.08],
    defaultTemperature: 1.05,
    mmrLambda: 0.58,
    banditBlend: 0.2,
    exploreSlots: 2,
    preferredEffort: "any",
  },
  balanced: {
    id: "balanced",
    label: "智能均衡",
    icon: "⚡",
    description: "综合优先级、语义图谱与在线偏好学习自动平衡",
    weights: [0.28, 0.24, 0.14, 0.16, 0.12, 0.06],
    defaultTemperature: 0.55,
    mmrLambda: 0.72,
    banditBlend: 0.3,
    exploreSlots: 1,
    preferredEffort: "any",
  },
}

export const ROAM_PRESET_LIST: RoamPresetConfig[] = [
  ROAM_PRESETS.balanced,
  ROAM_PRESETS.focus,
  ROAM_PRESETS.follow,
  ROAM_PRESETS.explore,
]

export const getRoamPreset = (id?: string): RoamPresetConfig => {
  if (id && id in ROAM_PRESETS) {
    return ROAM_PRESETS[id as RoamPresetId]
  }
  return ROAM_PRESETS.balanced
}

export const computeLinearPresetScore = (weights: FeatureVector6, features: FeatureVector6): number => {
  let sum = 0
  for (let i = 0; i < 6; i++) {
    sum += weights[i] * features[i]
  }
  return Math.max(0, Math.min(1, sum))
}

const getParentPrefix = (path: string): string => {
  const parts = (path || "").replace(/\.sy$/i, "").split("/").filter(Boolean)
  if (parts.length <= 1) return ""
  return parts.slice(0, -1).join("/")
}

const computeCandidateRedundancy = (a: RankedDocCandidate, b: RankedDocCandidate): number => {
  if (a.vector && b.vector && a.vector.length > 0 && a.vector.length === b.vector.length) {
    return Math.max(0, cosineSimilarity(a.vector, b.vector))
  }
  // Structural redundancy fallback when vector is unavailable (same folder penalty)
  const pa = getParentPrefix(a.path)
  const pb = getParentPrefix(b.path)
  if (pa && pb && pa === pb) {
    return 0.65
  }
  return 0
}

/**
 * Maximal Marginal Relevance (MMR) diversity reranking with optional reserved Serendipity explore slots.
 */
export const rerankWithMMR = (
  candidates: RankedDocCandidate[],
  topK: number,
  lambda = 0.72,
  reserveExploreSlots = 1
): RankedDocCandidate[] => {
  if (!candidates || candidates.length === 0 || topK <= 0) {
    return []
  }

  const clampedLambda = Math.max(0.2, Math.min(1, lambda))
  const pool = [...candidates].sort((a, b) => b.score - a.score)
  const targetCount = Math.min(topK, pool.length)
  const exploreQuota =
    targetCount >= 4 ? Math.min(Math.max(0, reserveExploreSlots), Math.floor(targetCount / 3)) : 0
  const mainQuota = targetCount - exploreQuota

  const selected: RankedDocCandidate[] = []
  const selectedIds = new Set<string>()

  // 1) Greedy MMR selection for main slots
  while (selected.length < mainQuota) {
    let bestCandidate: RankedDocCandidate | null = null
    let bestMmr = -Infinity

    for (const cand of pool) {
      if (selectedIds.has(cand.id)) continue
      let maxSim = 0
      for (const chosen of selected) {
        const sim = computeCandidateRedundancy(cand, chosen)
        if (sim > maxSim) maxSim = sim
      }
      const mmrScore = clampedLambda * cand.score - (1 - clampedLambda) * maxSim
      if (mmrScore > bestMmr) {
        bestMmr = mmrScore
        bestCandidate = cand
      }
    }

    if (!bestCandidate) break
    selected.push({ ...bestCandidate, isExploreSlot: false })
    selectedIds.add(bestCandidate.id)
  }

  // 2) Fill reserved Serendipity explore slots prioritizing high explore + freshness & low redundancy
  if (exploreQuota > 0) {
    for (let slot = 0; slot < exploreQuota; slot++) {
      let bestExplore: RankedDocCandidate | null = null
      let bestVal = -Infinity

      for (const cand of pool) {
        if (selectedIds.has(cand.id)) continue
        let maxSim = 0
        for (const chosen of selected) {
          const sim = computeCandidateRedundancy(cand, chosen)
          if (sim > maxSim) maxSim = sim
        }
        const exploreSignal = 0.55 * cand.features[4] + 0.30 * cand.features[3] + 0.15 * cand.score
        const val = exploreSignal - 0.35 * maxSim
        if (val > bestVal) {
          bestVal = val
          bestExplore = cand
        }
      }

      if (!bestExplore) break
      const chips = bestExplore.chips.some((c) => c.type === "explore")
        ? bestExplore.chips
        : [{ type: "explore" as const, label: "🎲探索推荐" }, ...bestExplore.chips.slice(0, 1)]
      selected.push({ ...bestExplore, isExploreSlot: true, chips })
      selectedIds.add(bestExplore.id)
    }
  }

  return selected
}

export interface SoftmaxSelectionResult {
  candidate: RankedDocCandidate
  probability: number // percentage 0..100
  isDeterministicTop: boolean
}

/**
 * Temperature-controlled Top-M truncated Softmax (Boltzmann) sampling.
 * Replaces linear roulette wheel selection which loses sensitivity on large libraries.
 */
export const sampleBySoftmax = (
  candidates: RankedDocCandidate[],
  temperature = 0.55,
  topM = 60,
  rng: () => number = Math.random
): SoftmaxSelectionResult => {
  if (!candidates || candidates.length === 0) {
    throw new Error("Softmax 采样需要至少一个候选文档")
  }

  const sorted = [...candidates].sort((a, b) => b.score - a.score)
  const truncated = sorted.slice(0, Math.max(1, Math.min(topM, sorted.length)))

  if (truncated.length === 1 || temperature <= 0.05) {
    return {
      candidate: truncated[0],
      probability: 100,
      isDeterministicTop: true,
    }
  }

  // Scale score [0,1] by 10 so temperature ~0.2..1.5 produces intuitive steepness
  const maxScaled = truncated[0].score * 10
  const invTemp = 1 / Math.max(0.05, temperature)
  const weights = truncated.map((item) => Math.exp((item.score * 10 - maxScaled) * invTemp))
  const totalWeight = weights.reduce((acc, w) => acc + w, 0)

  const target = rng() * totalWeight
  let acc = 0
  for (let i = 0; i < truncated.length; i++) {
    acc += weights[i]
    if (target <= acc || i === truncated.length - 1) {
      return {
        candidate: truncated[i],
        probability: (weights[i] / totalWeight) * 100,
        isDeterministicTop: false,
      }
    }
  }

  return {
    candidate: truncated[0],
    probability: (weights[0] / totalWeight) * 100,
    isDeterministicTop: false,
  }
}

export interface DampedAlignmentInput {
  docId: string
  currentPriority: number
  score: number
  locked?: boolean
}

export interface DampedAlignmentOutput {
  docId: string
  beforePriority: number
  afterPriority: number
  delta: number
  skipped: boolean
}

/**
 * Damped EMA priority alignment (replaces aggressive min-max range stretching).
 *
 * Safeguards:
 * 1) Never touches manually locked documents.
 * 2) Never punishes the bottom item of a high-relevance Top-K list into low priority.
 * 3) Applies gentle EMA blending (alpha default 0.25) with per-step delta cap (maxDelta default 0.8).
 */
export const computeDampedPriorityAlignment = (
  items: DampedAlignmentInput[],
  options: {
    alpha?: number
    maxDelta?: number
    minScoreThreshold?: number
  } = {}
): DampedAlignmentOutput[] => {
  if (!items || items.length === 0) return []

  const alpha = Math.max(0.05, Math.min(0.6, options.alpha ?? 0.25))
  const maxDelta = Math.max(0.1, Math.min(2.0, options.maxDelta ?? 0.8))
  const minScoreThreshold = options.minScoreThreshold ?? 0.25

  const unlocked = items.filter((item) => !item.locked)
  if (unlocked.length === 0) {
    return items.map((item) => ({
      docId: item.docId,
      beforePriority: item.currentPriority,
      afterPriority: item.currentPriority,
      delta: 0,
      skipped: true,
    }))
  }

  const maxScore = Math.max(...unlocked.map((i) => i.score))
  const avgPriority = unlocked.reduce((s, i) => s + i.currentPriority, 0) / unlocked.length
  const upperAnchor = Math.min(10, Math.max(avgPriority + 1.5, Math.max(...unlocked.map((i) => i.currentPriority))))

  return items.map((item) => {
    if (item.locked || item.score < minScoreThreshold || maxScore <= 0) {
      return {
        docId: item.docId,
        beforePriority: item.currentPriority,
        afterPriority: item.currentPriority,
        delta: 0,
        skipped: true,
      }
    }

    // Relative positive target anchored between current priority floor and upperAnchor
    const rel = Math.max(0, Math.min(1, item.score / maxScore))
    const floorAnchor = Math.max(item.currentPriority, avgPriority)
    const targetPriority = floorAnchor + (upperAnchor - floorAnchor) * rel

    const blended = (1 - alpha) * item.currentPriority + alpha * targetPriority
    const rawDelta = blended - item.currentPriority
    const cappedDelta = Math.max(-maxDelta, Math.min(maxDelta, rawDelta))
    const afterPriority = parseFloat(Math.max(0, Math.min(10, item.currentPriority + cappedDelta)).toFixed(4))

    return {
      docId: item.docId,
      beforePriority: item.currentPriority,
      afterPriority,
      delta: parseFloat((afterPriority - item.currentPriority).toFixed(4)),
      skipped: Math.abs(afterPriority - item.currentPriority) < 1e-4,
    }
  })
}

/**
 * Build 1-2 concise human-readable explainability chips for a ranked recommendation item.
 */
export const buildExplainChips = (params: {
  priority: number
  features: FeatureVector6
  isDirectGraphLink?: boolean
  roamingCount: number
  daysSinceLastRoam: number | null
}): ExplainChip[] => {
  const chips: Array<{ weight: number; chip: ExplainChip }> = []
  const [fPriority, fSemantic, fGraph, fFreshness, fExplore] = params.features

  if (params.isDirectGraphLink) {
    chips.push({ weight: 1.0, chip: { type: "graph", label: "🔗双链关联" } })
  } else if (fGraph >= 0.45) {
    chips.push({ weight: fGraph * 0.9, chip: { type: "graph", label: "🕸️图谱邻近" } })
  }

  if (fSemantic >= 0.55) {
    chips.push({
      weight: fSemantic * 0.95,
      chip: { type: "semantic", label: `🧠主题相近 ${Math.round(fSemantic * 100)}%` },
    })
  }

  if (params.priority >= 7.0 || fPriority >= 0.7) {
    chips.push({
      weight: fPriority * 0.85,
      chip: { type: "priority", label: `⭐高优 ${params.priority.toFixed(1)}` },
    })
  }

  if (params.daysSinceLastRoam !== null && params.daysSinceLastRoam >= 21 && fFreshness >= 0.65) {
    chips.push({
      weight: fFreshness * 0.8,
      chip: { type: "freshness", label: `🕰️沉睡${Math.floor(params.daysSinceLastRoam)}天` },
    })
  } else if (params.roamingCount === 0 && fExplore >= 0.6) {
    chips.push({
      weight: fExplore * 0.78,
      chip: { type: "explore", label: "🎲未读新发现" },
    })
  }

  chips.sort((a, b) => b.weight - a.weight)
  return chips.slice(0, 2).map((entry) => entry.chip)
}
