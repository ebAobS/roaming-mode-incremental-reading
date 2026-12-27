/**
 * LLM service for Phase 4A: Iterative Human-in-the-Loop Taxonomy Filing.
 * Injects per-document top-K candidate directories, RAG-retrieved historical exemplars,
 * rejected-path blacklists, and the user's editable Filing Rulebook.
 */

import type { DirectoryCandidateMatch } from "../domain/taxonomy"
import type { FilingExemplar } from "../storage/GovernanceStore"
import type SiyuanAIAdapter from "./SiyuanAIAdapter"
import { parseLlmJson } from "./llmJsonUtil"

export interface FilingLlmInputItem {
  docId: string
  title: string
  currentPath: string
  snippet: string
  candidates: DirectoryCandidateMatch[]
  relevantExemplars: FilingExemplar[]
  rejectedTargetPaths: string[]
}

export interface FilingLlmSuggestion {
  docId: string
  targetId: string
  backupTargetId?: string
  proposedNewPath?: string
  confidence: number
  reason: string
}

export class LlmFilingService {
  private aiAdapter: SiyuanAIAdapter

  constructor(aiAdapter: SiyuanAIAdapter) {
    this.aiAdapter = aiAdapter
  }

  /**
   * Ask SiYuan's built-in Chat LLM to classify a batch of documents into their best target paths.
   */
  public async classifyBatch(params: {
    items: FilingLlmInputItem[]
    rulebook: string[]
    allowNewFolder: boolean
    signal?: AbortSignal
  }): Promise<Map<string, FilingLlmSuggestion>> {
    const resultMap = new Map<string, FilingLlmSuggestion>()
    if (!params.items || params.items.length === 0) return resultMap

    // Process in chunks of 6 documents so each prompt remains sharp and high-precision
    const chunkSize = 6
    for (let i = 0; i < params.items.length; i += chunkSize) {
      if (params.signal?.aborted) throw new Error("目录归类已取消")
      const chunk = params.items.slice(i, i + chunkSize)

      const rulesSection =
        params.rulebook.length > 0
          ? `【用户个人分类准则（必须严格优先遵守）】\n${params.rulebook.map((r, idx) => `${idx + 1}. ${r}`).join("\n")}`
          : "【用户个人分类准则】暂无显式规则，请优先尊重现有目录树结构与同类已有文档归属。"

      // Collect deduplicated relevant exemplars across chunk
      const exemplarMap = new Map<string, FilingExemplar>()
      for (const item of chunk) {
        for (const ex of item.relevantExemplars) {
          exemplarMap.set(`${ex.docId}:${ex.actualTargetId}`, ex)
        }
      }
      const exemplarLines = Array.from(exemplarMap.values())
        .slice(0, 8)
        .map((ex) =>
          ex.kind === "corrected"
            ? `- [用户纠偏] 《${ex.docTitle}》不要分去「${ex.suggestedTargetPath}」，正确归入「${ex.actualTargetPath}」${ex.note ? `（备注：${ex.note}）` : ""}`
            : `- [用户认可] 《${ex.docTitle}》归入「${ex.actualTargetPath}」`
        )
        .join("\n")

      const exemplarsSection = exemplarLines
        ? `【历史审核经验（Few-Shot 参考）】\n${exemplarLines}`
        : ""

      const itemsSection = chunk
        .map((item) => {
          const candStr = item.candidates
            .map(
              (c) =>
                `    * targetId="${c.node.id}" | 路径: ${c.node.hpath || c.node.title} | 质心相似度: ${(c.similarity * 100).toFixed(0)}%${c.sampleChildTitles.length > 0 ? ` | 已有子文档: ${c.sampleChildTitles.slice(0, 3).join("、")}` : ""}`
            )
            .join("\n")
          const rejStr =
            item.rejectedTargetPaths.length > 0
              ? `\n  禁止推荐以下已拒绝路径：${item.rejectedTargetPaths.join("、")}`
              : ""
          return (
            `- docId="${item.docId}" | 标题: 《${item.title}》 | 当前路径: ${item.currentPath || "/"}\n` +
            `  内容摘要: ${item.snippet}${rejStr}\n` +
            `  候选目标目录：\n${candStr}`
          )
        })
        .join("\n\n")

      const newFolderRule = params.allowNewFolder
        ? "仅当所有候选目录都明显格格不入时，可填 proposedNewPath（如 \"/技术/新建专题\"）并将 targetId 设为最接近的父目录 targetId；否则 proposedNewPath 留空。"
        : "严格模式：必须从该文档给定的候选 targetId 中选择，禁止提议新建目录（proposedNewPath 必须为空）。"

      const raw = await this.aiAdapter.chatCompletion(
        [
          {
            role: "system",
            content:
              "你是思源笔记目录树智能归类专家。请结合用户的个人分类准则、历史纠偏经验和每个目录的已有子文档风格，为每篇待归类文档选择最贴切的目标目录。\n" +
              `${newFolderRule}\n` +
              "严格返回 JSON：{\"results\":[{\"docId\":\"...\",\"targetId\":\"...\",\"backupTargetId\":\"...\",\"proposedNewPath\":\"\",\"confidence\":0.85,\"reason\":\"12~22字中文理由\"}]}。",
          },
          {
            role: "user",
            content: `${rulesSection}\n\n${exemplarsSection}\n\n【本轮待分类文档】\n${itemsSection}`,
          },
        ],
        { temperature: 0.15, responseFormatJson: true, signal: params.signal }
      )

      const parsed = parseLlmJson<{ results?: Array<Record<string, any>> }>(raw)
      for (const row of parsed.results || []) {
        const docId = String(row.docId || "")
        const item = chunk.find((c) => c.docId === docId)
        if (!item) continue

        const validCandIds = new Set(item.candidates.map((c) => c.node.id))
        let targetId = String(row.targetId || "")
        if (!validCandIds.has(targetId) && item.candidates.length > 0) {
          targetId = item.candidates[0].node.id
        }
        const backupRaw = String(row.backupTargetId || "")
        const backupTargetId =
          validCandIds.has(backupRaw) && backupRaw !== targetId
            ? backupRaw
            : item.candidates.find((c) => c.node.id !== targetId)?.node.id

        const conf = Math.max(0.1, Math.min(1, Number(row.confidence) || 0.7))
        const proposedNewPath = params.allowNewFolder ? String(row.proposedNewPath || "").trim() : ""

        resultMap.set(docId, {
          docId,
          targetId,
          backupTargetId,
          proposedNewPath: proposedNewPath || undefined,
          confidence: conf,
          reason: String(row.reason || "与目标目录主题一致").trim(),
        })
      }
    }

    return resultMap
  }

  /**
   * Distill accumulated human approvals & corrections into 3..8 concise, user-editable filing rules.
   */
  public async induceFilingRules(params: {
    exemplars: FilingExemplar[]
    existingRulebook: string[]
    signal?: AbortSignal
  }): Promise<string[]> {
    if (!params.exemplars || params.exemplars.length === 0) {
      return params.existingRulebook
    }

    const sampleLines = params.exemplars
      .slice(0, 30)
      .map((ex) =>
        ex.kind === "corrected"
          ? `- [纠偏] 《${ex.docTitle}》: AI建议「${ex.suggestedTargetPath}」 -> 用户改到「${ex.actualTargetPath}」${ex.note ? `（${ex.note}）` : ""}`
          : `- [认可] 《${ex.docTitle}》 -> 「${ex.actualTargetPath}」`
      )
      .join("\n")

    const existing =
      params.existingRulebook.length > 0
        ? `当前已有准则：\n${params.existingRulebook.map((r, i) => `${i + 1}. ${r}`).join("\n")}`
        : "当前尚无已有准则。"

    const raw = await this.aiAdapter.chatCompletion(
      [
        {
          role: "system",
          content:
            "你是知识库分类规律提炼专家。请根据用户的历史归类认可与纠偏记录，总结出 3~8 条清晰、具体、不重复的「个人目录归类准则」。严格返回 JSON：{\"rules\":[\"准则1\",\"准则2\",...]}。",
        },
        {
          role: "user",
          content: `${existing}\n\n历史审核样本：\n${sampleLines}\n\n请提炼更新后的分类准则列表。`,
        },
      ],
      { temperature: 0.2, responseFormatJson: true, signal: params.signal }
    )

    const parsed = parseLlmJson<{ rules?: string[] }>(raw)
    if (!Array.isArray(parsed.rules)) {
      return params.existingRulebook
    }
    return parsed.rules.map((r) => String(r).trim()).filter(Boolean).slice(0, 10)
  }
}

export default LlmFilingService
