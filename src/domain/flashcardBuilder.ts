/**
 * Phase 8: Pure SiYuan Native Riff Flashcard Builder & Validator.
 *
 * Formats atomic flashcards into 100% native SiYuan Riff formats:
 * - `qa`: Native SiYuan list-item card (`- **Q：** ...\n  - ...`) — parent item is Front, nested child is Back.
 * - `cloze`: Native SiYuan mark-cloze paragraph (`... ==answer== ...`) — `==...==` automatically masks in Riff review.
 * Both attach native SiYuan source backlinks `((sourceId "title"))`.
 */

export type FlashcardType = "qa" | "cloze"

export interface FlashcardDraft {
  id: string
  type: FlashcardType
  /** For `qa`: Front question. For `cloze`: Full statement containing `==...==` cloze deletions */
  front: string
  /** For `qa`: Back answer. For `cloze`: Optional brief explanation/hint */
  back: string
  sourceDocId?: string
  sourceDocTitle?: string
  sourceBlockId?: string
  tags: string[]
  selected: boolean
}

export const ensureClozeSyntax = (text: string): boolean => {
  return /==[^=\n]+==/.test(text)
}

/**
 * Serialize a reviewed FlashcardDraft into clean native SiYuan Markdown ready for `appendBlock` + `addRiffCards`.
 */
export const buildSiyuanFlashcardMarkdown = (card: FlashcardDraft): string => {
  const refTargetId = card.sourceBlockId || card.sourceDocId
  const safeTitle = (card.sourceDocTitle || "来源笔记").replace(/"/g, "'")
  const citeSuffix = refTargetId ? ` ((${refTargetId} "${safeTitle}"))` : ""
  const tagSuffix =
    card.tags && card.tags.length > 0
      ? " " +
        card.tags
          .slice(0, 3)
          .map((t) => `#${t.replace(/^#+|#+$/g, "").trim()}#`)
          .join(" ")
      : ""

  if (card.type === "cloze") {
    const body = card.front.trim()
    const note = card.back.trim()
    const base = `${body}${citeSuffix}${tagSuffix}`
    return note ? `${base}\n  （注：${note}）` : base
  }

  // Native SiYuan list-item Q/A flashcard: top bullet = Front, indented bullet = Back
  const qLine = card.front.replace(/\n+/g, " ").trim()
  const aLines = card.back
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)

  const backBullets =
    aLines.length > 0
      ? aLines.map((line) => `  - ${line}`).join("\n")
      : "  - （待补充答案）"

  return `- **Q：** ${qLine}${citeSuffix}${tagSuffix}\n${backBullets}`
}

/**
 * Extract the top-level created block ID from a SiYuan `appendBlock` API response.
 */
export const extractCreatedBlockIdFromAppend = (res: any): string => {
  try {
    const ops = res?.data?.[0]?.doOperations
    if (Array.isArray(ops) && ops.length > 0 && typeof ops[0]?.id === "string") {
      return ops[0].id
    }
  } catch {
    // ignore
  }
  return ""
}
