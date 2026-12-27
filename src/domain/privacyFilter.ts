/**
 * Privacy guard ensuring excluded notebooks and tags are NEVER sent to cloud AI APIs.
 */

import type { AIPrivacyConfig, DocBasicInfo } from "./types"

export const getDefaultPrivacyConfig = (): AIPrivacyConfig => ({
  excludedNotebookIds: [],
  excludedTags: ["私密", "日记", "private"],
})

const parseTagSet = (rawTag?: string): Set<string> => {
  const set = new Set<string>()
  if (!rawTag) return set
  for (const token of rawTag.split(/\s+/)) {
    const clean = token.replace(/^#+|#+$/g, "").trim().toLowerCase()
    if (clean) set.add(clean)
  }
  return set
}

export const isDocExcludedByPrivacy = (
  doc: Pick<DocBasicInfo, "box" | "tag">,
  privacy?: AIPrivacyConfig
): boolean => {
  if (!privacy) return false
  if (doc.box && privacy.excludedNotebookIds?.includes(doc.box)) {
    return true
  }
  if (privacy.excludedTags && privacy.excludedTags.length > 0 && doc.tag) {
    const docTags = parseTagSet(doc.tag)
    for (const blocked of privacy.excludedTags) {
      const normalized = blocked.replace(/^#+|#+$/g, "").trim().toLowerCase()
      if (normalized && docTags.has(normalized)) {
        return true
      }
    }
  }
  return false
}

export const filterDocsByPrivacy = <T extends Pick<DocBasicInfo, "box" | "tag">>(
  docs: T[],
  privacy?: AIPrivacyConfig
): { allowed: T[]; excludedCount: number } => {
  if (!privacy) {
    return { allowed: [...docs], excludedCount: 0 }
  }
  const allowed: T[] = []
  let excludedCount = 0
  for (const doc of docs) {
    if (isDocExcludedByPrivacy(doc, privacy)) {
      excludedCount += 1
    } else {
      allowed.push(doc)
    }
  }
  return { allowed, excludedCount }
}
