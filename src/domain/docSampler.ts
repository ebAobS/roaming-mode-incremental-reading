/**
 * Clean Markdown sampler for generating compact, high-signal document cards
 * for SiYuan native Embedding and semantic search queries.
 *
 * Intentionally contains no lexical tokenizer, stopwords, or TF-IDF/BM25 logic.
 */

export interface DocumentSampleCard {
  title: string
  headings: string[]
  sampleText: string
  charCount: number
}

const DEFAULT_MAX_PARAGRAPHS = 8
const DEFAULT_MAX_CHARS = 1800

/**
 * Strip Markdown syntax noise (fenced code blocks, inline code, images, links,
 * blockquotes, horizontal rules, IAL blocks, and extra whitespace) while keeping
 * readable natural language text.
 */
export const stripMarkdown = (text: string): string => {
  if (!text) return ""

  return text
    // Remove SiYuan inline attribute lists like {: id="..."}
    .replace(/\{:\s*[^}\n]+\}/g, " ")
    // Remove fenced code blocks
    .replace(/```[\s\S]*?```/g, " ")
    // Remove inline code spans (keep inner words if short? remove noise)
    .replace(/`[^`\n]*`/g, " ")
    // Remove Markdown images ![alt](url)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    // Keep readable anchor text of Markdown links [label](url)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    // Keep readable label of SiYuan block refs ((id "label")) or ((id 'label'))
    .replace(/\(\([0-9a-zA-Z-]+\s+["']([^"']+)["']\)\)/g, "$1")
    // Strip bare SiYuan block refs ((id))
    .replace(/\(\([0-9a-zA-Z-]+\)\)/g, " ")
    // Strip heading hashes
    .replace(/^#{1,6}\s+/gm, "")
    // Strip blockquote markers
    .replace(/^>\s?/gm, "")
    // Strip horizontal rules
    .replace(/^\s*[-*_]{3,}\s*$/gm, " ")
    // Strip HTML tags
    .replace(/<[^>]+>/g, " ")
    // Strip bold/italic/strikethrough emphasis markers
    .replace(/[*_~]{1,3}/g, "")
    // Normalize horizontal whitespace on each line while preserving paragraph breaks
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/**
 * Extract Markdown headings (H1-H3) in order of appearance, deduplicated.
 */
export const extractHeadings = (markdown: string, maxHeadings = 8): string[] => {
  if (!markdown || maxHeadings <= 0) return []
  const withoutCode = markdown.replace(/```[\s\S]*?```/g, "")
  const headings: string[] = []
  const seen = new Set<string>()
  const regex = /^#{1,3}\s+(.+)$/gm
  let match: RegExpExecArray | null

  while ((match = regex.exec(withoutCode)) !== null) {
    const cleaned = stripMarkdown(match[1]).trim()
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned)
      headings.push(cleaned)
      if (headings.length >= maxHeadings) break
    }
  }
  return headings
}

/**
 * Estimate readable character count after removing Markdown syntax.
 */
export const estimateCharCount = (markdown: string): number => {
  const cleaned = stripMarkdown(markdown || "")
  return cleaned.replace(/\s+/g, "").length
}

/**
 * Build a compact sampling card: Title + H1-H3 Outline + Head / Middle / Tail paragraphs.
 * Truncated cleanly to maxChars to keep Embedding requests fast and cost-predictable.
 */
export const buildDocumentSampleCard = (
  markdown: string,
  title = "",
  maxParagraphs = DEFAULT_MAX_PARAGRAPHS,
  maxChars = DEFAULT_MAX_CHARS
): DocumentSampleCard => {
  const safeTitle = (title || "").trim()
  const safeMaxParagraphs = Math.max(1, Math.floor(maxParagraphs || DEFAULT_MAX_PARAGRAPHS))
  const safeMaxChars = Math.max(64, Math.floor(maxChars || DEFAULT_MAX_CHARS))

  const headings = extractHeadings(markdown || "")
  const cleaned = stripMarkdown(markdown || "")
  const charCount = cleaned.replace(/\s+/g, "").length

  const paragraphs = cleaned
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => p.length > 0)

  const sections: string[] = []
  const seen = new Set<string>()
  const pushUnique = (line: string) => {
    const normalized = line.trim()
    if (!normalized || seen.has(normalized)) return
    seen.add(normalized)
    sections.push(normalized)
  }

  if (safeTitle) {
    pushUnique(`标题：${safeTitle}`)
  }

  if (headings.length > 0) {
    pushUnique(`大纲：${headings.join(" / ")}`)
  }

  const pickedParagraphs: string[] = []
  const headCount = Math.min(3, paragraphs.length)
  for (let i = 0; i < headCount; i++) {
    pickedParagraphs.push(paragraphs[i])
  }

  if (paragraphs.length > 6) {
    pickedParagraphs.push(paragraphs[Math.floor(paragraphs.length / 2)])
  }

  if (paragraphs.length > headCount) {
    pickedParagraphs.push(paragraphs[paragraphs.length - 1])
  }

  // Fill additional evenly-spaced paragraphs if budget allows
  if (pickedParagraphs.length < safeMaxParagraphs && paragraphs.length > pickedParagraphs.length) {
    const step = Math.max(1, Math.floor(paragraphs.length / safeMaxParagraphs))
    for (let i = headCount; i < paragraphs.length && pickedParagraphs.length < safeMaxParagraphs; i += step) {
      pickedParagraphs.push(paragraphs[i])
    }
  }

  for (const p of pickedParagraphs.slice(0, safeMaxParagraphs)) {
    pushUnique(p)
  }

  let sampleText = sections.join("\n")
  if (!sampleText && safeTitle) {
    sampleText = safeTitle
  }

  if (sampleText.length > safeMaxChars) {
    sampleText = sampleText.slice(0, safeMaxChars).trimEnd()
  }

  return {
    title: safeTitle,
    headings,
    sampleText,
    charCount,
  }
}

/**
 * Convenience helper returning plain sampled text (replaces legacy sampleMarkdown).
 */
export const sampleDocumentText = (
  markdown: string,
  title = "",
  maxParagraphs = DEFAULT_MAX_PARAGRAPHS,
  maxChars = DEFAULT_MAX_CHARS
): string => {
  return buildDocumentSampleCard(markdown, title, maxParagraphs, maxChars).sampleText
}
