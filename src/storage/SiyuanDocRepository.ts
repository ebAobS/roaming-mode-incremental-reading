/**
 * High-performance SiYuan data access repository.
 * Replaces N+1 HTTP getBlockAttrs calls with batched SQL LEFT JOIN queries,
 * and encapsulates SiYuan native semantic search (method=4), refs graph, and directory skeleton.
 */

import type { SiyuanData } from "../api/base-api"
import type {
  DirectoryNode,
  DocBasicInfo,
  DocExtendedRow,
  DocLifecycleState,
  DocPriorityMeta,
  DocPriorityRow,
  DocRefEdge,
  SemanticSearchHit,
} from "../domain/types"
import {
  parseLifecycleState,
  parsePriorityMeta,
  serializePriorityMeta,
} from "../domain/lifecycle"

export const REPO_DEFAULT_PRIORITY = 5.0
export const REPO_MIN_PRIORITY = 0
export const REPO_MAX_PRIORITY = 10

export interface KernelApiLike {
  sql(stmt: string): Promise<SiyuanData>
  getDocMarkdown?(docId: string): Promise<string>
  getBlockAttrs?(blockId: string): Promise<SiyuanData>
  setBlockAttrs?(blockId: string, attrs: Record<string, string>): Promise<SiyuanData>
  moveDocsByID?(fromIDs: string[], toID: string): Promise<SiyuanData>
  createDocWithMd?(notebook: string, path: string, markdown: string): Promise<SiyuanData>
  renameDoc?(notebook: string, path: string, title: string): Promise<SiyuanData>
  getChildBlocks?(id: string): Promise<SiyuanData>
  appendBlock?(parentID: string, data: string, dataType?: "markdown" | "dom"): Promise<SiyuanData>
  prependBlock?(parentID: string, data: string, dataType?: "markdown" | "dom"): Promise<SiyuanData>
  insertBlock?(params: {
    data: string
    dataType?: "markdown" | "dom"
    previousID?: string
    nextID?: string
    parentID?: string
  }): Promise<SiyuanData>
  moveBlock?(id: string, previousID: string, parentID: string): Promise<SiyuanData>
  uploadAsset?(params: {
    fileName: string
    content: string | Blob
    mimeType?: string
    assetsDirPath?: string
  }): Promise<SiyuanData>
  getRiffDecks?(): Promise<SiyuanData>
  createRiffDeck?(name: string): Promise<SiyuanData>
  addRiffCards?(deckID: string, blockIDs: string[]): Promise<SiyuanData>
  removeRiffCards?(deckID: string, blockIDs: string[]): Promise<SiyuanData>
  fullTextSearchBlock?(params: {
    query: string
    method?: number
    types?: Record<string, boolean>
    paths?: string[]
    boxes?: string[]
    groupBy?: number
    orderBy?: number
    page?: number
    pageSize?: number
  }): Promise<SiyuanData>
  forwardProxy?(params: {
    url: string
    method?: string
    timeout?: number
    contentType?: string
    headers?: Array<Record<string, string>>
    payload?: string | object
  }): Promise<SiyuanData>
}

export const escapeSqlLiteral = (value: string): string => {
  return String(value).replace(/'/g, "''")
}

export const extractDocTitleFromContent = (rawContent?: string): string => {
  if (!rawContent || rawContent.trim().length === 0) {
    return "未命名文档"
  }
  const titleMatch = rawContent.match(/^#+\s+(.+)$/m)
  if (titleMatch && titleMatch[1]) {
    return titleMatch[1].trim()
  }
  const trimmed = rawContent.trim()
  return trimmed.length > 30 ? `${trimmed.substring(0, 30)}...` : trimmed
}

export const parsePriorityRawValue = (
  rawValue: unknown
): { value: number; needsRepair: boolean } | null => {
  if (rawValue === undefined || rawValue === null) {
    return null
  }
  const trimmed = String(rawValue).trim()
  if (trimmed === "") {
    return null
  }
  const parsed = parseFloat(trimmed)
  if (!Number.isFinite(parsed)) {
    return null
  }
  const clamped = Math.max(REPO_MIN_PRIORITY, Math.min(REPO_MAX_PRIORITY, parsed))
  return {
    value: clamped,
    needsRepair: clamped !== parsed,
  }
}

export const applyTableAlias = (condition: string, alias: string): string => {
  if (!condition || !alias) return condition
  return condition.replace(/\b(box|id|path)\b/g, (match, _p1, offset, full) => {
    const before = full[offset - 1]
    if (before === ".") return match
    return `${alias}.${match}`
  })
}

export class SiyuanDocRepository {
  private kernelApi: KernelApiLike

  constructor(kernelApi: KernelApiLike) {
    this.kernelApi = kernelApi
  }

  /**
   * Batch read custom-priority for a list of docIds via SQL IN queries.
   * Returns null if SQL query fails so caller can fall back safely.
   */
  public async batchGetPrioritiesBySql(
    docIds: string[],
    chunkSize = 400
  ): Promise<Array<{ docId: string; priority: number; needsRepair: boolean }> | null> {
    if (!docIds || docIds.length === 0) {
      return []
    }

    const rawMap = new Map<string, string>()

    for (let i = 0; i < docIds.length; i += chunkSize) {
      const chunk = docIds.slice(i, i + chunkSize)
      const inClause = chunk.map((id) => `'${escapeSqlLiteral(id)}'`).join(",")
      const sql = `
        SELECT block_id, value
        FROM attributes
        WHERE name = 'custom-priority'
        AND block_id IN (${inClause})
      `
      const res = await this.kernelApi.sql(sql)
      if (!res || res.code !== 0) {
        return null
      }
      const rows = Array.isArray(res.data) ? (res.data as Array<{ block_id?: string; value?: string }>) : []
      for (const row of rows) {
        if (row?.block_id) {
          rawMap.set(row.block_id, row.value ?? "")
        }
      }
    }

    return docIds.map((docId) => {
      const parsed = parsePriorityRawValue(rawMap.get(docId))
      if (!parsed) {
        return { docId, priority: REPO_DEFAULT_PRIORITY, needsRepair: true }
      }
      return { docId, priority: parsed.value, needsRepair: parsed.needsRepair }
    })
  }

  /**
   * Single-pass paginated SQL LEFT JOIN query returning documents along with
   * their custom-priority values and core metadata.
   */
  public async listDocsWithPriorities(options: {
    filterCondition?: string
    excludeVisited?: boolean
    pageSize?: number
  }): Promise<DocPriorityRow[]> {
    const filterCondition = applyTableAlias(options.filterCondition || "", "b")
    const pageSize = Math.max(100, options.pageSize ?? 2000)
    const excludeVisitedClause = options.excludeVisited
      ? `
        AND NOT EXISTS (
          SELECT 1 FROM attributes v
          WHERE v.block_id = b.id
          AND v.name = 'custom-visit-count'
          AND v.value <> ''
        )
      `
      : ""

    const rows: DocPriorityRow[] = []

    for (let offset = 0; ; offset += pageSize) {
      const sql = `
        SELECT
          b.id,
          b.content,
          b.box,
          b.path,
          b.hpath,
          b.updated,
          b.created,
          b.tag,
          attr.value AS priorityValue
        FROM blocks b
        LEFT JOIN attributes attr
          ON attr.block_id = b.id
          AND attr.name = 'custom-priority'
        WHERE b.type = 'd'
        ${filterCondition}
        ${excludeVisitedClause}
        ORDER BY b.id
        LIMIT ${pageSize} OFFSET ${offset}
      `
      const result = await this.kernelApi.sql(sql)
      if (!result || result.code !== 0) {
        throw new Error(result?.msg || "查询文档优先级列表失败")
      }
      const pageData = Array.isArray(result.data) ? (result.data as any[]) : []
      for (const row of pageData) {
        const parsed = parsePriorityRawValue(row.priorityValue)
        rows.push({
          id: row.id,
          title: extractDocTitleFromContent(row.content),
          box: row.box || "",
          path: row.path || "",
          hpath: row.hpath || "",
          updated: row.updated || "",
          created: row.created || "",
          tag: row.tag || "",
          priority: parsed ? parsed.value : REPO_DEFAULT_PRIORITY,
          needsRepair: !parsed || parsed.needsRepair,
          rawPriority: row.priorityValue,
        })
      }

      if (pageData.length < pageSize) {
        break
      }
    }

    return rows
  }

  /**
   * Single-pass paginated SQL LEFT JOIN returning extended document rows
   * (priority, roamingCount, roamingLast, visited, lifecycle state, priority meta).
   */
  public async listDocsExtended(options: {
    filterCondition?: string
    excludeVisited?: boolean
    excludeDone?: boolean
    pageSize?: number
  }): Promise<DocExtendedRow[]> {
    const filterCondition = applyTableAlias(options.filterCondition || "", "b")
    const pageSize = Math.max(100, options.pageSize ?? 2000)
    const excludeVisitedClause = options.excludeVisited
      ? `
        AND NOT EXISTS (
          SELECT 1 FROM attributes v
          WHERE v.block_id = b.id
          AND v.name = 'custom-visit-count'
          AND v.value <> ''
        )
      `
      : ""
    const excludeDoneClause = options.excludeDone
      ? `
        AND NOT EXISTS (
          SELECT 1 FROM attributes st
          WHERE st.block_id = b.id
          AND st.name = 'custom-roam-state'
          AND st.value = 'done'
        )
      `
      : ""

    const rows: DocExtendedRow[] = []

    for (let offset = 0; ; offset += pageSize) {
      const sql = `
        SELECT
          b.id,
          b.content,
          b.box,
          b.path,
          b.hpath,
          b.updated,
          b.created,
          b.tag,
          p.value AS priorityValue,
          rc.value AS roamingCountValue,
          rl.value AS roamingLastValue,
          vc.value AS visitCountValue,
          rs.value AS roamStateValue,
          pm.value AS priorityMetaValue
        FROM blocks b
        LEFT JOIN attributes p ON p.block_id = b.id AND p.name = 'custom-priority'
        LEFT JOIN attributes rc ON rc.block_id = b.id AND rc.name = 'custom-roaming-count'
        LEFT JOIN attributes rl ON rl.block_id = b.id AND rl.name = 'custom-roaming-last'
        LEFT JOIN attributes vc ON vc.block_id = b.id AND vc.name = 'custom-visit-count'
        LEFT JOIN attributes rs ON rs.block_id = b.id AND rs.name = 'custom-roam-state'
        LEFT JOIN attributes pm ON pm.block_id = b.id AND pm.name = 'custom-priority-meta'
        WHERE b.type = 'd'
        ${filterCondition}
        ${excludeVisitedClause}
        ${excludeDoneClause}
        ORDER BY b.id
        LIMIT ${pageSize} OFFSET ${offset}
      `
      const result = await this.kernelApi.sql(sql)
      if (!result || result.code !== 0) {
        throw new Error(result?.msg || "查询文档扩展状态列表失败")
      }
      const pageData = Array.isArray(result.data) ? (result.data as any[]) : []
      for (const row of pageData) {
        const parsed = parsePriorityRawValue(row.priorityValue)
        const roamingCount = Math.max(0, parseInt(row.roamingCountValue || "0", 10) || 0)
        rows.push({
          id: row.id,
          title: extractDocTitleFromContent(row.content),
          box: row.box || "",
          path: row.path || "",
          hpath: row.hpath || "",
          updated: row.updated || "",
          created: row.created || "",
          tag: row.tag || "",
          priority: parsed ? parsed.value : REPO_DEFAULT_PRIORITY,
          needsRepair: !parsed || parsed.needsRepair,
          rawPriority: row.priorityValue,
          roamingCount,
          roamingLast: row.roamingLastValue || "",
          visited: Boolean(row.visitCountValue && String(row.visitCountValue).trim() !== ""),
          state: parseLifecycleState(row.roamStateValue, roamingCount),
          meta: parsePriorityMeta(row.priorityMetaValue),
        })
      }

      if (pageData.length < pageSize) {
        break
      }
    }

    return rows
  }

  /**
   * Read a single document's lifecycle state, priority, and metadata attributes.
   */
  public async getDocLifecycleAttrs(docId: string): Promise<{
    priority: number
    roamingCount: number
    state: DocLifecycleState
    meta: DocPriorityMeta
    hasFlashcards: boolean
  }> {
    if (typeof this.kernelApi.getBlockAttrs !== "function") {
      return {
        priority: REPO_DEFAULT_PRIORITY,
        roamingCount: 0,
        state: "inbox",
        meta: {},
        hasFlashcards: false,
      }
    }
    const res = await this.kernelApi.getBlockAttrs(docId)
    const data = ((res as any)?.data || res || {}) as Record<string, string>
    const parsed = parsePriorityRawValue(data["custom-priority"])
    const roamingCount = Math.max(0, parseInt(data["custom-roaming-count"] || "0", 10) || 0)
    return {
      priority: parsed ? parsed.value : REPO_DEFAULT_PRIORITY,
      roamingCount,
      state: parseLifecycleState(data["custom-roam-state"], roamingCount),
      meta: parsePriorityMeta(data["custom-priority-meta"]),
      hasFlashcards: Boolean(data["custom-riff-decks"] && data["custom-riff-decks"].trim() !== ""),
    }
  }

  /**
   * Persist partial updates to a document's priority, lifecycle state, and/or compact metadata.
   */
  public async updateDocLifecycleAttrs(
    docId: string,
    patch: {
      priority?: number
      state?: DocLifecycleState
      meta?: DocPriorityMeta
    }
  ): Promise<void> {
    if (typeof this.kernelApi.setBlockAttrs !== "function") return
    const attrs: Record<string, string> = {}
    if (typeof patch.priority === "number" && Number.isFinite(patch.priority)) {
      const clamped = Math.max(REPO_MIN_PRIORITY, Math.min(REPO_MAX_PRIORITY, patch.priority))
      attrs["custom-priority"] = clamped.toFixed(4)
    }
    if (patch.state) {
      attrs["custom-roam-state"] = patch.state
    }
    if (patch.meta !== undefined) {
      attrs["custom-priority-meta"] = serializePriorityMeta(patch.meta)
    }
    if (Object.keys(attrs).length === 0) return
    await this.kernelApi.setBlockAttrs(docId, attrs)
  }

  /**
   * Invoke SiYuan v3.8+ native semantic search (method = 4) and aggregate hits to document level.
   */
  public async searchSemanticDocs(params: {
    query: string
    boxes?: string[]
    paths?: string[]
    pageSize?: number
    allowedDocIds?: Set<string>
    excludeDocIds?: Set<string>
  }): Promise<SemanticSearchHit[]> {
    const query = (params.query || "").trim()
    if (!query || typeof this.kernelApi.fullTextSearchBlock !== "function") {
      return []
    }

    const response = await this.kernelApi.fullTextSearchBlock({
      query,
      method: 4,
      boxes: params.boxes ?? [],
      paths: params.paths ?? [],
      groupBy: 1,
      page: 1,
      pageSize: params.pageSize ?? 40,
    })

    if (!response || response.code !== 0 || !response.data) {
      return []
    }

    const rawBlocks = this.extractBlocksFromSearchResponse(response.data)
    const bestByDoc = new Map<string, SemanticSearchHit>()

    rawBlocks.forEach((block, index) => {
      const docId = block?.rootID || block?.root_id || (block?.type === "NodeDocument" || block?.type === "d" ? block?.id : "")
      if (!docId || typeof docId !== "string") return
      if (params.excludeDocIds?.has(docId)) return
      if (params.allowedDocIds && !params.allowedDocIds.has(docId)) return

      const rawScore = Number(block?.score ?? block?.similarity ?? block?.rerankScore)
      const score = Number.isFinite(rawScore) && rawScore > 0
        ? Math.min(1, rawScore)
        : 1 / (1 + index * 0.15)

      const existing = bestByDoc.get(docId)
      if (!existing || score > existing.score) {
        bestByDoc.set(docId, {
          docId,
          blockId: block?.id || docId,
          title: (block?.hPath?.split("/").pop() || block?.name || extractDocTitleFromContent(block?.content) || "未命名文档").trim(),
          content: block?.content || block?.markdown || "",
          score,
          box: block?.box || "",
          path: block?.path || "",
          hpath: block?.hPath || block?.hpath || "",
        })
      }
    })

    return Array.from(bestByDoc.values()).sort((a, b) => b.score - a.score)
  }

  /**
   * Load document-level bidirectional reference edges from SiYuan's `refs` table.
   */
  public async getDocumentRefsGraph(filterDocIds?: Set<string>): Promise<DocRefEdge[]> {
    const sql = `
      SELECT
        root_id AS sourceDocId,
        def_block_root_id AS targetDocId,
        COUNT(*) AS weight
      FROM refs
      WHERE root_id IS NOT NULL AND root_id <> ''
        AND def_block_root_id IS NOT NULL AND def_block_root_id <> ''
        AND root_id <> def_block_root_id
      GROUP BY root_id, def_block_root_id
      LIMIT 50000
    `
    const result = await this.kernelApi.sql(sql)
    if (!result || result.code !== 0 || !Array.isArray(result.data)) {
      return []
    }

    const edges: DocRefEdge[] = []
    for (const row of result.data as any[]) {
      const sourceDocId = row?.sourceDocId
      const targetDocId = row?.targetDocId
      if (!sourceDocId || !targetDocId) continue
      if (filterDocIds && (!filterDocIds.has(sourceDocId) || !filterDocIds.has(targetDocId))) {
        continue
      }
      edges.push({
        sourceDocId,
        targetDocId,
        weight: Math.max(1, Number(row?.weight) || 1),
      })
    }
    return edges
  }

  /**
   * Extract directory skeleton nodes within a filter scope (foundation for Phase 4A taxonomy filing).
   */
  public async getDirectorySkeleton(filterCondition = "", maxDepth = 4): Promise<DirectoryNode[]> {
    const sql = `
      SELECT id, content, box, path, hpath
      FROM blocks
      WHERE type = 'd'
      ${filterCondition}
      ORDER BY length(path), hpath
      LIMIT 5000
    `
    const result = await this.kernelApi.sql(sql)
    if (!result || result.code !== 0 || !Array.isArray(result.data)) {
      return []
    }

    const docs = result.data as Array<{
      id: string
      content?: string
      box?: string
      path?: string
      hpath?: string
    }>

    const childCountByParent = new Map<string, number>()
    for (const doc of docs) {
      const segments = (doc.path || "").replace(/\.sy$/i, "").split("/").filter(Boolean)
      if (segments.length >= 2) {
        const parentId = segments[segments.length - 2]
        childCountByParent.set(parentId, (childCountByParent.get(parentId) || 0) + 1)
      }
    }

    const nodes: DirectoryNode[] = []
    for (const doc of docs) {
      const segments = (doc.path || "").replace(/\.sy$/i, "").split("/").filter(Boolean)
      const depth = segments.length
      const childDocCount = childCountByParent.get(doc.id) || 0
      if (depth <= maxDepth || childDocCount > 0) {
        nodes.push({
          id: doc.id,
          title: extractDocTitleFromContent(doc.content),
          box: doc.box || "",
          path: doc.path || "",
          hpath: doc.hpath || "",
          depth,
          childDocCount,
        })
      }
    }

    return nodes
  }

  /**
   * Fetch basic metadata (including updated hash) for a list of document IDs.
   */
  public async getDocsBasicInfo(docIds: string[]): Promise<DocBasicInfo[]> {
    if (!docIds || docIds.length === 0) return []
    const results: DocBasicInfo[] = []
    const chunkSize = 400

    for (let i = 0; i < docIds.length; i += chunkSize) {
      const chunk = docIds.slice(i, i + chunkSize)
      const inClause = chunk.map((id) => `'${escapeSqlLiteral(id)}'`).join(",")
      const sql = `
        SELECT id, content, box, path, hpath, updated, created, tag
        FROM blocks
        WHERE type = 'd'
        AND id IN (${inClause})
      `
      const res = await this.kernelApi.sql(sql)
      if (!res || res.code !== 0 || !Array.isArray(res.data)) continue
      for (const row of res.data as any[]) {
        results.push({
          id: row.id,
          title: (row.content || "").trim() || "未命名文档",
          box: row.box || "",
          path: row.path || "",
          hpath: row.hpath || "",
          updated: row.updated || "",
          created: row.created || "",
          tag: row.tag || "",
        })
      }
    }
    return results
  }

  /**
   * Count external document-level incoming references pointing directly to any of the given doc IDs.
   */
  public async getIncomingDocRefsCount(docIds: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>()
    if (!docIds || docIds.length === 0) return counts

    const inClause = docIds.map((id) => `'${escapeSqlLiteral(id)}'`).join(",")
    const sql = `
      SELECT def_block_id AS targetId, COUNT(*) AS cnt
      FROM refs
      WHERE def_block_id IN (${inClause})
        AND root_id <> def_block_root_id
      GROUP BY def_block_id
    `
    const res = await this.kernelApi.sql(sql)
    if (!res || res.code !== 0 || !Array.isArray(res.data)) {
      return counts
    }
    for (const row of res.data as any[]) {
      if (row?.targetId) {
        counts.set(row.targetId, Number(row.cnt) || 0)
      }
    }
    return counts
  }

  /**
   * Find direct child document IDs under a given document.
   */
  public async getDirectChildDocIds(docId: string, box: string, path: string): Promise<string[]> {
    const prefix = (path || "").replace(/\.sy$/i, "") + "/"
    if (!box || prefix.length <= 1) return []
    const sql = `
      SELECT id, path
      FROM blocks
      WHERE type = 'd'
        AND box = '${escapeSqlLiteral(box)}'
        AND path LIKE '${escapeSqlLiteral(prefix)}%'
        AND id <> '${escapeSqlLiteral(docId)}'
      LIMIT 500
    `
    const res = await this.kernelApi.sql(sql)
    if (!res || res.code !== 0 || !Array.isArray(res.data)) return []

    const direct: string[] = []
    for (const row of res.data as any[]) {
      const rest = String(row.path || "").slice(prefix.length).replace(/\.sy$/i, "")
      if (rest && !rest.includes("/")) {
        direct.push(row.id)
      }
    }
    return direct
  }

  /**
   * Find or create a safe archive folder document inside a notebook (for soft-archiving merged source docs).
   */
  public async ensureArchiveParentDoc(
    notebookId: string,
    archiveTitle = "_已合并文档归档"
  ): Promise<string> {
    const sql = `
      SELECT id
      FROM blocks
      WHERE type = 'd'
        AND box = '${escapeSqlLiteral(notebookId)}'
        AND hpath = '/${escapeSqlLiteral(archiveTitle)}'
      LIMIT 1
    `
    const res = await this.kernelApi.sql(sql)
    if (res && res.code === 0 && Array.isArray(res.data) && res.data.length > 0 && (res.data[0] as any)?.id) {
      return (res.data[0] as any).id
    }

    if (typeof this.kernelApi.createDocWithMd !== "function") {
      throw new Error("当前内核 API 不支持创建归档目录文档")
    }
    const created = await this.kernelApi.createDocWithMd(
      notebookId,
      `/${archiveTitle}`,
      `> 本目录由「漫游式渐进阅读」自动创建，用于安全存放合并后的原始文档副本（已自动移出高频漫游池）。`
    )
    if (!created || created.code !== 0 || typeof created.data !== "string" || !created.data) {
      throw new Error(created?.msg || "创建软归档目录失败")
    }
    return created.data
  }

  private extractBlocksFromSearchResponse(data: any): any[] {
    if (!data) return []
    if (Array.isArray(data.blocks)) {
      const flattened: any[] = []
      for (const entry of data.blocks) {
        if (entry && Array.isArray(entry.children) && entry.children.length > 0) {
          for (const child of entry.children) {
            flattened.push({
              ...child,
              rootID: child.rootID || entry.rootID || entry.id,
              box: child.box || entry.box,
              path: child.path || entry.path,
              hPath: child.hPath || entry.hPath,
            })
          }
        } else if (entry) {
          flattened.push(entry)
        }
      }
      return flattened
    }
    if (Array.isArray(data)) {
      return data
    }
    return []
  }
}

export default SiyuanDocRepository
