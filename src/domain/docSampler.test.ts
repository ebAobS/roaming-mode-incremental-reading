import { describe, expect, it } from "vitest"
import {
  buildDocumentSampleCard,
  estimateCharCount,
  extractHeadings,
  sampleDocumentText,
  stripMarkdown,
} from "./docSampler"

describe("docSampler Markdown 清理与浓缩采样测试", () => {
  it("正确清除代码块、行内代码、图片、IAL、保留链接与双链可读中文文本", () => {
    const md = [
      "# 分布式共识算法笔记",
      "{: id=\"20260101120000-abc1234\" custom-priority=\"8.5\"}",
      "```ts",
      "const hiddenCode = 'should be removed';",
      "```",
      "请参考 [Raft 论文](https://example.com/raft) 和 ((20260101000000-1234567 \"Paxos 对比\")) 以及 ((20260101000000-7654321))。",
      "![架构图](assets/arch.png)",
      "行内代码 `npm install` 应被清理，但 **加粗中文** 与普通正文应完整保留。",
    ].join("\n\n")

    const cleaned = stripMarkdown(md)
    expect(cleaned).toContain("分布式共识算法笔记")
    expect(cleaned).toContain("Raft 论文")
    expect(cleaned).toContain("Paxos 对比")
    expect(cleaned).toContain("加粗中文")
    expect(cleaned).not.toContain("hiddenCode")
    expect(cleaned).not.toContain("npm install")
    expect(cleaned).not.toContain("assets/arch.png")
    expect(cleaned).not.toContain("custom-priority")
    expect(cleaned).not.toContain("20260101000000-7654321")
  })

  it("提取 H1-H3 大纲并忽略代码块内的伪标题", () => {
    const md = [
      "# 一级标题",
      "```bash",
      "# 这是注释不是标题",
      "```",
      "## 二级标题 A",
      "### 三级标题 B",
      "#### 四级标题不纳入",
    ].join("\n")

    expect(extractHeadings(md)).toEqual(["一级标题", "二级标题 A", "三级标题 B"])
  })

  it("生成包含标题、大纲与头中尾段落的浓缩卡片，并严格遵守 maxChars 上限", () => {
    const paragraphs = Array.from({ length: 10 }, (_, idx) => `第${idx + 1}段：这是一段用于测试渐进阅读采样的中文段落内容。`)
    const md = ["# 核心主题", "## 关键原理", ...paragraphs].join("\n\n")

    const card = buildDocumentSampleCard(md, "渐进阅读测试文档", 6, 300)
    expect(card.title).toBe("渐进阅读测试文档")
    expect(card.headings).toEqual(["核心主题", "关键原理"])
    expect(card.sampleText).toContain("标题：渐进阅读测试文档")
    expect(card.sampleText).toContain("大纲：核心主题 / 关键原理")
    expect(card.sampleText.length).toBeLessThanOrEqual(300)
    expect(card.charCount).toBeGreaterThan(100)
    expect(estimateCharCount(md)).toBe(card.charCount)
  })

  it("空正文时安全回退到文档标题", () => {
    expect(sampleDocumentText("", "仅有标题的文档")).toBe("标题：仅有标题的文档")
  })
})
