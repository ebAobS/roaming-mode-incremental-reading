/**
 * Phase 4B Orchestrator: Surgical Lossless Document Merge & Deduplication Service.
 *
 * Guarantees SiYuan data safety:
 * 1) Dual-channel discovery (Similar/Duplicate groups + Small Fragment consolidation) with atomic-note protection.
 * 2) Pre-merge full Markdown backup to GovernanceStore.
 * 3) Default `lossless_move` engine uses SiYuan native `/api/block/moveBlock` so ALL Block IDs and
 *    external block backlinks `((block-id))` stay 100% intact with zero broken references.
 * 4) Preserves child documents of merged sources by reparenting them onto the host doc.
 * 5) Soft-archives merged source docs into `_已合并文档归档` (state = `done`, out of roaming pool)
 *    instead of destructive physical deletion, leaving a lightweight redirect stub if doc-level backlinks exist.
 */

import { buildDocumentSampleCard, estimateCharCount } from "../domain/docSampler"
import {
  discoverSimilarDocGroups,
  discoverSmallDocProposals,
  makeMergeGroupKey,
  type MergeProposalKind,
} from "../domain/mergeDiscovery"
import { filterDocsByPrivacy } from "../domain/privacyFilter"
import type { AIPrivacyConfig, DocExtendedRow } from "../domain/types"
import type EmbeddingSyncService from "../ai/EmbeddingSyncService"
import type LlmMergeService from "../ai/LlmMergeService"
import type SiyuanAIAdapter from "../ai/SiyuanAIAdapter"
import type GovernanceStore from "../storage/GovernanceStore"
import type SiyuanDocRepository from "../storage/SiyuanDocRepository"
import type { KernelApiLike } from "../storage/SiyuanDocRepository"

export interface MergeProposalDocDetail {
  docId: string
  title: string
  box: string
  path: string
  hpath: string
  priority: number
  charCount: number
  snippet: string
  incomingDocRefs: number
  childDocCount: number
  selected: boolean
}

export interface EnrichedMergeProposal {
  id: string
  groupKey: string
  kind: MergeProposalKind
  relationLabel: "duplicate" | "complementary" | "fragment"
  similarity: number
  reason: string
  docs: MergeProposalDocDetail[]
  suggestedTitles: string[]
}

export type MergeExecutionMode = "lossless_move" | "ai_synthesize"

export interface ExecuteMergePlan {
  orderedDocIds: string[]
  targetTitle: string
  mode: MergeExecutionMode
  insertSectionHeadings?: boolean
  synthesizedMarkdown?: string
  softArchiveSources?: boolean
}

export interface ExecuteMergeResult {
  hostDocId: string
  hostTitle: string
  mergedSourceIds: string[]
  movedBlockCount: number
  reparentedChildDocCount: number
  archivedSourceCount: number
  backupId: string
}

export interface DocumentMergeServiceDeps {
  kernelApi: KernelApiLike
  docRepo: SiyuanDocRepository
  aiAdapter: SiyuanAIAdapter
  embeddingSync: EmbeddingSyncService
  llmMerge: LlmMergeService
  governanceStore: GovernanceStore
}

const generateBackupId = (): string =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `merge-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`

export class DocumentMergeService {
  private kernelApi: KernelApiLike
  private docRepo: SiyuanDocRepository
  private aiAdapter: SiyuanAIAdapter
  private embeddingSync: EmbeddingSyncService
  private llmMerge: LlmMergeService
  private governanceStore: GovernanceStore

  constructor(deps: DocumentMergeServiceDeps) {
    this.kernelApi = deps.kernelApi
    this.docRepo = deps.docRepo
    this.aiAdapter = deps.aiAdapter
    this.embeddingSync = deps.embeddingSync
    this.llmMerge = deps.llmMerge
    this.governanceStore = deps.governanceStore
  }

  /**
   * Scan current filter scope for both Similar/Duplicate doc groups and Small Fragment consolidation proposals.
   */
  public async scanProposals(params: {
    filterCondition: string
    similarityThreshold?: number
    maxSmallCharCount?: number
    maxDocs?: number
    enableLlmEnrich?: boolean
    privacy?: AIPrivacyConfig
    onProgress?: (msg: string) => void
    signal?: AbortSignal
  }): Promise<{
    proposals: EnrichedMergeProposal[]
    totalScanned: number
    privacyExcludedCount: number
    filteredFalsePositives: number
  }> {
    this.aiAdapter.assertEmbeddingConfigured()

    params.onProgress?.("正在扫描筛选域文档与双链结构...")
    const [allDocs, mergeMemory] = await Promise.all([
      this.docRepo.listDocsExtended({
        filterCondition: params.filterCondition,
        excludeVisited: false,
        excludeDone: true,
      }),
      this.governanceStore.getMergeMemory(),
    ])

    const { allowed, excludedCount } = filterDocsByPrivacy(allDocs, params.privacy)
    const activeDocs = allowed.slice(0, params.maxDocs ?? 400)
    if (activeDocs.length < 2) {
      return { proposals: [], totalScanned: activeDocs.length, privacyExcludedCount: excludedCount, filteredFalsePositives: 0 }
    }

    params.onProgress?.(`正在增量同步 ${activeDocs.length} 篇文档的思源 Embedding 向量...`)
    const [syncRes, refEdges] = await Promise.all([
      this.embeddingSync.ensureDocVectors(activeDocs, {
        maxParagraphs: 6,
        signal: params.signal,
      }),
      this.docRepo.getDocumentRefsGraph(new Set(activeDocs.map((d) => d.id))),
    ])

    const vectorMap = new Map<string, Float32Array>()
    const charCountMap = new Map<string, number>()
    for (const [id, rec] of syncRes.records.entries()) {
      vectorMap.set(id, rec.vector)
      charCountMap.set(id, rec.charCount)
    }

    // Count direct child docs locally from paths
    const childDocCounts = new Map<string, number>()
    for (const d of activeDocs) {
      const segs = (d.path || "").replace(/\.sy$/i, "").split("/").filter(Boolean)
      if (segs.length >= 2) {
        const parentId = segs[segs.length - 2]
        childDocCounts.set(parentId, (childDocCounts.get(parentId) || 0) + 1)
      }
    }

    const rejectedSet = new Set(mergeMemory.rejectedGroupKeys)

    // Channel 1: Similar / duplicate groups
    const similarProposals = discoverSimilarDocGroups({
      docs: activeDocs,
      vectors: vectorMap,
      rejectedGroupKeys: rejectedSet,
      similarityThreshold: params.similarityThreshold ?? 0.80,
    })

    const alreadyProposed = new Set<string>(similarProposals.flatMap((p) => p.docIds))

    // Channel 2: Small fragment consolidation
    const smallProposals = discoverSmallDocProposals({
      docs: activeDocs,
      vectors: vectorMap,
      charCounts: charCountMap,
      childDocCounts,
      edges: refEdges,
      rejectedGroupKeys: rejectedSet,
      alreadyProposedDocIds: alreadyProposed,
      maxSmallCharCount: params.maxSmallCharCount ?? 300,
    })

    const rawProposals = [...similarProposals, ...smallProposals]
    if (rawProposals.length === 0) {
      return { proposals: [], totalScanned: activeDocs.length, privacyExcludedCount: excludedCount, filteredFalsePositives: 0 }
    }

    // Inspect incoming doc-level backlinks for all candidate docs
    const allCandIds = Array.from(new Set(rawProposals.flatMap((p) => p.docIds)))
    const incomingRefsMap = await this.docRepo.getIncomingDocRefsCount(allCandIds)
    const docById = new Map(activeDocs.map((d) => [d.id, d]))

    const useLlm = params.enableLlmEnrich !== false && this.aiAdapter.getStatus().hasChatConfig
    const enriched: EnrichedMergeProposal[] = []
    let filteredFalsePositives = 0

    for (let i = 0; i < rawProposals.length; i++) {
      if (params.signal?.aborted) throw new Error("合并提案扫描已取消")
      const raw = rawProposals[i]
      const cards = raw.docIds
        .map((id) => {
          const d = docById.get(id)
          const rec = syncRes.records.get(id)
          if (!d) return null
          return {
            docId: id,
            title: d.title,
            hpath: d.hpath || `/${d.title}`,
            charCount: rec?.charCount ?? 0,
            snippet: (rec?.aiSummary || rec?.sampleText || d.title).replace(/\s+/g, " ").slice(0, 220),
          }
        })
        .filter((c): c is NonNullable<typeof c> => Boolean(c))

      if (cards.length < 2) continue

      let relationLabel: EnrichedMergeProposal["relationLabel"] =
        raw.kind === "duplicate_or_similar" ? "duplicate" : "fragment"
      let orderedIds = [...cards].sort((a, b) => b.charCount - a.charCount).map((c) => c.docId)
      let suggestedTitles = [cards[0].title]
      let reason = raw.reason

      if (useLlm && i < 12) {
        params.onProgress?.(`正在用思源 AI 审查候选提案 ${i + 1}/${Math.min(12, rawProposals.length)}（过滤误报 & 提炼标题）...`)
        try {
          const llmRes = await this.llmMerge.enrichProposal(cards, params.signal)
          if (llmRes.isFalsePositive) {
            filteredFalsePositives += 1
            continue
          }
          relationLabel = llmRes.relationLabel
          orderedIds = llmRes.suggestedOrder
          suggestedTitles = llmRes.suggestedTitles
          reason = llmRes.reason
        } catch {
          // Keep vector-based ordering if LLM call fails
        }
      }

      const cardById = new Map(cards.map((c) => [c.docId, c]))
      const docDetails: MergeProposalDocDetail[] = orderedIds
        .map((id) => {
          const d = docById.get(id)
          const c = cardById.get(id)
          if (!d || !c) return null
          return {
            docId: id,
            title: d.title,
            box: d.box || "",
            path: d.path || "",
            hpath: d.hpath || `/${d.title}`,
            priority: d.priority,
            charCount: c.charCount,
            snippet: c.snippet,
            incomingDocRefs: incomingRefsMap.get(id) || 0,
            childDocCount: childDocCounts.get(id) || 0,
            selected: true,
          }
        })
        .filter((x): x is MergeProposalDocDetail => Boolean(x))

      enriched.push({
        id: raw.id,
        groupKey: raw.groupKey,
        kind: raw.kind,
        relationLabel,
        similarity: raw.similarity,
        reason,
        docs: docDetails,
        suggestedTitles,
      })
    }

    return {
      proposals: enriched,
      totalScanned: activeDocs.length,
      privacyExcludedCount: excludedCount,
      filteredFalsePositives,
    }
  }

  /**
   * Generate an editable AI synthesized draft for Diff preview before executing an `ai_synthesize` merge.
   */
  public async generateDraftForPreview(
    orderedDocIds: string[],
    targetTitle: string,
    signal?: AbortSignal
  ): Promise<string> {
    const basics = await this.docRepo.getDocsBasicInfo(orderedDocIds)
    const byId = new Map(basics.map((b) => [b.id, b]))
    const orderedDocs: Array<{ title: string; markdown: string }> = []

    for (const id of orderedDocIds) {
      const title = byId.get(id)?.title || id
      const md =
        typeof this.kernelApi.getDocMarkdown === "function"
          ? await this.kernelApi.getDocMarkdown(id)
          : ""
      orderedDocs.push({ title, markdown: md })
    }

    return await this.llmMerge.generateSynthesizedDraft({
      orderedDocs,
      targetTitle,
      signal,
    })
  }

  /**
   * Execute a user-approved document merge plan with full backups, block-ID preservation,
   * child-doc reparenting, metadata fusion, and soft archiving.
   */
  public async executeMerge(plan: ExecuteMergePlan): Promise<ExecuteMergeResult> {
    const uniqueOrdered = Array.from(new Set(plan.orderedDocIds)).filter(Boolean)
    if (uniqueOrdered.length < 2) {
      throw new Error("合并操作至少需要选择 2 篇文档")
    }

    const hostDocId = uniqueOrdered[0]
    const sourceIds = uniqueOrdered.slice(1)
    const targetTitle = (plan.targetTitle || "").trim()

    const basics = await this.docRepo.getDocsBasicInfo(uniqueOrdered)
    const infoById = new Map(basics.map((b) => [b.id, b]))
    const hostInfo = infoById.get(hostDocId)
    if (!hostInfo) {
      throw new Error("未找到主宿主文档信息")
    }

    // 1) Pre-merge full Markdown backup for safety
    const backupSources = []
    for (const id of uniqueOrdered) {
      const info = infoById.get(id)
      const md =
        typeof this.kernelApi.getDocMarkdown === "function"
          ? await this.kernelApi.getDocMarkdown(id)
          : ""
      backupSources.push({
        docId: id,
        title: info?.title || id,
        hpath: info?.hpath || "",
        markdown: md,
      })
    }

    const backupId = generateBackupId()
    await this.governanceStore.saveMergeBackup({
      id: backupId,
      createdAt: new Date().toISOString(),
      hostDocId,
      hostTitle: targetTitle || hostInfo.title,
      mode: plan.mode,
      sources: backupSources,
    })

    // 2) Rename host doc if user chose another title or new AI title
    const finalHostTitle = targetTitle || hostInfo.title
    if (
      finalHostTitle !== hostInfo.title &&
      hostInfo.box &&
      hostInfo.path &&
      typeof this.kernelApi.renameDoc === "function"
    ) {
      await this.kernelApi.renameDoc(hostInfo.box, hostInfo.path, finalHostTitle)
    }

    // 3) Perform content merge
    let movedBlockCount = 0

    if (plan.mode === "lossless_move") {
      if (
        typeof this.kernelApi.getChildBlocks !== "function" ||
        typeof this.kernelApi.moveBlock !== "function"
      ) {
        throw new Error("当前内核 API 不支持无损块级移动（getChildBlocks / moveBlock）")
      }

      // Track the last block ID in host document so moved blocks append cleanly in exact order
      const hostChildrenRes = await this.kernelApi.getChildBlocks(hostDocId)
      const hostChildren = Array.isArray(hostChildrenRes?.data) ? (hostChildrenRes.data as any[]) : []
      let tailBlockId = hostChildren.length > 0 ? String(hostChildren[hostChildren.length - 1].id || "") : ""

      for (const srcId of sourceIds) {
        const srcInfo = infoById.get(srcId)
        if (plan.insertSectionHeadings !== false && typeof this.kernelApi.appendBlock === "function") {
          const headingRes = await this.kernelApi.appendBlock(
            hostDocId,
            `## ${srcInfo?.title || "并入内容"}`,
            "markdown"
          )
          const insertedId = this.extractInsertedBlockId(headingRes)
          if (insertedId) {
            tailBlockId = insertedId
          }
        }

        const srcChildrenRes = await this.kernelApi.getChildBlocks(srcId)
        const srcChildren = Array.isArray(srcChildrenRes?.data) ? (srcChildrenRes.data as any[]) : []

        for (const blk of srcChildren) {
          const blkId = String(blk?.id || "")
          if (!blkId) continue
          const moveRes = await this.kernelApi.moveBlock(blkId, tailBlockId, hostDocId)
          if (moveRes && moveRes.code === 0) {
            tailBlockId = blkId
            movedBlockCount += 1
          }
        }
      }
    } else if (plan.mode === "ai_synthesize") {
      const draft = (plan.synthesizedMarkdown || "").trim()
      if (!draft) {
        throw new Error("AI 融稿内容不能为空，请先生成并确认融稿草稿")
      }
      if (typeof this.kernelApi.appendBlock !== "function") {
        throw new Error("当前内核 API 不支持 appendBlock")
      }
      // Append clearly marked synthesized section to host (non-destructive; originals remain backed up & archived)
      const separator = `\n---\n\n> ✨ 以下为合并整理稿（原文已归档至「_已合并文档归档」）\n\n`
      await this.kernelApi.appendBlock(hostDocId, `${separator}${draft}`, "markdown")
      movedBlockCount = 1
    }

    // 4) Fuse priority metadata (host inherits max priority of all merged docs)
    const attrsList = await Promise.all(uniqueOrdered.map((id) => this.docRepo.getDocLifecycleAttrs(id)))
    const maxPriority = Math.max(...attrsList.map((a) => a.priority))
    await this.docRepo.updateDocLifecycleAttrs(hostDocId, {
      priority: maxPriority,
      state: "reading",
    })

    // 5) Reparent any child documents of merged source docs onto the host doc so nothing is orphaned
    let reparentedChildDocCount = 0
    if (typeof this.kernelApi.moveDocsByID === "function") {
      for (const srcId of sourceIds) {
        const srcInfo = infoById.get(srcId)
        if (!srcInfo?.box || !srcInfo?.path) continue
        const childDocIds = await this.docRepo.getDirectChildDocIds(srcId, srcInfo.box, srcInfo.path)
        if (childDocIds.length > 0) {
          await this.kernelApi.moveDocsByID(childDocIds, hostDocId)
          reparentedChildDocCount += childDocIds.length
        }
      }
    }

    // 6) Soft-archive merged source documents (never destructively delete!)
    const incomingRefs = await this.docRepo.getIncomingDocRefsCount(sourceIds)
    let archivedSourceCount = 0
    const softArchive = plan.softArchiveSources !== false

    for (const srcId of sourceIds) {
      const srcInfo = infoById.get(srcId)
      // If external docs link directly to this source doc root ID, leave a clear redirect stub block
      if ((incomingRefs.get(srcId) || 0) > 0 && typeof this.kernelApi.appendBlock === "function") {
        await this.kernelApi.appendBlock(
          srcId,
          `> 🔀 本文档内容已合并至 ((${hostDocId} "${finalHostTitle}"))`,
          "markdown"
        )
      }

      // Mark state = done so it leaves the active roaming pool
      await this.docRepo.updateDocLifecycleAttrs(srcId, { state: "done" })

      if (softArchive && srcInfo?.box && typeof this.kernelApi.moveDocsByID === "function") {
        try {
          const archiveParentId = await this.docRepo.ensureArchiveParentDoc(srcInfo.box)
          if (archiveParentId && archiveParentId !== srcId) {
            await this.kernelApi.moveDocsByID([srcId], archiveParentId)
            archivedSourceCount += 1
          }
        } catch {
          // Even if archive move fails, state=done already protects the roaming pool
        }
      }
    }

    return {
      hostDocId,
      hostTitle: finalHostTitle,
      mergedSourceIds: sourceIds,
      movedBlockCount,
      reparentedChildDocCount,
      archivedSourceCount,
      backupId,
    }
  }

  public async rejectProposal(docIds: string[]): Promise<void> {
    await this.governanceStore.rejectMergeGroup(makeMergeGroupKey(docIds))
  }

  private extractInsertedBlockId(res: any): string {
    try {
      const ops = res?.data?.[0]?.doOperations
      if (Array.isArray(ops) && ops.length > 0 && ops[0]?.id) {
        return String(ops[0].id)
      }
    } catch {
      // ignore
    }
    return ""
  }
}

export default DocumentMergeService
