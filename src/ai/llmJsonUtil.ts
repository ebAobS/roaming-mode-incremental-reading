/**
 * Robust JSON extractor for LLM responses.
 * Safely handles markdown code fences (```json ... ```), reasoning tags (<think>...</think>),
 * and leading/trailing explanatory prose.
 */

export const parseLlmJson = <T = any>(rawText: string): T => {
  if (!rawText || typeof rawText !== "string") {
    throw new Error("LLM 返回内容为空，无法解析 JSON")
  }

  // Strip reasoning blocks produced by thinking models (e.g. DeepSeek-R1 / Qwen thinking)
  let cleaned = rawText.replace(/<think>[\s\S]*?<\/think>/gi, "").trim()

  // Extract fenced JSON block if present
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim()
  }

  // Try direct parse first
  try {
    return JSON.parse(cleaned) as T
  } catch {
    // Fallback: locate outermost JSON object or array
    const firstObj = cleaned.indexOf("{")
    const firstArr = cleaned.indexOf("[")
    let start = -1
    let end = -1

    if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
      start = firstObj
      end = cleaned.lastIndexOf("}")
    } else if (firstArr !== -1) {
      start = firstArr
      end = cleaned.lastIndexOf("]")
    }

    if (start !== -1 && end > start) {
      const candidate = cleaned.slice(start, end + 1)
      return JSON.parse(candidate) as T
    }

    throw new Error(`无法从 LLM 输出中提取有效 JSON：${cleaned.slice(0, 120)}`)
  }
}
