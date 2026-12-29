/**
 * Phase 6: Persistent Storage for Vibe Learning Projects, Q&A Trees,
 * Retell History, and Bookmarked Mental Models.
 *
 * Stored privately in plugin data (`vibe-learning-store.json`) with soft-delete safety.
 */

import type { PluginStorageLike } from "./BanditStore"
import type {
  VibeKeptModelItem,
  VibeQAItem,
  VibeTopicProject,
} from "../domain/vibeProtocol"

export const VIBE_STORAGE_KEY = "vibe-learning-store.json"

interface VibeStoreBundle {
  schemaVersion: 1
  topics: VibeTopicProject[]
  qasByTopic: Record<string, VibeQAItem[]>
  deletedTopics: VibeTopicProject[]
}

const createEmptyBundle = (): VibeStoreBundle => ({
  schemaVersion: 1,
  topics: [],
  qasByTopic: {},
  deletedTopics: [],
})

export class VibeStore {
  private storage?: PluginStorageLike
  private bundle: VibeStoreBundle | null = null
  private loaded = false

  constructor(storage?: PluginStorageLike) {
    this.storage = storage
  }

  public async listTopics(): Promise<VibeTopicProject[]> {
    const b = await this.ensureLoaded()
    return [...b.topics].sort((a, c) => (c.updatedAt || "").localeCompare(a.updatedAt || ""))
  }

  public async getTopic(topicId: string): Promise<VibeTopicProject | null> {
    const b = await this.ensureLoaded()
    const found = b.topics.find((t) => t.id === topicId)
    return found ? { ...found, sourceDocIds: [...found.sourceDocIds], starters: [...found.starters], excludeScope: [...found.excludeScope] } : null
  }

  public async upsertTopic(topic: VibeTopicProject): Promise<VibeTopicProject> {
    const b = await this.ensureLoaded()
    const next = { ...topic, updatedAt: new Date().toISOString() }
    const idx = b.topics.findIndex((t) => t.id === topic.id)
    if (idx >= 0) {
      b.topics[idx] = next
    } else {
      b.topics.unshift(next)
    }
    await this.persist()
    return next
  }

  public async softDeleteTopic(topicId: string): Promise<boolean> {
    const b = await this.ensureLoaded()
    const idx = b.topics.findIndex((t) => t.id === topicId)
    if (idx < 0) return false
    const [removed] = b.topics.splice(idx, 1)
    b.deletedTopics = [removed, ...b.deletedTopics].slice(0, 30)
    await this.persist()
    return true
  }

  public async listQAs(topicId: string): Promise<VibeQAItem[]> {
    const b = await this.ensureLoaded()
    const list = b.qasByTopic[topicId] || []
    return [...list].sort((a, c) => (a.at || "").localeCompare(c.at || ""))
  }

  public async saveQA(topicId: string, qa: VibeQAItem): Promise<VibeQAItem> {
    const b = await this.ensureLoaded()
    const list = b.qasByTopic[topicId] || []
    const idx = list.findIndex((x) => x.id === qa.id)
    if (idx >= 0) {
      list[idx] = qa
    } else {
      list.push(qa)
    }
    b.qasByTopic[topicId] = list
    const topic = b.topics.find((t) => t.id === topicId)
    if (topic) {
      topic.updatedAt = new Date().toISOString()
    }
    await this.persist()
    return qa
  }

  public async deleteThreadQAs(topicId: string, threadIds: string[]): Promise<number> {
    const b = await this.ensureLoaded()
    const set = new Set(threadIds)
    const list = b.qasByTopic[topicId] || []
    const next = list.filter((q) => !q.thread || !set.has(q.thread))
    const removed = list.length - next.length
    b.qasByTopic[topicId] = next
    await this.persist()
    return removed
  }

  public async toggleKeepMentalModel(topicId: string, qaId: string, blockIndex: number): Promise<boolean> {
    const b = await this.ensureLoaded()
    const list = b.qasByTopic[topicId] || []
    const qa = list.find((q) => q.id === qaId)
    const blk = qa?.blocks?.[blockIndex]
    if (!qa || !blk || blk.t !== "view") return false

    let keptNow = false
    if (blk.kept) {
      delete blk.kept
      keptNow = false
    } else {
      blk.kept = new Date().toISOString()
      keptNow = true
    }
    await this.persist()
    return keptNow
  }

  public async listKeptModels(): Promise<VibeKeptModelItem[]> {
    const b = await this.ensureLoaded()
    const items: VibeKeptModelItem[] = []
    for (const topic of b.topics) {
      const qas = b.qasByTopic[topic.id] || []
      for (const qa of qas) {
        ;(qa.blocks || []).forEach((blk, idx) => {
          if (blk.t === "view" && blk.kept) {
            items.push({
              topicId: topic.id,
              topicTitle: topic.title,
              qaId: qa.id,
              blockIndex: idx,
              block: blk,
              keptAt: blk.kept,
            })
          }
        })
      }
    }
    items.sort((a, c) => c.keptAt.localeCompare(a.keptAt))
    return items
  }

  private async ensureLoaded(): Promise<VibeStoreBundle> {
    if (this.loaded && this.bundle) return this.bundle
    this.loaded = true
    const def = createEmptyBundle()

    if (this.storage) {
      try {
        const raw = await this.storage.loadData(VIBE_STORAGE_KEY)
        if (raw && typeof raw === "object") {
          const r = raw as any
          if (Array.isArray(r.topics)) def.topics = r.topics
          if (r.qasByTopic && typeof r.qasByTopic === "object") def.qasByTopic = r.qasByTopic
          if (Array.isArray(r.deletedTopics)) def.deletedTopics = r.deletedTopics
        }
      } catch {
        // Use clean defaults
      }
    }

    this.bundle = def
    return def
  }

  private async persist(): Promise<void> {
    if (!this.storage || !this.bundle) return
    try {
      await this.storage.saveData(VIBE_STORAGE_KEY, this.bundle)
    } catch {
      // Non-fatal
    }
  }
}

export default VibeStore
