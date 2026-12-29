import { describe, expect, it } from "vitest"
import { buildVibeTopicPriorityFeedback } from "./vibePriorityBridge"
import type { DocExtendedRow } from "./types"

const makeDoc = (overrides: Partial<DocExtendedRow> & { id: string; title: string }): DocExtendedRow => ({
  box: "b1",
  path: `/${overrides.id}.sy`,
  hpath: `/${overrides.title}`,
  priority: 5,
  needsRepair: false,
  roamingCount: 0,
  roamingLast: "",
  visited: false,
  state: "reading",
  meta: {},
  ...overrides,
})

describe("Phase 7: vibePriorityBridge", () => {
  it("maps boost, graduate, and deprioritize actions to PriorityChangeEntry while respecting manual locks", () => {
    const docs = [
      makeDoc({ id: "d1", title: "Unlocked Note", priority: 5.5, meta: {} }),
      makeDoc({ id: "d2", title: "Locked Note", priority: 6.0, meta: { lock: true } }),
    ]

    const boost = buildVibeTopicPriorityFeedback({
      topicTitle: "Rust 原理",
      docs,
      action: "boost_topic",
      targetPriority: 8.5,
    })
    expect(boost.entries).toHaveLength(2)
    expect(boost.entries.find((e) => e.docId === "d1")?.selected).toBe(true)
    expect(boost.entries.find((e) => e.docId === "d2")?.locked).toBe(true)
    expect(boost.entries.find((e) => e.docId === "d2")?.selected).toBe(false)

    const grad = buildVibeTopicPriorityFeedback({
      topicTitle: "Rust 原理",
      docs,
      action: "graduate_done",
    })
    expect(grad.entries[0].afterState).toBe("done")
    expect(grad.entries[0].afterPriority).toBeLessThanOrEqual(2.5)

    const drop = buildVibeTopicPriorityFeedback({
      topicTitle: "琐碎配置",
      docs,
      action: "deprioritize_drop",
    })
    expect(drop.banditReward).toBeLessThan(0)
    expect(drop.skillProposal?.addDontWantToLearn).toContain("琐碎配置")
  })
})
