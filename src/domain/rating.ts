/**
 * Phase 2 Priority Rating & Structural Organization Algorithms:
 * 1) TrueSkill / Bayesian Pairwise Rating update (win / loss / draw)
 * 2) Active-Learning maximum information-gain pair selection
 * 3) Structural prior initialization (folder / tag / refs authority prior for default 5.0 docs)
 * 4) Neighborhood ripple propagation when a parent/hub document's priority shifts significantly
 *
 * Pure TypeScript, zero external dependencies.
 */

import type { DocExtendedRow, DocRefEdge, PriorityChangeEntry } from "./types"

export interface TrueSkillRating {
  mu: number
  sigma: number
}

export const DEFAULT_TRUESKILL_MU = 5.0
export const DEFAULT_TRUESKILL_SIGMA = 2.0
export const MIN_TRUESKILL_SIGMA = 0.35
export const TRUESKILL_BETA = 1.25
export const TRUESKILL_DRAW_MARGIN = 0.35

const SQRT_2PI = Math.sqrt(2 * Math.PI)

/**
 * Standard normal PDF phi(x).
 */
const normPdf = (x: number): number => Math.exp(-0.5 * x * x) / SQRT_2PI

/**
 * Abramowitz & Stegun approximation for erf(x) (max error < 1.5e-7).
 */
const erfApprox = (x: number): number => {
  const sign = x >= 0 ? 1 : -1
  const ax = Math.abs(x)
  const t = 1 / (1 + 0.3275911 * ax)
  const poly =
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t)
  return sign * (1 - poly * Math.exp(-ax * ax))
}

/**
 * Standard normal CDF Phi(x).
 */
const normCdf = (x: number): number => 0.5 * (1 + erfApprox(x / Math.SQRT2))

const clampPriority = (v: number): number => parseFloat(Math.max(0, Math.min(10, v)).toFixed(4))

/**
 * Resolve a document's current TrueSkill (mu, sigma) from its priority and metadata.
 */
export const getDocTrueSkill = (doc: Pick<DocExtendedRow, "priority" | "meta">): TrueSkillRating => ({
  mu: typeof doc.meta?.mu === "number" && Number.isFinite(doc.meta.mu) ? doc.meta.mu : doc.priority,
  sigma:
    typeof doc.meta?.sigma === "number" && Number.isFinite(doc.meta.sigma) && doc.meta.sigma > 0
      ? doc.meta.sigma
      : Math.abs(doc.priority - 5.0) < 0.01
        ? DEFAULT_TRUESKILL_SIGMA
        : 1.25,
})

/**
 * TrueSkill Bayesian pairwise update for 1v1 document comparison.
 * - Winner mu increases, loser mu decreases (larger update when upset or high sigma).
 * - Draw pulls both mu gently closer and shrinks both sigmas.
 */
export const updatePairwiseTrueSkill = (
  playerA: TrueSkillRating,
  playerB: TrueSkillRating,
  outcome: "A" | "B" | "draw"
): { nextA: TrueSkillRating; nextB: TrueSkillRating } => {
  const beta2 = TRUESKILL_BETA * TRUESKILL_BETA
  const c2 = 2 * beta2 + playerA.sigma * playerA.sigma + playerB.sigma * playerB.sigma
  const c = Math.sqrt(c2)

  if (outcome === "draw") {
    const diff = playerA.mu - playerB.mu
    const absDiff = Math.abs(diff)
    const eps = TRUESKILL_DRAW_MARGIN / c
    const t = absDiff / c
    const denom = Math.max(1e-6, normCdf(eps - t) - normCdf(-eps - t))
    const vDraw = (normPdf(-eps - t) - normPdf(eps - t)) / denom
    const wDraw =
      vDraw * vDraw +
      ((eps - t) * normPdf(eps - t) + (eps + t) * normPdf(-eps - t)) / denom

    const sign = diff >= 0 ? 1 : -1
    const aVar = playerA.sigma * playerA.sigma
    const bVar = playerB.sigma * playerB.sigma

    const nextMuA = clampPriority(playerA.mu + sign * (aVar / c) * vDraw)
    const nextMuB = clampPriority(playerB.mu - sign * (bVar / c) * vDraw)
    const nextSigmaA = Math.max(MIN_TRUESKILL_SIGMA, Math.sqrt(Math.max(1e-4, aVar * (1 - (aVar / c2) * Math.max(0, Math.min(0.85, wDraw))))))
    const nextSigmaB = Math.max(MIN_TRUESKILL_SIGMA, Math.sqrt(Math.max(1e-4, bVar * (1 - (bVar / c2) * Math.max(0, Math.min(0.85, wDraw))))))

    return {
      nextA: { mu: nextMuA, sigma: parseFloat(nextSigmaA.toFixed(3)) },
      nextB: { mu: nextMuB, sigma: parseFloat(nextSigmaB.toFixed(3)) },
    }
  }

  const winner = outcome === "A" ? playerA : playerB
  const loser = outcome === "A" ? playerB : playerA

  const t = (winner.mu - loser.mu) / c
  const eps = TRUESKILL_DRAW_MARGIN / c
  const x = t - eps
  const cdfVal = normCdf(x)
  const vWin = cdfVal < 1e-6 ? -x : normPdf(x) / cdfVal
  const wWin = Math.max(0, Math.min(0.85, vWin * (vWin + x)))

  const wVar = winner.sigma * winner.sigma
  const lVar = loser.sigma * loser.sigma

  const nextWinnerMu = clampPriority(winner.mu + (wVar / c) * vWin)
  const nextLoserMu = clampPriority(loser.mu - (lVar / c) * vWin)
  const nextWinnerSigma = Math.max(
    MIN_TRUESKILL_SIGMA,
    Math.sqrt(Math.max(1e-4, wVar * (1 - (wVar / c2) * wWin)))
  )
  const nextLoserSigma = Math.max(
    MIN_TRUESKILL_SIGMA,
    Math.sqrt(Math.max(1e-4, lVar * (1 - (lVar / c2) * wWin)))
  )

  const updatedWinner: TrueSkillRating = {
    mu: nextWinnerMu,
    sigma: parseFloat(nextWinnerSigma.toFixed(3)),
  }
  const updatedLoser: TrueSkillRating = {
    mu: nextLoserMu,
    sigma: parseFloat(nextLoserSigma.toFixed(3)),
  }

  return outcome === "A"
    ? { nextA: updatedWinner, nextB: updatedLoser }
    : { nextA: updatedLoser, nextB: updatedWinner }
}

/**
 * Canonical unordered pair key so (a, b) and (b, a) map identically.
 */
export const makePairKey = (idA: string, idB: string): string => (idA < idB ? `${idA}::${idB}` : `${idB}::${idA}`)

export interface PairwiseCandidateItem {
  id: string
  mu: number
  sigma: number
  locked?: boolean
}

/**
 * Active-Learning pair selector: chooses the highest information-gain pair
 * (high combined uncertainty sigma AND close expected skill mu for maximal discriminative value).
 */
export const pickNextComparisonPair = <T extends PairwiseCandidateItem>(
  items: T[],
  seenPairs: Set<string>,
  recentDocIds: string[] = []
): [T, T] | null => {
  const pool = items.filter((item) => !item.locked)
  if (pool.length < 2) return null

  const recentSet = new Set(recentDocIds.slice(-4))
  // Focus on top 40 highest-uncertainty items for O(K^2) instant selection even on 5,000-doc libraries
  const sortedBySigma = [...pool].sort((a, b) => b.sigma - a.sigma)
  const shortlist = sortedBySigma.slice(0, Math.min(40, sortedBySigma.length))

  let bestPair: [T, T] | null = null
  let bestGain = -Infinity
  const beta2 = TRUESKILL_BETA * TRUESKILL_BETA

  for (let i = 0; i < shortlist.length; i++) {
    for (let j = i + 1; j < shortlist.length; j++) {
      const a = shortlist[i]
      const b = shortlist[j]
      const key = makePairKey(a.id, b.id)
      if (seenPairs.has(key)) continue

      const denom = 2 * beta2 + a.sigma * a.sigma + b.sigma * b.sigma
      const diff = a.mu - b.mu
      // TrueSkill match quality in (0, 1]: peaks when mu_a ~= mu_b
      const drawQuality = Math.sqrt((2 * beta2) / denom) * Math.exp(-(diff * diff) / (2 * denom))
      const uncertaintyMass = a.sigma + b.sigma
      const cooldownPenalty = (recentSet.has(a.id) ? 0.65 : 1.0) * (recentSet.has(b.id) ? 0.65 : 1.0)
      const gain = drawQuality * uncertaintyMass * cooldownPenalty

      if (gain > bestGain) {
        bestGain = gain
        bestPair = [a, b]
      }
    }
  }

  // Fallback if all shortlist pairs were already compared
  if (!bestPair && shortlist.length >= 2) {
    return [shortlist[0], shortlist[1]]
  }

  return bestPair
}

const getParentKey = (box?: string, path?: string): string => {
  const segments = (path || "").replace(/\.sy$/i, "").split("/").filter(Boolean)
  if (segments.length <= 1) return `${box || ""}::/`
  return `${box || ""}::/${segments.slice(0, -1).join("/")}`
}

const extractTags = (rawTag?: string): string[] => {
  if (!rawTag) return []
  return rawTag
    .split(/\s+/)
    .map((t) => t.replace(/^#+|#+$/g, "").trim())
    .filter(Boolean)
}

/**
 * Compute structural prior priorities for untouched default-5.0 documents
 * using rated sibling folder averages, rated shared tag averages, and refs in-degree authority.
 * Never touches locked docs or docs whose priority has already moved away from 5.0.
 */
export const computeStructuralPriorProposals = (
  docs: DocExtendedRow[],
  edges: DocRefEdge[],
  options: { minDelta?: number } = {}
): PriorityChangeEntry[] => {
  const minDelta = options.minDelta ?? 0.2

  const ratedDocs = docs.filter((d) => Math.abs(d.priority - 5.0) >= 0.15)
  const folderStats = new Map<string, { sum: number; count: number }>()
  const tagStats = new Map<string, { sum: number; count: number }>()

  for (const doc of ratedDocs) {
    const fKey = getParentKey(doc.box, doc.path)
    const fs = folderStats.get(fKey) || { sum: 0, count: 0 }
    fs.sum += doc.priority
    fs.count += 1
    folderStats.set(fKey, fs)

    for (const tag of extractTags(doc.tag)) {
      const ts = tagStats.get(tag) || { sum: 0, count: 0 }
      ts.sum += doc.priority
      ts.count += 1
      tagStats.set(tag, ts)
    }
  }

  // Compute global in-degree authority from refs
  const inDegree = new Map<string, number>()
  let maxInDegree = 0
  for (const edge of edges) {
    const next = (inDegree.get(edge.targetDocId) || 0) + Math.max(1, edge.weight || 1)
    inDegree.set(edge.targetDocId, next)
    if (next > maxInDegree) maxInDegree = next
  }

  const proposals: PriorityChangeEntry[] = []

  for (const doc of docs) {
    if (doc.meta?.lock || doc.state === "done") continue
    // Only propose for untouched default-5.0 documents
    if (Math.abs(doc.priority - 5.0) >= 0.05) continue

    const signals: Array<{ value: number; weight: number; label: string }> = []

    const fKey = getParentKey(doc.box, doc.path)
    const fs = folderStats.get(fKey)
    if (fs && fs.count >= 1) {
      const folderAvg = fs.sum / fs.count
      signals.push({
        value: folderAvg,
        weight: Math.min(0.65, 0.35 + fs.count * 0.08),
        label: `同目录均分 ${folderAvg.toFixed(1)}`,
      })
    }

    const docTags = extractTags(doc.tag)
    let tagSum = 0
    let tagMatched = 0
    for (const tag of docTags) {
      const ts = tagStats.get(tag)
      if (ts && ts.count >= 1) {
        tagSum += ts.sum / ts.count
        tagMatched += 1
      }
    }
    if (tagMatched > 0) {
      const tagAvg = tagSum / tagMatched
      signals.push({
        value: tagAvg,
        weight: 0.35,
        label: `标签均分 ${tagAvg.toFixed(1)}`,
      })
    }

    const deg = inDegree.get(doc.id) || 0
    const authorityBoost = maxInDegree > 0 && deg > 0 ? 0.8 * (Math.log1p(deg) / Math.log1p(maxInDegree)) : 0

    if (signals.length === 0 && authorityBoost < minDelta) {
      continue
    }

    let basePrior = 5.0
    if (signals.length > 0) {
      // Shrink slightly toward 5.0 so sparse folders don't over-extrapolate
      const priorWeight = 0.25
      let weightedSum = 5.0 * priorWeight
      let totalW = priorWeight
      for (const s of signals) {
        weightedSum += s.value * s.weight
        totalW += s.weight
      }
      basePrior = weightedSum / totalW
    }

    const target = clampPriority(basePrior + authorityBoost)
    if (Math.abs(target - doc.priority) < minDelta) continue

    const reasonParts = signals.map((s) => s.label)
    if (authorityBoost >= 0.15) {
      reasonParts.push(`被引用 ${deg} 次`)
    }

    proposals.push({
      docId: doc.id,
      title: doc.title,
      beforePriority: doc.priority,
      afterPriority: target,
      beforeMeta: doc.meta,
      afterMeta: { ...doc.meta, mu: target, sigma: 1.5 },
      reason: reasonParts.join(" · "),
      locked: false,
      selected: true,
    })
  }

  proposals.sort((a, b) => Math.abs(b.afterPriority - b.beforePriority) - Math.abs(a.afterPriority - a.beforePriority))
  return proposals
}

/**
 * Compute gentle neighborhood ripple updates when a source document undergoes a significant priority shift.
 * Targets directly linked docs (via `refs`) and direct child documents, capped at +/-0.8.
 */
export const computeRippleProposals = (params: {
  sourceDocId: string
  delta: number
  docs: DocExtendedRow[]
  edges: DocRefEdge[]
  minTriggerDelta?: number
  maxRippleDelta?: number
}): PriorityChangeEntry[] => {
  const minTrigger = params.minTriggerDelta ?? 1.5
  const maxRipple = params.maxRippleDelta ?? 0.8
  if (Math.abs(params.delta) < minTrigger) return []

  const docById = new Map(params.docs.map((d) => [d.id, d]))
  const sourceDoc = docById.get(params.sourceDocId)
  if (!sourceDoc) return []

  const neighborFactor = new Map<string, { factor: number; reason: string }>()

  // 1) Direct bidirectional refs
  for (const edge of params.edges) {
    if (edge.sourceDocId === params.sourceDocId && edge.targetDocId !== params.sourceDocId) {
      neighborFactor.set(edge.targetDocId, { factor: 0.25, reason: "直接双链引用" })
    } else if (edge.targetDocId === params.sourceDocId && edge.sourceDocId !== params.sourceDocId) {
      neighborFactor.set(edge.sourceDocId, { factor: 0.25, reason: "反向双链关联" })
    }
  }

  // 2) Direct child documents under sourceDoc
  const sourcePrefix = (sourceDoc.path || "").replace(/\.sy$/i, "") + "/"
  if (sourcePrefix.length > 1) {
    for (const doc of params.docs) {
      if (doc.id === params.sourceDocId) continue
      if (doc.box === sourceDoc.box && (doc.path || "").startsWith(sourcePrefix)) {
        const rest = (doc.path || "").slice(sourcePrefix.length).replace(/\.sy$/i, "")
        if (!rest.includes("/") && !neighborFactor.has(doc.id)) {
          neighborFactor.set(doc.id, { factor: 0.2, reason: "直接子文档" })
        }
      }
    }
  }

  const proposals: PriorityChangeEntry[] = []
  for (const [neighborId, info] of neighborFactor.entries()) {
    const neighbor = docById.get(neighborId)
    if (!neighbor || neighbor.meta?.lock || neighbor.state === "done") continue

    const rawShift = params.delta * info.factor
    const cappedShift = Math.max(-maxRipple, Math.min(maxRipple, rawShift))
    const nextPriority = clampPriority(neighbor.priority + cappedShift)
    if (Math.abs(nextPriority - neighbor.priority) < 0.1) continue

    proposals.push({
      docId: neighbor.id,
      title: neighbor.title,
      beforePriority: neighbor.priority,
      afterPriority: nextPriority,
      beforeMeta: neighbor.meta,
      afterMeta: { ...neighbor.meta, mu: nextPriority },
      reason: `${info.reason}（随《${sourceDoc.title}》涟漪联动）`,
      locked: false,
      selected: true,
    })
  }

  return proposals
}
