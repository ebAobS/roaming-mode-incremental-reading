/**
 * Workflows B, C, D: High-precision LLM Priority Orchestration (reusing SiYuan's built-in Chat + Embedding):
 * - Workflow B: Setwise Sliding-Window Tournament + Bradley-Terry Global Aggregation
 * - Workflow C: Multi-dimensional Rubric Incremental Triage (with 15-25 char AI summary caching)
 * - Workflow D: Natural Language Priority Steering (parse intent -> SiYuan Embedding recall -> Dry-Run Diff)
 */

import {
  buildShuffledTournamentWindows,
  rankedListToPairwiseWins,
  solveBradleyTerryScores,
  type PairwiseWinEdge,
} from "../domain/clustering"
import { buildDocumentSampleCard } from "../domain/docSampler"
import { filterDocsByPrivacy } from "../domain/privacyFilter"
import { cosineSimilarity } from "../domain/vectorMath"
import type {
  AIPrivacyConfig,
  DocExtendedRow,
  DocLifecycleState,
  PriorityChangeEntry,
  ReadingProfile,
  RubricEvaluation,
  SteeringIntentPlan,
} from "../domain/types"
import type DocVectorStore from "../storage/DocVectorStore"
import type SiyuanDocRepository from "../storage/SiyuanDocRepository"
import type EmbeddingSyncService from "./EmbeddingSyncService"
import type SiyuanAIAdapter from "./SiyuanAIAdapter"
import { parseLlmJson } from "./llmJsonUtil"

export interface LlmPriorityServiceDeps {
  aiAdapter: SiyuanAIAdapter
  docRepo: SiyuanDocRepository
  vectorStore: DocVectorStore
  embeddingSync: EmbeddingSyncService
  getDocMarkdown: (docId: string) => Promise<string>
}

export interface ProgressReporter {
  (done: number, total: number, message: string): void
}

const clampPriority = (v: number): number => parseFloat(Math.max(0, Math.min(10, v)).toFixed(4))

export class LlmPriorityService {
  private aiAdapter: SiyuanAIAdapter
  private docRepo: SiyuanDocRepository
  private vectorStore: DocVectorStore
  private embeddingSync: EmbeddingSyncService
  private getDocMarkdown: (docId: string) => Promise<string>

  constructor(deps: LlmPriorityServiceDeps) {
    this.aiAdapter = deps.aiAdapter
    this.docRepo = deps.docRepo
    this.vectorStore = deps.vectorStore
    this.embeddingSync = deps.embeddingSync
    this.getDocMarkdown = deps.getDocMarkdown
  }

  /**
   * Workflow B: Setwise Sliding-Window Tournament + Bradley-Terry global score aggregation.
   * Eliminates pointwise LLM score inflation and positional bias.
   */
  public async runSetwiseTournament(
    docs: DocExtendedRow[],
    profile: ReadingProfile,
    options: {
      privacy?: AIPrivacyConfig
      maxDocs?: number
      windowSize?: number
      minTarget?: number
      maxTarget?: number
      onProgress?: ProgressReporter
      signal?: AbortSignal
    } = {}
  ): Promise<{ proposals: PriorityChangeEntry[]; windowsExecuted: number; privacyExcludedCount: number }> {
    const { allowed, excludedCount } = filterDocsByPrivacy(docs, options.privacy)
    const eligible = allowed
      .filter((d) => !d.meta?.lock && d.state !== "done")
      .sort((a, b) => b.priority - a.priority || b.roamingCount - a.roamingCount)
      .slice(0, Math.max(3, Math.min(80, options.maxDocs ?? 30)))

    if (eligible.length < 2) {
      return { proposals: [], windowsExecuted: 0, privacyExcludedCount: excludedCount }
    }

    const docById = new Map(eligible.map((d) => [d.id, d]))
    const cards = await this.buildCompactCards(eligible, 160)
    const windowSize = Math.max(4, Math.min(10, options.windowSize ?? 8))
    const stride = Math.max(2, Math.floor(windowSize / 2))
    const windows = buildShuffledTournamentWindows(
      eligible.map((d) => d.id),
      windowSize,
      stride
    )

    const allWins: PairwiseWinEdge[] = []
    const reasonById = new Map<string, string>()

    for (let wIdx = 0; wIdx < windows.length; wIdx++) {
      if (options.signal?.aborted) throw new Error("锦标赛精排已取消")
      options.onProgress?.(wIdx, windows.length, `正在执行锦标赛第 ${wIdx + 1}/${windows.length} 轮相对排序...`)

      const winIds = windows[wIdx]
      const listPrompt = winIds
        .map((id, i) => {
          const card = cards.get(id)
          return `[${i + 1}] id="${id}" | 标题: ${card?.title} | 路径: ${card?.hpath || "/"} | 摘要: ${card?.snippet}`
        })
        .join("\n")

      const profileContext = this.formatProfileContext(profile)
      const raw = await this.aiAdapter.chatCompletion(
        [
          {
            role: "system",
            content:
              "你是渐进阅读优先级精排专家。请严格依据用户的阅读北极星与文档信息密度、长期价值，对候选文档进行从高到低的严格相对排序（禁止并列）。严格返回 JSON：{\"ranking\":[{\"id\":\"...\",\"reason\":\"10~18字简短理由\"}]}，必须包含全部给定 id。",
          },
          {
            role: "user",
            content: `${profileContext}\n\n请对以下 ${winIds.length} 篇文档按“最值得优先阅读”从高到低排序：\n${listPrompt}`,
          },
        ],
        { temperature: 0.15, responseFormatJson: true, signal: options.signal }
      )

      const parsed = parseLlmJson<{ ranking?: Array<{ id?: string; reason?: string }> | string[] }>(raw)
      const rankedIds: string[] = []
      const winIdSet = new Set(winIds)

      if (Array.isArray(parsed.ranking)) {
        for (const item of parsed.ranking) {
          const id = typeof item === "string" ? item : item?.id
          if (id && winIdSet.has(id) && !rankedIds.includes(id)) {
            rankedIds.push(id)
            if (typeof item === "object" && item?.reason && !reasonById.has(id)) {
              reasonById.set(id, item.reason.trim())
            }
          }
        }
      }

      // Append any omitted IDs at the tail so no doc loses matches
      for (const id of winIds) {
        if (!rankedIds.includes(id)) rankedIds.push(id)
      }

      allWins.push(...rankedListToPairwiseWins(rankedIds))
    }

    options.onProgress?.(windows.length, windows.length, "正在通过 Bradley-Terry 聚合全局优先级...")

    const btScores = solveBradleyTerryScores(
      eligible.map((d) => d.id),
      allWins,
      {
        minTarget: options.minTarget ?? 3.5,
        maxTarget: options.maxTarget ?? 9.5,
      }
    )

    const proposals: PriorityChangeEntry[] = []
    for (const doc of eligible) {
      const nextP = btScores.get(doc.id)
      if (nextP === undefined || Math.abs(nextP - doc.priority) < 0.08) continue
      proposals.push({
        docId: doc.id,
        title: doc.title,
        beforePriority: doc.priority,
        afterPriority: nextP,
        beforeMeta: doc.meta,
        afterMeta: { ...doc.meta, mu: nextP, sigma: 0.85 },
        reason: reasonById.get(doc.id) || "LLM 锦标赛 Bradley-Terry 精排",
        locked: false,
        selected: true,
      })
    }

    proposals.sort((a, b) => b.afterPriority - a.afterPriority)
    return { proposals, windowsExecuted: windows.length, privacyExcludedCount: excludedCount }
  }

  /**
   * Workflow C: Multi-dimensional Rubric incremental triage for newly added / default-5.0 documents.
   * Also persists generated 15-25 char AI summaries into DocVectorStore for reuse across UI & Phase 4.
   */
  public async runRubricTriage(
    docs: DocExtendedRow[],
    profile: ReadingProfile,
    options: {
      privacy?: AIPrivacyConfig
      maxDocs?: number
      batchSize?: number
      onlyUntriaged?: boolean
      onProgress?: ProgressReporter
      signal?: AbortSignal
    } = {}
  ): Promise<{
    proposals: PriorityChangeEntry[]
    evaluations: RubricEvaluation[]
    privacyExcludedCount: number
  }> {
    const { allowed, excludedCount } = filterDocsByPrivacy(docs, options.privacy)
    const onlyUntriaged = options.onlyUntriaged !== false
    const targets = allowed
      .filter((d) => !d.meta?.lock && d.state !== "done")
      .filter((d) => (!onlyUntriaged ? true : Math.abs(d.priority - 5.0) < 0.1 || d.state === "inbox"))
      .slice(0, Math.max(1, Math.min(60, options.maxDocs ?? 20)))

    if (targets.length === 0) {
      return { proposals: [], evaluations: [], privacyExcludedCount: excludedCount }
    }

    const batchSize = Math.max(1, Math.min(8, options.batchSize ?? 5))
    const cards = await this.buildCompactCards(targets, 240)
    const docById = new Map(targets.map((d) => [d.id, d]))
    const evaluations: RubricEvaluation[] = []
    const proposals: PriorityChangeEntry[] = []
    const profileContext = this.formatProfileContext(profile)

    for (let i = 0; i < targets.length; i += batchSize) {
      if (options.signal?.aborted) throw new Error("新文档初筛已取消")
      const chunk = targets.slice(i, i + batchSize)
      options.onProgress?.(i, targets.length, `正在初筛文档 ${i + 1}~${Math.min(targets.length, i + chunk.length)} / ${targets.length}...`)

      const promptDocs = chunk
        .map((d) => {
          const card = cards.get(d.id)
          return `- id="${d.id}" | 标题: ${card?.title} | 路径: ${card?.hpath || "/"} | 字数约: ${card?.charCount} | 摘要片段: ${card?.snippet}`
        })
        .join("\n")

      const raw = await this.aiAdapter.chatCompletion(
        [
          {
            role: "system",
            content:
              "你是渐进阅读入库初筛专家。请对照用户的阅读北极星，按 1~5 分明确量表评估每篇文档：\n" +
              "- goalAlignment (1=无关, 3=一般相关, 5=高度契合当前核心重心)\n" +
              "- infoDensity (1=空壳/水文/过时通知, 3=普通参考, 5=高密度干货/原创深度)\n" +
              "- urgency (1=随时可看, 3=近期有用, 5=紧迫必读)\n" +
              "同时生成 15~25 字精炼中文摘要 summary，以及建议状态 suggestedState（inbox/reading/evergreen/done）。\n" +
              "严格返回 JSON：{\"items\":[{\"id\":\"...\",\"goalAlignment\":4,\"infoDensity\":4,\"urgency\":3,\"summary\":\"...\",\"suggestedState\":\"reading\",\"reason\":\"...\"}]}。",
          },
          {
            role: "user",
            content: `${profileContext}\n\n请评估以下文档：\n${promptDocs}`,
          },
        ],
        { temperature: 0.2, responseFormatJson: true, signal: options.signal }
      )

      const parsed = parseLlmJson<{ items?: Array<Record<string, any>> }>(raw)
      for (const item of parsed.items || []) {
        const docId = String(item.id || "")
        const doc = docById.get(docId)
        if (!doc) continue

        const g = Math.max(1, Math.min(5, Number(item.goalAlignment) || 3))
        const d = Math.max(1, Math.min(5, Number(item.infoDensity) || 3))
        const u = Math.max(1, Math.min(5, Number(item.urgency) || 2))
        // Weighted rubric score mapped smoothly from [1..5] into [1.2..9.4]
        const weighted = 0.45 * g + 0.35 * d + 0.2 * u
        const suggestedPriority = clampPriority(1.2 + ((weighted - 1) / 4) * 8.2)
        const summary = String(item.summary || "").trim()
        const rawState = String(item.suggestedState || doc.state)
        const suggestedState: DocLifecycleState = ["inbox", "reading", "evergreen", "done"].includes(rawState)
          ? (rawState as DocLifecycleState)
          : doc.state
        const reason = String(item.reason || `目标${g}/密度${d}/紧迫${u}`).trim()

        evaluations.push({
          docId,
          goalAlignment: g,
          infoDensity: d,
          urgency: u,
          suggestedPriority,
          summary,
          suggestedState,
          reason,
        })

        // Persist AI summary to cached vector record if present
        if (summary) {
          const cached = await this.vectorStore.get(docId)
          if (cached) {
            await this.vectorStore.putMany([{ ...cached, aiSummary: summary }])
          }
        }

        if (Math.abs(suggestedPriority - doc.priority) >= 0.1 || suggestedState !== doc.state) {
          proposals.push({
            docId,
            title: doc.title,
            beforePriority: doc.priority,
            afterPriority: suggestedPriority,
            beforeState: doc.state,
            afterState: suggestedState,
            beforeMeta: doc.meta,
            afterMeta: { ...doc.meta, mu: suggestedPriority, sigma: 1.3 },
            reason: `${reason} (目标${g}/密度${d}/紧迫${u})`,
            locked: false,
            selected: true,
          })
        }
      }
    }

    options.onProgress?.(targets.length, targets.length, "初筛完成")
    proposals.sort((a, b) => b.afterPriority - a.afterPriority)
    return { proposals, evaluations, privacyExcludedCount: excludedCount }
  }

  /**
   * Workflow D: Natural Language Priority Steering.
   * Parses user's free-form instruction into structured steering rules, recalls matching docs via
   * SiYuan native Embedding (method=4 + cached vectors), and returns a Dry-Run preview list.
   */
  public async planAndBuildSteeringProposals(
    instruction: string,
    docs: DocExtendedRow[],
    options: {
      privacy?: AIPrivacyConfig
      onProgress?: ProgressReporter
      signal?: AbortSignal
    } = {}
  ): Promise<{
    plan: SteeringIntentPlan
    proposals: PriorityChangeEntry[]
    privacyExcludedCount: number
  }> {
    const trimmed = (instruction || "").trim()
    if (!trimmed) {
      throw new Error("请输入调权指令")
    }

    this.aiAdapter.assertEmbeddingConfigured()
    const { allowed, excludedCount } = filterDocsByPrivacy(docs, options.privacy)
    const activeDocs = allowed.filter((d) => !d.meta?.lock)
    const docById = new Map(activeDocs.map((d) => [d.id, d]))
    const allowedIdSet = new Set(activeDocs.map((d) => d.id))

    options.onProgress?.(0, 3, "正在解析自然语言调权意图...")

    const rawPlan = await this.aiAdapter.chatCompletion(
      [
        {
          role: "system",
          content:
            "你是个人知识库优先级指挥解析器。请把用户的自然语言调权指令拆解为可执行的结构化规则列表。\n" +
            "每条规则字段：\n" +
            "- query: 用于思源语义搜索的主题关键词/短语（如果按字数过滤可为空字符串）\n" +
            "- action: \"set\"（设为目标分）| \"delta\"（加减分）| \"archive\"（归档并压低分）\n" +
            "- value: 数值（action为set时取0~10，delta时取-5~+5，archive时可选0~3）\n" +
            "- maxCharCount: 可选，仅匹配字数小于等于该值的短文档\n" +
            "- minCharCount: 可选，仅匹配字数大于等于该值的长文档\n" +
            "- reason: 简短中文说明\n" +
            "严格返回 JSON：{\"summary\":\"一句话总结\",\"rules\":[...]}。",
        },
        {
          role: "user",
          content: trimmed,
        },
      ],
      { temperature: 0.1, responseFormatJson: true, signal: options.signal }
    )

    const parsedPlan = parseLlmJson<SteeringIntentPlan>(rawPlan)
    const plan: SteeringIntentPlan = {
      summary: parsedPlan?.summary || trimmed,
      rules: Array.isArray(parsedPlan?.rules) ? parsedPlan.rules : [],
    }

    if (plan.rules.length === 0) {
      return { plan, proposals: [], privacyExcludedCount: excludedCount }
    }

    options.onProgress?.(1, 3, `已解析 ${plan.rules.length} 条规则，正在通过思源语义检索匹配文档...`)

    const proposalByDocId = new Map<string, PriorityChangeEntry>()

    // Load cached vectors for fast secondary semantic filtering
    const cachedVectors = await this.vectorStore.getMany(activeDocs.map((d) => d.id))

    for (const rule of plan.rules) {
      const matchedIds = new Set<string>()
      const query = (rule.query || "").trim()

      if (query) {
        // 1) SiYuan native kernel semantic search (method=4)
        try {
          const hits = await this.docRepo.searchSemanticDocs({
            query,
            pageSize: 40,
            allowedDocIds: allowedIdSet,
          })
          for (const hit of hits) {
            matchedIds.add(hit.docId)
          }
        } catch {
          // Continue with vector matching
        }

        // 2) Vector cosine similarity against already-cached Embedding vectors
        if (cachedVectors.size > 0) {
          try {
            const [qVec] = await this.aiAdapter.embedTexts([query], { signal: options.signal })
            if (qVec) {
              for (const [docId, rec] of cachedVectors.entries()) {
                if (!allowedIdSet.has(docId)) continue
                const sim = cosineSimilarity(qVec, rec.vector)
                if (sim >= 0.42) {
                  matchedIds.add(docId)
                }
              }
            }
          } catch {
            // Non-fatal
          }
        }

        // 3) Direct title substring hit for explicit named topics (e.g. "Redis", "Raft")
        const tokens = query.toLowerCase().split(/[\s,，、/]+/).filter((t) => t.length >= 2)
        if (tokens.length > 0) {
          for (const doc of activeDocs) {
            const hay = `${doc.title} ${doc.hpath || ""} ${doc.tag || ""}`.toLowerCase()
            if (tokens.some((tok) => hay.includes(tok))) {
              matchedIds.add(doc.id)
            }
          }
        }
      } else if (rule.maxCharCount || rule.minCharCount) {
        // Length-only rule: inspect cached or sampled docs
        for (const doc of activeDocs) {
          matchedIds.add(doc.id)
        }
      }

      for (const docId of matchedIds) {
        const doc = docById.get(docId)
        if (!doc) continue

        // Apply optional char count filter
        if (rule.maxCharCount || rule.minCharCount) {
          const cached = cachedVectors.get(docId)
          const charCount = cached?.charCount ?? doc.meta?.lastCharCount
          if (typeof charCount !== "number") continue
          if (rule.maxCharCount && charCount > rule.maxCharCount) continue
          if (rule.minCharCount && charCount < rule.minCharCount) continue
        }

        const existing = proposalByDocId.get(docId)
        const basePriority = existing ? existing.afterPriority : doc.priority
        let nextPriority = basePriority
        let nextState: DocLifecycleState = existing?.afterState ?? doc.state

        if (rule.action === "set" && typeof rule.value === "number") {
          nextPriority = clampPriority(rule.value)
        } else if (rule.action === "delta" && typeof rule.value === "number") {
          nextPriority = clampPriority(basePriority + rule.value)
        } else if (rule.action === "archive") {
          nextState = "done"
          nextPriority = clampPriority(typeof rule.value === "number" ? rule.value : Math.min(basePriority, 2.0))
        }

        if (Math.abs(nextPriority - doc.priority) < 0.05 && nextState === doc.state) {
          continue
        }

        proposalByDocId.set(docId, {
          docId,
          title: doc.title,
          beforePriority: doc.priority,
          afterPriority: nextPriority,
          beforeState: doc.state,
          afterState: nextState,
          beforeMeta: doc.meta,
          afterMeta: { ...doc.meta, mu: nextPriority },
          reason: rule.reason || `匹配「${query || "长度条件"}」`,
          locked: false,
          selected: true,
        })
      }
    }

    options.onProgress?.(3, 3, "调权预览生成完毕")
    const proposals = Array.from(proposalByDocId.values()).sort(
      (a, b) => Math.abs(b.afterPriority - b.beforePriority) - Math.abs(a.afterPriority - a.beforePriority)
    )
    return { plan, proposals, privacyExcludedCount: excludedCount }
  }

  private formatProfileContext(profile: ReadingProfile): string {
    const goal = profile.goalText.trim() || "优先关注高信息密度、可迁移的体系化知识与核心技术/方法论笔记。"
    const low = profile.lowPriorityText.trim() || "随手剪藏的碎片资讯、过时通知或空白占位草稿优先级较低。"
    return `【用户阅读北极星】\n- 当前核心重心：${goal}\n- 低优先级类型：${low}`
  }

  private async buildCompactCards(
    docs: DocExtendedRow[],
    maxChars: number
  ): Promise<Map<string, { title: string; hpath: string; snippet: string; charCount: number }>> {
    const result = new Map<string, { title: string; hpath: string; snippet: string; charCount: number }>()
    const cachedMap = await this.vectorStore.getMany(docs.map((d) => d.id))

    const concurrency = 6
    let cursor = 0
    const worker = async () => {
      while (cursor < docs.length) {
        const doc = docs[cursor++]
        const cached = cachedMap.get(doc.id)
        if (cached && cached.updatedHash === (doc.updated || "") && cached.sampleText) {
          result.set(doc.id, {
            title: doc.title,
            hpath: doc.hpath || "",
            snippet: (cached.aiSummary || cached.sampleText).replace(/\s+/g, " ").slice(0, maxChars),
            charCount: cached.charCount,
          })
          continue
        }

        let md = ""
        try {
          md = await this.getDocMarkdown(doc.id)
        } catch {
          md = ""
        }
        const card = buildDocumentSampleCard(md, doc.title, 4, maxChars)
        result.set(doc.id, {
          title: doc.title,
          hpath: doc.hpath || "",
          snippet: card.sampleText.replace(/\s+/g, " ").slice(0, maxChars),
          charCount: card.charCount,
        })
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, docs.length) }, () => worker()))
    return result
  }
}

export default LlmPriorityService
