/**
 * Unified Profile & Evolving Learner Skill Service.
 *
 * Backward-compatible with Phase 3's ReadingProfileService (`loadBundle`, `saveProfile`,
 * `savePrivacy`, `draftProfileFromLibrary`) while acting as the SINGLE source of truth
 * for Phase 5-8's structured `LearnerSkillProfile` (Known/Unknown, Want/Don't-Want,
 * Depth Contracts L1-L4, Learning Mode, and optional SiYuan Markdown mirror document).
 */

import {
  applySkillEvolutionDiff,
  createDefaultLearnerSkill,
  migrateReadingProfileToSkill,
  renderSkillProfileAsMarkdown,
  splitBoundaryText,
  syncSkillToReadingProfile,
} from "../domain/learnerSkill"
import { getDefaultPrivacyConfig, filterDocsByPrivacy } from "../domain/privacyFilter"
import type {
  AIPrivacyConfig,
  DocExtendedRow,
  LearnerSkillProfile,
  ReadingProfile,
  SkillEvolutionProposal,
} from "../domain/types"
import type { PluginStorageLike } from "../storage/BanditStore"
import type { KernelApiLike } from "../storage/SiyuanDocRepository"
import type SiyuanAIAdapter from "./SiyuanAIAdapter"
import { parseLlmJson } from "./llmJsonUtil"

export const READING_PROFILE_STORAGE_KEY = "reading-profile-and-privacy.json"

interface StoredProfileBundle {
  profile: ReadingProfile
  privacy: AIPrivacyConfig
  skill: LearnerSkillProfile
}

const cloneSkill = (skill: LearnerSkillProfile): LearnerSkillProfile => ({
  ...skill,
  wantToLearn: [...skill.wantToLearn],
  dontWantToLearn: [...skill.dontWantToLearn],
  domains: skill.domains.map((d) => ({
    ...d,
    excludeScope: [...d.excludeScope],
    knownConcepts: [...d.knownConcepts],
    weakOrMisconceptions: [...d.weakOrMisconceptions],
    openQuestions: [...(d.openQuestions || [])],
  })),
})

const normalizeSkill = (raw: any, fallbackProfile: ReadingProfile): LearnerSkillProfile => {
  if (!raw || typeof raw !== "object") {
    return migrateReadingProfileToSkill(fallbackProfile)
  }
  const def = createDefaultLearnerSkill()
  const domains = Array.isArray(raw.domains)
    ? raw.domains
        .filter((d: any) => d && typeof d === "object" && typeof d.domain === "string" && d.domain.trim())
        .map((d: any) => ({
          id: typeof d.id === "string" && d.id ? d.id : `dom-${Math.random().toString(36).slice(2, 8)}`,
          domain: d.domain.trim(),
          targetDepth:
            d.targetDepth === "L1_intuition" ||
            d.targetDepth === "L2_principles" ||
            d.targetDepth === "L3_practice" ||
            d.targetDepth === "L4_mastery"
              ? d.targetDepth
              : "L2_principles",
          goalStatement: typeof d.goalStatement === "string" ? d.goalStatement.trim() : "",
          excludeScope: Array.isArray(d.excludeScope) ? d.excludeScope.map(String).filter(Boolean) : [],
          knownConcepts: Array.isArray(d.knownConcepts) ? d.knownConcepts.map(String).filter(Boolean) : [],
          weakOrMisconceptions: Array.isArray(d.weakOrMisconceptions)
            ? d.weakOrMisconceptions.map(String).filter(Boolean)
            : [],
          openQuestions: Array.isArray(d.openQuestions) ? d.openQuestions.map(String).filter(Boolean) : [],
          updatedAt: typeof d.updatedAt === "string" ? d.updatedAt : "",
        }))
    : []

  return {
    schemaVersion: 2,
    defaultMode:
      raw.defaultMode === "thematic_goal" ||
      raw.defaultMode === "doc_deep_dive" ||
      raw.defaultMode === "curiosity_qa"
        ? raw.defaultMode
        : def.defaultMode,
    pedagogyPreferences:
      typeof raw.pedagogyPreferences === "string" && raw.pedagogyPreferences.trim()
        ? raw.pedagogyPreferences.trim()
        : def.pedagogyPreferences,
    visualPreference:
      raw.visualPreference === "auto" ||
      raw.visualPreference === "svg_first" ||
      raw.visualPreference === "structured_safe"
        ? raw.visualPreference
        : "auto",
    wantToLearn: Array.isArray(raw.wantToLearn)
      ? raw.wantToLearn.map(String).filter(Boolean)
      : splitBoundaryText(fallbackProfile.goalText),
    dontWantToLearn: Array.isArray(raw.dontWantToLearn)
      ? raw.dontWantToLearn.map(String).filter(Boolean)
      : splitBoundaryText(fallbackProfile.lowPriorityText),
    domains,
    mirrorDocId: typeof raw.mirrorDocId === "string" && raw.mirrorDocId.trim() ? raw.mirrorDocId.trim() : undefined,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : fallbackProfile.updatedAt || "",
  }
}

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
        skill: cloneSkill(this.cached.skill),
      }
    }

    const defaultSkill = createDefaultLearnerSkill()
    let bundle: StoredProfileBundle = {
      profile: syncSkillToReadingProfile(defaultSkill),
      privacy: getDefaultPrivacyConfig(),
      skill: defaultSkill,
    }

    if (this.storage) {
      try {
        const raw = await this.storage.loadData(READING_PROFILE_STORAGE_KEY)
        if (raw && typeof raw === "object") {
          const r = raw as any
          const p = r.profile
          const pr = r.privacy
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
          bundle.skill = normalizeSkill(r.skill, bundle.profile)
        }
      } catch {
        // Use defaults
      }
    }

    this.cached = bundle
    return await this.loadBundle()
  }

  public async loadLearnerSkill(): Promise<LearnerSkillProfile> {
    const bundle = await this.loadBundle()
    return bundle.skill
  }

  public async saveLearnerSkill(nextSkill: LearnerSkillProfile): Promise<LearnerSkillProfile> {
    const bundle = await this.loadBundle()
    const stamped: LearnerSkillProfile = {
      ...cloneSkill(nextSkill),
      schemaVersion: 2,
      updatedAt: new Date().toISOString(),
    }
    const syncedProfile = syncSkillToReadingProfile(stamped, bundle.profile.autoDrafted)
    this.cached = {
      ...bundle,
      skill: stamped,
      profile: syncedProfile,
    }
    await this.persist()
    return cloneSkill(stamped)
  }

  public async applyEvolutionProposal(proposal: SkillEvolutionProposal): Promise<LearnerSkillProfile> {
    const current = await this.loadLearnerSkill()
    const evolved = applySkillEvolutionDiff(current, proposal)
    return await this.saveLearnerSkill(evolved)
  }

  /**
   * Backward-compatible save for Phase 3 ReadingProfile UI (keeps LearnerSkillProfile in sync).
   */
  public async saveProfile(
    profile: Pick<ReadingProfile, "goalText" | "lowPriorityText" | "autoDrafted">
  ): Promise<ReadingProfile> {
    const bundle = await this.loadBundle()
    const now = new Date().toISOString()
    const nextProfile: ReadingProfile = {
      goalText: (profile.goalText || "").trim(),
      lowPriorityText: (profile.lowPriorityText || "").trim(),
      updatedAt: now,
      autoDrafted: profile.autoDrafted === true,
    }
    const nextSkill: LearnerSkillProfile = {
      ...bundle.skill,
      wantToLearn: splitBoundaryText(nextProfile.goalText),
      dontWantToLearn: splitBoundaryText(nextProfile.lowPriorityText),
      updatedAt: now,
    }
    this.cached = { ...bundle, profile: nextProfile, skill: nextSkill }
    await this.persist()
    return nextProfile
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
   * Sync the structured LearnerSkillProfile to a human-readable SiYuan mirror document.
   * Creates the mirror doc if it doesn't exist yet, or appends an updated snapshot section.
   */
  public async syncSkillToSiyuanDoc(params: {
    kernelApi: KernelApiLike
    notebookId: string
    targetPath?: string
  }): Promise<{ docId: string; created: boolean }> {
    const skill = await this.loadLearnerSkill()
    const md = renderSkillProfileAsMarkdown(skill)

    if (skill.mirrorDocId && typeof params.kernelApi.getChildBlocks === "function" && typeof params.kernelApi.appendBlock === "function") {
      try {
        const existsRes = await params.kernelApi.sql(
          `SELECT id FROM blocks WHERE id = '${skill.mirrorDocId.replace(/'/g, "''")}' AND type = 'd' LIMIT 1`
        )
        const rows = Array.isArray(existsRes?.data) ? (existsRes.data as any[]) : []
        if (rows.length > 0) {
          await params.kernelApi.appendBlock(skill.mirrorDocId, `\n---\n\n${md}`, "markdown")
          return { docId: skill.mirrorDocId, created: false }
        }
      } catch {
        // Mirror doc deleted or inaccessible; recreate below
      }
    }

    if (typeof params.kernelApi.createDocWithMd !== "function") {
      throw new Error("当前内核 API 不支持 createDocWithMd")
    }

    const docPath = params.targetPath?.trim() || "/_个人学习Skill档案"
    const res = await params.kernelApi.createDocWithMd(params.notebookId, docPath, md)
    if (!res || res.code !== 0 || typeof res.data !== "string" || !res.data) {
      throw new Error(`创建学习 Skill 镜像文档失败: ${res?.msg || "未知错误"}`)
    }
    const newDocId = res.data
    await this.saveLearnerSkill({ ...skill, mirrorDocId: newDocId })
    return { docId: newDocId, created: true }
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
