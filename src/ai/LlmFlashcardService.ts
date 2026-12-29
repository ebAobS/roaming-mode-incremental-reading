/**
 * Phase 8: Skill-Aware Atomic Flashcard Generator.
 *
 * Strictly obeys LearnerSkillProfile's targetDepth & excludeScope so flashcards test
 * mental models, design rationales, trade-offs, and retell misconceptions rather than rote trivia.
 */

import { buildSkillPromptSlice } from "../domain/learnerSkill"
import { ensureClozeSyntax, type FlashcardDraft, type FlashcardType } from "../domain/flashcardBuilder"
import type { LearnerSkillProfile } from "../domain/types"
import type SiyuanAIAdapter from "./SiyuanAIAdapter"
import { parseLlmJson } from "./llmJsonUtil"

export interface GenerateFlashcardsInput {
  sourceText: string
  topicTitle?: string
  sourceDocId?: string
  sourceDocTitle?: string
  sourceBlockId?: string
  count?: number
  preferredType?: FlashcardType | "mixed"
  skill: LearnerSkillProfile
  signal?: AbortSignal
}

export class LlmFlashcardService {
  private aiAdapter: SiyuanAIAdapter

  constructor(aiAdapter: SiyuanAIAdapter) {
    this.aiAdapter = aiAdapter
  }

  public async generateDrafts(input: GenerateFlashcardsInput): Promise<FlashcardDraft[]> {
    const count = Math.max(2, Math.min(15, input.count ?? 6))
    const pref = input.preferredType ?? "mixed"
    const skillSlice = buildSkillPromptSlice(input.skill, {
      topicContext: `${input.topicTitle || ""} ${input.sourceText.slice(0, 300)}`,
    })

    const typeInstruction =
      pref === "qa"
        ? "全部生成问答卡（type=\"qa\"），front 为精准思考题，back 为 1~3 句直击机制的答案。"
        : pref === "cloze"
          ? "全部生成挖空卡（type=\"cloze\"），front 为精炼陈述句且必须用思源原生 ==关键概念== 包裹 1~2 处核心挖空词，back 可留空或写一句补充提示。"
          : "混合生成问答卡（type=\"qa\"）与挖空卡（type=\"cloze\"，front 必须含 ==核心词== 语法）。"

    const raw = await this.aiAdapter.chatCompletion(
      [
        {
          role: "system",
          content:
            "你是精通间隔重复与主动回忆的制卡专家。请基于给定学习材料生成高质量、原子化、抗遗忘的思源闪卡。\n" +
            "【制卡铁律】\n" +
            "1. 严格遵循学习者的掌握深度契约与不学边界：例如若只要原理机制，绝不考琐碎 API/语法参数，而是考「为什么这样设计」「因果推演」「对比取舍」「易错误区」。\n" +
            "2. 每张卡只考 1 个原子核心，问题无歧义，答案精炼。\n" +
            `3. ${typeInstruction}\n` +
            "严格返回 JSON：{\"cards\":[{\"type\":\"qa\",\"front\":\"...\",\"back\":\"...\",\"tags\":[\"主题标签\"]}] }。",
        },
        {
          role: "user",
          content:
            `【学习者 Skill 画像与深度契约】\n${skillSlice}\n\n` +
            `【主题/来源】${input.topicTitle || input.sourceDocTitle || "选中内容"}\n` +
            `【期望生成张数】约 ${count} 张\n\n` +
            `【待制卡材料】\n${input.sourceText.slice(0, 6500)}`,
        },
      ],
      { temperature: 0.25, responseFormatJson: true, signal: input.signal }
    )

    const parsed = parseLlmJson<{ cards?: Array<Record<string, any>> }>(raw)
    const out: FlashcardDraft[] = []

    for (let i = 0; i < (parsed.cards || []).length; i++) {
      const c = parsed.cards![i]
      if (!c || typeof c !== "object") continue
      let type: FlashcardType = c.type === "cloze" ? "cloze" : "qa"
      const front = String(c.front || "").trim()
      const back = String(c.back || "").trim()
      if (!front) continue
      if (type === "cloze" && !ensureClozeSyntax(front)) {
        type = "qa"
      }
      const tags = Array.isArray(c.tags) ? c.tags.map((t: any) => String(t).trim()).filter(Boolean).slice(0, 3) : []

      out.push({
        id: `fc-${Date.now().toString(36)}-${i}`,
        type,
        front,
        back,
        sourceDocId: input.sourceDocId,
        sourceDocTitle: input.sourceDocTitle,
        sourceBlockId: input.sourceBlockId,
        tags,
        selected: true,
      })
    }

    return out
  }
}

export default LlmFlashcardService
