/**
 * Incremental Embedding sync coordinator.
 * Ensures every requested document has an up-to-date vector in DocVectorStore,
 * calling SiYuan's built-in Embedding API only for uncached or updated documents.
 */

import { buildDocumentSampleCard } from "../domain/docSampler"
import type { DocBasicInfo, DocVectorRecord } from "../domain/types"
import type DocVectorStore from "../storage/DocVectorStore"
import { isVectorRecordFresh } from "../storage/DocVectorStore"
import type SiyuanAIAdapter from "./SiyuanAIAdapter"

export interface EmbeddingSyncResult {
  records: Map<string, DocVectorRecord>
  total: number
  cacheHits: number
  computed: number
}

export interface EnsureDocVectorsOptions {
  maxParagraphs?: number
  maxChars?: number
  batchSize?: number
  markdownConcurrency?: number
  signal?: AbortSignal
}

export class EmbeddingSyncService {
  private aiAdapter: SiyuanAIAdapter
  private vectorStore: DocVectorStore
  private getDocMarkdown: (docId: string) => Promise<string>

  constructor(params: {
    aiAdapter: SiyuanAIAdapter
    vectorStore: DocVectorStore
    getDocMarkdown: (docId: string) => Promise<string>
  }) {
    this.aiAdapter = params.aiAdapter
    this.vectorStore = params.vectorStore
    this.getDocMarkdown = params.getDocMarkdown
  }

  public async ensureDocVectors(
    docs: DocBasicInfo[],
    options: EnsureDocVectorsOptions = {}
  ): Promise<EmbeddingSyncResult> {
    if (!docs || docs.length === 0) {
      return { records: new Map(), total: 0, cacheHits: 0, computed: 0 }
    }

    // Validate SiYuan Embedding configuration up front
    this.aiAdapter.assertEmbeddingConfigured()
    const status = this.aiAdapter.getStatus()
    const modelFingerprint = status.embeddingModelFingerprint

    const uniqueDocs = Array.from(new Map(docs.map((d) => [d.id, d])).values())
    const docIds = uniqueDocs.map((d) => d.id)
    const cachedMap = await this.vectorStore.getMany(docIds)

    const resultMap = new Map<string, DocVectorRecord>()
    const staleDocs: DocBasicInfo[] = []
    let cacheHits = 0

    for (const doc of uniqueDocs) {
      const updatedHash = doc.updated || ""
      const existing = cachedMap.get(doc.id)
      if (isVectorRecordFresh(existing, updatedHash, modelFingerprint)) {
        resultMap.set(doc.id, existing)
        cacheHits += 1
      } else {
        staleDocs.push(doc)
      }
    }

    if (staleDocs.length === 0) {
      return {
        records: resultMap,
        total: uniqueDocs.length,
        cacheHits,
        computed: 0,
      }
    }

    // Fetch Markdown and build compact sample cards with bounded concurrency
    const concurrency = Math.max(1, Math.min(12, options.markdownConcurrency ?? 6))
    const sampledItems: Array<{
      doc: DocBasicInfo
      sampleText: string
      charCount: number
    }> = new Array(staleDocs.length)

    let cursor = 0
    const worker = async () => {
      while (cursor < staleDocs.length) {
        if (options.signal?.aborted) {
          throw new Error("文档采样已取消")
        }
        const idx = cursor++
        const doc = staleDocs[idx]
        let markdown = ""
        try {
          markdown = await this.getDocMarkdown(doc.id)
        } catch {
          markdown = ""
        }
        const card = buildDocumentSampleCard(
          markdown,
          doc.title,
          options.maxParagraphs ?? 8,
          options.maxChars ?? 1800
        )
        sampledItems[idx] = {
          doc,
          sampleText: card.sampleText || doc.title || "未命名文档",
          charCount: card.charCount,
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, staleDocs.length) }, () => worker()))

    const vectors = await this.aiAdapter.embedTexts(
      sampledItems.map((item) => item.sampleText),
      {
        batchSize: options.batchSize ?? 16,
        signal: options.signal,
      }
    )

    const now = new Date().toISOString()
    const newRecords: DocVectorRecord[] = []

    for (let i = 0; i < sampledItems.length; i++) {
      const { doc, sampleText, charCount } = sampledItems[i]
      const vector = vectors[i]
      if (!vector || vector.length === 0) continue

      const record: DocVectorRecord = {
        docId: doc.id,
        updatedHash: doc.updated || "",
        modelFingerprint,
        title: doc.title,
        box: doc.box || "",
        path: doc.path || "",
        sampleText,
        charCount,
        vector,
        cachedAt: now,
      }
      newRecords.push(record)
      resultMap.set(doc.id, record)
    }

    await this.vectorStore.putMany(newRecords)

    return {
      records: resultMap,
      total: uniqueDocs.length,
      cacheHits,
      computed: newRecords.length,
    }
  }
}

export default EmbeddingSyncService
