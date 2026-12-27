/**
 * LLM assistant for Phase 4B: Smart Document Merge & Deduplication.
 * 1) Semantic triage on candidate groups: filters out template false positives (e.g. weekly logs),
 *    classifies merge relation, suggests optimal reading order & 2-3 refined titles.
 * 2) Optional AI synthesis draft generation (preserving all unique facts/code/links) for Diff preview.
 */

import type SiyuanAIAdapter from "./SiyuanAIAdapter"
import { parseLlmJson } from "./llmJsonUtil"

export interface MergeCandidateCard {
  docId: string
  title: string
  hpath: string
  charCount: number
  snippet: string
}

export interface MergeProposalEnrichment {
  isFalsePositive: boolean
  relationLabel: "duplicate" | "complementary" | "fragment"
  suggestedOrder: string[]
  suggestedTitles: string[]
  reason: string
}

export class LlmMergeService {
  private aiAdapter: SiyuanAIAdapter

  constructor(aiAdapter: SiyuanAIAdapter) {
    this.aiAdapter = aiAdapter
  }

  /**
   * Ask SiYuan's built-in Chat LLM to vet a candidate merge group, filter false positives,
   * suggest logical ordering, and propose 2-3 new titles.
   */
  public async enrichProposal(
    cards: MergeCandidateCard[],
    signal?: AbortSignal
  ): Promise<MergeProposalEnrichment> {
    const fallbackOrder = [...cards].sort((a, b) => b.charCount - a.charCount).map((c) => c.docId)
    if (!this.aiAdapter.getStatus().hasChatConfig || cards.length < 2) {
      return {
        isFalsePositive: false,
        relationLabel: "complementary",
        suggestedOrder: fallbackOrder,
        suggestedTitles: [cards[0]?.title || "合并文档"],
        reason: "语义相近候选组",
      }
    }

    const docListText = cards
      .map(
        (c, idx) =>
          `[${idx + 1}] docId="${c.docId}" | 标题: 《${c.title}》 | 路径: ${c.hpath || "/"} | 字数: ${c.charCount}\n    摘要: ${c.snippet}`
      )
      .join("\n")

    const raw = await this.aiAdapter.chatCompletion(
      [
        {
          role: "system",
          content:
            "你是个人知识库去重与合并审查专家。请判断这组文档是否真正适合合并：\n" +
            "- 如果只是模板相似但属于不同日期/不同事件的独立记录（如不同日期周报、日记、不同项目的会议纪要），必须设 isFalsePositive=true。\n" +
            "- 否则设 isFalsePositive=false，判断 relationLabel（duplicate=高度重复 / complementary=主题互补 / fragment=碎片归并），给出建议合并先后顺序 suggestedOrder（总览/主干在前，细节/补充在后），并提炼 2~3 个精炼的合并后新标题 suggestedTitles。\n" +
            "严格返回 JSON：{\"isFalsePositive\":false,\"relationLabel\":\"complementary\",\"suggestedOrder\":[\"id1\",\"id2\"],\"suggestedTitles\":[\"标题1\",\"标题2\"],\"reason\":\"15~30字中文说明\"}。",
        },
        {
          role: "user",
          content: `请审查以下 ${cards.length} 篇候选合并文档：\n${docListText}`,
        },
      ],
      { temperature: 0.2, responseFormatJson: true, signal }
    )

    const parsed = parseLlmJson<Record<string, any>>(raw)
    const validIds = new Set(cards.map((c) => c.docId))
    const suggestedOrder: string[] = []
    if (Array.isArray(parsed.suggestedOrder)) {
      for (const id of parsed.suggestedOrder) {
        if (typeof id === "string" && validIds.has(id) && !suggestedOrder.includes(id)) {
          suggestedOrder.push(id)
        }
      }
    }
    for (const id of fallbackOrder) {
      if (!suggestedOrder.includes(id)) suggestedOrder.push(id)
    }

    const rawRel = String(parsed.relationLabel || "complementary")
    const relationLabel: MergeProposalEnrichment["relationLabel"] =
      rawRel === "duplicate" || rawRel === "fragment" ? rawRel : "complementary"

    const suggestedTitles = Array.isArray(parsed.suggestedTitles)
      ? parsed.suggestedTitles.map((t: any) => String(t).trim()).filter(Boolean).slice(0, 3)
      : []

    return {
      isFalsePositive: parsed.isFalsePositive === true,
      relationLabel,
      suggestedOrder,
      suggestedTitles: suggestedTitles.length > 0 ? suggestedTitles : [cards[0].title],
      reason: String(parsed.reason || "内容高度相关，适合合并整理").trim(),
    }
  }

  /**
   * Generate a deduplicated, logically structured Markdown synthesis draft
   * strictly preserving all unique facts, code snippets, formulas, and links.
   */
  public async generateSynthesizedDraft(params: {
    orderedDocs: Array<{ title: string; markdown: string }>
    targetTitle: string
    signal?: AbortSignal
  }): Promise<string> {
    const bodyText = params.orderedDocs
      .map(
        (d, idx) =>
          `=== 文档 ${idx + 1}：《${d.title}》 ===\n${d.markdown.slice(0, 4000)}`
      )
      .join("\n\n")

    const draft = await this.aiAdapter.chatCompletion(
      [
        {
          role: "system",
          content:
            "你是严谨的知识编辑专家。请将多篇相关笔记融合为一篇结构清晰、无重复表述的 Markdown 文档。\n" +
            "铁律：\n" +
            "1. 严格按照用户给定的文档先后顺序组织主脉络；\n" +
            "2. 保留所有独特事实、关键结论、代码块、公式、网址链接与思源双链 ((id))，严禁捏造未出现的信息；\n" +
            "3. 消除完全重复的段落，使用清晰的二级/三级标题整理结构；\n" +
            "4. 直接输出融合后的 Markdown 正文（无需外层代码块包裹）。",
        },
        {
          role: "user",
          content: `目标文档标题：《${params.targetTitle}》\n\n请按以下顺序融合这些文档：\n\n${bodyText}`,
        },
      ],
      { temperature: 0.25, signal: params.signal }
    )

    return draft.replace(/^```(?:markdown|md)?\s*/i, "").replace(/\s*```$/, "").trim()
  }
}

export default LlmMergeService
