import { describe, expect, it } from "vitest"
import { filterDocsByPrivacy } from "./privacyFilter"

describe("privacyFilter 隐私黑名单过滤测试", () => {
  it("严格排除命中的笔记本与标签（忽略大小写与#号）", () => {
    const docs = [
      { id: "ok", box: "nb-work", tag: "#Rust# #学习#" },
      { id: "secret-nb", box: "nb-diary", tag: "#随笔#" },
      { id: "secret-tag", box: "nb-work", tag: "#Private# #工作#" },
    ]

    const { allowed, excludedCount } = filterDocsByPrivacy(docs, {
      excludedNotebookIds: ["nb-diary"],
      excludedTags: ["私密", "#private#"],
    })

    expect(excludedCount).toBe(2)
    expect(allowed.map((d) => d.id)).toEqual(["ok"])
  })
})
