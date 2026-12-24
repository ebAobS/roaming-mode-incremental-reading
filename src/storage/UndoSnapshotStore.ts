/**
 * Persistent transaction snapshot store for one-click Undo across
 * priority updates, pairwise triage, damped alignment, taxonomy filing, and merges.
 *
 * Stored privately inside plugin data (`undo-snapshots.json`), retaining the most recent 15 snapshots.
 */

import type { UndoSnapshot } from "../domain/types"
import type { PluginStorageLike } from "./BanditStore"

export const UNDO_SNAPSHOTS_STORAGE_KEY = "undo-snapshots.json"
const MAX_SNAPSHOTS = 15

export class UndoSnapshotStore {
  private storage?: PluginStorageLike
  private snapshots: UndoSnapshot[] = []
  private loaded = false

  constructor(storage?: PluginStorageLike) {
    this.storage = storage
  }

  public async list(): Promise<UndoSnapshot[]> {
    await this.ensureLoaded()
    return [...this.snapshots]
  }

  public async get(id: string): Promise<UndoSnapshot | undefined> {
    await this.ensureLoaded()
    return this.snapshots.find((s) => s.id === id)
  }

  public async push(snapshot: UndoSnapshot): Promise<UndoSnapshot> {
    await this.ensureLoaded()
    this.snapshots = [snapshot, ...this.snapshots.filter((s) => s.id !== snapshot.id)].slice(0, MAX_SNAPSHOTS)
    await this.persist()
    return snapshot
  }

  public async remove(id: string): Promise<void> {
    await this.ensureLoaded()
    this.snapshots = this.snapshots.filter((s) => s.id !== id)
    await this.persist()
  }

  public async clear(): Promise<void> {
    this.snapshots = []
    this.loaded = true
    await this.persist()
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    if (!this.storage) return
    try {
      const saved = await this.storage.loadData(UNDO_SNAPSHOTS_STORAGE_KEY)
      if (Array.isArray(saved)) {
        this.snapshots = saved.filter((item) => item && typeof item.id === "string").slice(0, MAX_SNAPSHOTS)
      }
    } catch {
      this.snapshots = []
    }
  }

  private async persist(): Promise<void> {
    if (!this.storage) return
    try {
      await this.storage.saveData(UNDO_SNAPSHOTS_STORAGE_KEY, this.snapshots)
    } catch {
      // Non-fatal persistence failure; keep in-memory snapshots intact
    }
  }
}

export default UndoSnapshotStore
