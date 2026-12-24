import { describe, expect, it, vi } from "vitest"
import PriorityEvolutionService from "./PriorityEvolutionService"
import UndoSnapshotStore from "../storage/UndoSnapshotStore"
import SiyuanDocRepository from "../storage/SiyuanDocRepository"

describe("PriorityEvolutionService 事务快照、一键撤销、锁定与快捷反馈测试", () => {
  const createEnv = () => {
    const attrsByDoc = new Map<string, Record<string, string>>([
      ["d1", { "custom-priority": "5.0000", "custom-roam-state": "inbox" }],
      ["d2", { "custom-priority": "8.0000", "custom-priority-meta": JSON.stringify({ lock: true }) }],
    ])

    const kernelApi = {
      sql: vi.fn(async () => ({ code: 0, msg: "", data: [] })),
      getBlockAttrs: vi.fn(async (id: string) => ({
        code: 0,
        msg: "",
        data: { ...(attrsByDoc.get(id) || {}) },
      })),
      setBlockAttrs: vi.fn(async (id: string, attrs: Record<string, string>) => {
        const cur = { ...(attrsByDoc.get(id) || {}) }
        Object.assign(cur, attrs)
        attrsByDoc.set(id, cur)
        return { code: 0, msg: "", data: null }
      }),
      batchSetBlockAttrs: vi.fn(async (items: Array<{ blockId: string; attrs: Record<string, string> }>) => {
        for (const item of items) {
          const cur = { ...(attrsByDoc.get(item.blockId) || {}) }
          Object.assign(cur, item.attrs)
          attrsByDoc.set(item.blockId, cur)
        }
        return items.map(() => ({ code: 0, msg: "", data: null }))
      }),
    }

    const docRepo = new SiyuanDocRepository(kernelApi)
    const undoStore = new UndoSnapshotStore()
    const service = new PriorityEvolutionService({ docRepo, undoStore, kernelApi })
    return { attrsByDoc, kernelApi, docRepo, undoStore, service }
  }

  it("applyPriorityChanges 跳过锁定项、保存 Undo 快照，undoSnapshot 精确回滚还原", async () => {
    const { service, attrsByDoc } = createEnv()

    const applyRes = await service.applyPriorityChanges(
      [
        {
          docId: "d1",
          title: "Doc 1",
          beforePriority: 5.0,
          afterPriority: 7.4,
          beforeState: "inbox",
          afterState: "reading",
          beforeMeta: {},
          afterMeta: { mu: 7.4, sigma: 1.4 },
          reason: "先验初始化",
          locked: false,
          selected: true,
        },
        {
          docId: "d2",
          title: "Doc 2 (Locked)",
          beforePriority: 8.0,
          afterPriority: 3.0,
          reason: "尝试改锁定项",
          locked: true,
          selected: true,
        },
      ],
      { source: "prior_init", description: "测试批量先验" }
    )

    expect(applyRes.appliedCount).toBe(1)
    expect(applyRes.skippedCount).toBe(1)
    expect(applyRes.snapshot).not.toBeNull()
    expect(attrsByDoc.get("d1")?.["custom-priority"]).toBe("7.4000")
    expect(attrsByDoc.get("d2")?.["custom-priority"]).toBe("8.0000")

    // 一键撤销
    const undoRes = await service.undoSnapshot(applyRes.snapshot!.id)
    expect(undoRes.restoredCount).toBe(1)
    expect(attrsByDoc.get("d1")?.["custom-priority"]).toBe("5.0000")
    expect(attrsByDoc.get("d1")?.["custom-roam-state"]).toBe("inbox")
    expect(await service.listUndoSnapshots()).toHaveLength(0)
  })

  it("toggleDocLock 切换单文档锁定保护，applyQuickFeedback 正确更新优先级与状态", async () => {
    const { service, attrsByDoc } = createEnv()

    const lockOn = await service.toggleDocLock("d1")
    expect(lockOn.locked).toBe(true)
    expect(JSON.parse(attrsByDoc.get("d1")!["custom-priority-meta"]).lock).toBe(true)

    const lockOff = await service.toggleDocLock("d1")
    expect(lockOff.locked).toBe(false)

    const boost = await service.applyQuickFeedback("d1", "pin_boost")
    expect(boost.priority).toBe(6.5)
    expect(boost.state).toBe("reading")

    const archived = await service.applyQuickFeedback("d1", "archive")
    expect(archived.state).toBe("done")
    expect(attrsByDoc.get("d1")?.["custom-roam-state"]).toBe("done")
  })
})
