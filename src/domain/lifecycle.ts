/**
 * Two-stage Incremental Reading Document Lifecycle, Cooldown & Saturation Decay Model.
 *
 * Core philosophy (NOT FSRS forgetting curve):
 * - Processing Phase (deep reads 1..3): Preserve long-term priority (bump default 5.0 inbox docs +0.5),
 *   and apply escalating short cooldown (2d -> 4d -> 7d) to prevent immediate re-surfacing while parallel reading.
 * - Saturation Phase (deep reads >= 4, OR >40% content distilled/extracted away, OR flashcards detected):
 *   Apply gentle saturation decay (-0.5, floor 3.0, respects manual lock), long cooldown (14d -> 30d),
 *   and emit a non-intrusive graduation hint (Evergreen / Archive / Keep).
 * - Quick Skip (< 6s dwell, no edit): Increment skip streak; >= 2 consecutive skips triggers gentle -0.4 decay + 3d cooldown.
 */

import type { DocLifecycleState, DocPriorityMeta, GraduationHint } from "./types"

export const VALID_LIFECYCLE_STATES: readonly DocLifecycleState[] = [
  "inbox",
  "reading",
  "evergreen",
  "done",
]

const PROCESSING_COOLDOWN_DAYS = [2, 4, 7]
const SATURATED_COOLDOWN_DAYS = [14, 30]
const DAY_MS = 24 * 60 * 60 * 1000

export const parseLifecycleState = (raw?: unknown, roamingCount = 0): DocLifecycleState => {
  if (typeof raw === "string") {
    const trimmed = raw.trim() as DocLifecycleState
    if (VALID_LIFECYCLE_STATES.includes(trimmed)) {
      return trimmed
    }
  }
  return roamingCount <= 0 ? "inbox" : "reading"
}

export const parsePriorityMeta = (raw?: unknown): DocPriorityMeta => {
  if (!raw || typeof raw !== "string" || raw.trim() === "") {
    return {}
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {}
    }
    const meta: DocPriorityMeta = {}
    if (typeof parsed.lock === "boolean") meta.lock = parsed.lock
    if (typeof parsed.mu === "number" && Number.isFinite(parsed.mu)) {
      meta.mu = Math.max(0, Math.min(10, parseFloat(parsed.mu.toFixed(3))))
    }
    if (typeof parsed.sigma === "number" && Number.isFinite(parsed.sigma) && parsed.sigma > 0) {
      meta.sigma = Math.max(0.2, Math.min(4.0, parseFloat(parsed.sigma.toFixed(3))))
    }
    if (typeof parsed.deepReadCount === "number" && Number.isFinite(parsed.deepReadCount) && parsed.deepReadCount >= 0) {
      meta.deepReadCount = Math.floor(parsed.deepReadCount)
    }
    if (typeof parsed.skipStreak === "number" && Number.isFinite(parsed.skipStreak) && parsed.skipStreak >= 0) {
      meta.skipStreak = Math.floor(parsed.skipStreak)
    }
    if (typeof parsed.cooldownUntil === "string" && parsed.cooldownUntil.trim()) {
      meta.cooldownUntil = parsed.cooldownUntil.trim()
    }
    if (typeof parsed.lastCharCount === "number" && Number.isFinite(parsed.lastCharCount) && parsed.lastCharCount >= 0) {
      meta.lastCharCount = Math.floor(parsed.lastCharCount)
    }
    if (typeof parsed.filedParentId === "string" && parsed.filedParentId.trim()) {
      meta.filedParentId = parsed.filedParentId.trim()
    }
    return meta
  } catch {
    return {}
  }
}

export const serializePriorityMeta = (meta: DocPriorityMeta): string => {
  const clean: Record<string, any> = {}
  if (meta.lock) clean.lock = true
  if (typeof meta.mu === "number" && Number.isFinite(meta.mu)) {
    clean.mu = parseFloat(Math.max(0, Math.min(10, meta.mu)).toFixed(3))
  }
  if (typeof meta.sigma === "number" && Number.isFinite(meta.sigma) && meta.sigma > 0) {
    clean.sigma = parseFloat(Math.max(0.2, Math.min(4.0, meta.sigma)).toFixed(3))
  }
  if (meta.deepReadCount && meta.deepReadCount > 0) clean.deepReadCount = Math.floor(meta.deepReadCount)
  if (meta.skipStreak && meta.skipStreak > 0) clean.skipStreak = Math.floor(meta.skipStreak)
  if (meta.cooldownUntil) clean.cooldownUntil = meta.cooldownUntil
  if (typeof meta.lastCharCount === "number" && meta.lastCharCount >= 0) {
    clean.lastCharCount = Math.floor(meta.lastCharCount)
  }
  if (meta.filedParentId) clean.filedParentId = meta.filedParentId
  return Object.keys(clean).length > 0 ? JSON.stringify(clean) : ""
}

export const computeDaysSince = (isoTime?: string, now = new Date()): number | null => {
  if (!isoTime) return null
  const ts = Date.parse(isoTime)
  if (!Number.isFinite(ts)) return null
  return Math.max(0, (now.getTime() - ts) / DAY_MS)
}

/**
 * Compute freshness score in [0, 1] combining cooldown suppression and dormancy recovery.
 */
export const computeFreshnessScore = (params: {
  roamingCount: number
  roamingLast?: string
  state: DocLifecycleState
  meta: DocPriorityMeta
  now?: Date
}): number => {
  const now = params.now ?? new Date()
  const nowMs = now.getTime()

  // Hard suppression while inside active cooldown window
  if (params.meta.cooldownUntil) {
    const untilMs = Date.parse(params.meta.cooldownUntil)
    if (Number.isFinite(untilMs) && untilMs > nowMs) {
      const remainingDays = (untilMs - nowMs) / DAY_MS
      // Smooth tiny score (0.04..0.18) so cooldown documents aren't surfaced right away
      return Math.max(0.03, Math.min(0.18, 0.18 * Math.exp(-remainingDays / 3)))
    }
  }

  // Evergreen documents surface at a calm low frequency
  if (params.state === "evergreen") {
    const days = computeDaysSince(params.roamingLast, now) ?? 30
    return Math.min(0.55, 0.15 + 0.4 * (1 - Math.exp(-days / 21)))
  }

  // Unread inbox documents have strong baseline freshness
  if (params.roamingCount <= 0 || !params.roamingLast) {
    return 0.78
  }

  const daysSince = computeDaysSince(params.roamingLast, now) ?? 0
  // Smooth recovery: 0d -> 0.10, 3d -> 0.45, 14d -> 0.80, 30d+ -> 0.95+
  const recovery = 1 - Math.exp(-daysSince / 9)
  return Math.max(0.08, Math.min(1, 0.1 + 0.9 * recovery))
}

/**
 * Compute exploration / uncertainty score in [0, 1].
 * Never-roamed and rarely-roamed documents receive higher exploration bonus.
 */
export const computeExploreScore = (params: {
  roamingCount: number
  meta: DocPriorityMeta
}): number => {
  const exposures = Math.max(0, params.roamingCount) + (params.meta.deepReadCount || 0)
  // 0 exposures -> 0.95, 1 -> 0.68, 3 -> 0.45, 8 -> 0.27
  return Math.max(0.1, Math.min(0.95, 0.95 / Math.sqrt(1 + exposures * 0.95)))
}

/**
 * Compute effort/length match score in [0, 1].
 */
export const computeEffortMatchScore = (
  charCount: number,
  preferredEffort: "any" | "short" | "deep" = "any"
): number => {
  if (preferredEffort === "any" || charCount <= 0) {
    return 0.5
  }
  if (preferredEffort === "short") {
    // Prefer <= 800 chars
    return Math.max(0.1, Math.min(1, Math.exp(-Math.max(0, charCount - 400) / 1400)))
  }
  // Prefer deep reading >= 1500 chars
  return Math.max(0.1, Math.min(1, 1 - Math.exp(-charCount / 1500)))
}

export interface ReadingSessionInput {
  docId: string
  currentPriority: number
  currentState: DocLifecycleState
  currentMeta: DocPriorityMeta
  dwellSec: number
  edited: boolean
  clickedFromRecommendation?: boolean
  beforeCharCount?: number
  afterCharCount?: number
  hasFlashcards?: boolean
  enableAutoEvolution?: boolean
  now?: Date
}

export interface ReadingSessionOutcome {
  reward: number
  nextPriority: number
  priorityChanged: boolean
  nextState: DocLifecycleState
  stateChanged: boolean
  nextMeta: DocPriorityMeta
  metaChanged: boolean
  graduationHint: GraduationHint | null
}

/**
 * Evaluate a completed reading session and produce Bandit reward + two-stage lifecycle updates.
 */
export const evaluateReadingOutcome = (input: ReadingSessionInput): ReadingSessionOutcome => {
  const now = input.now ?? new Date()
  const enableAuto = input.enableAutoEvolution !== false
  const meta: DocPriorityMeta = { ...input.currentMeta }
  let nextPriority = input.currentPriority
  let nextState = input.currentState
  let graduationHint: GraduationHint | null = null

  const isQuickSkip = !input.edited && input.dwellSec < 6 && !input.clickedFromRecommendation
  const isDeepRead = input.edited || input.dwellSec >= 30

  let reward = 0
  if (input.edited && input.dwellSec >= 15) {
    reward = 1.0
  } else if (input.edited || input.dwellSec >= 30) {
    reward = 0.65
  } else if (input.clickedFromRecommendation && input.dwellSec >= 8) {
    reward = 0.4
  } else if (isQuickSkip) {
    reward = -0.5
  } else {
    reward = 0.1
  }

  if (typeof input.afterCharCount === "number" && input.afterCharCount >= 0) {
    meta.lastCharCount = Math.floor(input.afterCharCount)
  }

  if (!enableAuto) {
    return {
      reward,
      nextPriority,
      priorityChanged: false,
      nextState,
      stateChanged: false,
      nextMeta: meta,
      metaChanged: false,
      graduationHint: null,
    }
  }

  const addCooldownDays = (days: number) => {
    meta.cooldownUntil = new Date(now.getTime() + days * DAY_MS).toISOString()
  }

  if (isDeepRead) {
    meta.skipStreak = 0
    const prevDeepCount = meta.deepReadCount || 0
    const nextDeepCount = prevDeepCount + 1
    meta.deepReadCount = nextDeepCount

    // Check distillation / shrinkage ratio
    const shrunkSignificantly =
      input.edited &&
      typeof input.beforeCharCount === "number" &&
      typeof input.afterCharCount === "number" &&
      input.beforeCharCount >= 200 &&
      (input.beforeCharCount - input.afterCharCount) / input.beforeCharCount >= 0.4

    const isSaturated = nextDeepCount >= 4 || shrunkSignificantly || input.hasFlashcards === true

    if (nextState === "inbox") {
      nextState = "reading"
      // Gently promote untouched default 5.0 inbox documents on first deep engagement
      if (!meta.lock && Math.abs(nextPriority - 5.0) < 0.01) {
        nextPriority = 5.5
      }
    }

    if (isSaturated) {
      // Stage 2: Saturation phase -> gentle decay (respecting manual lock) + long cooldown + graduation hint
      if (!meta.lock && nextPriority > 3.0) {
        nextPriority = parseFloat(Math.max(3.0, nextPriority - 0.5).toFixed(4))
      }
      const satIndex = Math.min(SATURATED_COOLDOWN_DAYS.length - 1, Math.max(0, nextDeepCount - 4))
      addCooldownDays(SATURATED_COOLDOWN_DAYS[satIndex])

      const reason = shrunkSignificantly
        ? "内容已大幅精简摘录"
        : input.hasFlashcards
          ? "已包含闪卡记忆内容"
          : `已深度加工 ${nextDeepCount} 轮`

      if (nextState !== "done" && nextState !== "evergreen") {
        graduationHint = {
          docId: input.docId,
          reason,
          deepReadCount: nextDeepCount,
        }
      }
    } else {
      // Stage 1: Processing phase -> keep priority intact + escalating short cooldown
      const procIndex = Math.min(PROCESSING_COOLDOWN_DAYS.length - 1, nextDeepCount - 1)
      addCooldownDays(PROCESSING_COOLDOWN_DAYS[procIndex])
    }
  } else if (isQuickSkip) {
    const nextSkip = (meta.skipStreak || 0) + 1
    meta.skipStreak = nextSkip
    addCooldownDays(3)

    if (nextSkip >= 2 && !meta.lock && nextPriority > 0.5) {
      nextPriority = parseFloat(Math.max(0.5, nextPriority - 0.4).toFixed(4))
    }
  }

  const priorityChanged = Math.abs(nextPriority - input.currentPriority) >= 1e-4
  const stateChanged = nextState !== input.currentState
  const metaChanged = serializePriorityMeta(meta) !== serializePriorityMeta(input.currentMeta)

  return {
    reward,
    nextPriority,
    priorityChanged,
    nextState,
    stateChanged,
    nextMeta: meta,
    metaChanged,
    graduationHint,
  }
}
