import { describe, expect, it } from "vitest"
import {
  computeFreshnessScore,
  evaluateReadingOutcome,
  parsePriorityMeta,
  serializePriorityMeta,
} from "./lifecycle"

describe("lifecycle 两阶段渐进阅读生命周期与冷却/饱和默认策略测试", () => {
  const fixedNow = new Date("2026-12-24T12:00:00.000Z")

  it("首次深读默认 5.0 的 inbox 文档：转为 reading、温和升至 5.5 并进入 2 天短冷却", () => {
    const out = evaluateReadingOutcome({
      docId: "d1",
      currentPriority: 5.0,
      currentState: "inbox",
      currentMeta: {},
      dwellSec: 60,
      edited: true,
      now: fixedNow,
    })

    expect(out.reward).toBe(1.0)
    expect(out.nextState).toBe("reading")
    expect(out.nextPriority).toBe(5.5)
    expect(out.nextMeta.deepReadCount).toBe(1)
    expect(out.graduationHint).toBeNull()

    // 冷却期内新鲜度被显著压低
    const duringCooldown = computeFreshnessScore({
      roamingCount: 1,
      roamingLast: fixedNow.toISOString(),
      state: out.nextState,
      meta: out.nextMeta,
      now: new Date("2026-12-25T12:00:00.000Z"),
    })
    expect(duringCooldown).toBeLessThan(0.2)
  })

  it("加工期（第 2~3 轮深读/编辑）保持高优先级不衰减，并渐增冷却天数", () => {
    const out = evaluateReadingOutcome({
      docId: "d2",
      currentPriority: 8.5,
      currentState: "reading",
      currentMeta: { deepReadCount: 2 },
      dwellSec: 120,
      edited: true,
      now: fixedNow,
    })

    expect(out.nextPriority).toBe(8.5)
    expect(out.priorityChanged).toBe(false)
    expect(out.nextMeta.deepReadCount).toBe(3)
    expect(out.graduationHint).toBeNull()
    // 第 3 轮冷却为 7 天
    const cooldownDays = (Date.parse(out.nextMeta.cooldownUntil!) - fixedNow.getTime()) / (24 * 3600 * 1000)
    expect(cooldownDays).toBeCloseTo(7, 3)
  })

  it("饱和期（第 4 轮深读或大幅摘空）触发温和饱和衰减、长冷却与毕业轻提示，且尊重手动锁定", () => {
    const saturated = evaluateReadingOutcome({
      docId: "d3",
      currentPriority: 8.0,
      currentState: "reading",
      currentMeta: { deepReadCount: 3 },
      dwellSec: 90,
      edited: false,
      now: fixedNow,
    })

    expect(saturated.nextPriority).toBe(7.5)
    expect(saturated.graduationHint).not.toBeNull()
    expect(saturated.graduationHint!.deepReadCount).toBe(4)

    // 锁定文档触发毕业轻提示，但不自动扣优先级
    const lockedShrunk = evaluateReadingOutcome({
      docId: "d4",
      currentPriority: 9.0,
      currentState: "reading",
      currentMeta: { lock: true, deepReadCount: 1 },
      dwellSec: 50,
      edited: true,
      beforeCharCount: 1000,
      afterCharCount: 400,
      now: fixedNow,
    })
    expect(lockedShrunk.nextPriority).toBe(9.0)
    expect(lockedShrunk.graduationHint?.reason).toContain("精简")
  })

  it("连续 2 次秒划跳过（< 6s 无编辑）触发负向 Reward 与轻度衰减", () => {
    const out = evaluateReadingOutcome({
      docId: "d5",
      currentPriority: 6.0,
      currentState: "reading",
      currentMeta: { skipStreak: 1 },
      dwellSec: 3,
      edited: false,
      now: fixedNow,
    })

    expect(out.reward).toBe(-0.5)
    expect(out.nextMeta.skipStreak).toBe(2)
    expect(out.nextPriority).toBe(5.6)
  })

  it("serializePriorityMeta / parsePriorityMeta 紧凑往返序列化", () => {
    const raw = serializePriorityMeta({ lock: true, deepReadCount: 3, skipStreak: 0 })
    expect(raw.length).toBeLessThan(80)
    expect(parsePriorityMeta(raw)).toEqual({ lock: true, deepReadCount: 3 })
  })
})
