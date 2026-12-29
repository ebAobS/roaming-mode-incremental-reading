/**
 * Phase 8: Review-and-Edit Native SiYuan Riff Flashcard Studio Service.
 *
 * Bridges incremental reading & Vibe Learning to SiYuan's native Riff spaced repetition engine:
 * 1) Reads/creates native Riff decks (`/api/riff/getRiffDecks`, `/api/riff/createRiffDeck`).
 * 2) Generates Skill-aligned atomic flashcard drafts across 4 scopes (Vibe, selection, doc, filter scope).
 * 3) After human review & inline editing, writes clean native blocks (`appendBlock`) and registers
 *    every card via `/api/riff/addRiffCards`.
 * 4) Emits graduation readiness back to source documents (completing the capture -> learn -> flashcard -> archive loop).
 */

import {
  buildSiyuanFlashcardMarkdown,
  extractCreatedBlockIdFromAppend,
  type FlashcardDraft,
  type FlashcardType,
} from "../domain/flashcardBuilder"
import type { RiffDeckInfo } from "../domain/types"
import type LlmFlashcardService from "../ai/LlmFlashcardService"
import type ReadingProfileService from "../ai/ReadingProfileService"
import type SiyuanDocRepository from "../storage/SiyuanDocRepository"
import type { KernelApiLike } from "../storage/SiyuanDocRepository"

export interface FlashcardStudioServiceDeps {
  kernelApi: KernelApiLike
  docRepo: SiyuanDocRepository
  profileService: ReadingProfileService
  llmFlashcard: LlmFlashcardService
}

export interface CommitFlashcardsResult {
  createdCardCount: number
  targetDocId: string
  deckId: string
  blockIds: string[]
}

export class FlashcardStudioService {
  private kernelApi: KernelApiLike
  private docRepo: SiyuanDocRepository
  private profileService: ReadingProfileService
  private llmFlashcard: LlmFlashcardService

  constructor(deps: FlashcardStudioServiceDeps) {
    this.kernelApi = deps.kernelApi
    this.docRepo = deps.docRepo
    this.profileService = deps.profileService
    this.llmFlashcard = deps.llmFlashcard
  }

  public async listDecks(): Promise<RiffDeckInfo[]> {
    if (typeof this.kernelApi.getRiffDecks !== "function") return []
    const res = await this.kernelApi.getRiffDecks()
    if (!res || res.code !== 0 || !Array.isArray(res.data)) return []
    return (res.data as any[])
      .filter((d) => d && typeof d.id === "string")
      .map((d) => ({
        id: d.id,
        name: String(d.name || d.id),
        size: Number(d.size) || 0,
        created: d.created,
        updated: d.updated,
      }))
  }

  public async createDeck(name: string): Promise<RiffDeckInfo> {
    const clean = name.trim()
    if (!clean) throw new Error("卡包名称不能为空")
    if (typeof this.kernelApi.createRiffDeck !== "function") {
      throw new Error("当前内核 API 不支持 createRiffDeck")
    }
    const res = await this.kernelApi.createRiffDeck(clean)
    if (!res || res.code !== 0) {
      throw new Error(res?.msg || "创建思源闪卡卡包失败")
    }
    const deck = (res.data as any)?.deck || res.data
    return {
      id: String(deck?.id || ""),
      name: String(deck?.name || clean),
      size: Number(deck?.size) || 0,
    }
  }

  /**
   * Generate editable flashcard drafts from text, a single doc, or a batch of scope docIds.
   */
  public async generateDrafts(params: {
    sourceText?: string
    sourceDocIds?: string[]
    sourceBlockId?: string
    topicTitle?: string
    count?: number
    preferredType?: FlashcardType | "mixed"
    signal?: AbortSignal
  }): Promise<FlashcardDraft[]> {
    const skill = await this.profileService.loadLearnerSkill()
    let combinedText = (params.sourceText || "").trim()
    let primaryDocId = params.sourceDocIds?.[0]
    let primaryDocTitle = params.topicTitle || ""

    if (!combinedText && params.sourceDocIds && params.sourceDocIds.length > 0) {
      const targetIds = params.sourceDocIds.slice(0, 8)
      const basics = await this.docRepo.getDocsBasicInfo(targetIds)
      const titleMap = new Map(basics.map((b) => [b.id, b.title]))
      primaryDocId = targetIds[0]
      primaryDocTitle = primaryDocTitle || titleMap.get(primaryDocId) || ""

      const chunks: string[] = []
      for (const id of targetIds) {
        if (typeof this.kernelApi.getDocMarkdown === "function") {
          try {
            const md = await this.kernelApi.getDocMarkdown(id)
            if (md.trim()) {
              chunks.push(`### 《${titleMap.get(id) || id}》\n${md.slice(0, 1400)}`)
            }
          } catch {
            // Skip unreadable doc
          }
        }
      }
      combinedText = chunks.join("\n\n")
    }

    if (!combinedText) {
      throw new Error("未提取到可用于制作闪卡的文本内容")
    }

    return await this.llmFlashcard.generateDrafts({
      sourceText: combinedText,
      topicTitle: params.topicTitle || primaryDocTitle,
      sourceDocId: primaryDocId,
      sourceDocTitle: primaryDocTitle,
      sourceBlockId: params.sourceBlockId,
      count: params.count,
      preferredType: params.preferredType,
      skill,
      signal: params.signal,
    })
  }

  /**
   * Commit user-reviewed & edited flashcards into SiYuan as native Riff cards.
   */
  public async commitApprovedCards(params: {
    cards: FlashcardDraft[]
    deckId: string
    destinationMode: "deck_doc" | "append_source_doc"
    targetDocId?: string
    targetNotebookId?: string
    targetDocPath?: string
    markSourceDocsSaturated?: boolean
    sourceDocIds?: string[]
  }): Promise<CommitFlashcardsResult> {
    const selected = params.cards.filter((c) => c.selected && c.front.trim())
    if (selected.length === 0) {
      throw new Error("请至少勾选 1 张有效闪卡")
    }
    if (!params.deckId) {
      throw new Error("请先选择一个思源闪卡卡包")
    }
    if (typeof this.kernelApi.appendBlock !== "function" || typeof this.kernelApi.addRiffCards !== "function") {
      throw new Error("当前内核 API 不支持 appendBlock 或 addRiffCards")
    }

    let destinationDocId = params.targetDocId || ""

    if (params.destinationMode === "deck_doc" && !destinationDocId) {
      if (!params.targetNotebookId || typeof this.kernelApi.createDocWithMd !== "function") {
        throw new Error("创建闪卡存放文档需要提供目标笔记本 ID")
      }
      const docPath = (params.targetDocPath || "/_AI闪卡库/闪卡合集").trim()
      const createRes = await this.kernelApi.createDocWithMd(
        params.targetNotebookId,
        docPath.startsWith("/") ? docPath : `/${docPath}`,
        `> 🃏 本页闪卡由渐进阅读 & Vibe Learning 审核制卡生成`
      )
      if (!createRes || createRes.code !== 0 || typeof createRes.data !== "string") {
        throw new Error(createRes?.msg || "创建闪卡存放文档失败")
      }
      destinationDocId = createRes.data
    }

    if (!destinationDocId) {
      throw new Error("未指定有效的闪卡写入目标文档")
    }

    // Add a clean section heading before appending cards
    await this.kernelApi.appendBlock(
      destinationDocId,
      `## 🃏 闪卡沉淀（${new Date().toLocaleDateString()}）`,
      "markdown"
    )

    const createdBlockIds: string[] = []
    for (const card of selected) {
      const md = buildSiyuanFlashcardMarkdown(card)
      const appRes = await this.kernelApi.appendBlock(destinationDocId, md, "markdown")
      const blkId = extractCreatedBlockIdFromAppend(appRes)
      if (blkId) {
        createdBlockIds.push(blkId)
      }
    }

    if (createdBlockIds.length === 0) {
      throw new Error("写入闪卡块失败，未能获取新块 ID")
    }

    const riffRes = await this.kernelApi.addRiffCards(params.deckId, createdBlockIds)
    if (!riffRes || riffRes.code !== 0) {
      throw new Error(riffRes?.msg || "注册思源原生 Riff 闪卡失败")
    }

    // Optionally mark source documents as having reached flashcard saturation
    if (params.markSourceDocsSaturated && params.sourceDocIds && params.sourceDocIds.length > 0) {
      for (const srcId of Array.from(new Set(params.sourceDocIds)).slice(0, 12)) {
        try {
          const attrs = await this.docRepo.getDocLifecycleAttrs(srcId)
          await this.docRepo.updateDocLifecycleAttrs(srcId, {
            meta: {
              ...attrs.meta,
              deepReadCount: Math.max(attrs.meta.deepReadCount || 0, 4),
            },
          })
        } catch {
          // Non-fatal
        }
      }
    }

    return {
      createdCardCount: createdBlockIds.length,
      targetDocId: destinationDocId,
      deckId: params.deckId,
      blockIds: createdBlockIds,
    }
  }
}

export default FlashcardStudioService
