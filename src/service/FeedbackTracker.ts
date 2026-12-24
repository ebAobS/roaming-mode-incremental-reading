/**
 * Silent implicit & explicit reading feedback tracker.
 *
 * Captures dwell time, editing events (via SiYuan `ws-main` transactions),
 * content distillation shrinkage, and quick skips to:
 * 1) Feed online rewards into the single-user Contextual Bandit (`BanditStore`).
 * 2) Drive the two-stage incremental reading lifecycle (cooldown & saturation decay).
 * 3) Emit non-intrusive graduation hints when a document reaches maturity.
 */

import { estimateCharCount } from "../domain/docSampler"
import { evaluateReadingOutcome, type ReadingSessionOutcome } from "../domain/lifecycle"
import type { FeatureVector6, GraduationHint } from "../domain/types"
import type BanditStore from "../storage/BanditStore"
import type SiyuanDocRepository from "../storage/SiyuanDocRepository"

export interface ActiveReadingSession {
  docId: string
  startedAtMs: number
  features: FeatureVector6
  clickedFromRecommendation: boolean
  edited: boolean
  beforeCharCount?: number
}

export interface FeedbackTrackerDeps {
  docRepo: SiyuanDocRepository
  banditStore: BanditStore
  getDocMarkdown?: (docId: string) => Promise<string>
  onGraduationHint?: (hint: GraduationHint) => void
  onLifecycleUpdated?: (docId: string, outcome: ReadingSessionOutcome) => void
}

export class FeedbackTracker {
  private docRepo: SiyuanDocRepository
  private banditStore: BanditStore
  private getDocMarkdown?: (docId: string) => Promise<string>
  private onGraduationHint?: (hint: GraduationHint) => void
  private onLifecycleUpdated?: (docId: string, outcome: ReadingSessionOutcome) => void
  private activeSession: ActiveReadingSession | null = null

  constructor(deps: FeedbackTrackerDeps) {
    this.docRepo = deps.docRepo
    this.banditStore = deps.banditStore
    this.getDocMarkdown = deps.getDocMarkdown
    this.onGraduationHint = deps.onGraduationHint
    this.onLifecycleUpdated = deps.onLifecycleUpdated
  }

  public getActiveSession(): ActiveReadingSession | null {
    return this.activeSession
  }

  /**
   * Begin tracking a newly opened roaming or recommended document.
   */
  public async startSession(params: {
    docId: string
    features: FeatureVector6
    clickedFromRecommendation?: boolean
    enableAutoEvolution?: boolean
    nowMs?: number
  }): Promise<ReadingSessionOutcome | null> {
    let previousOutcome: ReadingSessionOutcome | null = null
    if (this.activeSession && this.activeSession.docId !== params.docId) {
      previousOutcome = await this.settleCurrentSession({
        enableAutoEvolution: params.enableAutoEvolution,
        nowMs: params.nowMs,
      })
    }

    let beforeCharCount: number | undefined
    if (this.getDocMarkdown) {
      try {
        const md = await this.getDocMarkdown(params.docId)
        beforeCharCount = estimateCharCount(md)
      } catch {
        beforeCharCount = undefined
      }
    }

    this.activeSession = {
      docId: params.docId,
      startedAtMs: params.nowMs ?? Date.now(),
      features: [...params.features] as FeatureVector6,
      clickedFromRecommendation: params.clickedFromRecommendation === true,
      edited: false,
      beforeCharCount,
    }

    return previousOutcome
  }

  /**
   * Mark the active session as edited (hooked into SiYuan `ws-main` transactions).
   */
  public markDocumentEdited(docId?: string): void {
    if (!this.activeSession) return
    if (!docId || docId === this.activeSession.docId) {
      this.activeSession.edited = true
    }
  }

  /**
   * Record explicit manual priority adjustment as a strong online reward for the Bandit.
   */
  public async recordManualPriorityAdjustment(docId: string, delta: number): Promise<void> {
    if (!this.activeSession || this.activeSession.docId !== docId) return
    if (Math.abs(delta) < 0.05) return
    const reward = delta > 0 ? 0.8 : -0.8
    await this.banditStore.recordFeedback(this.activeSession.features, reward)
  }

  /**
   * Settle the currently active session: update Bandit posterior, persist lifecycle/cooldown updates,
   * and emit a graduation hint if saturation criteria are met.
   */
  public async settleCurrentSession(options: {
    enableAutoEvolution?: boolean
    nowMs?: number
  } = {}): Promise<ReadingSessionOutcome | null> {
    const session = this.activeSession
    if (!session) return null
    this.activeSession = null

    const nowMs = options.nowMs ?? Date.now()
    const dwellSec = Math.max(0, (nowMs - session.startedAtMs) / 1000)

    let afterCharCount: number | undefined
    if (session.edited && this.getDocMarkdown) {
      try {
        const md = await this.getDocMarkdown(session.docId)
        afterCharCount = estimateCharCount(md)
      } catch {
        afterCharCount = undefined
      }
    }

    const attrs = await this.docRepo.getDocLifecycleAttrs(session.docId)
    const outcome = evaluateReadingOutcome({
      docId: session.docId,
      currentPriority: attrs.priority,
      currentState: attrs.state,
      currentMeta: attrs.meta,
      dwellSec,
      edited: session.edited,
      clickedFromRecommendation: session.clickedFromRecommendation,
      beforeCharCount: session.beforeCharCount,
      afterCharCount,
      hasFlashcards: attrs.hasFlashcards,
      enableAutoEvolution: options.enableAutoEvolution !== false,
      now: new Date(nowMs),
    })

    // 1) Update Contextual Bandit
    if (Math.abs(outcome.reward) > 0.01) {
      await this.banditStore.recordFeedback(session.features, outcome.reward)
    }

    // 2) Persist lifecycle / cooldown / gentle priority evolution only when changed
    if (outcome.priorityChanged || outcome.stateChanged || outcome.metaChanged) {
      await this.docRepo.updateDocLifecycleAttrs(session.docId, {
        priority: outcome.priorityChanged ? outcome.nextPriority : undefined,
        state: outcome.stateChanged ? outcome.nextState : undefined,
        meta: outcome.metaChanged ? outcome.nextMeta : undefined,
      })
      this.onLifecycleUpdated?.(session.docId, outcome)
    }

    // 3) Surface non-intrusive graduation hint when document reaches saturation
    if (outcome.graduationHint) {
      this.onGraduationHint?.(outcome.graduationHint)
    }

    return outcome
  }
}

export default FeedbackTracker
