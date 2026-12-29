import { describe, expect, it } from "vitest"
import {
  convertCitationsToSiyuanRefs,
  parseVibeStreamBlocks,
  prepareSvgForAssetExport,
  repairPartialJsonObject,
  sanitizeVibeSvg,
  scanVibeJsonStream,
} from "./vibeProtocol"

describe("Phase 6: vibeProtocol streaming parser, SVG sanitizer, and citation linker", () => {
  it("scans complete NDJSON lines and repairs partial trailing JSON objects during streaming", () => {
    const partialStream =
      '{"t":"text","md":"核心规律是借用检查 [S1]。"}\n{"t":"text","md":"正在流式输出未闭合'
    const scanned = scanVibeJsonStream(partialStream)
    expect(scanned.objs).toHaveLength(1)
    expect(scanned.tail).toBeGreaterThan(0)

    const repaired = repairPartialJsonObject(partialStream.slice(scanned.tail))
    expect(repaired).toEqual({ t: "text", md: "正在流式输出未闭合" })

    const parsed = parseVibeStreamBlocks(partialStream, false)
    expect(parsed.blocks).toHaveLength(1)
    expect(parsed.partial).toEqual({ t: "text", md: "正在流式输出未闭合" })
  })

  it("falls back gracefully to plain text block when model ignores NDJSON", () => {
    const res = parseVibeStreamBlocks("这是一段普通中文解释，没有 JSON 包裹。", true)
    expect(res.blocks).toEqual([{ t: "text", md: "这是一段普通中文解释，没有 JSON 包裹。" }])
  })

  it("sanitizes unsafe SVG tags/events, prefixes IDs cleanly, and inlines CSS vars for export", () => {
    const raw =
      '<svg viewBox="0 0 600 300" width="600" onload="alert(1)"><defs><marker id="arr"></marker></defs><script>evil()</script><path stroke="var(--accent)" marker-end="url(#arr)" /></svg>'

    const safe = sanitizeVibeSvg(raw, "p1")
    expect(safe).not.toContain("<script")
    expect(safe).not.toContain("onload")
    expect(safe).toContain('id="p1-arr"')
    expect(safe).toContain("url(#p1-arr)")
    expect(safe).not.toContain('width="600"')

    const exported = prepareSvgForAssetExport(raw, "exp")
    expect(exported).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(exported).toContain("#2563eb")
    expect(exported).not.toContain("var(--accent)")
  })

  it("converts [S#] citation tags into native SiYuan block references", () => {
    const md = "所有权确保同一时刻只有一个所有者 [S1]，而借用允许临时访问 [S2]。"
    const linked = convertCitationsToSiyuanRefs(md, [
      { citeId: "S1", blockId: "blk-111", docId: "doc-1", docTitle: "Rust内存模型", hpath: "/Rust", excerpt: "..." },
      { citeId: "S2", blockId: "blk-222", docId: "doc-2", docTitle: "借用规则", hpath: "/Rust", excerpt: "..." },
    ])
    expect(linked).toContain('((blk-111 "Rust内存模型"))')
    expect(linked).toContain('((blk-222 "借用规则"))')
  })
})
