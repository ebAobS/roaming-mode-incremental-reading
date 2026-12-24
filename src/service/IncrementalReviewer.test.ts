import { describe, expect, it, vi } from "vitest"
import RandomDocConfig from "../models/RandomDocConfig"

vi.mock("siyuan", () => ({
  showMessage: vi.fn(),
}))

import IncrementalReviewer, { DEFAULT_PRIORITY } from "./IncrementalReviewer"

interface MockDoc {
  id: string
  content: string
  attrs: Record<string, string>
}

const createMockEnv = (initialDocs: MockDoc[]) => {
  const docs = new Map<string, MockDoc>(
    initialDocs.map(doc => [doc.id, { ...doc, attrs: { ...doc.attrs } }])
  )
  const setCalls: Array<{ blockId: string; attrs: Record<string, string> }> = []
  const batchSetCalls: Array<Array<{ blockId: string; attrs: Record<string, string> }>> = []

  const applyAttrs = (blockId: string, attrs: Record<string, string>) => {
    const doc = docs.get(blockId)
    if (!doc) return
    for (const [k, v] of Object.entries(attrs)) {
      if (v === "") {
        delete doc.attrs[k]
      } else {
        doc.attrs[k] = v
      }
    }
  }

  const kernelApi = {
    sql: vi.fn(async (stmt: string) => {
      const normalized = stmt.replace(/\s+/g, " ").trim()
      const all = Array.from(docs.values())

      if (/^SELECT COUNT\(id\) AS total/i.test(normalized)) {
        return { code: 0, msg: "", data: [{ total: all.length }] }
      }

      if (/FROM attributes WHERE name = 'custom-priority'/i.test(normalized)) {
        const rows = all
          .filter(d => d.attrs["custom-priority"] !== undefined)
          .map(d => ({ block_id: d.id, value: d.attrs["custom-priority"] }))
        return { code: 0, msg: "", data: rows }
      }

      if (/LEFT JOIN attributes attr/i.test(normalized)) {
        return {
          code: 0,
          msg: "",
          data: all.map(d => ({
            id: d.id,
            content: d.content,
            box: "nb-1",
            path: `/${d.id}.sy`,
            hpath: `/${d.id}`,
            updated: "20260101",
            created: "20260101",
            tag: "",
            priorityValue: d.attrs["custom-priority"] ?? null,
          })),
        }
      }

      if (/^SELECT id, content FROM blocks/i.test(normalized)) {
        return {
          code: 0,
          msg: "",
          data: all.map(d => ({ id: d.id, content: d.content })),
        }
      }

      if (/^SELECT id FROM blocks/i.test(normalized)) {
        return {
          code: 0,
          msg: "",
          data: all.map(d => ({ id: d.id })),
        }
      }

      return { code: 0, msg: "", data: [] }
    }),
    getBlockByID: vi.fn(async (id: string) => {
      const doc = docs.get(id)
      return doc ? { id: doc.id, content: doc.content } : null
    }),
    getBlockAttrs: vi.fn(async (id: string) => {
      const doc = docs.get(id)
      return { code: 0, msg: "", data: { ...(doc?.attrs || {}) } }
    }),
    batchGetBlockAttrs: vi.fn(async (ids: string[]) => {
      return ids.map(id => {
        const doc = docs.get(id)
        return { code: 0, msg: "", data: { ...(doc?.attrs || {}) } }
      })
    }),
    setBlockAttrs: vi.fn(async (blockId: string, attrs: Record<string, string>) => {
      setCalls.push({ blockId, attrs: { ...attrs } })
      applyAttrs(blockId, attrs)
      return { code: 0, msg: "", data: null }
    }),
    batchSetBlockAttrs: vi.fn(async (items: Array<{ blockId: string; attrs: Record<string, string> }>) => {
      batchSetCalls.push(items.map(i => ({ blockId: i.blockId, attrs: { ...i.attrs } })))
      items.forEach(item => applyAttrs(item.blockId, item.attrs))
      return items.map(() => ({ code: 0, msg: "", data: null }))
    }),
  }

  const plugin = {
    kernelApi,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    isDebugLogEnabled: () => false,
  }

  const config = new RandomDocConfig()
  config.excludeVisited = false
  const reviewer = new IncrementalReviewer(config, plugin as any)

  return { docs, kernelApi, plugin, config, reviewer, setCalls, batchSetCalls }
}

describe("IncrementalReviewer 纯优先级重构测试", () => {
  it("getDocPriority 直接读取 custom-priority，保留 0，不读写任何指标属性", async () => {
    const { reviewer, docs, setCalls } = createMockEnv([
      { id: "doc-normal", content: "Normal", attrs: { "custom-priority": "7.2500" } },
      { id: "doc-zero", content: "Zero", attrs: { "custom-priority": "0.0000" } },
      { id: "doc-missing", content: "Missing", attrs: {} },
      { id: "doc-high", content: "High", attrs: { "custom-priority": "15" } },
    ])

    await expect(reviewer.getDocPriority("doc-normal")).resolves.toBe(7.25)
    await expect(reviewer.getDocPriority("doc-zero")).resolves.toBe(0)
    await expect(reviewer.getDocPriority("doc-missing")).resolves.toBe(DEFAULT_PRIORITY)
    await expect(reviewer.getDocPriority("doc-high")).resolves.toBe(10)

    expect(docs.get("doc-missing")?.attrs).toEqual({ "custom-priority": "5.0000" })
    expect(docs.get("doc-high")?.attrs).toEqual({ "custom-priority": "10.0000" })
    expect(setCalls.every(call => Object.keys(call.attrs).every(k => !k.startsWith("custom-metric-")))).toBe(true)
  })

  it("batchGetDocumentPriorities 通过单次 SQL 查优先级、不触发 batchGetBlockAttrs 并自动修复缺失值", async () => {
    const { reviewer, docs, batchSetCalls, kernelApi } = createMockEnv([
      { id: "d1", content: "Doc 1", attrs: { "custom-priority": "8.5000" } },
      { id: "d2", content: "Doc 2", attrs: {} },
      { id: "d3", content: "Doc 3", attrs: { "custom-priority": "-3" } },
    ])

    const list = await reviewer.batchGetDocumentPriorities(["d1", "d2", "d3"])

    expect(kernelApi.batchGetBlockAttrs).not.toHaveBeenCalled()
    expect(list).toEqual([
      { docId: "d1", priority: 8.5 },
      { docId: "d2", priority: 5 },
      { docId: "d3", priority: 0 },
    ])
    expect(batchSetCalls).toHaveLength(1)
    expect(batchSetCalls[0]).toEqual([
      { blockId: "d2", attrs: { "custom-priority": "5.0000" } },
      { blockId: "d3", attrs: { "custom-priority": "0.0000" } },
    ])
    expect(docs.get("d2")?.attrs).toEqual({ "custom-priority": "5.0000" })
  })

  it("getRandomDoc 在绝对优先级与轮盘赌模式下均直接基于 custom-priority 运行", async () => {
    const { reviewer, config, docs } = createMockEnv([
      { id: "low", content: "Low", attrs: { "custom-priority": "2.0000" } },
      { id: "high", content: "High", attrs: { "custom-priority": "9.0000" } },
    ])

    config.absolutePriorityProb = 1
    const absResult = await reviewer.getRandomDoc(config)
    expect(absResult).toEqual({ docId: "high", isAbsolutePriority: true })
    expect(docs.get("high")?.attrs["custom-visit-count"]).toBe("1")

    config.absolutePriorityProb = 0
    const rouletteResult = await reviewer.getRandomDoc(config)
    expect(typeof rouletteResult === "object" && ["low", "high"].includes(rouletteResult.docId)).toBe(true)
    expect(reviewer.getLastSelectionProbability()).toBeGreaterThan(0)
  })

  it("getPriorityList 按 custom-priority 从高到低排序", async () => {
    const { reviewer } = createMockEnv([
      { id: "a", content: "# A", attrs: { "custom-priority": "3.0000" } },
      { id: "b", content: "# B", attrs: { "custom-priority": "9.5000" } },
      { id: "c", content: "# C", attrs: {} },
    ])

    const list = await reviewer.getPriorityList()
    expect(list.map(item => ({ id: item.id, priority: item.priority }))).toEqual([
      { id: "b", priority: 9.5 },
      { id: "c", priority: 5 },
      { id: "a", priority: 3 },
    ])
  })

  it("clearAllDocumentData 仅清空优先级与漫游/访问属性，不再涉及指标字段", async () => {
    const { reviewer, docs, batchSetCalls } = createMockEnv([
      {
        id: "d1",
        content: "Doc 1",
        attrs: {
          "custom-priority": "6.0000",
          "custom-roaming-count": "3",
          "custom-roaming-last": "2026-01-01T00:00:00.000Z",
          "custom-visit-count": "1",
          "custom-other": "keep-me",
        },
      },
    ])

    const result = await reviewer.clearAllDocumentData()

    expect(result).toEqual({
      totalDocs: 1,
      clearedDocs: 1,
      clearedPriorityCount: 1,
      clearedRoamingCount: 1,
      clearedRoamingLast: 1,
      clearedVisitCount: 1,
    })
    expect(batchSetCalls[0][0].attrs).toEqual({
      "custom-priority": "",
      "custom-roaming-count": "",
      "custom-roaming-last": "",
      "custom-visit-count": "",
      "custom-roam-state": "",
      "custom-priority-meta": "",
    })
    expect(docs.get("d1")?.attrs).toEqual({ "custom-other": "keep-me" })
  })
})
