/**
 * Pure domain logic for the unified, evolving LearnerSkillProfile.
 *
 * Bridges Phase 3's ReadingProfile (priority steering) with Phase 5-8's Vibe Learning
 * & Flashcard Studio so there is a SINGLE source of truth for:
 * 1) Known vs Unknown & Misconception boundaries
 * 2) Want-to-learn vs Don't-want-to-learn boundaries
 * 3) Target mastery depth contracts (L1 intuition -> L4 mastery) & explicit excluded details
 * 4) Learning mode & pedagogy style
 *
 * Enforces strict token budgets when slicing into LLM prompts so the Skill never bloats.
 */

import type {
  DomainSkillEntry,
  LearnerSkillProfile,
  LearningModeId,
  MasteryDepthLevel,
  ReadingProfile,
  SkillEvolutionProposal,
} from "./types"

export const MASTERY_DEPTH_META: Record<
  MasteryDepthLevel,
  { label: string; shortLabel: string; description: string; promptDirective: string }
> = {
  L1_intuition: {
    label: "L1 概念直觉",
    shortLabel: "L1 直觉",
    description: "知道是什么、解决什么痛点、适用什么场景，不展开底层细节。",
    promptDirective: "掌握深度要求【L1 概念直觉】：只讲清它是什么、解决什么问题、何时使用与核心类比，严禁堆砌公式推导或实现细节。",
  },
  L2_principles: {
    label: "L2 核心思想与机制原理",
    shortLabel: "L2 原理机制",
    description: "掌握核心哲学、机制设计目的、因果模型与取舍，不扣具体语法/API细节。",
    promptDirective:
      "掌握深度要求【L2 核心思想与机制原理】：聚焦设计动机、核心抽象、运行机制与权衡取舍；不要陷入具体编程语言语法糖、API参数背诵或琐碎工程配置。",
  },
  L3_practice: {
    label: "L3 实践应用",
    shortLabel: "L3 实践",
    description: "既懂原理又能上手编写、配置、排错与实战运用。",
    promptDirective: "掌握深度要求【L3 实践应用】：原理与最小可运行实战并重，给出典型用法、常见坑与排错思路。",
  },
  L4_mastery: {
    label: "L4 深度精通",
    shortLabel: "L4 精通",
    description: "源码级实现、边界条件、性能调优与系统创造。",
    promptDirective: "掌握深度要求【L4 深度精通】：直击底层实现、边界条件、性能权衡与形式化细节。",
  },
}

export const LEARNING_MODE_META: Record<
  LearningModeId,
  { label: string; icon: string; description: string }
> = {
  thematic_goal: {
    label: "目标主题学习",
    icon: "🎯",
    description: "围绕目录/聚类聚合出的专题，设定明确掌握深度与边界，系统搭起心智模型（推荐主模式）",
  },
  doc_deep_dive: {
    label: "单篇/选段钻取",
    icon: "🧭",
    description: "针对正在阅读的文档或卡壳段落即时讲透，必要时再升级为长期主题",
  },
  curiosity_qa: {
    label: "问题自由探索",
    icon: "🔍",
    description: "写一句困惑直接开问，自动检索思源笔记库相关块作为依据",
  },
}

const MAX_KNOWN_PER_DOMAIN = 25
const MAX_WEAK_PER_DOMAIN = 15
const MAX_EXCLUDE_PER_DOMAIN = 15
const MAX_BOUNDARY_ITEMS = 24

const dedupeStrings = (items: string[], maxCount: number): string[] => {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of items) {
    const clean = String(raw || "").trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
    if (out.length >= maxCount) break
  }
  return out
}

export const splitBoundaryText = (text: string): string[] => {
  if (!text || !text.trim()) return []
  return dedupeStrings(
    text
      .split(/[\n；;、]+/)
      .map((s) => s.replace(/^\s*[-*•\d.)、]+\s*/, "").trim())
      .filter(Boolean),
    MAX_BOUNDARY_ITEMS
  )
}

export const createDefaultLearnerSkill = (): LearnerSkillProfile => ({
  schemaVersion: 2,
  defaultMode: "thematic_goal",
  pedagogyPreferences:
    "先讲清设计目的与核心规律，再用真术语配合一句大白话解释，配图呈现部件关系与因果推演；不铺垫废话，不陷入未要求的细节。",
  visualPreference: "auto",
  wantToLearn: [],
  dontWantToLearn: [],
  domains: [],
  updatedAt: "",
})

/**
 * Seamlessly upgrade a legacy Phase 3 ReadingProfile into a structured LearnerSkillProfile.
 */
export const migrateReadingProfileToSkill = (oldProfile?: ReadingProfile | null): LearnerSkillProfile => {
  const base = createDefaultLearnerSkill()
  if (!oldProfile) return base
  return {
    ...base,
    wantToLearn: splitBoundaryText(oldProfile.goalText || ""),
    dontWantToLearn: splitBoundaryText(oldProfile.lowPriorityText || ""),
    updatedAt: oldProfile.updatedAt || "",
  }
}

/**
 * Project LearnerSkillProfile back into Phase 3 ReadingProfile fields
 * so priority clustering, anchor propagation, and steering stay 100% synchronized.
 */
export const syncSkillToReadingProfile = (skill: LearnerSkillProfile, autoDrafted = false): ReadingProfile => {
  const domainGoals = skill.domains
    .map((d) => {
      const depthShort = MASTERY_DEPTH_META[d.targetDepth]?.shortLabel || d.targetDepth
      return d.goalStatement ? `${d.domain}（${depthShort}：${d.goalStatement}）` : `${d.domain}（${depthShort}）`
    })
    .slice(0, 6)

  const goalParts = dedupeStrings([...skill.wantToLearn, ...domainGoals], 16)
  const lowParts = dedupeStrings(
    [
      ...skill.dontWantToLearn,
      ...skill.domains.flatMap((d) => d.excludeScope.map((ex) => `${d.domain}-${ex}`)).slice(0, 6),
    ],
    16
  )

  return {
    goalText: goalParts.join("；"),
    lowPriorityText: lowParts.join("；"),
    updatedAt: skill.updatedAt || new Date().toISOString(),
    autoDrafted,
  }
}

/**
 * Find the most relevant domain skill entries for a given topic title/text.
 */
export const matchRelevantDomains = (
  skill: LearnerSkillProfile,
  topicContextText: string,
  maxDomains = 2
): DomainSkillEntry[] => {
  if (!skill.domains || skill.domains.length === 0) return []
  const hay = (topicContextText || "").toLowerCase()
  if (!hay.trim()) return skill.domains.slice(0, maxDomains)

  const scored = skill.domains.map((entry) => {
    const dom = entry.domain.toLowerCase().trim()
    let score = 0
    if (dom && hay.includes(dom)) {
      score += 10
    } else if (dom) {
      // Check character/word overlap tokens
      const tokens = dom.split(/[\s/、,，-]+/).filter((t) => t.length >= 2)
      for (const tok of tokens) {
        if (hay.includes(tok)) score += 4
      }
    }
    for (const c of [...entry.knownConcepts, ...entry.weakOrMisconceptions]) {
      const lc = c.toLowerCase().trim()
      if (lc.length >= 2 && hay.includes(lc)) score += 1.5
    }
    return { entry, score }
  })

  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxDomains)
    .map((s) => s.entry)
}

/**
 * Build a strictly bounded (~400-800 tokens) prompt slice tailored to the active learning topic,
 * preventing prompt bloat while enforcing depth contracts and known/unknown boundaries.
 */
export const buildSkillPromptSlice = (
  skill: LearnerSkillProfile,
  options: {
    topicContext?: string
    explicitDepth?: MasteryDepthLevel
    explicitGoal?: string
    explicitExclude?: string[]
  } = {}
): string => {
  const lines: string[] = []
  const modeLabel = LEARNING_MODE_META[skill.defaultMode]?.label || "目标主题学习"
  lines.push(`- 默认学习模式：${modeLabel}`)
  if (skill.pedagogyPreferences.trim()) {
    lines.push(`- 讲解与认知偏好：${skill.pedagogyPreferences.trim().slice(0, 220)}`)
  }

  if (options.explicitDepth) {
    lines.push(`- ${MASTERY_DEPTH_META[options.explicitDepth].promptDirective}`)
  }
  if (options.explicitGoal?.trim()) {
    lines.push(`- 本次明确学习目标：${options.explicitGoal.trim().slice(0, 180)}`)
  }
  if (options.explicitExclude && options.explicitExclude.length > 0) {
    lines.push(`- 本次明确不学/跳过细节：${options.explicitExclude.slice(0, 8).join("、")}`)
  }

  const matchedDomains = matchRelevantDomains(skill, options.topicContext || "", 2)
  for (const dom of matchedDomains) {
    const depthInfo = MASTERY_DEPTH_META[dom.targetDepth]
    lines.push(`\n【相关领域画像：${dom.domain}】`)
    if (!options.explicitDepth && depthInfo) {
      lines.push(`- ${depthInfo.promptDirective}`)
    }
    if (dom.goalStatement) {
      lines.push(`- 目标边界：${dom.goalStatement.slice(0, 160)}`)
    }
    if (dom.excludeScope.length > 0) {
      lines.push(`- 不学范围（严禁跑偏细讲）：${dom.excludeScope.slice(0, 8).join("、")}`)
    }
    if (dom.knownConcepts.length > 0) {
      lines.push(`- 已知边界（可直接衔接，不必从零啰嗦）：${dom.knownConcepts.slice(0, 12).join("、")}`)
    }
    if (dom.weakOrMisconceptions.length > 0) {
      lines.push(`- 历史盲区/易错点（遇到时务必针对性澄清）：${dom.weakOrMisconceptions.slice(0, 8).join("、")}`)
    }
  }

  if (skill.dontWantToLearn.length > 0) {
    lines.push(`- 全局不想学红线：${skill.dontWantToLearn.slice(0, 8).join("、")}`)
  }

  return lines.join("\n").slice(0, 1800)
}

/**
 * Apply a user-approved SkillEvolutionProposal immutably to produce the next LearnerSkillProfile.
 */
export const applySkillEvolutionDiff = (
  current: LearnerSkillProfile,
  proposal: SkillEvolutionProposal,
  nowIso = new Date().toISOString()
): LearnerSkillProfile => {
  const nextWant = dedupeStrings([...current.wantToLearn, ...(proposal.addWantToLearn || [])], MAX_BOUNDARY_ITEMS)
  const nextDontWant = dedupeStrings(
    [...current.dontWantToLearn, ...(proposal.addDontWantToLearn || [])],
    MAX_BOUNDARY_ITEMS
  )

  const domainKey = (proposal.domain || "").trim().toLowerCase()
  const nextDomains = current.domains.map((d) => ({
    ...d,
    excludeScope: [...d.excludeScope],
    knownConcepts: [...d.knownConcepts],
    weakOrMisconceptions: [...d.weakOrMisconceptions],
    openQuestions: [...d.openQuestions],
  }))

  if (domainKey) {
    const resolveSet = new Set(
      [...(proposal.resolveWeakConcepts || []), ...(proposal.addKnownConcepts || [])]
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    )

    const existingIdx = nextDomains.findIndex((d) => d.domain.trim().toLowerCase() === domainKey)
    if (existingIdx >= 0) {
      const target = nextDomains[existingIdx]
      if (proposal.targetDepth) target.targetDepth = proposal.targetDepth
      if (proposal.goalStatement?.trim()) target.goalStatement = proposal.goalStatement.trim()
      target.knownConcepts = dedupeStrings(
        [...(proposal.addKnownConcepts || []), ...target.knownConcepts],
        MAX_KNOWN_PER_DOMAIN
      )
      const remainingWeak = target.weakOrMisconceptions.filter((w) => !resolveSet.has(w.trim().toLowerCase()))
      target.weakOrMisconceptions = dedupeStrings(
        [...(proposal.addWeakOrMisconceptions || []), ...remainingWeak],
        MAX_WEAK_PER_DOMAIN
      )
      target.excludeScope = dedupeStrings(
        [...(proposal.addExcludeScope || []), ...target.excludeScope],
        MAX_EXCLUDE_PER_DOMAIN
      )
      target.updatedAt = nowIso
    } else {
      nextDomains.unshift({
        id: `dom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        domain: proposal.domain.trim(),
        targetDepth: proposal.targetDepth || "L2_principles",
        goalStatement: proposal.goalStatement?.trim() || "",
        excludeScope: dedupeStrings(proposal.addExcludeScope || [], MAX_EXCLUDE_PER_DOMAIN),
        knownConcepts: dedupeStrings(proposal.addKnownConcepts || [], MAX_KNOWN_PER_DOMAIN),
        weakOrMisconceptions: dedupeStrings(proposal.addWeakOrMisconceptions || [], MAX_WEAK_PER_DOMAIN),
        openQuestions: [],
        updatedAt: nowIso,
      })
    }
  }

  return {
    ...current,
    wantToLearn: nextWant,
    dontWantToLearn: nextDontWant,
    domains: nextDomains.slice(0, 30),
    updatedAt: nowIso,
  }
}

/**
 * Render the structured LearnerSkillProfile into clean SiYuan Markdown for human transparency & archival.
 */
export const renderSkillProfileAsMarkdown = (skill: LearnerSkillProfile): string => {
  const modeInfo = LEARNING_MODE_META[skill.defaultMode] || LEARNING_MODE_META.thematic_goal
  const lines: string[] = [
    `> 🧬 **个人学习 Skill 档案（自动同步镜像）** · 更新于 ${skill.updatedAt || "刚刚"}`,
    "",
    "## 1. 全局学习模式与认知风格",
    `- **主学习模式**：${modeInfo.icon} ${modeInfo.label}`,
    `- **视觉模型策略**：\`${skill.visualPreference}\``,
    `- **讲解偏好**：${skill.pedagogyPreferences || "未设置"}`,
    "",
    "## 2. 想学与不想学边界",
    `- **✅ 想学 / 高优先级关注**：${skill.wantToLearn.length > 0 ? skill.wantToLearn.join("；") : "（暂无）"}`,
    `- **🚫 不想学 / 显式压低方向**：${skill.dontWantToLearn.length > 0 ? skill.dontWantToLearn.join("；") : "（暂无）"}`,
    "",
    "## 3. 分领域知与未知边界 & 目标掌握深度契约",
  ]

  if (skill.domains.length === 0) {
    lines.push("- （暂无分领域画像，开启 Vibe Learning 或完成复述后将自动演化沉淀）")
  } else {
    for (const d of skill.domains) {
      const depth = MASTERY_DEPTH_META[d.targetDepth]?.label || d.targetDepth
      lines.push(`\n### ${d.domain}（目标深度：${depth}）`)
      if (d.goalStatement) lines.push(`- **目标陈述**：${d.goalStatement}`)
      if (d.excludeScope.length > 0) lines.push(`- **不学细节**：${d.excludeScope.join("、")}`)
      if (d.knownConcepts.length > 0) lines.push(`- **✅ 已知（已验证）**：${d.knownConcepts.join("、")}`)
      if (d.weakOrMisconceptions.length > 0) {
        lines.push(`- **⚠️ 薄弱 / 历史误区**：${d.weakOrMisconceptions.join("、")}`)
      }
    }
  }

  return lines.join("\n")
}
