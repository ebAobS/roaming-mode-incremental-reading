/*
 * Copyright (c) 2023, Terwer . All rights reserved.
 * DO NOT ALTER OR REMOVE COPYRIGHT NOTICES OR THIS FILE HEADER.
 *
 * This code is free software; you can redistribute it and/or modify it
 * under the terms of the GNU General Public License version 2 only, as
 * published by the Free Software Foundation.  Terwer designates this
 * particular file as subject to the "Classpath" exception as provided
 * by Terwer in the LICENSE file that accompanied this code.
 *
 * This code is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
 * FITNESS FOR A PARTICULAR PURPOSE.  See the GNU General Public License
 * version 2 for more details (a copy is included in the LICENSE file that
 * accompanied this code).
 *
 * You should have received a copy of the GNU General Public License version
 * 2 along with this work; if not, write to the Free Software Foundation,
 * Inc., 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA.
 *
 * Please contact Terwer, Shenzhen, Guangdong, China, youweics@163.com
 * or visit www.terwer.space if you need additional information or have any
 * questions.
 */

import { BaseApi, SiyuanData } from "./base-api"
import { StrUtil } from "zhi-common"
import { siyuanApiToken, siyuanApiUrl } from "../Constants"

/**
 * 思源笔记服务端API v2.8.9
 *
 * @see {@link https://github.com/siyuan-note/siyuan/blob/master/API_zh_CN.md API}
 *
 * @author terwer
 * @version 0.0.1
 * @since 0.0.1
 */
class KernelApi extends BaseApi {
  /**
   * 列出笔记本
   */
  public async lsNotebooks(): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/notebook/lsNotebooks", {})
  }

  /**
   * 使用思源原生统计口径计算当前工作空间全部文档的总字数
   */
  public async getWorkspaceWordCount(): Promise<number> {
    const pageSize = 1000
    const docIds: string[] = []
    const seenDocIds = new Set<string>()

    // 未显式 LIMIT 时思源会按搜索条数截断结果，必须分页获取全部文档
    for (let pageOffset = 0; ; pageOffset += pageSize) {
      const result = await this.sql(
        `SELECT id FROM blocks WHERE type = 'd' ORDER BY id LIMIT ${pageSize} OFFSET ${pageOffset}`
      )
      if (result.code !== 0) {
        throw new Error(result.msg || "查询工作空间文档失败")
      }

      const rows = (result.data as any[]) || []
      for (const row of rows) {
        const id = row?.id
        if (typeof id === "string" && id.length > 0 && !seenDocIds.has(id)) {
          seenDocIds.add(id)
          docIds.push(id)
        }
      }
      if (rows.length < pageSize) break
    }

    const batchSize = 200
    let total = 0

    for (let offset = 0; offset < docIds.length; offset += batchSize) {
      const ids = docIds.slice(offset, offset + batchSize)
      const response = await this.siyuanRequest("/api/block/getBlocksWordCount", { ids })
      if (response.code !== 0) {
        throw new Error(response.msg || "统计工作空间字数失败")
      }

      const data = response.data as any
      const batchWordCount = Number(data?.stat?.wordCount ?? data?.wordCount)
      if (!Number.isFinite(batchWordCount) || batchWordCount < 0) {
        throw new Error("思源返回了无效的工作空间字数")
      }
      total += batchWordCount
    }

    return total
  }

  /**
   * 分页获取根文档
   *
   * @param keyword - 关键字
   * @deprecated
   */
  public async getRootBlocksCount(keyword?: string): Promise<number> {
    const stmt = `SELECT COUNT(DISTINCT b.root_id) as count FROM blocks b`
    const data = (await this.sql(stmt)).data as any[]
    return data[0].count
  }

  /**
   * 以id获取思源块信息
   * @param blockId 块ID
   */
  public async getBlockByID(blockId: string): Promise<any> {
    const stmt = `select *
                from blocks
                where id = '${blockId}'`
    const data = (await this.sql(stmt)).data as any[]
    if (!data || data.length === 0) {
      throw new Error("通过ID查询块信息失败")
    }
    return data[0]
  }

  /**
   * 获取随机文档
   *
   * @param notebookId
   */
  public async getRandomRootBlocks(notebookId?: string): Promise<SiyuanData> {
    const condition = StrUtil.isEmptyString(notebookId) ? "" : `and box = '${notebookId}'`
    const stmt = `SELECT DISTINCT b.root_id, b.content FROM blocks b 
    WHERE 1=1 ${condition}
    ORDER BY random() LIMIT 1`
    this.logger.info("random sql =>", stmt)
    return await this.sql(stmt)
  }

  /**
   * 获取自定义SQL随机文档
   *
   * @param sql
   */
  public async getCustomRandomDocId(sql: string): Promise<SiyuanData> {
    this.logger.info("custom random sql =>", sql)
    return await this.sql(sql)
  }

  /**
   * 获取块属性
   */
  public async getBlockAttrs(blockId: string): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/attr/getBlockAttrs", {
      id: blockId,
    })
  }

  /**
   * 批量获取块属性
   * 
   * @param blockIds 块ID列表
   * @returns 批量属性结果，结果顺序与输入顺序一致
   */
  public async batchGetBlockAttrs(blockIds: string[]): Promise<SiyuanData[]> {
    if (!blockIds || blockIds.length === 0) {
      return []
    }

    // 构建批量请求列表
    const requests = blockIds.map(blockId => ({
      url: "/api/attr/getBlockAttrs",
      data: { id: blockId }
    }))

    if (blockIds.length <= 5) {
      this.logger.info(`批量获取 ${blockIds.length} 个块的属性: ${blockIds.slice(0, 3).join(', ')}${blockIds.length > 3 ? '...' : ''}`)
    } else {
      this.logger.info(`批量获取 ${blockIds.length} 个块的属性`)
    }

    // 执行批量请求
    return await this.batchSiyuanRequest(requests)
  }

  /**
   * 设置块属性
   */
  public async setBlockAttrs(blockId: string, attrs: any): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/attr/setBlockAttrs", {
      id: blockId,
      attrs: attrs,
    })
  }

  /**
   * 批量设置块属性
   * 
   * @param blockAttrs 块属性列表，每个元素包含blockId和attrs
   * @returns 批量设置结果，结果顺序与输入顺序一致
   */
  public async batchSetBlockAttrs(blockAttrs: Array<{blockId: string, attrs: any}>): Promise<SiyuanData[]> {
    if (!blockAttrs || blockAttrs.length === 0) {
      return []
    }

    // 构建批量请求列表
    const requests = blockAttrs.map(item => ({
      url: "/api/attr/setBlockAttrs",
      data: { 
        id: item.blockId,
        attrs: item.attrs
      }
    }))

    if (blockAttrs.length <= 5) {
      this.logger.info(`批量设置 ${blockAttrs.length} 个块的属性: ${blockAttrs.slice(0, 3).map(item => item.blockId).join(', ')}${blockAttrs.length > 3 ? '...' : ''}`)
    } else {
      this.logger.info(`批量设置 ${blockAttrs.length} 个块的属性`)
    }

    // 执行批量请求
    return await this.batchSiyuanRequest(requests)
  }

  public async getDoc(docId: string): Promise<SiyuanData> {
    const params = {
      id: docId,
      isBacklink: false,
      mode: 0,
      size: 128,
    }
    const url = "/api/filetree/getDoc"
    return await this.siyuanRequest(url, params)
  }

  /**
   * 获取最近更新的文档
   * @returns 最近更新的文档列表
   */
  public async getRecentDocs(): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/storage/getRecentDocs", {})
  }

  /**
   * 更新块内容
   * @param blockId 块ID
   * @param content 新内容
   * @param dataType 数据类型，默认为markdown
   */
  public async updateBlock(blockId: string, content: string, dataType: string = "markdown"): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/block/updateBlock", {
      id: blockId,
      dataType: dataType,
      data: content,
    })
  }

  /**
   * 获取文档的Markdown内容
   * @param docId 文档ID
   * @returns 文档的Markdown内容
   */
  public async getDocMarkdown(docId: string): Promise<string> {
    try {
      // 使用SQL查询获取文档的所有块内容
      const stmt = `
        SELECT content 
        FROM blocks 
        WHERE root_id = '${docId}' 
        AND type != 'd' 
        ORDER BY created
      `
      const result = await this.sql(stmt)
      if (result.code !== 0) {
        throw new Error(result.msg)
      }
      
      const blocks = result.data as any[]
      if (!blocks || blocks.length === 0) {
        return ""
      }
      
      // 将所有块的内容合并为Markdown
      const markdownContent = blocks
        .map(block => block.content)
        .filter(content => content && content.trim())
        .join('\n\n')
      
      return markdownContent
    } catch (error) {
      this.logger.error("获取文档Markdown内容失败:", error)
      throw error
    }
  }

  /**
   * 获取笔记本下的根文档列表
   * @param notebookId 笔记本ID  
   * @returns 根文档列表
   */
  public async getRootDocs(notebookId: string): Promise<SiyuanData> {
    try {
      // 先测试简单查询，看看该笔记本下有多少文档
      const testStmt = `
        SELECT id, content as title, path 
        FROM blocks 
        WHERE type = 'd' 
        AND box = '${notebookId}'
        ORDER BY updated DESC
        LIMIT 1
        
      `
      this.logger.info(`测试查询笔记本 ${notebookId} 下的文档:`, testStmt)
      const testResult = await this.sql(testStmt)
      this.logger.info(`测试结果:`, testResult)
      
      // 如果测试查询有结果，再尝试根文档查询
      if (testResult.data && testResult.data.length > 0) {
        // 修改根文档查询逻辑 - 查找路径层级较浅的文档
        const stmt = `
          SELECT id, content as title, path 
          FROM blocks 
          WHERE type = 'd' 
          AND box = '${notebookId}'
          AND content IS NOT NULL 
          AND content != ''
          ORDER BY length(path), updated DESC
          LIMIT 200
        `
        this.logger.info(`根文档查询:`, stmt)
        return await this.sql(stmt)
      } else {
        this.logger.warn(`笔记本 ${notebookId} 下没有找到任何文档`)
        return { code: 0, msg: "", data: [] }
      }
    } catch (error) {
      this.logger.error("获取根文档列表失败:", error)
      throw error
    }
  }

  /**
   * 获取文档的子文档列表
   * @param parentId 父文档ID
   * @param notebookId 笔记本ID
   * @returns 子文档列表
   */
  public async getChildDocs(parentId: string, notebookId: string): Promise<SiyuanData> {
    try {
      const stmt = `
        SELECT id, content as title, path 
        FROM blocks 
        WHERE type = 'd' 
        AND box = '${notebookId}'
        AND path LIKE '%${parentId}%'
        AND id != '${parentId}'
        AND content IS NOT NULL 
        AND content != ''
        ORDER BY length(path), updated DESC
        LIMIT 100
      `
      this.logger.info(`子文档查询:`, stmt)
      return await this.sql(stmt)
    } catch (error) {
      this.logger.error("获取子文档列表失败:", error)
      throw error
    }
  }

  /**
   * 根据文档ID获取文档标题
   * @param docId 文档ID
   * @returns 文档标题
   */
  public async getDocTitle(docId: string): Promise<string> {
    try {
      const stmt = `
        SELECT content as title 
        FROM blocks 
        WHERE id = '${docId}' 
        AND type = 'd'
        LIMIT 1
      `
      const result = await this.sql(stmt)
      
      if (result.code !== 0) {
        this.logger.error(`获取文档标题失败，错误码: ${result.code}, 错误信息: ${result.msg}`)
        return ""
      }

      const data = result.data as any[]
      if (data && data.length > 0 && data[0].title) {
        return data[0].title
      } else {
        this.logger.warn(`文档 ${docId} 没有找到标题`)
        return ""
      }
    } catch (error) {
      this.logger.error("获取文档标题失败:", error)
      return ""
    }
  }

  /**
   * 思源内核全文/语义块检索（method = 4 表示思源 v3.8+ 原生 Embedding 语义搜索）
   */
  public async fullTextSearchBlock(params: {
    query: string
    method?: number
    types?: Record<string, boolean>
    paths?: string[]
    boxes?: string[]
    groupBy?: number
    orderBy?: number
    page?: number
    pageSize?: number
  }): Promise<SiyuanData> {
    const payload = {
      query: params.query,
      method: params.method ?? 4,
      types: params.types ?? {
        document: true,
        heading: true,
        paragraph: true,
        list: true,
        listItem: true,
        blockquote: true,
        codeBlock: false,
        mathBlock: false,
        table: false,
        superBlock: false,
        embedBlock: false,
        htmlBlock: false,
        databaseBlock: false,
      },
      paths: params.paths ?? [],
      boxes: params.boxes ?? [],
      groupBy: params.groupBy ?? 1,
      orderBy: params.orderBy ?? 0,
      page: params.page ?? 1,
      pageSize: params.pageSize ?? 32,
    }
    return await this.siyuanRequest("/api/search/fullTextSearchBlock", payload)
  }

  /**
   * 思源内核 HTTP 正向代理（用于前端调用第三方/本地 AI 接口遇 CORS 限制时的兜底）
   */
  public async forwardProxy(params: {
    url: string
    method?: string
    timeout?: number
    contentType?: string
    headers?: Array<Record<string, string>>
    payload?: string | object
  }): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/network/forwardProxy", {
      url: params.url,
      method: params.method ?? "POST",
      timeout: params.timeout ?? 30000,
      contentType: params.contentType ?? "application/json",
      headers: params.headers ?? [],
      payload: typeof params.payload === "string" ? params.payload : JSON.stringify(params.payload ?? {}),
    })
  }

  /**
   * 按文档 ID 移动文档（原生保留全部块 ID 与双向链接不断裂）
   */
  public async moveDocsByID(fromIDs: string[], toID: string): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/filetree/moveDocsByID", {
      fromIDs,
      toID,
    })
  }

  /**
   * 在指定笔记本与人类可读路径下创建 Markdown 文档
   */
  public async createDocWithMd(notebook: string, path: string, markdown: string): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/filetree/createDocWithMd", {
      notebook,
      path,
      markdown,
    })
  }

  /**
   * 重命名文档标题
   */
  public async renameDoc(notebook: string, path: string, title: string): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/filetree/renameDoc", {
      notebook,
      path,
      title,
    })
  }

  /**
   * 获取指定文档/父块的直接顶层子块列表
   */
  public async getChildBlocks(id: string): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/block/getChildBlocks", {
      id,
    })
  }

  /**
   * 向指定父文档/块末尾追加新块
   */
  public async appendBlock(
    parentID: string,
    data: string,
    dataType: "markdown" | "dom" = "markdown"
  ): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/block/appendBlock", {
      parentID,
      dataType,
      data,
    })
  }

  /**
   * 原生块移动（保留原始 Block ID，外部块引用 100% 零断裂）
   */
  public async moveBlock(id: string, previousID: string, parentID: string): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/block/moveBlock", {
      id,
      previousID,
      parentID,
    })
  }

  /**
   * 在指定块之后（或之前）插入新块
   */
  public async insertBlock(params: {
    data: string
    dataType?: "markdown" | "dom"
    previousID?: string
    nextID?: string
    parentID?: string
  }): Promise<SiyuanData> {
    const payload: Record<string, any> = {
      dataType: params.dataType ?? "markdown",
      data: params.data,
    }
    if (params.previousID) payload.previousID = params.previousID
    if (params.nextID) payload.nextID = params.nextID
    if (params.parentID) payload.parentID = params.parentID
    return await this.siyuanRequest("/api/block/insertBlock", payload)
  }

  /**
   * 向指定父文档/块开头插入新块
   */
  public async prependBlock(
    parentID: string,
    data: string,
    dataType: "markdown" | "dom" = "markdown"
  ): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/block/prependBlock", {
      parentID,
      dataType,
      data,
    })
  }

  /**
   * 上传二进制/文本资产文件（如 SVG 思维模型图）到思源 assets 目录
   */
  public async uploadAsset(params: {
    fileName: string
    content: string | Blob
    mimeType?: string
    assetsDirPath?: string
  }): Promise<SiyuanData> {
    const form = new FormData()
    form.append("assetsDirPath", params.assetsDirPath || "/assets/vibe-learning/")
    const blob =
      params.content instanceof Blob
        ? params.content
        : new Blob([params.content], { type: params.mimeType || "image/svg+xml;charset=utf-8" })
    form.append("file[]", blob, params.fileName)

    const reqUrl = `${siyuanApiUrl}/api/asset/upload`
    const headers: Record<string, string> = {}
    if (siyuanApiToken) {
      headers["Authorization"] = `Token ${siyuanApiToken}`
    }
    const response = await fetch(reqUrl, {
      method: "POST",
      headers,
      body: form,
    })
    return (await response.json()) as SiyuanData
  }

  /**
   * 获取思源原生 Riff 闪卡卡包列表
   */
  public async getRiffDecks(): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/riff/getRiffDecks", {})
  }

  /**
   * 创建新的思源原生 Riff 闪卡卡包
   */
  public async createRiffDeck(name: string): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/riff/createRiffDeck", { name })
  }

  /**
   * 将指定块注册为思源原生 Riff 闪卡
   */
  public async addRiffCards(deckID: string, blockIDs: string[]): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/riff/addRiffCards", {
      deckID,
      blockIDs,
    })
  }

  /**
   * 从思源 Riff 卡包移除闪卡
   */
  public async removeRiffCards(deckID: string, blockIDs: string[]): Promise<SiyuanData> {
    return await this.siyuanRequest("/api/riff/removeRiffCards", {
      deckID,
      blockIDs,
    })
  }
}

export default KernelApi
