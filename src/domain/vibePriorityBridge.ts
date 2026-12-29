/**
 * Phase 7: Pure Priority Bridge between Vibe Learning and the existing
 * Phase 1-3 Priority Evolution System (`PriorityEvolutionService` + `UndoSnapshotStore`).
 *
 * Guarantees a SINGLE priority source of truth (`custom-priority` + `custom-roam-state`
 * + `custom-priority-meta`), strictly respecting `meta.lock` and producing Dry-Run
 * `PriorityChangeEntry[]` proposals for user review & one-click undo.
 */

import { cosineSimilarity } from "./vectorMath"
import type {
  DocExtendedRow,
  DocLifecycleState,
  PriorityChangeEntry,
  SkillEvolutionProposal,
} from "./types"

export type VibeTopicPriorityAction = "boost_topic" | "graduate_evergreen" | "graduate_done" | "deprioritize_drop"

export interface VibePriorityFeedbackPlan {
  action: VibeTopicPriorityAction
  description: string
  entries: PriorityChangeEntry[]
  banditReward: number
  skillProposal?: SkillEvolutionProposal
}

const clampP = (v: number): number => parseFloat(Math.max(0, Math.min(10, v)).toFixed(4))

/**
 * Translate a Vibe Learning topic-level feedback action into standard `PriorityChangeEntry[]`
 * compatible with `PriorityDiffPreview` and `PriorityEvolutionService.applyPriorityChanges`.
 */
export const buildVibeTopicPriorityFeedback = (params: {
  topicTitle: string
  docs: DocExtendedRow[]
  action: VibeTopicPriorityAction
  targetPriority?: number
  vectors?: Map<string, Float32Array>
  topicCentroid?: Float32Array | null
}): VibePriorityFeedbackPlan => {
  const { topicTitle, docs, action, vectors, topicCentroid } = params
  const entries: PriorityChangeEntry[] = []

  const computeGradientOffset = (docId: string): number => {
    const v = vectors?.get(docId)
    if (!v || !topicCentroid || v.length !== topicCentroid.length) return 0
    const sim = cosineSimilarity(v, topicCentroid)
    return Math.max(-0.35, Math.min(0.35, (sim - 0.65) * 1.2))
  }

  if (action === "boost_topic") {
    const target = clampP(params.targetPriority ?? 8.0)
    for (const doc of docs) {
      const nextP = clampP(Math.max(doc.priority, target + computeGradientOffset(doc.id)))
      const nextState: DocLifecycleState = doc.state === "done" ? "reading" : doc.state
      if (Math.abs(nextP - doc.priority) < 0.05 && nextState === doc.state) continue
      entries.push({
        docId: doc.id,
        title: doc.title,
        beforePriority: doc.priority,
        afterPriority: nextP,
        beforeState: doc.state,
        afterState: nextState,
        beforeMeta: doc.meta,
        afterMeta: { ...doc.meta, mu: nextP, skipStreak: 0 },
        reason: `Vibe 主题「${topicTitle}」设为近期攻坚`,
        locked: Boolean(doc.meta?.lock),
        selected: !doc.meta?.lock,
      })
    }
    return {
      action,
      description: `Vibe 主题「${topicTitle}」提升优先级至 ~${target.toFixed(1)}`,
      entries,
      banditReward: 0.85,
    }
  }

  if (action === "graduate_evergreen" || action === "graduate_done") {
    const targetState: DocLifecycleState = action === "graduate_done" ? "done" : "evergreen"
    const targetFloor = action === "graduate_done" ? 2.5 : 3.5
    for (const doc of docs) {
      const nextP = clampP(Math.min(doc.priority, targetFloor))
      if (Math.abs(nextP - doc.priority) < 0.05 && doc.state === targetState) continue
      entries.push({
        docId: doc.id,
        title: doc.title,
        beforePriority: doc.priority,
        afterPriority: nextP,
        beforeState: doc.state,
        afterState: targetState,
        beforeMeta: doc.meta,
        afterMeta: {
          ...doc.meta,
          mu: nextP,
          deepReadCount: Math.max(doc.meta?.deepReadCount || 0, 4),
        },
        reason:
          targetState === "done"
            ? `Vibe 主题「${topicTitle}」已掌握毕业并归档`
            : `Vibe 主题「${topicTitle}」已掌握，转为常青查阅`,
        locked: Boolean(doc.meta?.lock),
        selected: !doc.meta?.lock,
      })
    }
    return {
      action,
      description: `Vibe 主题「${topicTitle}」掌握毕业（${targetState === "done" ? "归档" : "常青"}）`,
      entries,
      banditReward: 0.5,
    }
  }

  // deprioritize_drop: mark topic as "don't want to learn" + lower priority
  const delta = params.targetPriority !== undefined ? params.targetPriority : -2.0
  for (const doc of docs) {
    const nextP = clampP(delta >= 0 ? Math.min(doc.priority, delta) : doc.priority + delta)
    if (Math.abs(nextP - doc.priority) < 0.05) continue
    entries.push({
      docId: doc.id,
      title: doc.title,
      beforePriority: doc.priority,
      afterPriority: nextP,
      beforeState: doc.state,
      afterState: doc.state,
      beforeMeta: doc.meta,
      afterMeta: { ...doc.meta, mu: nextP },
      reason: `Vibe 主题「${topicTitle}」标为暂不想学 / 降权`,
      locked: Boolean(doc.meta?.lock),
      selected: !doc.meta?.lock,
    })
  }

  return {
    action,
    description: `Vibe 主题「${topicTitle}」标为不想学并压低优先级`,
    entries,
    banditReward: -0.8,
    skillProposal: {
      id: `sk-drop-${Date.now().toString(36)}`,
      domain: topicTitle,
      addKnownConcepts: [],
      resolveWeakConcepts: [],
      addWeakOrMisconceptions: [],
      addExcludeScope: [],
      addWantToLearn: [],
      addDontWantToLearn: [topicTitle],
      reason: `用户将主题「${topicTitle}」标记为暂不想学`,
      createdAt: new Date().toISOString(),
    },
  }
}
