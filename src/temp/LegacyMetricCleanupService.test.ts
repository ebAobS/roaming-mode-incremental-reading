import { describe, expect, it, vi } from "vitest"
import LegacyMetricCleanupService from "./LegacyMetricCleanupService"

const createCleanupMock = (rows: Array<{ blockId: string; attrName: string }>) => {
  const batchSetCalls: Array<Array<{ blockId: string; attrs: Record<string, string> }>> = []
  const singleSetCalls: Array<{ blockId: string; attrs: Record<string, string> }> = []
  const sqlCalls: string[] = []

  const kernelApi = {
    sql: vi.fn(async (stmt: string) => {
      sqlCalls.push(stmt)
      const match = /LIMIT (\d+) OFFSET (\d+)/.exec(stmt)
      if (!match) throw new Error("必须分页查询")
      const limit = Number(match[1])
      const offset = Number(match[2])
      return {
        code: 0,
        msg: "",
        data: rows.slice(offset, offset + limit),
      }
    }),
    batchSetBlockAttrs: vi.fn(async (items: Array<{ blockId: string; attrs: Record<string, string> }>) => {
      batchSetCalls.push(items)
      return items.map(() => ({ code: 0, msg: "", data: null }))
    }),
    setBlockAttrs: vi.fn(async (blockId: string, attrs: Record<string, string>) => {
      singleSetCalls.push({ blockId, attrs })
      return { code: 0, msg: "", data: null }
    }),
  }

  const plugin = {
    kernelApi,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  }

  const service = new LegacyMetricCleanupService(plugin as any)
  return { service, kernelApi, batchSetCalls, singleSetCalls, sqlCalls }
}

describe("LegacyMetricCleanupService 旧版指标属性清理服务", () => {
  it("支持分页扫描并准确聚合所有 custom-metric-* 属性（含自定义指标），忽略非指标属性", async () => {
    const rows: Array<{ blockId: string; attrName: string }> = []
    for (let i = 0; i < 1005; i++) {
      rows.push({ blockId: `doc-${i}`, attrName: "custom-metric-importance" })
    }
    rows.push({ blockId: "doc-0", attrName: "custom-metric-urgency" })
    rows.push({ blockId: "doc-0", attrName: "custom-metric-custom_tag" })
    rows.push({ blockId: "doc-0", attrName: "custom-priority" })

    const { service, sqlCalls } = createCleanupMock(rows)
    const scan = await service.scanLegacyMetrics()

    expect(sqlCalls).toHaveLength(2)
    expect(scan.docCount).toBe(1005)
    expect(scan.totalAttrCount).toBe(1007)
    expect(scan.metricAttrNames).toEqual([
      "custom-metric-custom_tag",
      "custom-metric-importance",
      "custom-metric-urgency",
    ])
    expect(scan.targets.find(t => t.docId === "doc-0")?.metricAttrs).toEqual([
      "custom-metric-custom_tag",
      "custom-metric-importance",
      "custom-metric-urgency",
    ])
  })

  it("批量删除仅置空 custom-metric-* 字段，绝不触碰 custom-priority", async () => {
    const { service, batchSetCalls } = createCleanupMock([
      { blockId: "doc-1", attrName: "custom-metric-importance" },
      { blockId: "doc-1", attrName: "custom-metric-difficulty" },
      { blockId: "doc-2", attrName: "custom-metric-urgency" },
    ])

    const progressHistory: Array<[number, number]> = []
    const result = await service.cleanupLegacyMetrics(undefined, (cur, total) => {
      progressHistory.push([cur, total])
    })

    expect(result).toEqual({
      totalDocs: 2,
      cleanedDocs: 2,
      failedDocs: 0,
      cleanedAttrCount: 3,
      metricAttrNames: [
        "custom-metric-difficulty",
        "custom-metric-importance",
        "custom-metric-urgency",
      ],
    })
    expect(batchSetCalls).toHaveLength(1)
    expect(batchSetCalls[0]).toEqual([
      {
        blockId: "doc-1",
        attrs: {
          "custom-metric-difficulty": "",
          "custom-metric-importance": "",
        },
      },
      {
        blockId: "doc-2",
        attrs: {
          "custom-metric-urgency": "",
        },
      },
    ])
    expect(progressHistory).toEqual([[2, 2]])
  })

  it("批量请求异常时自动回退到单篇清理并统计成功与失败数量", async () => {
    const { service, kernelApi, singleSetCalls } = createCleanupMock([
      { blockId: "doc-ok", attrName: "custom-metric-importance" },
      { blockId: "doc-fail", attrName: "custom-metric-urgency" },
    ])

    kernelApi.batchSetBlockAttrs.mockRejectedValueOnce(new Error("network error"))
    kernelApi.setBlockAttrs.mockImplementation(async (blockId: string, attrs: Record<string, string>) => {
      singleSetCalls.push({ blockId, attrs })
      if (blockId === "doc-fail") {
        throw new Error("write failed")
      }
      return { code: 0, msg: "", data: null }
    })

    const result = await service.cleanupLegacyMetrics()

    expect(singleSetCalls).toHaveLength(2)
    expect(result).toEqual({
      totalDocs: 2,
      cleanedDocs: 1,
      failedDocs: 1,
      cleanedAttrCount: 1,
      metricAttrNames: ["custom-metric-importance"],
    })
  })

  it("工作空间无旧版指标属性时直接返回零统计且不发起写请求", async () => {
    const { service, batchSetCalls, singleSetCalls } = createCleanupMock([])
    const result = await service.cleanupLegacyMetrics()

    expect(result).toEqual({
      totalDocs: 0,
      cleanedDocs: 0,
      failedDocs: 0,
      cleanedAttrCount: 0,
      metricAttrNames: [],
    })
    expect(batchSetCalls).toHaveLength(0)
    expect(singleSetCalls).toHaveLength(0)
  })
})
