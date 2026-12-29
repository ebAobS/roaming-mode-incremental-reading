/**
 * Phase 6: Block-Level Grounded RAG Retriever powered strictly by SiYuan Native Embedding
 * (`/api/search/fullTextSearchBlock` method=4 + SiYuan SQL block metadata).
 *
 * Zero TF-IDF, zero local BM25. Guarantees every Vibe Learning answer can cite exact
 * SiYuan block IDs (`[S1]` -> `((blockId "docTitle"))`) and clearly distinguish
 * user-note facts from general external principles.
 */

import { cosineSimilarity } from "../domain/vectorMath"
import type { VibeSourceRef } from "../domain/vibeProtocol"
import type SiyuanAIAdapter from "./SiyuanAIAdapter"
import type SiyuanDocRepository from "../storage/SiyuanDocRepository"
import { escapeSqlLiteral, type KernelApiLike } from "../storage/SiyuanDocRepository"

export interface GroundedBlockRetrieverDeps {
  kernelApi: KernelApiLike
  docRepo: SiyuanDocRepository
  aiAdapter: SiyuanAIAdapter
}

interface RawBlockRow {
  id: string
  root_id: string
  content: string
  hpath: string
  type: string
}

export class GroundedBlockRetriever {
  private kernelApi: KernelApiLike
  private docRepo: SiyuanDocRepository
  private aiAdapter: SiyuanAIAdapter

  constructor(deps: GroundedBlockRetrieverDeps) {
    this.kernelApi = deps.kernelApi
    this.docRepo = deps.docRepo
    this.aiAdapter = deps.aiAdapter
  }

  /**
   * Retrieve Top-K most semantically relevant SiYuan blocks for a query,
   * prioritizing the topic's bound `sourceDocIds` and optionally expanding to the full workspace.
   */
  public async retrieveBlocks(params: {
    query: string
    sourceDocIds: string[]
    allowGlobalSearch?: boolean
    topK?: number
    signal?: AbortSignal
  }): Promise<VibeSourceRef[]> {
    const topK = Math.max(2, Math.min(12, params.topK ?? 7))
    const boundSet = new Set(params.sourceDocIds.filter(Boolean))
    const collected: Array<Omit<VibeSourceRef, "citeId"> & { score: number }> = []
    const seenBlockIds = new Set<string>()

    // 1) Primary channel: SiYuan native Embedding semantic block search (method = 4)
    if (params.query.trim()) {
      try {
        const hits = await this.docRepo.searchSemanticDocs({
          query: params.query,
          pageSize: Math.max(16, topK * 3),
          allowedDocIds: !params.allowGlobalSearch && boundSet.size > 0 ? boundSet : undefined,
        })
        for (const hit of hits) {
          const inBound = boundSet.size === 0 || boundSet.has(hit.docId)
          if (!inBound && !params.allowGlobalSearch) continue
          if (seenBlockIds.has(hit.blockId)) continue
          seenBlockIds.add(hit.blockId)

          const cleanText = (hit.content || "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim()
          if (!cleanText || cleanText.length < 8) continue

          collected.push({
            blockId: hit.blockId,
            docId: hit.docId,
            docTitle: hit.title || "未命名文档",
            hpath: hit.hpath || `/${hit.title || ""}`,
            excerpt: cleanText.slice(0, 320),
            score: hit.score + (inBound && boundSet.size > 0 ? 0.35 : 0),
          })
        }
      } catch {
        // Fallback to direct Embedding rerank of bound source blocks below
      }
    }

    // 2) Secondary channel: Direct block loading from bound `sourceDocIds` + SiYuan Embedding reranking
    // Ensures bound source docs are ALWAYS represented even if semantic index hasn't caught up
    if (boundSet.size > 0 && collected.length < topK) {
      const boundIds = Array.from(boundSet).slice(0, 15)
      const [basics, blocks] = await Promise.all([
        this.docRepo.getDocsBasicInfo(boundIds),
        this.loadSubstantiveBlocks(boundIds, 48),
      ])
      const titleByDoc = new Map(basics.map((b) => [b.id, b.title]))
      const hpathByDoc = new Map(basics.map((b) => [b.id, b.hpath || `/${b.title}`]))

      const unseenBlocks = blocks.filter((b) => !seenBlockIds.has(b.id) && (b.content || "").trim().length >= 16)
      if (unseenBlocks.length > 0) {
        let blockScores: number[] = unseenBlocks.map((_, idx) => Math.max(0.2, 0.7 - idx * 0.015))

        if (params.query.trim() && this.aiAdapter.getStatus().hasEmbeddingConfig) {
          try {
            const texts = [
              params.query.trim().slice(0, 400),
              ...unseenBlocks.slice(0, 24).map((b) => `${titleByDoc.get(b.root_id) || ""}：${b.content.slice(0, 280)}`),
            ]
            const vecs = await this.aiAdapter.embedTexts(texts, { signal: params.signal })
            const qVec = vecs[0]
            blockScores = unseenBlocks.map((_, idx) => {
              const bVec = vecs[idx + 1]
              return qVec && bVec ? Math.max(0, cosineSimilarity(qVec, bVec)) : 0.2
            })
          } catch {
            // Keep positional order if embed call fails
          }
        }

        unseenBlocks.forEach((b, idx) => {
          seenBlockIds.add(b.id)
          collected.push({
            blockId: b.id,
            docId: b.root_id,
            docTitle: titleByDoc.get(b.root_id) || "未命名文档",
            hpath: b.hpath || hpathByDoc.get(b.root_id) || "",
            excerpt: b.content.replace(/\s+/g, " ").trim().slice(0, 320),
            score: (blockScores[idx] ?? 0.25) + 0.25,
          })
        })
      }
    }

    collected.sort((a, b) => b.score - a.score)
    return collected.slice(0, topK).map((item, idx) => ({
      citeId: `S${idx + 1}`,
      blockId: item.blockId,
      docId: item.docId,
      docTitle: item.docTitle,
      hpath: item.hpath,
      excerpt: item.excerpt,
    }))
  }

  /**
   * Load substantive non-empty content blocks from a set of bound SiYuan documents.
   */
  public async loadSubstantiveBlocks(docIds: string[], limit = 60): Promise<RawBlockRow[]> {
    if (!docIds || docIds.length === 0) return []
    const inClause = docIds.map((id) => `'${escapeSqlLiteral(id)}'`).join(",")
    const stmt = `
      SELECT id, root_id, content, hpath, type
      FROM blocks
      WHERE root_id IN (${inClause})
        AND type IN ('p', 'h', 'l', 'i', 'b', 'c', 't')
        AND content IS NOT NULL
        AND length(trim(content)) >= 12
      ORDER BY root_id, created ASC
      LIMIT ${Math.max(10, Math.min(120, limit))}
    `
    const res = await this.kernelApi.sql(stmt)
    if (!res || res.code !== 0 || !Array.isArray(res.data)) return []
    return res.data as RawBlockRow[]
  }
}

export default GroundedBlockRetriever
