/**
 * Persistent storage for the single-user Contextual Bandit model state.
 * Stored privately inside plugin data (`bandit-model-state.json`), never polluting SiYuan block attributes.
 */

import {
  createInitialBanditState,
  normalizeBanditState,
  updateBanditState,
} from "../domain/bandit"
import type { BanditModelState, FeatureVector6 } from "../domain/types"

export const BANDIT_STATE_STORAGE_KEY = "bandit-model-state.json"

export interface PluginStorageLike {
  loadData(storageName: string): Promise<any>
  saveData(storageName: string, content: any): Promise<any>
}

export class BanditStore {
  private storage?: PluginStorageLike
  private state: BanditModelState | null = null
  private loaded = false

  constructor(storage?: PluginStorageLike) {
    this.storage = storage
  }

  public async getState(): Promise<BanditModelState> {
    if (this.loaded && this.state) {
      return this.state
    }
    this.loaded = true

    if (this.storage) {
      try {
        const raw = await this.storage.loadData(BANDIT_STATE_STORAGE_KEY)
        this.state = normalizeBanditState(raw)
        return this.state
      } catch {
        // Fallback to clean prior
      }
    }

    this.state = createInitialBanditState()
    return this.state
  }

  public async recordFeedback(features: FeatureVector6, reward: number): Promise<BanditModelState> {
    const current = await this.getState()
    const next = updateBanditState(current, features, reward)
    this.state = next
    await this.persist(next)
    return next
  }

  public async reset(): Promise<BanditModelState> {
    const fresh = createInitialBanditState()
    this.state = fresh
    this.loaded = true
    await this.persist(fresh)
    return fresh
  }

  private async persist(state: BanditModelState): Promise<void> {
    if (!this.storage) return
    try {
      await this.storage.saveData(BANDIT_STATE_STORAGE_KEY, state)
    } catch {
      // Non-fatal persistence failure; keep in-memory state intact
    }
  }
}

export default BanditStore
