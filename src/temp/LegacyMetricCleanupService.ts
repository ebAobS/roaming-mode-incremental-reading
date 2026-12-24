/**
 * [TEMP-CLEANUP] 临时清理服务：扫描并删除工作空间所有文档中的旧版文档指标属性 (custom-metric-*)。
 *
 * 清理完成后可直接删除整个 src/temp 目录，并移除 RandomDocSetting.svelte 中
 * [TEMP-CLEANUP:START] 与 [TEMP-CLEANUP:END] 之间的引用。
 */

import type RandomDocPlugin from "../index"

export const LEGACY_METRIC_ATTR_PREFIX = "custom-metric-"

export interface LegacyMetricDocTarget {
  docId: string
  metricAttrs: string[]
}

export interface LegacyMetricScanResult {
  docCount: number
  totalAttrCount: number
  metricAttrNames: string[]
  targets: LegacyMetricDocTarget[]
}

export interface LegacyMetricCleanupResult {
  totalDocs: number
  cleanedDocs: number
  failedDocs: number
  cleanedAttrCount: number
  metricAttrNames: string[]
}

export class LegacyMetricCleanupService {
  private pluginInstance: RandomDocPlugin

  constructor(pluginInstance: RandomDocPlugin) {
    this.pluginInstance = pluginInstance
  }

  /**
   * 扫描工作空间所有文档中残留的旧版指标属性（custom-metric-*）
   */
  public async scanLegacyMetrics(): Promise<LegacyMetricScanResult> {
    const pageSize = 1000
    const docAttrMap = new Map<string, Set<string>>()
    const allAttrNames = new Set<string>()

    for (let offset = 0; ; offset += pageSize) {
      const sql = `
        SELECT a.block_id AS blockId, a.name AS attrName
        FROM attributes a
        INNER JOIN blocks b ON b.id = a.block_id
        WHERE b.type = 'd'
          AND a.name LIKE '${LEGACY_METRIC_ATTR_PREFIX}%'
          AND a.value <> ''
        ORDER BY a.block_id, a.name
        LIMIT ${pageSize} OFFSET ${offset}
      `
      const result = await this.pluginInstance.kernelApi.sql(sql)
      if (result.code !== 0) {
        throw new Error(result.msg || "扫描旧版文档指标属性失败")
      }

      const rows = Array.isArray(result.data) ? (result.data as Array<{ blockId?: string; attrName?: string }>) : []
      for (const row of rows) {
        const docId = typeof row?.blockId === "string" ? row.blockId.trim() : ""
        const attrName = typeof row?.attrName === "string" ? row.attrName.trim() : ""
        if (!docId || !attrName.startsWith(LEGACY_METRIC_ATTR_PREFIX)) {
          continue
        }

        let attrSet = docAttrMap.get(docId)
        if (!attrSet) {
          attrSet = new Set<string>()
          docAttrMap.set(docId, attrSet)
        }
        attrSet.add(attrName)
        allAttrNames.add(attrName)
      }

      if (rows.length < pageSize) {
        break
      }
    }

    const targets: LegacyMetricDocTarget[] = []
    let totalAttrCount = 0

    for (const [docId, attrSet] of docAttrMap.entries()) {
      const metricAttrs = Array.from(attrSet).sort()
      totalAttrCount += metricAttrs.length
      targets.push({ docId, metricAttrs })
    }

    return {
      docCount: targets.length,
      totalAttrCount,
      metricAttrNames: Array.from(allAttrNames).sort(),
      targets,
    }
  }

  /**
   * 批量删除所有文档中的旧版指标属性（custom-metric-*），不影响 custom-priority 及其他属性
   */
  public async cleanupLegacyMetrics(
    targets?: LegacyMetricDocTarget[],
    progressCallback?: (current: number, total: number) => void
  ): Promise<LegacyMetricCleanupResult> {
    const resolvedTargets = targets ?? (await this.scanLegacyMetrics()).targets
    const totalDocs = resolvedTargets.length

    if (totalDocs === 0) {
      return {
        totalDocs: 0,
        cleanedDocs: 0,
        failedDocs: 0,
        cleanedAttrCount: 0,
        metricAttrNames: [],
      }
    }

    const batchSize = 50
    let processedDocs = 0
    let cleanedDocs = 0
    let failedDocs = 0
    let cleanedAttrCount = 0
    const cleanedAttrNames = new Set<string>()

    for (let i = 0; i < totalDocs; i += batchSize) {
      const chunk = resolvedTargets.slice(i, i + batchSize)
      if (i > 0) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }

      const batchPayload = chunk
        .map(target => {
          const safeMetricAttrs = target.metricAttrs.filter(attr => attr.startsWith(LEGACY_METRIC_ATTR_PREFIX))
          const attrs: Record<string, string> = {}
          for (const attr of safeMetricAttrs) {
            attrs[attr] = ""
          }
          return {
            docId: target.docId,
            safeMetricAttrs,
            payload: { blockId: target.docId, attrs },
          }
        })
        .filter(item => item.safeMetricAttrs.length > 0)

      if (batchPayload.length === 0) {
        processedDocs += chunk.length
        progressCallback?.(processedDocs, totalDocs)
        continue
      }

      try {
        const responses = await this.pluginInstance.kernelApi.batchSetBlockAttrs(
          batchPayload.map(item => item.payload)
        )

        for (let idx = 0; idx < batchPayload.length; idx++) {
          const item = batchPayload[idx]
          const resp = responses?.[idx]
          if (resp && resp.code === 0) {
            cleanedDocs++
            cleanedAttrCount += item.safeMetricAttrs.length
            item.safeMetricAttrs.forEach(attr => cleanedAttrNames.add(attr))
          } else {
            const fallbackOk = await this.cleanupSingleDoc(item.docId, item.payload.attrs)
            if (fallbackOk) {
              cleanedDocs++
              cleanedAttrCount += item.safeMetricAttrs.length
              item.safeMetricAttrs.forEach(attr => cleanedAttrNames.add(attr))
            } else {
              failedDocs++
            }
          }
        }
      } catch (batchError) {
        this.pluginInstance.logger?.error?.("批量清理旧版文档指标属性失败，回退到单个文档清理", batchError)

        for (const item of batchPayload) {
          const fallbackOk = await this.cleanupSingleDoc(item.docId, item.payload.attrs)
          if (fallbackOk) {
            cleanedDocs++
            cleanedAttrCount += item.safeMetricAttrs.length
            item.safeMetricAttrs.forEach(attr => cleanedAttrNames.add(attr))
          } else {
            failedDocs++
          }
        }
      }

      processedDocs = Math.min(totalDocs, i + chunk.length)
      progressCallback?.(processedDocs, totalDocs)
    }

    return {
      totalDocs,
      cleanedDocs,
      failedDocs,
      cleanedAttrCount,
      metricAttrNames: Array.from(cleanedAttrNames).sort(),
    }
  }

  private async cleanupSingleDoc(docId: string, attrs: Record<string, string>): Promise<boolean> {
    try {
      const resp = await this.pluginInstance.kernelApi.setBlockAttrs(docId, attrs)
      return !resp || resp.code === 0
    } catch (error) {
      this.pluginInstance.logger?.error?.(`清理文档 ${docId} 的旧版指标属性失败`, error)
      return false
    }
  }
}

export default LegacyMetricCleanupService
