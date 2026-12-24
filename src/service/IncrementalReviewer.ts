/*
 * Copyright (c) 2025, ebAobS . All rights reserved.
 * DO NOT ALTER OR REMOVE COPYRIGHT NOTICES OR THIS FILE HEADER.
 *
 * This code is free software; you can redistribute it and/or modify it
 * under the terms of the GNU General Public License version 2 only, as
 * published by the Free Software Foundation.  ebAobS designates this
 * particular file as subject to the "Classpath" exception as provided
 * by ebAobS in the LICENSE file that accompanied this code.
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
 * Please contact ebAobS, ebAobs@outlook.com
 * or visit https://github.com/ebAobS/roaming-mode-incremental-reading if you need additional information or have any
 * questions.
 */

/**
 * ======================================================
 * 漫游式渐进阅读插件 - 渐进式阅读审阅器
 * ======================================================
 * 
 * 本文件实现了渐进式阅读的核心功能，包括文档优先级管理、轮盘赌选择算法、
 * 文档筛选与过滤、访问与漫游记录管理等功能。这是插件最核心的业务逻辑所在。
 * 
 * ## 文件结构
 * 1. 审阅器类定义与初始化 - 渐进审阅器的核心配置与状态
 * 2. 文档获取 - 实现文档查询、过滤与选择
 * 3. 优先级管理 - 处理文档优先级的读取、更新与默认修复
 * 4. 轮盘赌算法 - 基于优先级的随机选择算法
 * 5. 访问记录 - 管理文档访问次数与漫游历史
 * 6. 工具方法 - 提供过滤条件构建与数据清理等辅助功能
 */

import { showMessage } from "siyuan"
import RandomDocPlugin from "../index"
import RandomDocConfig, { FilterMode } from "../models/RandomDocConfig"
import { SiyuanDocRepository } from "../storage/SiyuanDocRepository"

export const DEFAULT_PRIORITY = 5.0
export const MIN_PRIORITY = 0
export const MAX_PRIORITY = 10

/**
 * 1. 渐进式阅读审阅器
 * 实现渐进式阅读的核心算法与功能
 */
class IncrementalReviewer {
  /** 1.1 插件配置 */
  private storeConfig: RandomDocConfig
  /** 1.2 插件实例 */
  private pluginInstance: RandomDocPlugin
  /** 1.2.1 高性能思源数据仓库 */
  private docRepo: SiyuanDocRepository
  /** 1.3 调试日志函数包装 */
  private debugLog(...args: any[]) {
    if (this.pluginInstance.isDebugLogEnabled()) {
      console.log(...args)
    }
  }
  private debugError(...args: any[]) {
    if (this.pluginInstance.isDebugLogEnabled()) {
      console.error(...args)
    }
  }

  /**
   * 1.4 构造函数
   * 初始化审阅器并关联配置与插件实例
   * 
   * @param storeConfig 存储配置
   * @param pluginInstance 插件实例
   */
  constructor(storeConfig: RandomDocConfig, pluginInstance: RandomDocPlugin) {
    this.storeConfig = storeConfig
    this.pluginInstance = pluginInstance
    this.docRepo = pluginInstance.docRepository || new SiyuanDocRepository(pluginInstance.kernelApi)
  }

  /**
   * 2. 文档获取
   */
  
  /**
   * 3.1 获取随机文档（基于轮盘赌选择算法）
   * 根据优先级从符合条件的文档中随机选择一篇
   * 
   * @param config 可选的配置参数，不提供则使用当前实例配置
   * @returns 选中的文档ID
   */
  public async getRandomDoc(config?: RandomDocConfig): Promise<string | { docId: string, isAbsolutePriority: boolean }> {
    try {
      this.pluginInstance.logger.info("开始获取随机文档...")
      
      // 3.1.1 获取最新过滤条件，优先使用传入的配置
      const filterCondition = await this.buildFilterCondition(config)
      this.pluginInstance.logger.info(`构建的过滤条件: ${filterCondition}`)
      
      let excludeVisited = ""
      
      // 3.1.2 构建排除已访问文档的条件
      const targetConfig = config || this.storeConfig
      if (targetConfig.excludeVisited) {
        this.pluginInstance.logger.info("启用了排除已访问文档选项")
        excludeVisited = `
          AND (
            NOT EXISTS (
              SELECT 1 FROM attributes 
              WHERE block_id = blocks.id 
              AND name = 'custom-visit-count'
              AND value <> ''
            )
          )
        `
      }

      // 3.1.3 获取符合条件的文档总数
      const countSql = `
        SELECT COUNT(id) as total FROM blocks 
        WHERE type = 'd' 
        ${filterCondition}
        ${excludeVisited}
      `
      
      const countResult = await this.pluginInstance.kernelApi.sql(countSql)
      if (countResult.code !== 0) {
        this.pluginInstance.logger.error(`获取文档总数失败，错误码: ${countResult.code}, 错误信息: ${countResult.msg}`)
        showMessage("获取文档总数失败: " + countResult.msg, 7000, "error")
        throw new Error(countResult.msg)
      }
      
      const totalDocCount = countResult.data?.[0]?.total || 0
      this.pluginInstance.logger.info(`符合条件的文档总数: ${totalDocCount}`)
      
      // 3.1.4 检查是否存在符合条件的文档
      if (totalDocCount === 0) {
        // 3.1.4.1 检查是否开启自动重载功能
        if (targetConfig.excludeVisited && targetConfig.autoReloadWhenEmpty) {
          this.pluginInstance.logger.info("没有可用文档，但开启了自动重载功能，将清除访问记录并重新开始")
          showMessage("所有文档已访问，自动重载...", 2000, "info")
          
          // 3.1.4.2 清除访问记录
          try {
            await this.resetVisited(filterCondition)
            this.pluginInstance.logger.info("访问记录已清除，重新获取文档")
            
            // 3.1.4.3 递归调用自己重新获取文档（这次应该有文档了）
            // 为了避免无限递归，我们临时关闭 autoReloadWhenEmpty
            const tempConfig = { ...targetConfig, autoReloadWhenEmpty: false }
            return await this.getRandomDoc(tempConfig)
          } catch (resetError) {
            this.pluginInstance.logger.error("自动重载失败:", resetError)
            showMessage("自动重载失败: " + resetError.message, 5000, "error")
            throw resetError
          }
        }
        
        // 3.1.4.4 未开启自动重载或不满足条件，显示错误
        const errorMsg = this.storeConfig.excludeVisited 
          ? "所有文档都已访问过，可以重置访问记录或关闭排除已访问选项" 
          : "没有找到符合条件的文档";
          
        this.pluginInstance.logger.error(errorMsg);
        showMessage(errorMsg, 5000, "error");
        throw new Error(errorMsg);
      }

      // 3.1.5 使用分页查询获取所有文档
      const pageSize = 5000 // 每页获取5000个文档
      let allDocs = []
      
      for (let offset = 0; offset < totalDocCount; offset += pageSize) {
        // 3.1.5.1 构建分页查询SQL
        const pageSql = `
          SELECT id FROM blocks 
          WHERE type = 'd' 
          ${filterCondition}
          ${excludeVisited}
          LIMIT ${pageSize} OFFSET ${offset}
        `
        
        this.pluginInstance.logger.info(`执行分页查询 ${Math.floor(offset/pageSize) + 1}/${Math.ceil(totalDocCount/pageSize)}: ${pageSql.replace(/\s+/g, ' ')}`)
        
        // 3.1.5.2 执行查询
        const pageResult = await this.pluginInstance.kernelApi.sql(pageSql)
        if (pageResult.code !== 0) {
          this.pluginInstance.logger.error(`分页查询失败，错误码: ${pageResult.code}, 错误信息: ${pageResult.msg}`)
          showMessage("获取文档失败: " + pageResult.msg, 7000, "error")
          throw new Error(pageResult.msg)
        }
        
        // 3.1.5.3 处理查询结果
        const pageDocs = Array.isArray(pageResult.data) ? pageResult.data : [];
        if (pageDocs.length === 0) {
          this.pluginInstance.logger.warn(`分页 ${Math.floor(offset/pageSize) + 1} 没有返回文档，提前结束分页查询`)
          break
        }
        
        // 3.1.5.4 累计文档结果
        allDocs = allDocs.concat(pageDocs)
        this.pluginInstance.logger.info(`已获取 ${allDocs.length}/${totalDocCount} 个文档`)
      }
      
      // 3.1.6 验证查询结果
      if (allDocs.length === 0) {
        const errorMsg = "分页查询未能获取到任何文档"
        this.pluginInstance.logger.error(errorMsg)
        showMessage(errorMsg, 5000, "error")
        throw new Error(errorMsg)
      }
      
      this.pluginInstance.logger.info(`最终获取到 ${allDocs.length}/${totalDocCount} 个文档`)
      
      // 3.1.7 记录获取文档数量（仅日志，不显示弹窗）
      this.pluginInstance.logger.info(`已获取 ${allDocs.length} 个文档用于计算漫游概率`)

      // 3.1.8 批量获取文档的优先级属性
      this.pluginInstance.logger.info("开始批量查询所有文档的优先级属性...")
      
      // 3.1.9 提取文档ID列表
      const docIds = allDocs.map(doc => doc.id)
      
      // 3.1.10 批量查询文档优先级（自动修复缺失的优先级）
      const docPriorityList = await this.batchGetDocumentPriorities(docIds)
      
      this.pluginInstance.logger.info(`成功获取 ${docPriorityList.length} 个文档的优先级数据`)
      
      // 3.1.11 记录前几个文档的优先级情况（调试用）
      const top5Docs = docPriorityList.slice(0, 5).map(doc => `${doc.docId}: ${doc.priority.toFixed(2)}`);
      this.pluginInstance.logger.info(`前5个文档的优先级: ${top5Docs.join(', ')}`)

      // 绝对优先级顺序漫游概率逻辑
      const prob = targetConfig.absolutePriorityProb ?? 0
      if (prob > 0 && Math.random() < prob) {
        // 直接选择优先级最高的未访问文档
        let maxDoc = docPriorityList[0]
        for (const doc of docPriorityList) {
          if (doc.priority > maxDoc.priority) maxDoc = doc
        }
        this.pluginInstance.logger.info(`绝对优先级顺序漫游命中，直接选择文档: ${maxDoc.docId}`)
        await this.updateVisitCount(maxDoc.docId)
        // 不计算轮盘赌概率，直接返回
        return { docId: maxDoc.docId, isAbsolutePriority: true }
      }

      // 3.1.12 使用轮盘赌算法选择文档
      const selectedDoc = this.rouletteWheelSelection(docPriorityList)
      this.pluginInstance.logger.info(`选中的文档ID: ${selectedDoc}`)
      
      // 3.1.13 计算并记录选中文档的概率
      const selectedDocInfo = docPriorityList.find(item => item.docId === selectedDoc)
      if (!selectedDocInfo) {
        this.pluginInstance.logger.error(`严重错误：无法找到选中文档 ${selectedDoc} 的优先级信息`)
        throw new Error(`无法找到选中文档 ${selectedDoc} 的优先级信息`)
      }
      
      // 3.1.14 计算总优先级（高精度）
      const totalPriority = docPriorityList.reduce((sum, item) => sum + item.priority, 0)
      this.pluginInstance.logger.info(`所有文档总优先级: ${totalPriority.toFixed(6)}`)
      
      try {
        this.pluginInstance.logger.info(`开始计算选中文档的概率...`)
        // 3.1.15 精确计算概率值
        this._lastSelectionProbability = this.calculateSelectionProbability(
          selectedDocInfo.priority, 
          totalPriority
        )
        
        this.pluginInstance.logger.info(`概率计算完成, 最终结果: ${this._lastSelectionProbability.toFixed(6)}%`)
      } catch (error) {
        this.pluginInstance.logger.error('计算概率时出错:', error)
        throw new Error(`计算选中概率失败: ${error.message}`)
      }
      
      // 3.1.16 更新访问次数
      await this.updateVisitCount(selectedDoc)
      this.pluginInstance.logger.info("已更新文档的访问次数")
      
      // 3.1.17 记录漫游历史
      try {
        const blockResult = await this.pluginInstance.kernelApi.getBlockByID(selectedDoc)
        if (blockResult) {
          const docTitle = blockResult.content || "无标题文档"
          // await this.saveRoamingHistory(selectedDoc, docTitle, this._lastSelectionProbability)
        }
      } catch (error) {
        this.pluginInstance.logger.error('获取文档标题失败，不影响漫游过程:', error)
      }
      
      return { docId: selectedDoc, isAbsolutePriority: false }
    } catch (error) {
      this.pluginInstance.logger.error("获取随机文档失败", error)
      showMessage("获取随机文档失败: " + error.message, 5000, "error")
      throw error
    }
  }

  /**
   * 3.2 获取符合条件的文档总数
   * 
   * @param config 可选配置，不提供则使用当前配置
   * @returns 文档总数
   */
  public async getTotalDocCount(config?: RandomDocConfig): Promise<number> {
    try {
      // 3.2.1 使用传入的配置或当前最新配置
      const filterCondition = await this.buildFilterCondition(config || this.storeConfig)
      
      // 3.2.2 构造计数SQL查询
      const sql = `
        SELECT COUNT(id) as total FROM blocks 
        WHERE type = 'd' 
        ${filterCondition}
      `
      
      // 3.2.3 执行查询
      const result = await this.pluginInstance.kernelApi.sql(sql)
      if (result.code !== 0) {
        this.pluginInstance.logger.error(`获取文档总数时出错，错误码: ${result.code}, 错误信息: ${result.msg}`)
        throw new Error(`获取文档总数时出错: ${result.msg}`)
      }
      
      // 3.2.4 返回结果
      return result.data?.[0]?.total || 0
    } catch (error) {
      this.pluginInstance.logger.error("获取文档总数时出错:", error)
      throw error
    }
  }

  /**
   * 获取所有文档的优先级列表，包含id、标题和优先级
   * @param config 可选的配置参数，不提供则使用当前实例配置
   * @returns 文档优先级列表
   */
  public async getPriorityList(config?: RandomDocConfig): Promise<Array<{id: string; title?: string; priority: number}>> {
    try {
      // 获取最新过滤条件
      const filterCondition = await this.buildFilterCondition(config)

      // 优先使用单次分页 SQL LEFT JOIN 一次性拉取文档与优先级（避免 N+1 HTTP 请求）
      try {
        const joinedRows = await this.docRepo.listDocsWithPriorities({ filterCondition })
        if (joinedRows.length === 0) {
          return []
        }

        const docsToRepair = joinedRows
          .filter((row) => row.needsRepair)
          .map((row) => ({ docId: row.id, priority: row.priority }))

        if (docsToRepair.length > 0) {
          this.pluginInstance.logger.warn(`发现 ${docsToRepair.length} 篇文档缺失或异常优先级，批量修复...`)
          await this.batchUpdateDocPriorities(docsToRepair)
        }

        const priorityList = joinedRows.map((row) => ({
          id: row.id,
          title: row.title,
          priority: row.priority,
        }))

        priorityList.sort((a, b) => b.priority - a.priority)
        return priorityList
      } catch (sqlJoinError) {
        this.pluginInstance.logger.warn("SQL LEFT JOIN 获取优先级列表失败，回退至分页查询路径", sqlJoinError)
      }

      // 回退路径：获取符合条件的文档总数
      const totalCount = await this.getTotalDocCount(config)
      if (totalCount === 0) {
        return [];
      }
      
      // 使用分页查询获取所有文档
      const pageSize = 5000 // 每页获取5000个文档
      let allDocs = []
      
      for (let offset = 0; offset < totalCount; offset += pageSize) {
        // 构建分页查询SQL
        const pageSql = `
          SELECT id, content FROM blocks 
          WHERE type = 'd' 
          ${filterCondition}
          LIMIT ${pageSize} OFFSET ${offset}
        `
        
        // 执行查询
        const pageResult = await this.pluginInstance.kernelApi.sql(pageSql)
        if (pageResult.code !== 0) {
          this.pluginInstance.logger.error(`分页查询失败，错误码: ${pageResult.code}, 错误信息: ${pageResult.msg}`)
          throw new Error(pageResult.msg)
        }
        
        // 处理查询结果
        const pageDocs = Array.isArray(pageResult.data) ? pageResult.data : [];
        if (pageDocs.length === 0) {
          break
        }
        
        // 累计文档结果
        allDocs = allDocs.concat(pageDocs)
      }
      
      // 批量获取文档的优先级属性
      const docIds = allDocs.map(doc => doc.id)
      const docPriorities = await this.batchGetDocumentPriorities(docIds)
      const priorityMap = new Map(docPriorities.map(p => [p.docId, p.priority]))
      
      // 构建包含标题的优先级列表
      const priorityList: Array<{id: string; title?: string; priority: number}> = []
      
      for (const doc of allDocs) {
        const priority = priorityMap.has(doc.id) ? (priorityMap.get(doc.id) as number) : DEFAULT_PRIORITY
        
        // 提取文档标题
        let title = doc.content
        if (title && title.length > 0) {
          // 从content中提取标题，通常是第一行的markdown标题
          const titleMatch = title.match(/^#+\s+(.+)$/m)
          if (titleMatch && titleMatch[1]) {
            title = titleMatch[1].trim()
          } else {
            // 或者使用内容的前30个字符
            title = title.substring(0, 30) + (title.length > 30 ? '...' : '')
          }
        } else {
          title = '未命名文档'
        }
        
        priorityList.push({
          id: doc.id,
          title: title,
          priority: priority
        })
      }
      
      // 按优先级排序（从高到低）
      priorityList.sort((a, b) => b.priority - a.priority)
      return priorityList
    } catch (error) {
      this.pluginInstance.logger.error("获取文档优先级列表失败:", error)
      throw error
    }
  }

  /**
   * 获取文档信息，包括ID和标题
   * @param docId 文档ID
   * @returns 文档信息
   */
  public async getDocInfo(docId: string): Promise<{id: string; title: string} | null> {
    try {
      if (!docId) return null;
      
      // 查询文档内容
      const sql = `SELECT id, content FROM blocks WHERE id = '${docId}' AND type = 'd'`
      const result = await this.pluginInstance.kernelApi.sql(sql)
      
      if (result.code !== 0 || !result.data || !Array.isArray(result.data) || result.data.length === 0) {
        return null;
      }
      
      const doc = result.data[0];
      
      // 提取文档标题
      let title = doc.content;
      if (title && title.length > 0) {
        // 从content中提取标题，通常是第一行的markdown标题
        const titleMatch = title.match(/^#+\s+(.+)$/m)
        if (titleMatch && titleMatch[1]) {
          title = titleMatch[1].trim()
        } else {
          // 或者使用内容的前30个字符
          title = title.substring(0, 30) + (title.length > 30 ? '...' : '')
        }
      } else {
        title = '未命名文档'
      }
      
      return {
        id: docId,
        title
      };
    } catch (error) {
      this.pluginInstance.logger.error(`获取文档 ${docId} 信息失败:`, error)
      return null;
    }
  }

  /**
   * 3. 优先级管理
   */

  /**
   * 解析并校验文档的 custom-priority 属性值
   */
  private parsePriorityValue(rawValue: unknown): { value: number; needsRepair: boolean } | null {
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
    const clamped = Math.max(MIN_PRIORITY, Math.min(MAX_PRIORITY, parsed))
    return {
      value: clamped,
      needsRepair: clamped !== parsed,
    }
  }

  /**
   * 3.1 获取单个文档的优先级
   * 直接从 custom-priority 属性读取，缺失或无效时自动初始化为默认优先级 5.0
   *
   * @param docId 文档ID
   * @returns 文档优先级 (0-10)
   */
  public async getDocPriority(docId: string): Promise<number> {
    try {
      const attrs = await this.pluginInstance.kernelApi.getBlockAttrs(docId)
      const data = attrs?.data || attrs || {}
      const parsed = this.parsePriorityValue(data["custom-priority"])

      if (!parsed) {
        try {
          await this.updateDocPriority(docId, DEFAULT_PRIORITY)
        } catch (repairError) {
          this.pluginInstance.logger.error(`初始化文档 ${docId} 的默认优先级失败`, repairError)
        }
        return DEFAULT_PRIORITY
      }

      if (parsed.needsRepair) {
        try {
          await this.updateDocPriority(docId, parsed.value)
        } catch (repairError) {
          this.pluginInstance.logger.error(`修复文档 ${docId} 的越界优先级失败`, repairError)
        }
      }

      return parsed.value
    } catch (error) {
      this.pluginInstance.logger.error(`获取文档 ${docId} 的优先级失败`, error)
      return DEFAULT_PRIORITY
    }
  }

  /**
   * 3.2 批量获取文档优先级（直接读取 custom-priority 属性）
   * 若发现缺失或异常则自动修复为默认优先级 5.0（或合法边界值）
   *
   * @param docIds 文档ID列表
   * @returns 文档优先级列表
   */
  public async batchGetDocumentPriorities(docIds: string[]): Promise<{ docId: string, priority: number }[]> {
    if (!docIds || docIds.length === 0) {
      return []
    }

    // 优先路径：批量 SQL 查询 attributes 表，取代成百上千次并发 HTTP getBlockAttrs
    try {
      const sqlResults = await this.docRepo.batchGetPrioritiesBySql(docIds)
      if (sqlResults) {
        const docsToRepair = sqlResults
          .filter((item) => item.needsRepair)
          .map((item) => ({ docId: item.docId, priority: item.priority }))

        if (docsToRepair.length > 0) {
          this.pluginInstance.logger.warn(`发现 ${docsToRepair.length} 篇文档缺失或异常优先级，批量修复...`)
          showMessage(`检测到 ${docsToRepair.length} 篇文档优先级缺失，正在初始化为默认值...`, 3000, "info")
          await this.batchUpdateDocPriorities(docsToRepair)
        }

        return sqlResults.map((item) => ({ docId: item.docId, priority: item.priority }))
      }
    } catch (sqlErr) {
      this.pluginInstance.logger.warn("批量 SQL 查询文档优先级失败，回退至批量属性接口", sqlErr)
    }

    const batchSize = 100
    const allResults: { docId: string, priority: number }[] = []
    const docsToRepair: Array<{ docId: string, priority: number }> = []

    this.pluginInstance.logger.info(`开始批量查询 ${docIds.length} 个文档的优先级属性，批处理大小: ${batchSize}`)

    for (let i = 0; i < docIds.length; i += batchSize) {
      const batchIds = docIds.slice(i, i + batchSize)

      if (i % (batchSize * 10) === 0 || i === 0) {
        this.pluginInstance.logger.info(`查询第 ${Math.floor(i / batchSize) + 1}/${Math.ceil(docIds.length / batchSize)} 批文档，共 ${batchIds.length} 个`)
        showMessage(`正在查询文档优先级 ${Math.min(i + batchSize, docIds.length)}/${docIds.length}`, 1000, "info")
      }

      if (i > 0) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }

      try {
        const batchAttrsResults = await this.pluginInstance.kernelApi.batchGetBlockAttrs(batchIds)

        const batchResults = batchIds.map((docId, index) => {
          try {
            const attrsResult = batchAttrsResults[index]
            if (attrsResult && attrsResult.code === 0) {
              const data = attrsResult.data || attrsResult
              const parsed = this.parsePriorityValue(data["custom-priority"])

              if (!parsed) {
                docsToRepair.push({ docId, priority: DEFAULT_PRIORITY })
                if (docsToRepair.length <= 5) {
                  this.pluginInstance.logger.warn(`文档 ${docId} 的priority属性缺失或无效: ${data["custom-priority"]}`)
                }
                return { docId, priority: DEFAULT_PRIORITY }
              }

              if (parsed.needsRepair) {
                docsToRepair.push({ docId, priority: parsed.value })
              }
              return { docId, priority: parsed.value }
            } else {
              this.pluginInstance.logger.error(`查询文档 ${docId} 的priority属性失败: ${attrsResult?.msg || "unknown error"}`)
              docsToRepair.push({ docId, priority: DEFAULT_PRIORITY })
              return { docId, priority: DEFAULT_PRIORITY }
            }
          } catch (err) {
            this.pluginInstance.logger.error(`处理文档 ${docId} 的priority属性结果失败`, err)
            docsToRepair.push({ docId, priority: DEFAULT_PRIORITY })
            return { docId, priority: DEFAULT_PRIORITY }
          }
        })

        allResults.push(...batchResults)
      } catch (err) {
        this.pluginInstance.logger.error(`批量查询第 ${Math.floor(i / batchSize) + 1} 批文档属性失败，回退到单个查询`, err)

        for (const docId of batchIds) {
          try {
            const attrs = await this.pluginInstance.kernelApi.getBlockAttrs(docId)
            const data = attrs.data || attrs
            const parsed = this.parsePriorityValue(data["custom-priority"])

            if (!parsed) {
              docsToRepair.push({ docId, priority: DEFAULT_PRIORITY })
              if (docsToRepair.length <= 5) {
                this.pluginInstance.logger.warn(`文档 ${docId} 的priority属性缺失或无效: ${data["custom-priority"]}`)
              }
              allResults.push({ docId, priority: DEFAULT_PRIORITY })
            } else {
              if (parsed.needsRepair) {
                docsToRepair.push({ docId, priority: parsed.value })
              }
              allResults.push({ docId, priority: parsed.value })
            }
          } catch (singleErr) {
            this.pluginInstance.logger.error(`查询文档 ${docId} 的priority属性失败`, singleErr)
            docsToRepair.push({ docId, priority: DEFAULT_PRIORITY })
            allResults.push({ docId, priority: DEFAULT_PRIORITY })
          }

          await new Promise(resolve => setTimeout(resolve, 10))
        }
      }
    }

    if (docsToRepair.length > 0) {
      this.pluginInstance.logger.warn(`发现 ${docsToRepair.length} 篇文档缺失或异常优先级，批量修复...`)
      showMessage(`检测到 ${docsToRepair.length} 篇文档优先级缺失，正在初始化为默认值...`, 3000, "info")
      await this.batchUpdateDocPriorities(docsToRepair)
    }

    this.pluginInstance.logger.info(`成功查询了 ${allResults.length} 个文档的优先级属性`)
    return allResults
  }

  /**
   * 3.3 更新单个文档的优先级属性
   * 直接设置文档的 custom-priority 属性
   *
   * @param docId 文档ID
   * @param priority 新的优先级值
   */
  public async updateDocPriority(docId: string, priority: number): Promise<void> {
    try {
      if (typeof priority !== "number" || !Number.isFinite(priority)) {
        throw new Error(`无效的优先级值: ${priority}`)
      }
      const clampedPriority = Math.max(MIN_PRIORITY, Math.min(MAX_PRIORITY, priority))

      await this.pluginInstance.kernelApi.setBlockAttrs(docId, {
        "custom-priority": clampedPriority.toFixed(4)
      })

      this.pluginInstance.logger.info(`已更新文档 ${docId} 的优先级为 ${clampedPriority.toFixed(4)}`)
    } catch (error) {
      this.pluginInstance.logger.error(`更新文档 ${docId} 的优先级失败`, error)
      throw error
    }
  }

  /**
   * 3.4 批量更新文档优先级属性
   *
   * @param updates 待更新的文档优先级列表
   * @param batchSize 每批大小，默认 50
   */
  public async batchUpdateDocPriorities(
    updates: Array<{ docId: string; priority: number }>,
    batchSize: number = 50
  ): Promise<void> {
    if (!updates || updates.length === 0) {
      return
    }

    for (let i = 0; i < updates.length; i += batchSize) {
      const chunk = updates.slice(i, i + batchSize)
      if (i > 0) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }

      const priorityBatch = chunk.map(item => {
        const safeValue =
          typeof item.priority === "number" && Number.isFinite(item.priority)
            ? Math.max(MIN_PRIORITY, Math.min(MAX_PRIORITY, item.priority))
            : DEFAULT_PRIORITY
        return {
          blockId: item.docId,
          attrs: {
            "custom-priority": safeValue.toFixed(4)
          }
        }
      })

      try {
        await this.pluginInstance.kernelApi.batchSetBlockAttrs(priorityBatch)
        this.pluginInstance.logger.info(`批量更新了 ${priorityBatch.length} 个文档的优先级`)
      } catch (batchError) {
        this.pluginInstance.logger.error(`批量更新文档优先级失败，回退到单个更新`, batchError)

        for (const item of chunk) {
          try {
            await this.updateDocPriority(item.docId, item.priority)
          } catch (singleError) {
            this.pluginInstance.logger.error(`更新文档 ${item.docId} 的优先级失败`, singleError)
          }
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      }
    }
  }

  /**
   * 5. 轮盘赌算法
   */
  
  /**
   * 5.1 轮盘赌选择算法
   * 根据文档优先级权重随机选择一篇文档
   * 
   * @param items 文档列表及其优先级
   * @returns 选中的文档ID
   */
  private rouletteWheelSelection(items: { docId: string, priority: number }[]): string {
    // 5.1.1 严格校验输入
    if (!items || items.length === 0) {
      throw new Error("轮盘赌选择算法需要至少一个项目")
    }
    
    this.pluginInstance.logger.info(`----------------轮盘赌选择过程----------------`)
    this.pluginInstance.logger.info(`总文档数: ${items.length}`)
    
    // 5.1.2 计算总优先级（使用高精度计算）
    const totalPriority = items.reduce((sum, item) => {
      // 5.1.2.1 确保每个优先级都是有效数字
      if (typeof item.priority !== 'number' || isNaN(item.priority)) {
        throw new Error(`文档 ${item.docId} 的优先级值无效: ${item.priority}`)
      }
      if (item.priority < 0) {
        throw new Error(`文档 ${item.docId} 的优先级值为负数: ${item.priority}`)
      }
      return sum + item.priority
    }, 0)
    
    // 5.1.3 检查总优先级
    if (totalPriority === 0) {
      throw new Error("所有文档的总优先级为0，无法使用轮盘赌算法选择")
    }
    
    this.pluginInstance.logger.info(`文档总优先级值: ${totalPriority.toFixed(6)}`)
    
    // 5.1.4 生成随机数
    const random = Math.random() * totalPriority
    this.pluginInstance.logger.info(`生成随机数: ${random.toFixed(6)} (范围: 0 - ${totalPriority.toFixed(6)})`)
    
    // 5.1.5 记录文档概率分布
    this.pluginInstance.logger.info(`文档概率分布:`)
    // 5.1.5.1 按概率从高到低排序
    const sortedItems = [...items].sort((a, b) => b.priority - a.priority);
    
    // 5.1.6 显示前5个最高概率的文档
    this.pluginInstance.logger.info(`最高概率的5个文档:`)
    for (let i = 0; i < Math.min(5, sortedItems.length); i++) {
      const item = sortedItems[i];
      const ratio = (item.priority / totalPriority) * 100;
      this.pluginInstance.logger.info(`[${i+1}] 文档ID: ${item.docId.substring(0, 8)}..., 优先级: ${item.priority.toFixed(4)}, 概率: ${ratio.toFixed(4)}%`);
    }
    
    // 5.1.7 概率分布统计功能已删除
    
    // 5.1.9 执行轮盘赌选择
    let accumulatedPriority = 0
    for (const item of items) {
      accumulatedPriority += item.priority
      
      // 5.1.9.1 精确比较，避免浮点数精度问题
      if (random <= accumulatedPriority || Math.abs(random - accumulatedPriority) < 1e-10) {
        const ratio = (item.priority / totalPriority) * 100;
        this.pluginInstance.logger.info(`选中文档: ${item.docId}`);
        this.pluginInstance.logger.info(`选中文档优先级: ${item.priority.toFixed(6)}`);
        this.pluginInstance.logger.info(`选中文档概率: ${ratio.toFixed(6)}%`);
        this.pluginInstance.logger.info(`累积优先级值: ${accumulatedPriority.toFixed(6)}`);
        this.pluginInstance.logger.info(`随机值(${random.toFixed(6)}) <= 累积优先级(${accumulatedPriority.toFixed(6)}), 因此选中当前文档`);
        this.pluginInstance.logger.info(`------------------------------------------------`);
        return item.docId
      }
    }
    
    // 5.1.10 处理浮点数精度边缘情况
    const lastItem = items[items.length - 1]
    
    // 5.1.10.1 验证累积概率误差是否在可接受范围内
    const errorMargin = Math.abs(accumulatedPriority - totalPriority)
    if (errorMargin < 1e-10) {
      this.pluginInstance.logger.warn(`由于浮点数精度问题(误差:${errorMargin.toExponential(6)})，选择最后一个文档: ${lastItem.docId}`)
      return lastItem.docId
    }
    
    // 5.1.10.2 处理算法异常
    throw new Error(`轮盘赌选择算法未能选择文档，随机值: ${random}，总优先级: ${totalPriority}，累积优先级: ${accumulatedPriority}，误差: ${errorMargin}`)
  }

  /**
   * 5.2 计算文档在当前优先级配置下被选中的概率
   * 
   * @param docPriority 文档的优先级
   * @param totalPriority 所有文档的总优先级
   * @returns 选中概率的百分比
   */
  public calculateSelectionProbability(docPriority: number, totalPriority: number): number {
    // 5.2.1 严格校验输入
    if (typeof docPriority !== 'number' || isNaN(docPriority)) {
      throw new Error(`无效的文档优先级值: ${docPriority}`)
    }
    
    if (docPriority < 0) {
      throw new Error(`文档优先级不能为负数: ${docPriority}`)
    }
    
    if (typeof totalPriority !== 'number' || isNaN(totalPriority)) {
      throw new Error(`无效的总优先级值: ${totalPriority}`)
    }
    
    if (totalPriority <= 0) {
      throw new Error(`总优先级必须大于0: ${totalPriority}`)
    }
    
    // 5.2.2 记录输入值
    this.pluginInstance.logger.info(`概率计算详细信息:`)
    this.pluginInstance.logger.info(`- 文档优先级(docPriority): ${docPriority.toFixed(6)}`)
    this.pluginInstance.logger.info(`- 总优先级(totalPriority): ${totalPriority.toFixed(6)}`)
    
    // 5.2.3 严格按照数学公式计算概率
    const probability = (docPriority / totalPriority) * 100
    
    // 5.2.4 记录计算结果
    this.pluginInstance.logger.info(`- 原始计算结果: ${probability.toFixed(6)}%`)
    this.pluginInstance.logger.info(`- 四位小数格式: ${probability.toFixed(4)}%`)
    
    // 5.2.5 记录概率计算过程（仅日志，不显示弹窗）
    this.pluginInstance.logger.info(`概率计算过程:`)
    this.pluginInstance.logger.info(`文档优先级: ${docPriority.toFixed(2)}`)
    this.pluginInstance.logger.info(`总体优先级: ${totalPriority.toFixed(2)}`)
    this.pluginInstance.logger.info(`计算结果: (${docPriority.toFixed(2)} / ${totalPriority.toFixed(2)}) × 100 = ${probability.toFixed(4)}%`)
    
    // 5.2.6 返回原始计算结果，不进行任何约束或舍入
    return probability
  }
  
  /**
   * 5.3 获取最近选中文档的概率
   * 
   * @returns 选中概率的百分比
   */
  private _lastSelectionProbability: number = null
  
  public getLastSelectionProbability(): number {
    if (this._lastSelectionProbability === null) {
      throw new Error("概率值尚未计算")
    }
    return this._lastSelectionProbability
  }
  
  /**
   * 6. 访问记录
   */

  /**
   * 6.1.1 公开方法：标记文档为本轮已访问（供 RoamingEngine 选文后复用）
   */
  public async markDocVisited(docId: string): Promise<void> {
    await this.updateVisitCount(docId)
  }

  /**
   * 6.1 更新文档的访问次数
   * 
   * @param docId 文档ID
   */
  private async updateVisitCount(docId: string): Promise<void> {
    try {
      // 6.1.1 获取当前访问次数
      const attrs = await this.pluginInstance.kernelApi.getBlockAttrs(docId)
      const data = attrs.data || attrs
      const currentCount = parseInt(data["custom-visit-count"] || "0", 10)
      
      // 6.1.2 递增并更新访问次数
      await this.pluginInstance.kernelApi.setBlockAttrs(docId, {
        "custom-visit-count": (currentCount + 1).toString()
      })
    } catch (error) {
      this.pluginInstance.logger.error(`更新文档 ${docId} 的访问次数失败`, error)
    }
  }

  /**
   * 6.2 重置所有文档的访问记录
   * 
   * @param filterCondition 可选的过滤条件
   */
  public async resetVisited(filterCondition: string = ""): Promise<void> {
    try {
      // 6.2.1 查找所有已访问的文档
      const sql = `
        SELECT id FROM blocks 
        WHERE type = 'd' 
        ${filterCondition}
        AND id IN (
          SELECT block_id FROM attributes 
          WHERE name = 'custom-visit-count' 
          AND value <> ''
        )
      `
      
      const result = await this.pluginInstance.kernelApi.sql(sql)
      if (result.code !== 0) {
        this.pluginInstance.logger.error(`SQL查询失败，错误码: ${result.code}, 错误信息: ${result.msg}`)
        showMessage("获取文档失败: " + result.msg, 7000, "error")
        throw new Error(result.msg)
      }
      
      const docs = result.data as any[]
      if (!docs || docs.length === 0) {
        this.pluginInstance.logger.info("没有访问记录需要重置")
        showMessage("没有访问记录需要重置", 3000)
        return
      }

      this.pluginInstance.logger.info(`找到 ${docs.length} 篇需要重置访问记录的文档`)

      // 6.2.2 重置所有文档的访问记录
      let successCount = 0
      for (const doc of docs) {
        try {
          await this.pluginInstance.kernelApi.setBlockAttrs(doc.id, {
            "custom-visit-count": ""
          })
          successCount++
        } catch (error) {
          this.pluginInstance.logger.error(`重置文档 ${doc.id} 的访问记录失败`, error)
        }
      }

      // 6.2.3 检查重置结果
      if (successCount === 0) {
        throw new Error("重置所有文档的访问记录都失败了")
      }

      this.pluginInstance.logger.info(`成功重置 ${successCount}/${docs.length} 篇文档的访问记录`)
      showMessage(`已重置 ${successCount} 篇文档的访问记录`, 3000)
    } catch (error) {
      this.pluginInstance.logger.error("重置访问记录失败", error)
      showMessage(`重置失败: ${error.message}`, 5000, "error")
      throw error
    }
  }

  /**
   * 6.3 获取今天已访问的文档数量
   * 
   * @returns 已访问文档数量
   */
  public async getVisitedCount(config?: RandomDocConfig): Promise<number> {
    try {
      const filterCondition = await this.buildFilterCondition(config)
      
      // 6.3.1 构建SQL查询已访问文档
      const sql = `
        SELECT COUNT(id) AS total FROM blocks 
        WHERE type = 'd' 
        ${filterCondition}
        AND id IN (
          SELECT block_id FROM attributes 
          WHERE name = 'custom-visit-count' 
          AND value <> ''
        )
      `
      
      const result = await this.pluginInstance.kernelApi.sql(sql)
      if (result.code !== 0) {
        this.pluginInstance.logger.error(`获取已访问文档数量失败，错误码: ${result.code}, 错误信息: ${result.msg}`)
        return 0
      }
      
      return result.data?.[0]?.total || 0
    } catch (error) {
      this.pluginInstance.logger.error("获取已访问文档数量失败", error)
      return 0
    }
  }

  /**
   * 6.x 获取今日已访问文档详细列表（含id和标题）
   * @returns [{id, content}[]]
   */
  public async getVisitedDocs(config?: RandomDocConfig): Promise<Array<{id: string, content: string}>> {
    try {
      const filterCondition = await this.buildFilterCondition(config)
      const sql = `
        SELECT id, content FROM blocks 
        WHERE type = 'd' 
        ${filterCondition}
        AND id IN (
          SELECT block_id FROM attributes 
          WHERE name = 'custom-visit-count' 
          AND value <> ''
        )
        ORDER BY updated DESC
      `
      const result = await this.pluginInstance.kernelApi.sql(sql)
      if (result.code !== 0) {
        this.pluginInstance.logger.error(`获取已访问文档列表失败，错误码: ${result.code}, 错误信息: ${result.msg}`)
        return []
      }
      return result.data as Array<{id: string, content: string}>
    } catch (error) {
      this.pluginInstance.logger.error("获取已访问文档列表失败", error)
      return []
    }
  }

  /**
   * 6.7 获取文档的漫游次数
   * 获取文档被浏览的总次数（永久记录，不受重置影响）
   * 
   * @param docId 文档ID
   * @returns 漫游次数
   */
  public async getRoamingCount(docId: string): Promise<number> {
    try {
      const attrs = await this.pluginInstance.kernelApi.getBlockAttrs(docId)
      const data = attrs.data || attrs
      const count = parseInt(data["custom-roaming-count"] || "0", 10)
      return count
    } catch (error) {
      this.pluginInstance.logger.error(`获取文档 ${docId} 的漫游次数失败`, error)
      return 0
    }
  }

  /**
   * 6.8 增加文档的漫游次数
   * 当文档被浏览时调用，增加漫游次数
   * 
   * @param docId 文档ID
   */
  public async incrementRoamingCount(docId: string): Promise<void> {
    try {
      const currentCount = await this.getRoamingCount(docId)
      const newCount = currentCount + 1
      const now = new Date().toISOString()
      await this.pluginInstance.kernelApi.setBlockAttrs(docId, {
        "custom-roaming-count": newCount.toString(),
        "custom-roaming-last": now
      })
      this.pluginInstance.logger.info(`文档 ${docId} 的漫游次数已更新为 ${newCount}，上次访问时间：${now}`)
    } catch (error) {
      this.pluginInstance.logger.error(`更新文档 ${docId} 的漫游次数失败`, error)
    }
  }
  
  /**
   * 6.9 获取文档的上次漫游时间
   * @param docId 文档ID
   * @returns ISO字符串或 undefined
   */
  public async getRoamingLastTime(docId: string): Promise<string | undefined> {
    try {
      const attrs = await this.pluginInstance.kernelApi.getBlockAttrs(docId)
      const data = attrs.data || attrs
      return data["custom-roaming-last"]
    } catch (error) {
      this.pluginInstance.logger.error(`获取文档 ${docId} 的上次漫游时间失败`, error)
      return undefined
    }
  }

  /** 6.9.2 Get roaming count list for filtered documents (desc by count). */
  public async getRoamingCountList(
    config?: RandomDocConfig
  ): Promise<Array<{ id: string; title: string; roamingCount: number }>> {
    try {
      const filterCondition = await this.buildFilterCondition(config)
      const aliasedCondition = this.applyAlias(filterCondition, "b")
      const sql = `
        SELECT 
          b.id, 
          b.content, 
          COALESCE(NULLIF(attr.value, ''), '0') AS roamingCount
        FROM blocks b
        LEFT JOIN attributes attr 
          ON attr.block_id = b.id 
          AND attr.name = 'custom-roaming-count'
        WHERE b.type = 'd'
        ${aliasedCondition}
        ORDER BY CAST(COALESCE(NULLIF(attr.value, ''), '0') AS INTEGER) DESC, b.updated DESC
      `

      const result = await this.pluginInstance.kernelApi.sql(sql)
      if (result.code !== 0) {
        this.pluginInstance.logger.error("Failed to load roaming count list", { sql, msg: result.msg })
        return []
      }

      const rows = (result.data as any[]) || []
      return rows.map((row) => ({
        id: row.id,
        title: (row.content || "").trim() || "Untitled document",
        roamingCount: parseInt(row.roamingCount || "0", 10) || 0
      }))
    } catch (error) {
      this.pluginInstance.logger.error("Failed to calculate roaming count list", error)
      return []
    }
  }

  public async resetRoamingCount(docId: string): Promise<void> {
    try {
      await this.pluginInstance.kernelApi.setBlockAttrs(docId, {
        "custom-roaming-count": "0"
      })
    } catch (error) {
      this.pluginInstance.logger.error(`Reset roaming count failed for ${docId}`, error)
      throw error
    }
  }

  /**
   * 6.9.1 公开方法：同时记录漫游与访问（推荐入口复用）
   * - roaming-count 自增，roaming-last 更新
   * - visit-count 自增（首次即置为1）
   */

  public async recordVisitAndRoam(docId: string): Promise<void> {
    await this.updateVisitCount(docId)
    await this.incrementRoamingCount(docId)
  }
  
  /**
   * 7. 工具方法
   */
  
  /**
   * 7.1 构建过滤条件
   * 
   * @param config 可选的配置对象
   * @returns 构建的SQL过滤条件
   */
  public async buildFilterCondition(config?: RandomDocConfig): Promise<string> {
    // 7.1.1 使用传入的配置或当前实例的最新配置
    const targetConfig = config || this.storeConfig
    
    // 7.1.2 从配置中获取过滤模式和相关参数
    const filterMode = targetConfig.filterMode || FilterMode.Notebook
    const notebookId = targetConfig.notebookId || ""
    const rootId = targetConfig.rootId || ""
    const tags = targetConfig.tags || []
    
    // 详细日志：记录当前使用的配置
    this.pluginInstance.logger.info("🏗️ buildFilterCondition 使用的配置:", {
      "是否传入config": !!config,
      "最终使用的filterMode": filterMode,
      "最终使用的notebookId": notebookId,
      "最终使用的rootId": rootId,
      "最终使用的tags": tags,
      "实例this.storeConfig": {
        "filterMode": this.storeConfig.filterMode,
        "notebookId": this.storeConfig.notebookId,
        "rootId": this.storeConfig.rootId,
        "tags": this.storeConfig.tags
      }
    })

    let condition = ""
    
    // 根据筛选模式严格匹配，防止模式切换时的交叉干扰
    if (filterMode === FilterMode.Notebook) {
      // 笔记本模式 - 仅当有笔记本ID时应用过滤
      if (notebookId) {
        const notebookIds = notebookId.split(',')
        if (notebookIds.length > 0) {
          const quotedIds = notebookIds.map(id => `'${id}'`).join(',')
          condition = `AND box IN (${quotedIds})`
          this.pluginInstance.logger.info(`应用笔记本过滤，笔记本IDs: ${quotedIds}`)
        }
      } else {
        this.pluginInstance.logger.info(`笔记本模式但无笔记本ID，不应用过滤条件`)
      }
    } else if (filterMode === FilterMode.Root) {
      // 根文档模式 - 仅当有根文档ID时应用过滤
      if (rootId) {
        condition = `AND path LIKE '%${rootId}%'`
        this.pluginInstance.logger.info(`应用根文档过滤，根文档ID: ${rootId}`)
      } else {
        this.pluginInstance.logger.info(`根文档模式但无根文档ID，不应用过滤条件`)
      }
    } else if (filterMode === FilterMode.Tag) {
      this.debugLog("🏷️ 进入标签过滤模式")
      this.debugLog("📋 传入的tags参数:", tags)
      this.debugLog("🔍 tags类型:", typeof tags)
      this.debugLog("📊 Array.isArray(tags):", Array.isArray(tags))
      
      // 标签模式 - 仅当有标签时应用过滤
      if (tags && Array.isArray(tags) && tags.length > 0) {
        this.debugLog("✅ 标签数组非空，开始处理")
        // 直接使用数组，不需要split操作
        const tagList = tags.filter(tag => tag && tag.trim().length > 0)
        this.debugLog("🧹 过滤后的标签列表:", tagList)
        
        if (tagList.length > 0) {
          this.debugLog("🔨 开始构建标签条件")
          // 找到包含指定标签的文档（通过root_id关联）
          // 标签格式：#标签名#
          const tagConditions = tagList.map(tag => {
            // 确保标签格式为 #标签名#
            let formattedTag = tag.trim()
            if (!formattedTag.startsWith('#')) {
              formattedTag = '#' + formattedTag
            }
            if (!formattedTag.endsWith('#')) {
              formattedTag = formattedTag + '#'
            }
            const sqlCondition = `id IN (SELECT DISTINCT root_id FROM blocks WHERE tag = '${formattedTag}' AND root_id IS NOT NULL AND root_id != '')`
            this.debugLog(`🎯 标签 "${tag}" → 格式化为 "${formattedTag}" → SQL: ${sqlCondition}`)
            return sqlCondition
          })
          condition = `AND (${tagConditions.join(' OR ')})`
          this.debugLog("🏗️ 最终标签筛选条件:", condition)
          this.pluginInstance.logger.info(`应用标签过滤(OR逻辑)，查找包含任一标签的文档，标签列表: ${tagList.join(', ')}`)
        } else {
          this.debugLog("⚠️ 标签模式但过滤后标签列表为空")
          this.pluginInstance.logger.info(`标签模式但标签列表为空，显示所有文档`)
        }
      } else {
        this.debugLog("❌ 标签模式但无有效标签内容")
        this.debugLog("📋 tags:", tags)
        this.pluginInstance.logger.info(`标签模式但无标签内容，显示所有文档`)
      }
    } else if (filterMode === FilterMode.SQL) {
      this.debugLog("🔍 进入SQL筛选过滤模式")
      const sqlQuery = targetConfig.sqlQuery || ""
      this.debugLog("📋 SQL查询语句:", sqlQuery)
      
      // SQL模式 - 仅当有SQL查询语句时应用过滤
      if (sqlQuery && sqlQuery.trim().length > 0) {
        this.debugLog("✅ SQL查询语句非空，开始处理")
        // 执行SQL查询获取文档ID列表
        try {
          const sqlResult = await this.pluginInstance.kernelApi.sql(sqlQuery.trim())
          if (sqlResult.code === 0 && sqlResult.data && Array.isArray(sqlResult.data) && sqlResult.data.length > 0) {
            // 提取所有的文档ID
            const docIds = sqlResult.data.map(row => {
              // 取第一个字段的值作为文档ID
              const firstKey = Object.keys(row)[0]
              return row[firstKey]
            }).filter(id => id && typeof id === 'string')
            
            if (docIds.length > 0) {
              this.debugLog(`🎯 SQL查询返回 ${docIds.length} 个文档ID:`, docIds.slice(0, 5))
              // 构建IN条件，限制在这些文档ID范围内
              const quotedIds = docIds.map(id => `'${id}'`).join(',')
              condition = `AND id IN (${quotedIds})`
              this.debugLog("🏗️ 最终SQL筛选条件:", condition)
              this.pluginInstance.logger.info(`应用SQL筛选，查询返回 ${docIds.length} 个文档`)
            } else {
              this.debugLog("⚠️ SQL查询结果中没有有效的文档ID")
              this.pluginInstance.logger.info(`SQL查询结果中没有有效的文档ID，显示所有文档`)
            }
          } else {
            this.debugLog("⚠️ SQL查询没有返回数据")
            this.pluginInstance.logger.info(`SQL查询没有返回数据，显示所有文档`)
          }
        } catch (error) {
          this.debugError("❌ SQL查询执行失败:", error)
          this.pluginInstance.logger.error(`SQL查询执行失败: ${error.message}`)
          // SQL查询失败时抛出错误，让上层处理
          throw new Error(`SQL查询执行失败: ${error.message}`)
        }
      } else {
        this.debugLog("❌ SQL模式但无SQL查询语句")
        this.pluginInstance.logger.info(`SQL模式但无SQL查询语句，显示所有文档`)
      }
    }
    
    return condition
  }
  
  /**
   * 7.2 构建一个空的过滤条件
   * 用于处理所有文档，不使用任何筛选条件
   * 
   * @returns 空过滤条件
   */
  private buildEmptyFilterCondition(): string {
    return ""
  }

  /**
   * 7.3 清空所有文档的优先级、漫游记录和访问记录数据
   * 完全卸载插件前使用，删除所有相关属性
   * 优化版本：使用分页处理和批量操作避免资源耗尽
   *
   * @param progressCallback 可选的进度回调函数
   * @returns 清理结果统计信息
   */
  public async clearAllDocumentData(
    progressCallback?: (current: number, total: number) => void
  ): Promise<{
    totalDocs: number,
    clearedDocs: number,
    clearedPriorityCount: number,
    clearedRoamingCount: number,
    clearedRoamingLast: number,
    clearedVisitCount: number
  }> {
    try {
      // 7.3.1 使用空过滤条件，处理所有文档
      const filterCondition = this.buildEmptyFilterCondition()
      this.pluginInstance.logger.info("清空数据: 使用空过滤条件，将处理所有文档")

      // 7.3.2 初始化统计变量
      let totalClearedDocs = 0
      let totalClearedPriority = 0
      let totalClearedRoamingCount = 0
      let totalClearedRoamingLast = 0
      let totalClearedVisitCount = 0

      // 7.3.3 获取所有文档总数
      const countSql = `
        SELECT COUNT(id) AS total FROM blocks
        WHERE type = 'd'
        ${filterCondition}
      `

      const countResult = await this.pluginInstance.kernelApi.sql(countSql)
      if (countResult.code !== 0) {
        throw new Error(countResult.msg)
      }

      const totalDocCount = countResult.data?.[0]?.total || 0
      this.pluginInstance.logger.info(`符合条件的文档总数: ${totalDocCount}`)

      if (totalDocCount === 0) {
        return {
          totalDocs: 0,
          clearedDocs: 0,
          clearedPriorityCount: 0,
          clearedRoamingCount: 0,
          clearedRoamingLast: 0,
          clearedVisitCount: 0
        }
      }

      // 7.3.4 显示处理范围提示
      showMessage(`将清空所有文档的优先级、漫游记录和访问记录数据 (共${totalDocCount}篇)`, 3000, "info")

      // 7.3.5 使用分页处理避免内存耗尽
      const pageSize = 1000 // 每页处理1000个文档，避免内存耗尽

      // 7.3.6 分页处理所有文档
      for (let offset = 0; offset < totalDocCount; offset += pageSize) {
        const currentPage = Math.floor(offset / pageSize) + 1
        const totalPages = Math.ceil(totalDocCount / pageSize)

        this.pluginInstance.logger.info(`处理第 ${currentPage}/${totalPages} 页文档，偏移量: ${offset}`)
        showMessage(`正在处理第 ${currentPage}/${totalPages} 页文档...`, 1000, "info")

        // 7.3.6.1 获取当前页的文档
        const pageSql = `
          SELECT id FROM blocks
          WHERE type = 'd'
          ${filterCondition}
          LIMIT ${pageSize} OFFSET ${offset}
        `

        const pageResult = await this.pluginInstance.kernelApi.sql(pageSql)
        if (pageResult.code !== 0) {
          throw new Error(pageResult.msg)
        }

        const pageDocs = pageResult.data as any[] || []
        this.pluginInstance.logger.info(`获取到第 ${currentPage} 页，共 ${pageDocs.length} 篇文档`)

        if (pageDocs.length === 0) {
          this.pluginInstance.logger.warn(`第 ${currentPage} 页没有文档，跳过`)
          continue
        }

        // 7.3.6.2 批量处理当前页文档
        const batchSize = 50 // 每批处理50个文档，避免资源耗尽
        const batchUpdates: Array<{blockId: string, attrs: any}> = []

        for (let i = 0; i < pageDocs.length; i++) {
          const doc = pageDocs[i]
          const globalIndex = offset + i

          // 7.3.6.3 调用进度回调
          if (progressCallback) {
            progressCallback(globalIndex + 1, totalDocCount)
          }

          // 7.3.6.4 清空优先级、生命周期、漫游和访问记录属性
          const attrsToClear = {
            "custom-priority": "",
            "custom-roaming-count": "",
            "custom-roaming-last": "",
            "custom-visit-count": "",
            "custom-roam-state": "",
            "custom-priority-meta": "",
          }

          // 7.3.6.5 加入批量更新列表
          batchUpdates.push({
            blockId: doc.id,
            attrs: attrsToClear
          })

          // 7.3.6.6 批量执行更新操作
          if (batchUpdates.length >= batchSize || i === pageDocs.length - 1) {
            if (batchUpdates.length > 0) {
              try {
                await this.pluginInstance.kernelApi.batchSetBlockAttrs(batchUpdates)

                // 更新统计信息
                totalClearedDocs += batchUpdates.length
                totalClearedPriority += batchUpdates.length
                totalClearedRoamingCount += batchUpdates.length
                totalClearedRoamingLast += batchUpdates.length
                totalClearedVisitCount += batchUpdates.length

                this.pluginInstance.logger.info(`批量清空了 ${batchUpdates.length} 个文档的数据`)
                batchUpdates.length = 0 // 清空列表
              } catch (updateError) {
                this.pluginInstance.logger.error(`批量清空文档数据失败，回退到单个更新`, updateError)

                // 批量更新失败时，回退到单个更新
                for (const item of batchUpdates) {
                  try {
                    await this.pluginInstance.kernelApi.setBlockAttrs(item.blockId, item.attrs)

                    // 更新统计信息
                    totalClearedDocs++
                    totalClearedPriority++
                    totalClearedRoamingCount++
                    totalClearedRoamingLast++
                    totalClearedVisitCount++
                  } catch (singleUpdateError) {
                    this.pluginInstance.logger.error(`清空文档 ${item.blockId} 的数据失败`, singleUpdateError)
                  }
                }
                batchUpdates.length = 0
              }
            }
          }

          // 7.3.6.7 每处理500个文档显示一次进度
          if (globalIndex % 500 === 0 || globalIndex === totalDocCount - 1) {
            const progress = Math.floor((globalIndex + 1) / totalDocCount * 100)
            showMessage(`正在清空文档数据: ${globalIndex + 1}/${totalDocCount} (${progress}%)`, 1000, "info")
          }
        }

        // 7.3.6.8 添加页间延迟，避免资源耗尽
        if (currentPage < totalPages) {
          await new Promise(resolve => setTimeout(resolve, 100))
        }
      }

      // 7.3.7 显示完成信息
      this.pluginInstance.logger.info(`成功清空 ${totalClearedDocs}/${totalDocCount} 篇文档的数据`)
      showMessage(`已清空 ${totalClearedDocs} 篇文档的优先级、漫游记录和访问记录数据`, 5000, "info")

      return {
        totalDocs: totalDocCount,
        clearedDocs: totalClearedDocs,
        clearedPriorityCount: totalClearedPriority,
        clearedRoamingCount: totalClearedRoamingCount,
        clearedRoamingLast: totalClearedRoamingLast,
        clearedVisitCount: totalClearedVisitCount
      }

    } catch (error) {
      this.pluginInstance.logger.error("清空所有文档数据失败", error)
      showMessage(`清空数据失败: ${error.message}`, 5000, "error")
      throw error
    }
  }

  private applyAlias(condition: string, alias: string): string {
    if (!condition || !alias) return condition
    return condition.replace(/\b(box|id|path)\b/g, (match, _p1, offset, full) => {
      const before = full[offset - 1]
      if (before === ".") return match
      return `${alias}.${match}`
    })
  }

  /**
   * 获取所有可用标签
   * 从数据库中获取所有存在的标签，用于下拉选择
   */
  public async getAllAvailableTags(): Promise<string[]> {
    try {
      const sql = `SELECT tag FROM blocks WHERE tag IS NOT NULL AND tag != "" GROUP BY tag ORDER BY tag`
      const result = await this.pluginInstance.kernelApi.sql(sql)
      
      // 检查返回结果格式
      if (result.code !== 0) {
        this.pluginInstance.logger.error(`SQL执行失败，错误码: ${result.code}, 错误信息: ${result.msg}`)
        return []
      }
      
      const actualData = result.data || []
      
      if (actualData && actualData.length > 0) {
        // 处理标签数据，包括复合标签（如 "#展开# #练习#"）
        const allTags = new Set<string>()
        
        actualData.forEach((row) => {
          const tagValue = row.tag
          if (tagValue) {
            // 拆分复合标签（多个标签用空格分隔）
            const individualTags = tagValue.split(/\s+/).filter(t => t.trim().length > 0)
            
            individualTags.forEach(tag => {
              // 去除 # 前后缀，返回纯标签名
              let cleanTag = tag.trim()
              
              if (cleanTag.startsWith('#')) {
                cleanTag = cleanTag.substring(1)
              }
              if (cleanTag.endsWith('#')) {
                cleanTag = cleanTag.substring(0, cleanTag.length - 1)
              }
              
              if (cleanTag.length > 0) {
                allTags.add(cleanTag)
              }
            })
          }
        })
        
        const tags = Array.from(allTags).sort()
        this.pluginInstance.logger.info(`获取到 ${tags.length} 个可用标签`)
        return tags
      } else {
        return []
      }
      
    } catch (error) {
      this.debugError("❌ getAllAvailableTags 发生错误:", error)
      this.debugError("❌ 错误详情:", error.message)
      this.debugError("❌ 错误堆栈:", error.stack)
      this.pluginInstance.logger.error("获取可用标签失败", error)
      return []
    }
  }
}

export { IncrementalReviewer }
export default IncrementalReviewer 
