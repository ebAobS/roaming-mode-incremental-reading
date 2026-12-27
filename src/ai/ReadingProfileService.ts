/**
 * Manages the user's "Reading Profile" (阅读北极星) and AI Privacy Config.
 * Supports one-click LLM auto-drafting of the reading profile from high/low-priority notes.
 */

import { getDefaultPrivacyConfig, filterDocsByPrivacy } from "../domain/privacyFilter"
import type { AIPrivacyConfig, DocExtendedRow, ReadingProfile } from "../domain/types"
import type { PluginStorageLike } from "../storage/BanditStore"
import type SiyuanAIAdapter from "./SiyuanAIAdapter"
import { parseLlmJson } from "./llmJsonUtil"

export const READING_PROFILE_STORAGE_KEY = "reading-profile-and-privacy.json"

interface StoredProfileBundle {
  profile: ReadingProfile
  privacy: AIPrivacyConfig
}

const createDefaultProfile = (): ReadingProfile => ({
  goalText: "",
  lowPriorityText: "",
  updatedAt: "",
  autoDrafted: false,
})

export class ReadingProfileService {
  private storage?: PluginStorageLike
  private aiAdapter: SiyuanAIAdapter
  private cached: StoredProfileBundle | null = null

  constructor(deps: { storage?: PluginStorageLike; aiAdapter: SiyuanAIAdapter }) {
    this.storage = deps.storage
    this.aiAdapter = deps.aiAdapter
  }

  public async loadBundle(): Promise<StoredProfileBundle> {
    if (this.cached) {
      return {
        profile: { ...this.cached.profile },
        privacy: {
          excludedNotebookIds: [...this.cached.privacy.excludedNotebookIds],
          excludedTags: [...this.cached.privacy.excludedTags],
        },
      }
    }

    let bundle: StoredProfileBundle = {
      profile: createDefaultProfile(),
      privacy: getDefaultPrivacyConfig(),
    }

    if (this.storage) {
      try {
        const raw = await this.storage.loadData(READING_PROFILE_STORAGE_KEY)
        if (raw && typeof raw === "object") {
          const p = (raw as any).profile
          const pr = (raw as any).privacy
          if (p && typeof p === "object") {
            bundle.profile = {
              goalText: typeof p.goalText === "string" ? p.goalText : "",
              lowPriorityText: typeof p.lowPriorityText === "string" ? p.lowPriorityText : "",
              updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : "",
              autoDrafted: p.autoDrafted === true,
            }
          }
          if (pr && typeof pr === "object") {
            bundle.privacy = {
              excludedNotebookIds: Array.isArray(pr.excludedNotebookIds)
                ? pr.excludedNotebookIds.filter((s: any) => typeof s === "string" && s.trim())
                : [],
              excludedTags: Array.isArray(pr.excludedTags)
                ? pr.excludedTags.filter((s: any) => typeof s === "string" && s.trim())
                : getDefaultPrivacyConfig().excludedTags,
            }
          }
        }
      } catch {
        // Use defaults
      }
    }

    this.cached = bundle
    return await this.loadBundle()
  }

  public async saveProfile(profile: Pick<ReadingProfile, "goalText" | "lowPriorityText" | "autoDrafted">): Promise<ReadingProfile> {
    const bundle = await this.loadBundle()
    const next: ReadingProfile = {
      goalText: (profile.goalText || "").trim(),
      lowPriorityText: (profile.lowPriorityText || "").trim(),
      updatedAt: new Date().toISOString(),
      autoDrafted: profile.autoDrafted === true,
    }
    this.cached = { ...bundle, profile: next }
    await this.persist()
    return next
  }

  public async savePrivacy(privacy: AIPrivacyConfig): Promise<AIPrivacyConfig> {
    const bundle = await this.loadBundle()
    const next: AIPrivacyConfig = {
      excludedNotebookIds: Array.from(new Set((privacy.excludedNotebookIds || []).filter(Boolean))),
      excludedTags: Array.from(
        new Set(
          (privacy.excludedTags || [])
            .map((t) => t.replace(/^#+|#+$/g, "").trim())
            .filter(Boolean)
        )
      ),
    }
    this.cached = { ...bundle, privacy: next }
    await this.persist()
    return next
  }

  /**
   * Automatically draft a concise Reading Profile from the user's highest-priority
   * and lowest-priority / frequently-roamed notes using SiYuan's built-in Chat LLM.
   */
  public async draftProfileFromLibrary(docs: DocExtendedRow[]): Promise<ReadingProfile> {
    const { privacy } = await this.loadBundle()
    const { allowed } = filterDocsByPrivacy(docs, privacy)

    const highDocs = [...allowed]
      .filter((d) => d.priority >= 6.0 || d.roamingCount >= 2)
      .sort((a, b) => b.priority - a.priority || b.roamingCount - a.roamingCount)
      .slice(0, 15)

    const lowDocs = [...allowed]
      .filter((d) => d.priority <= 3.5 || (d.meta?.skipStreak || 0) >= 2)
      .sort((a, b) => a.priority - b.priority)
      .slice(0, 10)

    const sampleHigh = (highDocs.length > 0 ? highDocs : allowed.slice(0, 12))
      .map((d) => `- ${d.title}${d.hpath ? ` (${d.hpath})` : ""} [P=${d.priority.toFixed(1)}, 漫游${d.roamingCount}次]`)
      .join("\n")

    const sampleLow = lowDocs
      .map((d) => `- ${d.title}${d.hpath ? ` (${d.hpath})` : ""} [P=${d.priority.toFixed(1)}]`)
      .join("\n")

    const raw = await this.aiAdapter.chatCompletion(
      [
        {
          role: "system",
          content:
            "你是个人知识管理与渐进阅读助手。请根据用户知识库的高优先级与低优先级文档样本，凝练出一份简洁、具体、第一人称视角的「阅读北极星」画像。严格返回 JSON 对象：{\"goalText\":\"...\",\"lowPriorityText\":\"...\"}，两项各控制在 60~150 字以内。",
        },
        {
          role: "user",
          content: `以下是用户当前高关注文档：\n${sampleHigh || "（暂无明显高优样本）"}\n\n以下是用户当前低关注/常跳过文档：\n${sampleLow || "（暂无明显低优样本）"}\n\n请推断用户当前的阅读学习重心（goalText）以及应压低优先级的文档类型（lowPriorityText）。`,
        },
      ],
      { temperature: 0.3, responseFormatJson: true }
    )

    const parsed = parseLlmJson<{ goalText?: string; lowPriorityText?: string }>(raw)
    return {
      goalText: (parsed.goalText || "").trim(),
      lowPriorityText: (parsed.lowPriorityText || "").trim(),
      updatedAt: new Date().toISOString(),
      autoDrafted: true,
    }
  }

  private async persist(): Promise<void> {
    if (!this.storage || !this.cached) return
    try {
      await this.storage.saveData(READING_PROFILE_STORAGE_KEY, this.cached)
    } catch {
      // Non-fatal
    }
  }
}

export default ReadingProfileService
