/**
 * Phase 6: Core Vibe Learning Protocol, Streaming NDJSON Parser/Repairer,
 * Safe SVG Sanitizer (DOMPurify + ID Prefixing + Export Color Inlining),
 * and SiYuan Block-Citation Linker.
 *
 * Internalizes the core design of Tasihi89/vibe-learning while hardening it
 * for arbitrary SiYuan-configured LLMs (DeepSeek, GPT, Claude, Gemini, Ollama).
 */

import DOMPurify from "dompurify"
import type { LearningModeId, MasteryDepthLevel } from "./types"

export interface VibeSourceRef {
  citeId: string       // e.g. "S1", "S2"
  blockId: string      // SiYuan block ID (or doc ID fallback)
  docId: string
  docTitle: string
  hpath: string
  excerpt: string
  fromExternal?: boolean
}

export type VibeVisualKind =
  | "draw"
  | "steps"
  | "compare"
  | "cause"
  | "layers"
  | "formula"
  | "instance"

export interface VibeStepItem {
  say?: string
  md?: string
}

export interface VibeVisualBlock {
  t: "view"
  kind: VibeVisualKind
  title?: string
  alt?: string
  svg?: string
  steps?: VibeStepItem[]
  // compare
  items?: Array<{ name: string }>
  rows?: Array<{ aspect?: string; values?: string[]; label?: string; value?: string }>
  bottom?: string
  // cause
  chain?: Array<{ text: string }>
  flip?: string
  // layers
  label?: string
  layers?: Array<{ name: string; note?: string }>
  // formula
  tex?: string
  parts?: Array<{ sym: string; means: string }>
  read?: string
  // instance
  lang?: string
  code?: string
  marks?: Array<{ line: number; note: string }>
  // Mental model bookmark timestamp (from Retell pages)
  kept?: string
}

export interface VibeTextBlock {
  t: "text"
  md: string
}

export type VibeAnswerBlock = VibeTextBlock | VibeVisualBlock

export interface VibeAnchor {
  qaId: string
  start: number
  end: number
  text: string
}

export interface VibeTextMark {
  start: number
  end: number
  text: string
}

export interface VibeQAItem {
  id: string
  at: string
  q: string
  /** Empty / undefined = root page; non-empty = margin-note thread or retell page */
  thread?: string
  /** Present on the first QA of a selection-anchored margin note */
  anchor?: VibeAnchor
  /** Present on the first QA of a closed-book retell page */
  retell?: { qaId: string }
  /** Optional page color tag for important branches */
  color?: string
  blocks: VibeAnswerBlock[]
  sources: VibeSourceRef[]
  /** True when AI noted gaps/supplements beyond the user's SiYuan notes */
  hasExternalSupplement?: boolean
  interrupted?: boolean
  marks?: VibeTextMark[]
}

export interface VibeTopicProject {
  id: string
  title: string
  mode: LearningModeId
  scope: string
  targetDepth: MasteryDepthLevel
  goalStatement: string
  excludeScope: string[]
  sourceDocIds: string[]
  allowGlobalSearch: boolean
  brief: string
  starters: string[]
  status: "active" | "graduated" | "archived"
  createdAt: string
  updatedAt: string
  preparing?: boolean
}

export interface VibeKeptModelItem {
  topicId: string
  topicTitle: string
  qaId: string
  blockIndex: number
  block: VibeVisualBlock
  keptAt: string
}

const VALID_VIEW_KINDS = new Set<VibeVisualKind>([
  "draw",
  "steps",
  "compare",
  "cause",
  "layers",
  "formula",
  "instance",
])

/**
 * Scan streaming LLM output for complete top-level JSON objects (NDJSON style)
 * and locate the starting index of an in-progress trailing JSON object (if any).
 */
export const scanVibeJsonStream = (text: string): { objs: any[]; tail: number } => {
  const objs: any[] = []
  let depth = 0
  let start = -1
  let inStr = false
  let escaped = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      if (depth > 0) inStr = true
      continue
    }
    if (ch === "{") {
      if (depth === 0) start = i
      depth++
    } else if (ch === "}" && depth > 0) {
      depth--
      if (depth === 0) {
        try {
          objs.push(JSON.parse(text.slice(start, i + 1)))
        } catch {
          // Skip malformed object
        }
        start = -1
      }
    }
  }

  return { objs, tail: depth > 0 ? start : -1 }
}

/**
 * Incrementally repair an incomplete trailing JSON object during streaming
 * so text and diagrams render progressively while the LLM is still writing.
 */
export const repairPartialJsonObject = (fragment: string): any | null => {
  if (!fragment || !fragment.trim().startsWith("{")) return null
  const stack: string[] = []
  const cuts: Array<[number, string]> = []
  let inStr = false
  let escaped = false

  const closers = () =>
    stack
      .slice()
      .reverse()
      .map((c) => (c === "{" ? "}" : "]"))
      .join("")

  for (let i = 0; i < fragment.length; i++) {
    const ch = fragment[i]
    if (inStr) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === "{" || ch === "[") stack.push(ch)
    else if (ch === "}" || ch === "]") {
      stack.pop()
      cuts.push([i + 1, closers()])
    } else if (ch === ",") {
      cuts.push([i, closers()])
    }
  }

  const tries: string[] = [
    inStr
      ? fragment.slice(0, escaped ? -1 : undefined).replace(/\\u[0-9a-fA-F]{0,3}$/, "") + '"' + closers()
      : fragment + closers(),
  ]

  for (let k = cuts.length - 1; k >= 0 && tries.length < 6; k--) {
    tries.push(fragment.slice(0, cuts[k][0]) + cuts[k][1])
  }

  for (const candidate of tries) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === "object") return parsed
    } catch {
      // Try shorter cut
    }
  }
  return null
}

const normalizeRawBlock = (obj: any): VibeAnswerBlock | null => {
  if (!obj || typeof obj !== "object") return null
  if (obj.t === "text" && typeof obj.md === "string" && obj.md.trim()) {
    return { t: "text", md: obj.md }
  }
  if (obj.t === "view" && typeof obj.kind === "string" && VALID_VIEW_KINDS.has(obj.kind as VibeVisualKind)) {
    return obj as VibeVisualBlock
  }
  return null
}

/**
 * Parse complete + in-progress blocks from raw streaming NDJSON output.
 * Falls back gracefully to a plain Markdown text block if the model ignored JSON format.
 */
export const parseVibeStreamBlocks = (
  rawText: string,
  isFinal = false
): { blocks: VibeAnswerBlock[]; partial: VibeAnswerBlock | null } => {
  // Strip accidental markdown code fences some models emit around NDJSON
  const cleaned = rawText
    .replace(/^\s*```(?:jsonl?|ndjson)?\s*\n?/gi, "")
    .replace(/\n?\s*```\s*$/g, "")

  const { objs, tail } = scanVibeJsonStream(cleaned)
  const blocks: VibeAnswerBlock[] = []

  for (const o of objs) {
    const normalized = normalizeRawBlock(o)
    if (normalized) blocks.push(normalized)
  }

  let partial: VibeAnswerBlock | null = null
  if (tail >= 0 && !isFinal) {
    const repaired = repairPartialJsonObject(cleaned.slice(tail))
    partial = normalizeRawBlock(repaired)
  }

  // Graceful fallback when model replies in plain prose instead of NDJSON
  if (isFinal && blocks.length === 0 && cleaned.trim()) {
    blocks.push({ t: "text", md: cleaned.trim() })
  }

  return { blocks, partial }
}

/**
 * Sanitize AI-generated SVG via DOMPurify (forbidding script/style/foreignObject/image/a/events)
 * and namespace all internal IDs so multiple SVG diagrams on one page never collide.
 */
export const sanitizeVibeSvg = (rawSvg: string, idPrefix = "vl"): string => {
  const src = String(rawSvg || "").trim()
  if (!/^<svg[\s>]/i.test(src)) return ""

  let clean = src
  if (typeof window !== "undefined" && typeof DOMPurify?.sanitize === "function") {
    clean = DOMPurify.sanitize(src, {
      USE_PROFILES: { svg: true, svgFilters: true },
      ADD_ATTR: ["data-step", "data-say", "viewBox"],
      FORBID_TAGS: ["style", "image", "foreignObject", "a", "script", "iframe"],
      FORBID_ATTR: ["onload", "onerror", "onclick", "onmouseover", "href", "xlink:href"],
    })
  } else {
    // Non-DOM fallback (e.g. Node unit tests): strip forbidden tags and event handlers deterministically
    clean = src
      .replace(/<\s*(script|style|foreignObject|iframe|image)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
      .replace(/<\s*(script|style|foreignObject|iframe|image)[^>]*\/\s*>/gi, "")
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
  }

  if (!/^<svg[\s>]/i.test(clean.trim())) return ""

  // Namespace internal id="..." and url(#...) references
  const ids = new Set<string>()
  clean.replace(/\bid="([^"]+)"/g, (_m, id) => {
    ids.add(id)
    return _m
  })
  if (ids.size > 0) {
    for (const id of ids) {
      const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      const nextId = `${idPrefix}-${id}`
      clean = clean
        .replace(new RegExp(`\\bid="${escaped}"`, "g"), `id="${nextId}"`)
        .replace(new RegExp(`url\\(\\s*['"]?#${escaped}['"]?\\s*\\)`, "g"), `url(#${nextId})`)
    }
  }

  // Ensure responsive viewBox sizing without hardcoded width/height overflow
  clean = clean.replace(/<svg\b([^>]*)>/i, (_full, attrs: string) => {
    const stripped = attrs.replace(/\s+(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*')/gi, "")
    return `<svg${stripped}>`
  })

  return clean
}

const EXPORT_COLOR_VARS: Record<string, string> = {
  "--ink": "#1f2328",
  "--ink-2": "#57606a",
  "--ink-3": "#8c959f",
  "--rule": "#d0d7de",
  "--sheet": "#ffffff",
  "--paper": "#f6f8fa",
  "--code-bg": "#eff2f5",
  "--accent": "#2563eb",
  "--accent-soft": "#dbeafe",
  "--marker": "#fef08a",
  "--ok": "#16a34a",
  "--r-causes": "#ea580c",
  "--r-contrast": "#dc2626",
}

/**
 * Convert theme CSS variables inside a sanitized SVG to standalone crisp hex colors
 * with an explicit XML namespace & background so exported `.svg` assets render cleanly in SiYuan.
 */
export const prepareSvgForAssetExport = (rawSvg: string, idPrefix = "exp"): string => {
  let clean = sanitizeVibeSvg(rawSvg, idPrefix)
  if (!clean) return ""

  for (const [varName, hex] of Object.entries(EXPORT_COLOR_VARS)) {
    const re = new RegExp(`var\\(\\s*${varName}\\s*(?:,[^)]+)?\\)`, "g")
    clean = clean.replace(re, hex)
  }

  if (!/xmlns=/.test(clean)) {
    clean = clean.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"')
  }
  return clean
}

/**
 * Replace compact `[S1]` citation tags in Markdown with native SiYuan block references `((blockId "title"))`.
 */
export const convertCitationsToSiyuanRefs = (markdown: string, sources: VibeSourceRef[]): string => {
  if (!markdown || !sources || sources.length === 0) return markdown
  const byCite = new Map(sources.map((s) => [s.citeId.toUpperCase(), s]))
  return markdown.replace(/\[(S\d+)\]/gi, (match, code: string) => {
    const ref = byCite.get(code.toUpperCase())
    if (!ref || !ref.blockId) return match
    const safeTitle = (ref.docTitle || ref.citeId).replace(/"/g, "'")
    return `((${ref.blockId} "${safeTitle}"))`
  })
}

/**
 * Extract plain readable text from a QA item for context summarization & search.
 */
export const extractQaAnswerPlainText = (qa: VibeQAItem): string => {
  return (qa.blocks || [])
    .map((b) => {
      if (b.t === "text") return b.md
      if (b.t === "view" && b.kind === "steps" && Array.isArray(b.steps)) {
        return b.steps
          .map((s) => s?.say || s?.md || "")
          .filter(Boolean)
          .join(" ")
      }
      if (b.t === "view" && b.title) {
        return `[图：${b.title}${b.alt ? ` - ${b.alt}` : ""}]`
      }
      return ""
    })
    .filter(Boolean)
    .join("\n")
}
