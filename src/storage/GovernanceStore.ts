/**
 * Persistent governance memory store for Phase 4A (Iterative Taxonomy Filing)
 * and Phase 4B (Smart Document Merge).
 *
 * Stored privately in plugin data (`governance-memory.json`), keeping SiYuan block attributes clean.
 */

import type { PluginStorageLike } from "./BanditStore"

export const GOVERNANCE_MEMORY_STORAGE_KEY = "governance-memory.json"

export interface FilingExemplar {
  docId: string
  docTitle: string
  docSnippet: string
  suggestedTargetId: string
  suggestedTargetPath: string
  actualTargetId: string
  actualTargetPath: string
  kind: "approved" | "corrected"
  note?: string
  timestamp: string
}

export interface FilingMemoryState {
  exemplars: FilingExemplar[]
  /** docId -> list of rejected target node IDs that AI must NOT propose again */
  rejectedTargetsByDoc: Record<string, string[]>
  /** User-editable filing preference rules (auto-induced & manually refined) */
  rulebook: string[]
  /** docId -> { parentId, filedAt } for tracking classified docs */
  filedDocs: Record<string, { parentId: string; filedAt: string }>
}

export interface MergeBackupRecord {
  id: string
  createdAt: string
  hostDocId: string
  hostTitle: string
  mode: "lossless_move" | "ai_synthesize"
  sources: Array<{
    docId: string
    title: string
    hpath: string
    markdown: string
  }>
}

export interface MergeMemoryState {
  rejectedGroupKeys: string[]
  backups: MergeBackupRecord[]
}

export interface GovernanceMemoryBundle {
  filing: FilingMemoryState
  merge: MergeMemoryState
}

const MAX_EXEMPLARS = 120
const MAX_BACKUPS = 20

const createDefaultBundle = (): GovernanceMemoryBundle => ({
  filing: {
    exemplars: [],
    rejectedTargetsByDoc: {},
    rulebook: [],
    filedDocs: {},
  },
  merge: {
    rejectedGroupKeys: [],
    backups: [],
  },
})

export class GovernanceStore {
  private storage?: PluginStorageLike
  private bundle: GovernanceMemoryBundle | null = null
  private loaded = false

  constructor(storage?: PluginStorageLike) {
    this.storage = storage
  }

  public async getFilingMemory(): Promise<FilingMemoryState> {
    const b = await this.ensureLoaded()
    return {
      exemplars: [...b.filing.exemplars],
      rejectedTargetsByDoc: { ...b.filing.rejectedTargetsByDoc },
      rulebook: [...b.filing.rulebook],
      filedDocs: { ...b.filing.filedDocs },
    }
  }

  public async recordFilingDecisions(params: {
    exemplars: FilingExemplar[]
    rejectedPairs: Array<{ docId: string; targetId: string }>
    filedDocs: Array<{ docId: string; parentId: string }>
  }): Promise<void> {
    const b = await this.ensureLoaded()
    if (params.exemplars.length > 0) {
      b.filing.exemplars = [...params.exemplars, ...b.filing.exemplars].slice(0, MAX_EXEMPLARS)
    }
    for (const rej of params.rejectedPairs) {
      const existing = b.filing.rejectedTargetsByDoc[rej.docId] || []
      if (!existing.includes(rej.targetId)) {
        b.filing.rejectedTargetsByDoc[rej.docId] = [...existing, rej.targetId]
      }
    }
    const now = new Date().toISOString()
    for (const f of params.filedDocs) {
      b.filing.filedDocs[f.docId] = { parentId: f.parentId, filedAt: now }
    }
    await this.persist()
  }

  public async unmarkFiledDocs(docIds: string[]): Promise<void> {
    const b = await this.ensureLoaded()
    for (const id of docIds) {
      delete b.filing.filedDocs[id]
    }
    await this.persist()
  }

  public async saveFilingRulebook(rules: string[]): Promise<string[]> {
    const b = await this.ensureLoaded()
    b.filing.rulebook = rules.map((r) => r.trim()).filter(Boolean).slice(0, 20)
    await this.persist()
    return [...b.filing.rulebook]
  }

  public async getMergeMemory(): Promise<MergeMemoryState> {
    const b = await this.ensureLoaded()
    return {
      rejectedGroupKeys: [...b.merge.rejectedGroupKeys],
      backups: [...b.merge.backups],
    }
  }

  public async rejectMergeGroup(groupKey: string): Promise<void> {
    const b = await this.ensureLoaded()
    if (!b.merge.rejectedGroupKeys.includes(groupKey)) {
      b.merge.rejectedGroupKeys = [groupKey, ...b.merge.rejectedGroupKeys].slice(0, 500)
      await this.persist()
    }
  }

  public async saveMergeBackup(backup: MergeBackupRecord): Promise<void> {
    const b = await this.ensureLoaded()
    b.merge.backups = [backup, ...b.merge.backups.filter((x) => x.id !== backup.id)].slice(0, MAX_BACKUPS)
    await this.persist()
  }

  private async ensureLoaded(): Promise<GovernanceMemoryBundle> {
    if (this.loaded && this.bundle) return this.bundle
    this.loaded = true
    const def = createDefaultBundle()

    if (this.storage) {
      try {
        const raw = await this.storage.loadData(GOVERNANCE_MEMORY_STORAGE_KEY)
        if (raw && typeof raw === "object") {
          const r = raw as any
          if (r.filing && typeof r.filing === "object") {
            def.filing.exemplars = Array.isArray(r.filing.exemplars) ? r.filing.exemplars : []
            def.filing.rejectedTargetsByDoc =
              r.filing.rejectedTargetsByDoc && typeof r.filing.rejectedTargetsByDoc === "object"
                ? r.filing.rejectedTargetsByDoc
                : {}
            def.filing.rulebook = Array.isArray(r.filing.rulebook) ? r.filing.rulebook : []
            def.filing.filedDocs =
              r.filing.filedDocs && typeof r.filing.filedDocs === "object" ? r.filing.filedDocs : {}
          }
          if (r.merge && typeof r.merge === "object") {
            def.merge.rejectedGroupKeys = Array.isArray(r.merge.rejectedGroupKeys)
              ? r.merge.rejectedGroupKeys
              : []
            def.merge.backups = Array.isArray(r.merge.backups) ? r.merge.backups : []
          }
        }
      } catch {
        // Fallback to clean defaults
      }
    }

    this.bundle = def
    return def
  }

  private async persist(): Promise<void> {
    if (!this.storage || !this.bundle) return
    try {
      await this.storage.saveData(GOVERNANCE_MEMORY_STORAGE_KEY, this.bundle)
    } catch {
      // Non-fatal
    }
  }
}

export default GovernanceStore
