/**
 * Phase 5: Quick Summarize Service.
 *
 * Provides ultra-fast streaming summaries for any selected text snippet, SiYuan block(s),
 * or full document in 3 tailored styles (TL;DR / Structured Bullets / Feynman Principles).
 * Optionally inserts the summary directly into SiYuan above/below the target block,
 * and caches document-level summaries back into DocVectorStore.aiSummary to enrich
 * downstream recommendation, filing, and merge previews.
 */

import { buildSkillPromptSlice } from "../domain/learnerSkill"
import type SiyuanAIAdapter from "../ai/SiyuanAIAdapter"
import type ReadingProfileService from "../ai/ReadingProfileService"
import type DocVectorStore from "../storage/DocVectorStore"
import type { KernelApiLike } from "../storage/SiyuanDocRepository"

export type SummarizeStyle = "tldr" | "bullets" | "feynman"

export interface SummarizeStyleMeta {
  id: SummarizeStyle
  label: string
  icon: string
  description: string
}

export const SUMMARIZE_STYLES: SummarizeStyleMeta[] = [
  { id: "tldr", label: "一句话核心", icon: "⚡", description: "30~60 字直击核心论断" },
  { id: "bullets", label: "结构化要点", icon: "📋", description: "3~5 条提纲 + 关键词加粗" },
  { id: "feynman", label: "原理与术语卡", icon: "🧠", description: "真术语 + 大白话 + 背后规律（贴合个人 Skill 深度）" },
]

export interface SummarizeRequest {
  text: string
  style: SummarizeStyle
  title?: string
  docId?: string
  isFullDoc?: boolean
  onDelta?: (delta: string, accumulated: string) => void
  signal?: AbortSignal
}

export interface QuickSummarizeServiceDeps {
  aiAdapter: SiyuanAIAdapter
  profileService: ReadingProfileService
  vectorStore: DocVectorStore
  kernelApi: KernelApiLike
}

export class QuickSummarizeService {
  private aiAdapter: SiyuanAIAdapter
  private profileService: ReadingProfileService
  private vectorStore: DocVectorStore
  private kernelApi: KernelApiLike

  constructor(deps: QuickSummarizeServiceDeps) {
    this.aiAdapter = deps.aiAdapter
    this.profileService = deps.profileService
    this.vectorStore = deps.vectorStore
    this.kernelApi = deps.kernelApi
  }

  public async summarize(req: SummarizeRequest): Promise<string> {
    const cleanText = (req.text || "").trim()
    if (!cleanText) {
      throw new Error("待总结内容为空")
    }

    const skill = await this.profileService.loadLearnerSkill()
    const skillSlice = buildSkillPromptSlice(skill, {
      topicContext: `${req.title || ""} ${cleanText.slice(0, 300)}`,
    })

    const styleInstruction =
      req.style === "tldr"
        ? "请用 1~2 句话（30~65 字）直接点破这段内容最核心的结论或机制，不加开场白，不废话。"
        : req.style === "bullets"
          ? "请提炼 3~5 条高信息密度的 Markdown 无序列表要点，每条用 **加粗关键词** 开头，紧跟精准解释，总字数控制在 220 字以内。"
          : "请按「费曼原理卡」输出：先用 1 句话说出核心规律；再列出 2~4 个必须记住的 **真术语**（每个紧跟一句大白话解释）；最后用 1 句话写「所以，如果……就会……」推演。严格遵守用户的掌握深度边界，不展开其排除的细节。"

    const truncatedInput = cleanText.slice(0, 6000)
    const result = await this.aiAdapter.streamChatCompletion(
      [
        {
          role: "system",
          content:
            "你是思源笔记极速总结助手，直接输出干净的中文 Markdown（不要多余客套话，不要外层代码块）。\n" +
            `【学习者画像参考】\n${skillSlice}\n\n` +
            `【输出要求】\n${styleInstruction}`,
        },
        {
          role: "user",
          content: `${req.title ? `文档标题：《${req.title}》\n\n` : ""}待总结内容：\n${truncatedInput}`,
        },
      ],
      {
        temperature: 0.2,
        onDelta: req.onDelta,
        signal: req.signal,
      }
    )

    const trimmed = result.trim()

    // Backfill DocVectorStore.aiSummary when summarizing a full document
    if (req.docId && req.isFullDoc && trimmed) {
      try {
        const existing = await this.vectorStore.get(req.docId)
        if (existing) {
          await this.vectorStore.putMany([
            {
              ...existing,
              aiSummary: trimmed.replace(/\s+/g, " ").slice(0, 260),
            },
          ])
        }
      } catch {
        // Non-fatal cache enrichment
      }
    }

    return trimmed
  }

  /**
   * Insert a formatted callout summary block into SiYuan relative to a target block or document top.
   */
  public async insertSummaryIntoSiyuan(params: {
    summaryMarkdown: string
    style: SummarizeStyle
    position: "before_block" | "after_block" | "doc_top" | "doc_bottom"
    blockId?: string
    docId?: string
  }): Promise<void> {
    const label = SUMMARIZE_STYLES.find((s) => s.id === params.style)?.label || "AI 摘要"
    const quotedLines = params.summaryMarkdown
      .trim()
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n")
    const markdown = `> ✨ **${label}**\n>\n${quotedLines}`

    if (params.position === "before_block" && params.blockId && typeof this.kernelApi.insertBlock === "function") {
      const res = await this.kernelApi.insertBlock({
        data: markdown,
        dataType: "markdown",
        nextID: params.blockId,
      })
      if (!res || res.code !== 0) throw new Error(res?.msg || "在块上方插入摘要失败")
      return
    }

    if (params.position === "after_block" && params.blockId && typeof this.kernelApi.insertBlock === "function") {
      const res = await this.kernelApi.insertBlock({
        data: markdown,
        dataType: "markdown",
        previousID: params.blockId,
      })
      if (!res || res.code !== 0) throw new Error(res?.msg || "在块下方插入摘要失败")
      return
    }

    if (params.position === "doc_top" && params.docId && typeof this.kernelApi.prependBlock === "function") {
      const res = await this.kernelApi.prependBlock(params.docId, markdown, "markdown")
      if (!res || res.code !== 0) throw new Error(res?.msg || "在文档开头插入摘要失败")
      return
    }

    const parentId = params.docId || params.blockId
    if (parentId && typeof this.kernelApi.appendBlock === "function") {
      const res = await this.kernelApi.appendBlock(parentId, markdown, "markdown")
      if (!res || res.code !== 0) throw new Error(res?.msg || "追加摘要失败")
      return
    }

    throw new Error("缺少有效的目标块或文档 ID")
  }
}

export default QuickSummarizeService
