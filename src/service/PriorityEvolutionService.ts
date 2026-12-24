/**
 * Phase 2 Unified Priority Evolution & Safe Transaction Orchestrator.
 *
 * Centralizes all priority/lifecycle mutations behind:
 * - Manual lock protection (`meta.lock`)
 * - Automatic pre-commit UndoSnapshot recording
 * - One-click rollback (`undoSnapshot`)
 * - Quick semantic post-reading feedback actions
 * - Structural prior initialization & neighborhood ripple proposals
 */

import {
  computeRippleProposals,
  computeStructuralPriorProposals,
} from "../domain/rating"
import { serializePriorityMeta } from "../domain/lifecycle"
import type {
  DocExtendedRow,
  DocLifecycleState,
  DocPriorityMeta,
  PriorityChangeEntry,
  PrioritySnapshotRecord,
  UndoSnapshot,
  UndoSnapshotSource,
} from "../domain/types"
import type SiyuanDocRepository from "../storage/SiyuanDocRepository"
import type UndoSnapshotStore from "../storage/UndoSnapshotStore"
import type { KernelApiLike } from "../storage/SiyuanDocRepository"

export type QuickFeedbackAction = "pin_boost" | "useful" | "deprioritize" | "evergreen" | "archive"

export interface BatchSetAttrsApiLike extends KernelApiLike {
  batchSetBlockAttrs?(items: Array<{ blockId: string; attrs: Record<string, string> }>): Promise<any>
}

export interface PriorityEvolutionServiceDeps {
  docRepo: SiyuanDocRepository
  undoStore: UndoSnapshotStore
  kernelApi: BatchSetAttrsApiLike
}

export interface ApplyChangesResult {
  appliedCount: number
  skippedCount: number
  snapshot: UndoSnapshot | null
}

export interface QuickFeedbackResult {
  docId: string
  priority: number
  state: DocLifecycleState
  meta: DocPriorityMeta
  delta: number
  reward: number
}

const generateSnapshotId = (): string => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `snap-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
}

const clampPriority = (v: number): number => parseFloat(Math.max(0, Math.min(10, v)).toFixed(4))

export class PriorityEvolutionService {
  private docRepo: SiyuanDocRepository
  private undoStore: UndoSnapshotStore
  private kernelApi: BatchSetAttrsApiLike

  constructor(deps: PriorityEvolutionServiceDeps) {
    this.docRepo = deps.docRepo
    this.undoStore = deps.undoStore
    this.kernelApi = deps.kernelApi
  }

  /**
   * Apply a batch of reviewed priority/lifecycle changes with automatic Undo snapshot recording.
   */
  public async applyPriorityChanges(
    entries: PriorityChangeEntry[],
    options: {
      source: UndoSnapshotSource
      description: string
      respectLock?: boolean
    }
  ): Promise<ApplyChangesResult> {
    const respectLock = options.respectLock !== false
    const applicable = entries.filter((entry) => {
      if (entry.selected === false) return false
      if (respectLock && entry.locked) return false
      const pChanged = Math.abs(entry.afterPriority - entry.beforePriority) >= 1e-4
      const sChanged = Boolean(entry.afterState && entry.afterState !== entry.beforeState)
      const mChanged =
        entry.afterMeta !== undefined &&
        serializePriorityMeta(entry.afterMeta) !== serializePriorityMeta(entry.beforeMeta || {})
      return pChanged || sChanged || mChanged
    })

    const skippedCount = entries.length - applicable.length
    if (applicable.length === 0) {
      return { appliedCount: 0, skippedCount, snapshot: null }
    }

    const snapshotRecords: PrioritySnapshotRecord[] = applicable.map((e) => ({
      docId: e.docId,
      title: e.title,
      beforePriority: e.beforePriority,
      afterPriority: clampPriority(e.afterPriority),
      beforeState: e.beforeState,
      afterState: e.afterState,
      beforeMeta: e.beforeMeta ? { ...e.beforeMeta } : undefined,
      afterMeta: e.afterMeta ? { ...e.afterMeta } : undefined,
    }))

    const snapshot: UndoSnapshot = {
      id: generateSnapshotId(),
      source: options.source,
      description: options.description,
      createdAt: new Date().toISOString(),
      priorityEntries: snapshotRecords,
    }

    await this.writePriorityRecords(
      snapshotRecords.map((rec) => ({
        docId: rec.docId,
        priority: rec.afterPriority,
        state: rec.afterState,
        meta: rec.afterMeta,
      }))
    )

    await this.undoStore.push(snapshot)
    return {
      appliedCount: snapshotRecords.length,
      skippedCount,
      snapshot,
    }
  }

  /**
   * Roll back a previously recorded priority UndoSnapshot cleanly.
   */
  public async undoSnapshot(snapshotId: string): Promise<{ restoredCount: number; snapshot: UndoSnapshot }> {
    const snapshot = await this.undoStore.get(snapshotId)
    if (!snapshot) {
      throw new Error("未找到对应的撤销快照")
    }

    const records = snapshot.priorityEntries || []
    if (records.length > 0) {
      await this.writePriorityRecords(
        records.map((rec) => ({
          docId: rec.docId,
          priority: rec.beforePriority,
          state: rec.beforeState,
          meta: rec.beforeMeta ?? {},
        }))
      )
    }

    await this.undoStore.remove(snapshotId)
    return { restoredCount: records.length, snapshot }
  }

  public async listUndoSnapshots(): Promise<UndoSnapshot[]> {
    return await this.undoStore.list()
  }

  /**
   * Toggle manual priority lock (`meta.lock`) on a single document.
   * Locked documents are exempt from automatic alignment, saturation decay, and AI batch changes.
   */
  public async toggleDocLock(docId: string): Promise<{ locked: boolean; meta: DocPriorityMeta }> {
    const attrs = await this.docRepo.getDocLifecycleAttrs(docId)
    const nextLocked = !attrs.meta.lock
    const nextMeta: DocPriorityMeta = {
      ...attrs.meta,
      lock: nextLocked ? true : undefined,
    }
    await this.docRepo.updateDocLifecycleAttrs(docId, { meta: nextMeta })
    return { locked: nextLocked, meta: nextMeta }
  }

  /**
   * Apply a 1-click semantic post-reading quick feedback action to a document.
   */
  public async applyQuickFeedback(docId: string, action: QuickFeedbackAction): Promise<QuickFeedbackResult> {
    const attrs = await this.docRepo.getDocLifecycleAttrs(docId)
    let nextPriority = attrs.priority
    let nextState: DocLifecycleState = attrs.state
    const nextMeta: DocPriorityMeta = { ...attrs.meta }
    let reward = 0

    switch (action) {
      case "pin_boost":
        nextPriority = clampPriority(attrs.priority + 1.5)
        nextState = "reading"
        nextMeta.mu = nextPriority
        nextMeta.skipStreak = 0
        reward = 0.9
        break
      case "useful":
        nextPriority = clampPriority(attrs.priority + 0.5)
        nextState = "reading"
        nextMeta.mu = nextPriority
        nextMeta.skipStreak = 0
        reward = 0.6
        break
      case "deprioritize":
        nextPriority = clampPriority(attrs.priority - 1.0)
        nextMeta.mu = nextPriority
        reward = -0.7
        break
      case "evergreen":
        nextState = "evergreen"
        reward = 0.3
        break
      case "archive":
        nextState = "done"
        reward = 0
        break
    }

    await this.docRepo.updateDocLifecycleAttrs(docId, {
      priority: nextPriority,
      state: nextState,
      meta: nextMeta,
    })

    return {
      docId,
      priority: nextPriority,
      state: nextState,
      meta: nextMeta,
      delta: parseFloat((nextPriority - attrs.priority).toFixed(4)),
      reward,
    }
  }

  /**
   * Build Dry-Run proposals for initializing untouched default-5.0 documents using folder/tag/refs priors.
   */
  public async buildStructuralPriorProposals(filterCondition = ""): Promise<PriorityChangeEntry[]> {
    const docs = await this.docRepo.listDocsExtended({
      filterCondition,
      excludeVisited: false,
      excludeDone: true,
    })
    if (docs.length === 0) return []
    const edges = await this.docRepo.getDocumentRefsGraph(new Set(docs.map((d) => d.id)))
    return computeStructuralPriorProposals(docs, edges)
  }

  /**
   * Build Dry-Run neighborhood ripple proposals after a significant manual priority adjustment.
   */
  public async buildRippleProposals(
    sourceDocId: string,
    delta: number,
    filterCondition = ""
  ): Promise<PriorityChangeEntry[]> {
    if (Math.abs(delta) < 1.5) return []
    const docs = await this.docRepo.listDocsExtended({
      filterCondition,
      excludeVisited: false,
      excludeDone: true,
    })
    if (docs.length === 0) return []
    const edges = await this.docRepo.getDocumentRefsGraph(new Set(docs.map((d) => d.id)))
    return computeRippleProposals({ sourceDocId, delta, docs, edges })
  }

  /**
   * Load eligible documents for Pairwise Flash Triage within current filter scope.
   */
  public async loadDocsForPairwiseTriage(filterCondition = ""): Promise<DocExtendedRow[]> {
    return await this.docRepo.listDocsExtended({
      filterCondition,
      excludeVisited: false,
      excludeDone: true,
    })
  }

  private async writePriorityRecords(
    records: Array<{
      docId: string
      priority: number
      state?: DocLifecycleState
      meta?: DocPriorityMeta
    }>
  ): Promise<void> {
    const batchSize = 50
    for (let i = 0; i < records.length; i += batchSize) {
      const chunk = records.slice(i, i + batchSize)
      const batchPayload = chunk.map((item) => {
        const attrs: Record<string, string> = {
          "custom-priority": clampPriority(item.priority).toFixed(4),
        }
        if (item.state) {
          attrs["custom-roam-state"] = item.state
        }
        if (item.meta !== undefined) {
          attrs["custom-priority-meta"] = serializePriorityMeta(item.meta)
        }
        return { blockId: item.docId, attrs }
      })

      if (typeof this.kernelApi.batchSetBlockAttrs === "function") {
        await this.kernelApi.batchSetBlockAttrs(batchPayload)
      } else {
        for (const item of batchPayload) {
          await this.docRepo.updateDocLifecycleAttrs(item.blockId, {
            priority: parseFloat(item.attrs["custom-priority"]),
            state: item.attrs["custom-roam-state"] as DocLifecycleState | undefined,
          })
        }
      }
    }
  }
}

export default PriorityEvolutionService
