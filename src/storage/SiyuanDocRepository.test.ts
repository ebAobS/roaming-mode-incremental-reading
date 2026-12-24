import { describe, expect, it, vi } from "vitest"
import { SiyuanDocRepository } from "./SiyuanDocRepository"

describe("SiyuanDocRepository 高性能 SQL 与思源原生检索测试", () => {
  it("batchGetPrioritiesBySql 通过单次 SQL 查出优先级并正确标识缺失/越界", async () => {
    const sqlMock = vi.fn(async (stmt: string) => {
      expect(stmt).toContain("FROM attributes")
      return {
        code: 0,
        msg: "",
        data: [
          { block_id: "d1", value: "8.25" },
          { block_id: "d3", value: "12.5" },
        ],
      }
    })

    const repo = new SiyuanDocRepository({ sql: sqlMock })
    const result = await repo.batchGetPrioritiesBySql(["d1", "d2", "d3"])

    expect(sqlMock).toHaveBeenCalledTimes(1)
    expect(result).toEqual([
      { docId: "d1", priority: 8.25, needsRepair: false },
      { docId: "d2", priority: 5.0, needsRepair: true },
      { docId: "d3", priority: 10.0, needsRepair: true },
    ])
  })

  it("searchSemanticDocs 调用思源 method=4 语义搜索并按文档去重聚合最高分", async () => {
    const searchMock = vi.fn(async (params: any) => {
      expect(params.method).toBe(4)
      return {
        code: 0,
        msg: "",
        data: {
          blocks: [
            {
              rootID: "doc-a",
              box: "nb1",
              path: "/doc-a.sy",
              hPath: "/技术/分布式系统",
              children: [
                { id: "blk-1", content: "Raft 选举", score: 0.91 },
                { id: "blk-2", content: "日志复制", score: 0.72 },
              ],
            },
            {
              id: "blk-3",
              rootID: "doc-b",
              content: "排除的锚点",
              hPath: "/锚点",
              score: 0.99,
            },
            {
              id: "blk-4",
              rootID: "doc-c",
              content: "不在筛选域内",
              hPath: "/其他",
              score: 0.88,
            },
          ],
        },
      }
    })

    const repo = new SiyuanDocRepository({
      sql: vi.fn(),
      fullTextSearchBlock: searchMock,
    })

    const hits = await repo.searchSemanticDocs({
      query: "一致性算法",
      allowedDocIds: new Set(["doc-a", "doc-b"]),
      excludeDocIds: new Set(["doc-b"]),
    })

    expect(hits).toHaveLength(1)
    expect(hits[0].docId).toBe("doc-a")
    expect(hits[0].title).toBe("分布式系统")
    expect(hits[0].score).toBeCloseTo(0.91, 5)
  })

  it("getDocumentRefsGraph 加载文档级双链边并支持范围过滤", async () => {
    const repo = new SiyuanDocRepository({
      sql: vi.fn(async () => ({
        code: 0,
        msg: "",
        data: [
          { sourceDocId: "d1", targetDocId: "d2", weight: 3 },
          { sourceDocId: "d2", targetDocId: "d3", weight: 1 },
        ],
      })),
    })

    const filtered = await repo.getDocumentRefsGraph(new Set(["d1", "d2"]))
    expect(filtered).toEqual([{ sourceDocId: "d1", targetDocId: "d2", weight: 3 }])
  })
})
