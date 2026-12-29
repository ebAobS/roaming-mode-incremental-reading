import { describe, expect, it } from "vitest"
import { rankVibeTopicCandidates } from "./vibeTopicRanker"
import type { DirectoryNode, DocExtendedRow } from "./types"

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

describe("Phase 6: vibeTopicRanker", () => {
  it("prioritizes high-priority unread topics aligned with wantVector and penalizes dontWantVector", () => {
    const dirs: DirectoryNode[] = [
      { id: "dir-ai", box: "b1", path: "/dir-ai.sy", hpath: "/AI", title: "大模型原理", depth: 1, childDocCount: 3 },
      { id: "dir-css", box: "b1", path: "/dir-css.sy", hpath: "/CSS", title: "CSS琐碎配置", depth: 1, childDocCount: 3 },
    ]
    const docs: DocExtendedRow[] = [
      makeDoc({ id: "a1", title: "Attention", path: "/dir-ai/a1.sy", priority: 8.5, state: "inbox" }),
      makeDoc({ id: "a2", title: "KV Cache", path: "/dir-ai/a2.sy", priority: 8.0, state: "reading" }),
      makeDoc({ id: "c1", title: "Flexbox", path: "/dir-css/c1.sy", priority: 6.0, state: "evergreen" }),
      makeDoc({ id: "c2", title: "Grid", path: "/dir-css/c2.sy", priority: 5.5, state: "evergreen" }),
    ]
    const vectors = new Map<string, Float32Array>([
      ["a1", new Float32Array([1, 0])],
      ["a2", new Float32Array([0.98, 0.02])],
      ["c1", new Float32Array([0, 1])],
      ["c2", new Float32Array([0.05, 0.99])],
    ])

    const ranked = rankVibeTopicCandidates({
      allDocs: docs,
      directoryNodes: dirs,
      vectors,
      wantVector: new Float32Array([1, 0]),
      dontWantVector: new Float32Array([0, 1]),
    })

    expect(ranked).toHaveLength(2)
    expect(ranked[0].title).toBe("大模型原理")
    expect(ranked[0].readinessScore).toBeGreaterThan(ranked[1].readinessScore + 0.3)
  })
})
