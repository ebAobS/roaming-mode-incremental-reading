import { describe, expect, it, vi } from "vitest"
import FeedbackTracker from "./FeedbackTracker"
import BanditStore from "../storage/BanditStore"
import type { GraduationHint } from "../domain/types"

describe("FeedbackTracker 隐式阅读反馈与生命周期闭环测试", () => {
  it("切到下一篇文档时自动结算上一篇：更新 Bandit、写回冷却状态并触发毕业轻提示", async () => {
    const updateAttrsMock = vi.fn(async () => {})
    const docRepo = {
      getDocLifecycleAttrs: vi.fn(async () => ({
        priority: 7.5,
        roamingCount: 3,
        state: "reading" as const,
        meta: { deepReadCount: 3 },
        hasFlashcards: false,
      })),
      updateDocLifecycleAttrs: updateAttrsMock,
    }
    const banditStore = new BanditStore()
    const hints: GraduationHint[] = []

    const tracker = new FeedbackTracker({
      docRepo: docRepo as any,
      banditStore,
      getDocMarkdown: async () => "一段测试正文内容",
      onGraduationHint: (h) => hints.push(h),
    })

    await tracker.startSession({
      docId: "doc-1",
      features: [0.75, 0.8, 0.5, 0.6, 0.3, 0.5],
      nowMs: 1_000_000,
    })
    tracker.markDocumentEdited("doc-1")

    const outcome = await tracker.settleCurrentSession({ nowMs: 1_060_000 })
    expect(outcome).not.toBeNull()
    expect(outcome!.reward).toBe(1.0)
    expect(outcome!.nextPriority).toBe(7.0)
    expect(updateAttrsMock).toHaveBeenCalledTimes(1)
    expect(hints).toHaveLength(1)
    expect(hints[0].docId).toBe("doc-1")

    const banditState = await banditStore.getState()
    expect(banditState.totalUpdates).toBe(1)
  })
})
