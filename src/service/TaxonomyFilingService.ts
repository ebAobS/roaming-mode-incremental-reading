/**
 * Phase 4A Orchestrator: Iterative Human-in-the-Loop Taxonomy Filing Service.
 *
 * Implements the iterative learning loop:
 *   Pick Calibration/Next Batch -> Dynamic Embedding Directory Centroids -> Top-K Path Recall
 *   -> LLM Classification with Rulebook & Few-Shot Memory -> User 3-State Review (Approve / Correct / Reject)
 *   -> Safe `moveDocsByID` Commit + Undo Snapshot -> Memory & Rulebook Evolution -> Next Round.
 */

import { buildDocumentSampleCard } from "../domain/docSampler"
import { filterDocsByPrivacy } from "../domain/privacyFilter"
import {
  buildDirectoryCentroids,
  getParentIdFromDoc,
  isMoveCreatingCycle,
  recallTopCandidateDirectories,
  selectNextFilingBatch,
  selectRelevantExemplars,
} from "../domain/taxonomy"
import type {
  AIPrivacyConfig,
  DirectoryNode,
  DocExtendedRow,
  MoveSnapshotRecord,
  UndoSnapshot,
} from "../domain/types"
import type EmbeddingSyncService from "../ai/EmbeddingSyncService"
import type LlmFilingService from "../ai/LlmFilingService"
import type SiyuanAIAdapter from "../ai/SiyuanAIAdapter"
import type DocVectorStore from "../storage/DocVectorStore"
import type GovernanceStore from "../storage/GovernanceStore"
import type { FilingExemplar } from "../storage/GovernanceStore"
import type SiyuanDocRepository from "../storage/SiyuanDocRepository"
import type UndoSnapshotStore from "../storage/UndoSnapshotStore"
import type { KernelApiLike } from "../storage/SiyuanDocRepository"

export type FilingDecisionAction = "approve" | "correct" | "reject" | "skip"

export interface FilingProposalItem {
  docId: string
  title: string
  box: string
  currentPath: string
  currentHpath: string
  snippet: string
  childDocCount: number
  suggestedTargetId: string
  suggestedTargetHpath: string
  backupTargetId?: string
  backupTargetHpath?: string
  proposedNewPath?: string
  confidence: number
  reason: string
  /** User review decision state */
  action: FilingDecisionAction
  chosenTargetId: string
  approveNewFolder?: boolean
  correctionNote?: string
}

export interface FilingRoundResult {
  roundNumber: number
  totalUnfiled: number
  totalFiled: number
  privacyExcludedCount: number
  proposals: FilingProposalItem[]
  availableTargets: DirectoryNode[]
  rulebook: string[]
}

export interface CommitFilingResult {
  movedCount: number
  approvedCount: number
  correctedCount: number
  rejectedCount: number
  createdFoldersCount: number
  snapshot: UndoSnapshot | null
  remainingUnfiled: number
}

export interface TaxonomyFilingServiceDeps {
  kernelApi: KernelApiLike
  docRepo: SiyuanDocRepository
  aiAdapter: SiyuanAIAdapter
  vectorStore: DocVectorStore
  embeddingSync: EmbeddingSyncService
  llmFiling: LlmFilingService
  governanceStore: GovernanceStore
  undoStore: UndoSnapshotStore
}

const generateId = (): string =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `filing-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`

export class TaxonomyFilingService {
  private kernelApi: KernelApiLike
  private docRepo: SiyuanDocRepository
  private aiAdapter: SiyuanAIAdapter
  private vectorStore: DocVectorStore
  private embeddingSync: EmbeddingSyncService
  private llmFiling: LlmFilingService
  private governanceStore: GovernanceStore
  private undoStore: UndoSnapshotStore

  constructor(deps: TaxonomyFilingServiceDeps) {
    this.kernelApi = deps.kernelApi
    this.docRepo = deps.docRepo
    this.aiAdapter = deps.aiAdapter
    this.vectorStore = deps.vectorStore
    this.embeddingSync = deps.embeddingSync
    this.llmFiling = deps.llmFiling
    this.governanceStore = deps.governanceStore
    this.undoStore = deps.undoStore
  }

  /**
   * Generate one round of AI directory classification proposals using latest centroids & experience memory.
   */
  public async generateNextRound(params: {
    sourceFilterCondition: string
    targetFilterCondition?: string
    batchSize?: number
    maxTargetDepth?: number
    allowNewFolder?: boolean
    roundNumber?: number
    privacy?: AIPrivacyConfig
    onProgress?: (msg: string) => void
    signal?: AbortSignal
  }): Promise<FilingRoundResult> {
    this.aiAdapter.assertEmbeddingConfigured()

    const batchSize = Math.max(4, Math.min(24, params.batchSize ?? 12))
    const maxDepth = Math.max(1, Math.min(6, params.maxTargetDepth ?? 3))
    const roundNumber = params.roundNumber ?? 1

    params.onProgress?.("正在读取目录树骨架与待归类文档...")
    const [sourceDocs, targetSkeleton, memory] = await Promise.all([
      this.docRepo.listDocsExtended({
        filterCondition: params.sourceFilterCondition,
        excludeVisited: false,
        excludeDone: false,
      }),
      this.docRepo.getDirectorySkeleton(params.targetFilterCondition ?? params.sourceFilterCondition, maxDepth),
      this.governanceStore.getFilingMemory(),
    ])

    const { allowed, excludedCount } = filterDocsByPrivacy(sourceDocs, params.privacy)
    const unfiledDocs = allowed.filter((d) => !memory.filedDocs[d.id] && d.state !== "done")
    const totalFiled = Object.keys(memory.filedDocs).length

    if (unfiledDocs.length === 0 || targetSkeleton.length === 0) {
      return {
        roundNumber,
        totalUnfiled: unfiledDocs.length,
        totalFiled,
        privacyExcludedCount: excludedCount,
        proposals: [],
        availableTargets: targetSkeleton,
        rulebook: memory.rulebook,
      }
    }

    // Ensure Embedding vectors for directory skeleton + sample docs + unfiled pool (incremental cache!)
    params.onProgress?.("正在增量同步思源 Embedding 向量并计算目录语义质心...")
    const skeletonDocIds = targetSkeleton.map((n) => n.id)
    const skeletonBasics = await this.docRepo.getDocsBasicInfo(skeletonDocIds)
    const docsToSync = [...skeletonBasics, ...unfiledDocs.slice(0, 200)]
    const syncRes = await this.embeddingSync.ensureDocVectors(docsToSync, {
      maxParagraphs: 5,
      signal: params.signal,
    })

    const vectorMap = new Map<string, Float32Array>()
    for (const [id, rec] of syncRes.records.entries()) {
      vectorMap.set(id, rec.vector)
    }

    // Also load cached vectors for historical exemplars & existing docs inside target directories
    const extraCached = await this.vectorStore.getMany([
      ...memory.exemplars.map((e) => e.docId),
      ...allowed.map((d) => d.id),
    ])
    for (const [id, rec] of extraCached.entries()) {
      if (!vectorMap.has(id)) vectorMap.set(id, rec.vector)
    }

    const dirCentroids = buildDirectoryCentroids({
      skeletonNodes: targetSkeleton,
      allDocs: allowed,
      vectors: vectorMap,
    })

    // Pick diverse calibration/next batch
    const batchDocs = selectNextFilingBatch({
      unfiledDocs,
      vectors: vectorMap,
      batchSize,
      roundNumber,
    })

    // Build per-doc snippets, child-doc counts, candidate directories, and RAG exemplars
    params.onProgress?.(`正在为本轮 ${batchDocs.length} 篇文档初筛候选目录并调用思源 AI 试分类...`)
    const dirById = new Map(targetSkeleton.map((n) => [n.id, n]))
    const childCountMap = new Map<string, number>()
    const llmItems = []

    for (const doc of batchDocs) {
      const childIds = await this.docRepo.getDirectChildDocIds(doc.id, doc.box || "", doc.path || "")
      childCountMap.set(doc.id, childIds.length)

      const cached = syncRes.records.get(doc.id)
      let snippet = cached?.aiSummary || cached?.sampleText || ""
      if (!snippet && typeof this.kernelApi.getDocMarkdown === "function") {
        try {
          const md = await this.kernelApi.getDocMarkdown(doc.id)
          snippet = buildDocumentSampleCard(md, doc.title, 3, 200).sampleText
        } catch {
          snippet = doc.title
        }
      }
      snippet = snippet.replace(/\s+/g, " ").slice(0, 200)

      const rejectedIds = memory.rejectedTargetsByDoc[doc.id] || []
      const candidates = recallTopCandidateDirectories({
        doc,
        docVector: vectorMap.get(doc.id),
        directoryCentroids: dirCentroids,
        rejectedTargetIds: rejectedIds,
        topK: 8,
      })

      if (candidates.length === 0) continue

      const relevantExemplars = selectRelevantExemplars({
        docVector: vectorMap.get(doc.id),
        exemplars: memory.exemplars,
        vectors: vectorMap,
        topK: 4,
      })

      llmItems.push({
        docId: doc.id,
        title: doc.title,
        currentPath: doc.hpath || "/",
        snippet,
        candidates,
        relevantExemplars,
        rejectedTargetPaths: rejectedIds.map((id) => dirById.get(id)?.hpath || id),
      })
    }

    const llmSuggestions = this.aiAdapter.getStatus().hasChatConfig
      ? await this.llmFiling.classifyBatch({
          items: llmItems,
          rulebook: memory.rulebook,
          allowNewFolder: params.allowNewFolder === true,
          signal: params.signal,
        })
      : new Map()

    const docById = new Map(batchDocs.map((d) => [d.id, d]))
    const proposals: FilingProposalItem[] = []

    for (const item of llmItems) {
      const doc = docById.get(item.docId)
      if (!doc) continue
      const sug = llmSuggestions.get(item.docId)
      const topCand = item.candidates[0]
      const targetId = sug?.targetId || topCand.node.id
      const targetNode = dirById.get(targetId) || topCand.node
      const backupId = sug?.backupTargetId || item.candidates[1]?.node.id
      const backupNode = backupId ? dirById.get(backupId) : undefined
      const confidence = sug?.confidence ?? Math.min(0.9, Math.max(0.4, topCand.similarity))

      proposals.push({
        docId: doc.id,
        title: doc.title,
        box: doc.box || "",
        currentPath: doc.path || "",
        currentHpath: doc.hpath || `/${doc.title}`,
        snippet: item.snippet,
        childDocCount: childCountMap.get(doc.id) || 0,
        suggestedTargetId: targetNode.id,
        suggestedTargetHpath: targetNode.hpath || `/${targetNode.title}`,
        backupTargetId: backupNode?.id,
        backupTargetHpath: backupNode ? backupNode.hpath || `/${backupNode.title}` : undefined,
        proposedNewPath: sug?.proposedNewPath,
        confidence,
        reason: sug?.reason || `与目标目录语义质心相似度 ${(topCand.similarity * 100).toFixed(0)}%`,
        action: confidence >= 0.78 ? "approve" : "skip",
        chosenTargetId: targetNode.id,
        approveNewFolder: false,
      })
    }

    proposals.sort((a, b) => b.confidence - a.confidence)
    return {
      roundNumber,
      totalUnfiled: unfiledDocs.length,
      totalFiled,
      privacyExcludedCount: excludedCount,
      proposals,
      availableTargets: targetSkeleton,
      rulebook: memory.rulebook,
    }
  }

  /**
   * Commit user's 3-state review decisions:
   * - Approve / Correct: safely move docs via `/api/filetree/moveDocsByID`, record UndoSnapshot, learn exemplars.
   * - Reject: blacklist the suggested path for that doc so the next round won't repeat the same mistake.
   */
  public async commitReviewRound(params: {
    proposals: FilingProposalItem[]
    availableTargets: DirectoryNode[]
    roundNumber: number
  }): Promise<CommitFilingResult> {
    if (typeof this.kernelApi.moveDocsByID !== "function") {
      throw new Error("当前内核 API 不支持 moveDocsByID")
    }

    const targetById = new Map(params.availableTargets.map((t) => [t.id, t]))
    const moveRecords: MoveSnapshotRecord[] = []
    const exemplars: FilingExemplar[] = []
    const rejectedPairs: Array<{ docId: string; targetId: string }> = []
    const filedDocs: Array<{ docId: string; parentId: string }> = []

    let approvedCount = 0
    let correctedCount = 0
    let rejectedCount = 0
    let createdFoldersCount = 0
    const createdFolderIdByPath = new Map<string, string>()

    const now = new Date().toISOString()

    for (const item of params.proposals) {
      if (item.action === "skip") continue

      if (item.action === "reject") {
        rejectedPairs.push({ docId: item.docId, targetId: item.suggestedTargetId })
        rejectedCount += 1
        continue
      }

      let finalTargetId = item.action === "correct" ? item.chosenTargetId : item.suggestedTargetId
      let finalTargetHpath =
        targetById.get(finalTargetId)?.hpath ||
        (finalTargetId === item.suggestedTargetId ? item.suggestedTargetHpath : finalTargetId)

      // Optional: create user-approved new folder path before moving
      if (
        item.action === "approve" &&
        item.approveNewFolder &&
        item.proposedNewPath &&
        typeof this.kernelApi.createDocWithMd === "function"
      ) {
        const cleanPath = item.proposedNewPath.startsWith("/")
          ? item.proposedNewPath
          : `/${item.proposedNewPath}`
        const targetBox = targetById.get(finalTargetId)?.box || item.box
        if (targetBox) {
          const cacheKey = `${targetBox}::${cleanPath}`
          let newFolderId = createdFolderIdByPath.get(cacheKey)
          if (!newFolderId) {
            const createRes = await this.kernelApi.createDocWithMd(targetBox, cleanPath, "")
            if (createRes && createRes.code === 0 && typeof createRes.data === "string" && createRes.data) {
              newFolderId = createRes.data
              createdFolderIdByPath.set(cacheKey, newFolderId)
              createdFoldersCount += 1
            }
          }
          if (newFolderId) {
            finalTargetId = newFolderId
            finalTargetHpath = cleanPath
          }
        }
      }

      const targetNode = targetById.get(finalTargetId)
      if (
        targetNode &&
        isMoveCreatingCycle({
          sourceDocId: item.docId,
          sourcePath: item.currentPath,
          targetNodeId: targetNode.id,
          targetPath: targetNode.path,
        })
      ) {
        continue
      }

      const fromParentId = getParentIdFromDoc({ box: item.box, path: item.currentPath })
      const moveRes = await this.kernelApi.moveDocsByID([item.docId], finalTargetId)
      if (!moveRes || moveRes.code !== 0) {
        throw new Error(`移动文档《${item.title}》失败: ${moveRes?.msg || "未知错误"}`)
      }

      moveRecords.push({
        docId: item.docId,
        title: item.title,
        fromPath: item.currentPath,
        fromParentId,
        toParentId: finalTargetId,
      })
      filedDocs.push({ docId: item.docId, parentId: finalTargetId })

      const isCorrected = item.action === "correct" && finalTargetId !== item.suggestedTargetId
      if (isCorrected) {
        correctedCount += 1
      } else {
        approvedCount += 1
      }

      exemplars.push({
        docId: item.docId,
        docTitle: item.title,
        docSnippet: item.snippet.slice(0, 100),
        suggestedTargetId: item.suggestedTargetId,
        suggestedTargetPath: item.suggestedTargetHpath,
        actualTargetId: finalTargetId,
        actualTargetPath: finalTargetHpath,
        kind: isCorrected ? "corrected" : "approved",
        note: item.correctionNote?.trim() || undefined,
        timestamp: now,
      })
    }

    let snapshot: UndoSnapshot | null = null
    if (moveRecords.length > 0) {
      snapshot = {
        id: generateId(),
        source: "taxonomy_filing",
        description: `目录树归类第 ${params.roundNumber} 轮（移动 ${moveRecords.length} 篇文档）`,
        createdAt: now,
        moveEntries: moveRecords,
      }
      await this.undoStore.push(snapshot)
    }

    await this.governanceStore.recordFilingDecisions({
      exemplars,
      rejectedPairs,
      filedDocs,
    })

    const updatedMemory = await this.governanceStore.getFilingMemory()
    return {
      movedCount: moveRecords.length,
      approvedCount,
      correctedCount,
      rejectedCount,
      createdFoldersCount,
      snapshot,
      remainingUnfiled: Math.max(0, params.proposals.length - moveRecords.length),
    }
  }

  /**
   * One-click rollback of an entire taxonomy filing round back to original parent locations.
   */
  public async undoFilingSnapshot(snapshotId: string): Promise<{ restoredCount: number; snapshot: UndoSnapshot }> {
    const snapshot = await this.undoStore.get(snapshotId)
    if (!snapshot || !snapshot.moveEntries || snapshot.moveEntries.length === 0) {
      throw new Error("未找到可撤销的目录移动快照")
    }
    if (typeof this.kernelApi.moveDocsByID !== "function") {
      throw new Error("当前内核 API 不支持 moveDocsByID")
    }

    let restoredCount = 0
    const restoredIds: string[] = []
    for (const rec of [...snapshot.moveEntries].reverse()) {
      if (!rec.fromParentId) continue
      const res = await this.kernelApi.moveDocsByID([rec.docId], rec.fromParentId)
      if (res && res.code === 0) {
        restoredCount += 1
        restoredIds.push(rec.docId)
      }
    }

    await this.governanceStore.unmarkFiledDocs(restoredIds)
    await this.undoStore.remove(snapshotId)
    return { restoredCount, snapshot }
  }

  public async induceAndSaveRulebook(signal?: AbortSignal): Promise<string[]> {
    const memory = await this.governanceStore.getFilingMemory()
    if (memory.exemplars.length === 0) {
      return memory.rulebook
    }
    const rules = await this.llmFiling.induceFilingRules({
      exemplars: memory.exemplars,
      existingRulebook: memory.rulebook,
      signal,
    })
    return await this.governanceStore.saveFilingRulebook(rules)
  }

  public async saveRulebook(rules: string[]): Promise<string[]> {
    return await this.governanceStore.saveFilingRulebook(rules)
  }
}

export default TaxonomyFilingService
