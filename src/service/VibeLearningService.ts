/**
 * Phase 6 & 7: Unified Vibe Learning Orchestrator.
 *
 * Connects:
 * - Topic discovery from existing directory skeleton + Embedding clusters + priorities + Skill
 * - Grounded SiYuan block retrieval (`[S1]` citations, zero TF-IDF/BM25)
 * - Streaming Vibe Learning Q&A, selection-anchored margin branches, & Closed-Book Retell
 * - Mental model bookmarking & evidence-driven Skill evolution Diff proposals
 * - Saving any Q&A / model back into SiYuan (with native `((blockId))` links & uploaded SVG assets)
 * - Bidirectional feedback into `PriorityEvolutionService`
 */

import { buildDirectoryCentroids, recallTopCandidateDirectories } from "../domain/taxonomy"
import { rankVibeTopicCandidates, type VibeTopicCandidate } from "../domain/vibeTopicRanker"
import {
  buildVibeTopicPriorityFeedback,
  type VibePriorityFeedbackPlan,
  type VibeTopicPriorityAction,
} from "../domain/vibePriorityBridge"
import {
  convertCitationsToSiyuanRefs,
  extractQaAnswerPlainText,
  parseVibeStreamBlocks,
  prepareSvgForAssetExport,
  type VibeAnchor,
  type VibeAnswerBlock,
  type VibeQAItem,
  type VibeSourceRef,
  type VibeTopicProject,
} from "../domain/vibeProtocol"
import { weightedCentroid } from "../domain/vectorMath"
import type {
  DirectoryNode,
  LearningModeId,
  MasteryDepthLevel,
  SkillEvolutionProposal,
} from "../domain/types"
import type EmbeddingClusterService from "../ai/EmbeddingClusterService"
import type EmbeddingSyncService from "../ai/EmbeddingSyncService"
import type GroundedBlockRetriever from "../ai/GroundedBlockRetriever"
import type ReadingProfileService from "../ai/ReadingProfileService"
import type SiyuanAIAdapter from "../ai/SiyuanAIAdapter"
import { buildTopicPrepareMessages, buildVibeAskMessages } from "../ai/VibePrompts"
import { parseLlmJson } from "../ai/llmJsonUtil"
import type DocVectorStore from "../storage/DocVectorStore"
import type SiyuanDocRepository from "../storage/SiyuanDocRepository"
import type { KernelApiLike } from "../storage/SiyuanDocRepository"
import type VibeStore from "../storage/VibeStore"

export interface VibeLearningServiceDeps {
  kernelApi: KernelApiLike
  docRepo: SiyuanDocRepository
  aiAdapter: SiyuanAIAdapter
  vectorStore: DocVectorStore
  embeddingSync: EmbeddingSyncService
  clusterService: EmbeddingClusterService
  profileService: ReadingProfileService
  retriever: GroundedBlockRetriever
  vibeStore: VibeStore
}

export interface SaveQAToNoteParams {
  topic: VibeTopicProject
  qa: VibeQAItem
  mode: "append_doc" | "new_child_doc"
  targetDocId?: string
  targetNotebookId?: string
  targetParentHpath?: string
  newDocTitle?: string
}

const makeId = (prefix: string): string =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`

export class VibeLearningService {
  private kernelApi: KernelApiLike
  private docRepo: SiyuanDocRepository
  private aiAdapter: SiyuanAIAdapter
  private vectorStore: DocVectorStore
  private embeddingSync: EmbeddingSyncService
  private clusterService: EmbeddingClusterService
  private profileService: ReadingProfileService
  private retriever: GroundedBlockRetriever
  private vibeStore: VibeStore

  constructor(deps: VibeLearningServiceDeps) {
    this.kernelApi = deps.kernelApi
    this.docRepo = deps.docRepo
    this.aiAdapter = deps.aiAdapter
    this.vectorStore = deps.vectorStore
    this.embeddingSync = deps.embeddingSync
    this.clusterService = deps.clusterService
    this.profileService = deps.profileService
    this.retriever = deps.retriever
    this.vibeStore = deps.vibeStore
  }

  /**
   * Discover highest-leverage topics from existing directory trees & Embedding clusters
   * ranked by priority, unread ratio, density, and LearnerSkillProfile want/don't-want vectors.
   */
  public async discoverRecommendedTopics(params: {
    filterCondition?: string
    includeClusters?: boolean
    maxDocsForCluster?: number
    signal?: AbortSignal
  } = {}): Promise<VibeTopicCandidate[]> {
    const [allDocs, skeleton, skill] = await Promise.all([
      this.docRepo.listDocsExtended({
        filterCondition: params.filterCondition || "",
        excludeVisited: false,
        excludeDone: true,
      }),
      this.docRepo.getDirectorySkeleton(params.filterCondition || "", 3),
      this.profileService.loadLearnerSkill(),
    ])

    const cachedVecs = await this.vectorStore.getMany(allDocs.map((d) => d.id))
    const vectorMap = new Map<string, Float32Array>()
    for (const [id, rec] of cachedVecs.entries()) {
      vectorMap.set(id, rec.vector)
    }

    let wantVector: Float32Array | null = null
    let dontWantVector: Float32Array | null = null
    if (this.aiAdapter.getStatus().hasEmbeddingConfig) {
      const texts: string[] = []
      const wantStr = skill.wantToLearn.join("；").trim()
      const dontStr = skill.dontWantToLearn.join("；").trim()
      if (wantStr) texts.push(wantStr)
      if (dontStr) texts.push(dontStr)
      if (texts.length > 0) {
        try {
          const vecs = await this.aiAdapter.embedTexts(texts, { signal: params.signal })
          let i = 0
          if (wantStr) wantVector = vecs[i++] || null
          if (dontStr) dontWantVector = vecs[i++] || null
        } catch {
          // Non-fatal
        }
      }
    }

    let clusters = []
    if (params.includeClusters && this.aiAdapter.getStatus().hasEmbeddingConfig && allDocs.length >= 6) {
      try {
        const res = await this.clusterService.clusterDocuments(allDocs, {
          maxDocs: params.maxDocsForCluster ?? 150,
          clusterCount: Math.min(8, Math.max(3, Math.round(Math.sqrt(Math.min(allDocs.length, 150) / 3)))),
          signal: params.signal,
        })
        clusters = res.clusters
      } catch {
        // Directory candidates still work cleanly
      }
    }

    return rankVibeTopicCandidates({
      allDocs,
      directoryNodes: skeleton,
      clusters,
      vectors: vectorMap,
      wantVector,
      dontWantVector,
      maxCandidates: 12,
    })
  }

  /**
   * Create a new Vibe Learning project and generate its Grounded Topic Brief & Starters.
   */
  public async createAndPrepareTopic(params: {
    title: string
    userInput: string
    mode: LearningModeId
    targetDepth?: MasteryDepthLevel
    goalStatement?: string
    excludeScope?: string[]
    sourceDocIds?: string[]
    allowGlobalSearch?: boolean
    signal?: AbortSignal
  }): Promise<VibeTopicProject> {
    const now = new Date().toISOString()
    const skill = await this.profileService.loadLearnerSkill()
    const cleanTitle = (params.title || params.userInput).trim().slice(0, 32) || "新学习主题"

    let topic: VibeTopicProject = {
      id: makeId("vl"),
      title: cleanTitle,
      mode: params.mode,
      scope: params.goalStatement?.trim() || "",
      targetDepth: params.targetDepth || "L2_principles",
      goalStatement: params.goalStatement?.trim() || "",
      excludeScope: (params.excludeScope || []).filter(Boolean),
      sourceDocIds: Array.from(new Set((params.sourceDocIds || []).filter(Boolean))),
      allowGlobalSearch: params.allowGlobalSearch ?? (params.mode === "curiosity_qa"),
      brief: "",
      starters: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
      preparing: true,
    }

    await this.vibeStore.upsertTopic(topic)

    try {
      const sources = await this.retriever.retrieveBlocks({
        query: `${topic.title} ${params.userInput} ${topic.goalStatement}`.trim(),
        sourceDocIds: topic.sourceDocIds,
        allowGlobalSearch: topic.allowGlobalSearch || topic.sourceDocIds.length === 0,
        topK: 8,
        signal: params.signal,
      })

      // Auto-bind top discovered docs when starting from curiosity mode with no pre-selected sources
      if (topic.sourceDocIds.length === 0 && sources.length > 0) {
        topic.sourceDocIds = Array.from(new Set(sources.map((s) => s.docId))).slice(0, 8)
      }

      if (this.aiAdapter.getStatus().hasChatConfig) {
        const msgs = buildTopicPrepareMessages({
          topicTitle: topic.title,
          userInput: params.userInput || topic.title,
          skill,
          sources,
          explicitDepth: topic.targetDepth,
          explicitGoal: topic.goalStatement,
          explicitExclude: topic.excludeScope,
        })
        const raw = await this.aiAdapter.chatCompletion(msgs, {
          temperature: 0.25,
          responseFormatJson: true,
          signal: params.signal,
        })
        const parsed = parseLlmJson<{
          title?: string
          scope?: string
          brief?: string
          starters?: string[]
        }>(raw)
        if (parsed.title?.trim() && params.mode === "curiosity_qa") {
          topic.title = parsed.title.trim().slice(0, 36)
        }
        if (parsed.scope?.trim()) topic.scope = parsed.scope.trim().slice(0, 260)
        if (parsed.brief?.trim()) topic.brief = parsed.brief.trim().slice(0, 4000)
        if (Array.isArray(parsed.starters)) {
          topic.starters = parsed.starters.map((s) => String(s).trim()).filter(Boolean).slice(0, 4)
        }
      }
    } catch {
      // Even if prepare fails, topic stays immediately usable
    }

    delete topic.preparing
    topic = await this.vibeStore.upsertTopic(topic)
    return topic
  }

  /**
   * Execute a streaming Vibe Learning Q&A turn (root page, selection-anchored margin card,
   * expanded branch page, or Closed-Book Retell refutation).
   */
  public async askInTopic(params: {
    topicId: string
    question: string
    thread?: string
    anchor?: VibeAnchor
    retellQaId?: string
    isMarginCard?: boolean
    onStreamUpdate?: (state: {
      blocks: VibeAnswerBlock[]
      partial: VibeAnswerBlock | null
      sources: VibeSourceRef[]
      rawText: string
    }) => void
    signal?: AbortSignal
  }): Promise<VibeQAItem> {
    const topic = await this.vibeStore.getTopic(params.topicId)
    if (!topic) {
      throw new Error("未找到对应的 Vibe Learning 主题项目")
    }

    const [allQAs, skill] = await Promise.all([
      this.vibeStore.listQAs(topic.id),
      this.profileService.loadLearnerSkill(),
    ])

    const thread = params.thread || ""
    const pageQAs = allQAs.filter((q) => (q.thread || "") === thread)

    // Build lineage chain for margin-note threads
    const lineageChain: string[] = []
    if (thread) {
      const qaById = new Map(allQAs.map((q) => [q.id, q]))
      let curThread: string | undefined = thread
      let guard = 0
      while (curThread && guard < 10) {
        guard++
        const head = allQAs.find((q) => q.thread === curThread && q.anchor)
        const an = head?.anchor || (curThread === thread ? params.anchor : undefined)
        if (!an) break
        const src = qaById.get(an.qaId)
        lineageChain.unshift(
          `学习者在「${src?.q || "前文"}」的回答里选中了「${an.text}」来追问。` +
            (src ? `\n原回答摘要：${extractQaAnswerPlainText(src).slice(0, 320)}` : "")
        )
        curThread = src?.thread
      }
    }

    // Resolve Closed-Book Retell target if applicable
    const retellQaId = params.retellQaId || pageQAs.find((q) => q.retell)?.retell?.qaId
    const retellSourceQa = retellQaId ? allQAs.find((q) => q.id === retellQaId) : undefined

    // Grounded block retrieval via SiYuan native Embedding
    const retrievalQuery = [
      topic.title,
      params.anchor?.text || "",
      retellSourceQa?.q || "",
      params.question,
    ]
      .filter(Boolean)
      .join(" ")
      .slice(0, 450)

    const sources = await this.retriever.retrieveBlocks({
      query: retrievalQuery,
      sourceDocIds: topic.sourceDocIds,
      allowGlobalSearch: topic.allowGlobalSearch,
      topK: params.isMarginCard ? 4 : 7,
      signal: params.signal,
    })

    const messages = buildVibeAskMessages({
      topic,
      skill,
      question: params.question,
      sources,
      recentQAs: pageQAs,
      lineageChain,
      isMarginCard: params.isMarginCard,
      retellTarget: retellSourceQa
        ? {
            qa: retellSourceQa,
            precedingGists: [],
          }
        : undefined,
    })

    let rawFull = ""
    let interrupted = false
    try {
      rawFull = await this.aiAdapter.streamChatCompletion(messages, {
        temperature: 0.25,
        signal: params.signal,
        onDelta: (_delta, accumulated) => {
          rawFull = accumulated
          const { blocks, partial } = parseVibeStreamBlocks(accumulated, false)
          params.onStreamUpdate?.({ blocks, partial, sources, rawText: accumulated })
        },
      })
    } catch (err: any) {
      if (params.signal?.aborted && rawFull.trim()) {
        interrupted = true
      } else {
        throw err
      }
    }

    const { blocks } = parseVibeStreamBlocks(rawFull, true)
    const plainAnswer = blocks
      .map((b) => (b.t === "text" ? b.md : ""))
      .join("\n")
    const hasExternalSupplement = /通用原理补充|笔记中未提及|库外补充/.test(plainAnswer)

    const qa: VibeQAItem = {
      id: makeId("qa"),
      at: new Date().toISOString(),
      q: params.question.trim(),
      thread: thread || undefined,
      anchor: pageQAs.length === 0 ? params.anchor : undefined,
      retell: pageQAs.length === 0 && retellQaId ? { qaId: retellQaId } : undefined,
      blocks,
      sources,
      hasExternalSupplement,
      interrupted: interrupted || undefined,
    }

    await this.vibeStore.saveQA(topic.id, qa)
    return qa
  }

  /**
   * Phase 7: After a Closed-Book Retell turn, extract a concise, evidence-driven
   * `SkillEvolutionProposal` for user confirmation (never silently mutates Skill!).
   */
  public async extractSkillEvolutionFromRetell(params: {
    topic: VibeTopicProject
    retellQa: VibeQAItem
    originalQa?: VibeQAItem
    signal?: AbortSignal
  }): Promise<SkillEvolutionProposal | null> {
    if (!this.aiAdapter.getStatus().hasChatConfig) return null

    const diagnosis = extractQaAnswerPlainText(params.retellQa)
    const raw = await this.aiAdapter.chatCompletion(
      [
        {
          role: "system",
          content:
            "你是学习者认知诊断分析师。请根据学习者的「闭卷复述」与导师的「反驳式纠错诊断」，提炼出一份极精简的个人学习 Skill 演化提案（每个数组 0~3 条短语，只写有明确证据支撑的概念）。\n" +
            "严格返回 JSON：{\"domain\":\"领域名\",\"addKnownConcepts\":[\"确实已掌握的概念\"],\"resolveWeakConcepts\":[\"已攻克的原误区\"],\"addWeakOrMisconceptions\":[\"暴露出的误区或遗漏点\"],\"addExcludeScope\":[],\"reason\":\"15~30字依据说明\"}。",
        },
        {
          role: "user",
          content:
            `主题：${params.topic.title}（目标深度：${params.topic.targetDepth}）\n` +
            `原问题：${params.originalQa?.q || ""}\n` +
            `学习者复述：${params.retellQa.q}\n` +
            `导师纠错诊断：${diagnosis.slice(0, 1200)}`,
        },
      ],
      { temperature: 0.15, responseFormatJson: true, signal: params.signal }
    )

    const parsed = parseLlmJson<Record<string, any>>(raw)
    const toList = (v: any) =>
      Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, 4) : []

    const proposal: SkillEvolutionProposal = {
      id: makeId("evo"),
      domain: String(parsed.domain || params.topic.title).trim(),
      targetDepth: params.topic.targetDepth,
      goalStatement: params.topic.goalStatement || undefined,
      addKnownConcepts: toList(parsed.addKnownConcepts),
      resolveWeakConcepts: toList(parsed.resolveWeakConcepts),
      addWeakOrMisconceptions: toList(parsed.addWeakOrMisconceptions),
      addExcludeScope: toList(parsed.addExcludeScope),
      addWantToLearn: [],
      addDontWantToLearn: [],
      reason: String(parsed.reason || "基于本次闭卷复述诊断提炼").trim(),
      createdAt: new Date().toISOString(),
    }

    const totalItems =
      proposal.addKnownConcepts.length +
      proposal.resolveWeakConcepts.length +
      proposal.addWeakOrMisconceptions.length +
      proposal.addExcludeScope.length

    return totalItems > 0 ? proposal : null
  }

  /**
   * Phase 7: Build Dry-Run priority evolution proposals for a Vibe Learning topic,
   * ready to feed into `PriorityDiffPreview` & `PriorityEvolutionService`.
   */
  public async buildTopicPriorityFeedback(params: {
    topicId: string
    action: VibeTopicPriorityAction
    targetPriority?: number
  }): Promise<VibePriorityFeedbackPlan> {
    const topic = await this.vibeStore.getTopic(params.topicId)
    if (!topic) throw new Error("未找到对应学习主题")
    if (topic.sourceDocIds.length === 0) {
      return {
        action: params.action,
        description: `主题「${topic.title}」暂无绑定思源文档`,
        entries: [],
        banditReward: 0,
      }
    }

    const allDocs = await this.docRepo.listDocsExtended({
      excludeVisited: false,
      excludeDone: false,
    })
    const idSet = new Set(topic.sourceDocIds)
    const topicDocs = allDocs.filter((d) => idSet.has(d.id))

    const cachedVecs = await this.vectorStore.getMany(topic.sourceDocIds)
    const vectorMap = new Map<string, Float32Array>()
    const centroidInputs: Array<{ vector: Float32Array; weight: number }> = []
    for (const [id, rec] of cachedVecs.entries()) {
      vectorMap.set(id, rec.vector)
      centroidInputs.push({ vector: rec.vector, weight: 1 })
    }
    const topicCentroid = weightedCentroid(centroidInputs)

    return buildVibeTopicPriorityFeedback({
      topicTitle: topic.title,
      docs: topicDocs,
      action: params.action,
      targetPriority: params.targetPriority,
      vectors: vectorMap,
      topicCentroid,
    })
  }

  /**
   * Phase 6: Reuse Phase 4A directory centroids to suggest Top-3 best SiYuan directories
   * when saving a Vibe Learning Q&A turn into SiYuan Note.
   */
  public async suggestTargetDirectoriesForQA(params: {
    qa: VibeQAItem
    topic: VibeTopicProject
    filterCondition?: string
  }): Promise<DirectoryNode[]> {
    const [allDocs, skeleton] = await Promise.all([
      this.docRepo.listDocsExtended({
        filterCondition: params.filterCondition || "",
        excludeVisited: false,
        excludeDone: false,
      }),
      this.docRepo.getDirectorySkeleton(params.filterCondition || "", 3),
    ])
    if (skeleton.length === 0) return []

    const cachedVecs = await this.vectorStore.getMany([
      ...skeleton.map((s) => s.id),
      ...allDocs.map((d) => d.id),
    ])
    const vectorMap = new Map<string, Float32Array>()
    for (const [id, rec] of cachedVecs.entries()) {
      vectorMap.set(id, rec.vector)
    }

    let queryVec: Float32Array | undefined
    if (this.aiAdapter.getStatus().hasEmbeddingConfig) {
      try {
        const text = `${params.topic.title} ${params.qa.q} ${extractQaAnswerPlainText(params.qa).slice(0, 300)}`
        const vecs = await this.aiAdapter.embedTexts([text])
        queryVec = vecs[0]
      } catch {
        // Fallback to first source doc vector
      }
    }
    if (!queryVec && params.topic.sourceDocIds[0]) {
      queryVec = vectorMap.get(params.topic.sourceDocIds[0])
    }

    const centroids = buildDirectoryCentroids({
      skeletonNodes: skeleton,
      allDocs,
      vectors: vectorMap,
    })

    const matches = recallTopCandidateDirectories({
      doc: {
        id: "__vibe_virtual__",
        title: params.qa.q,
        box: "",
        path: "",
        priority: 5,
        needsRepair: false,
        roamingCount: 0,
        roamingLast: "",
        visited: false,
        state: "reading",
        meta: {},
      },
      docVector: queryVec,
      directoryCentroids: centroids,
      topK: 4,
    })

    return matches.map((m) => m.node)
  }

  /**
   * Phase 6: Persist a Vibe Learning Q&A turn (text + uploaded SVG assets + native SiYuan `((blockId))` links)
   * into a chosen SiYuan document or new child document.
   */
  public async saveQAToSiyuanNote(params: SaveQAToNoteParams): Promise<{ docId: string; uploadedAssets: number }> {
    const { topic, qa } = params
    const mdLines: string[] = [
      `## 💡 ${qa.q}`,
      "",
      `> 🧠 **Vibe Learning 沉淀** · 主题：《${topic.title}》 · 深度：\`${topic.targetDepth}\` · ${new Date().toLocaleDateString()}`,
      "",
    ]

    let uploadedAssets = 0

    for (let i = 0; i < qa.blocks.length; i++) {
      const blk = qa.blocks[i]
      if (blk.t === "text") {
        mdLines.push(convertCitationsToSiyuanRefs(blk.md, qa.sources), "")
      } else if (blk.t === "view") {
        if (blk.title) {
          mdLines.push(`### ${blk.title}`, "")
        }

        if ((blk.kind === "draw" || blk.kind === "steps") && blk.svg) {
          const exportSvg = prepareSvgForAssetExport(blk.svg, `v${i}`)
          if (exportSvg && typeof this.kernelApi.uploadAsset === "function") {
            try {
              const fileName = `vl-${topic.id}-${qa.id}-${i}.svg`
              const upRes = await this.kernelApi.uploadAsset({
                fileName,
                content: exportSvg,
                mimeType: "image/svg+xml;charset=utf-8",
                assetsDirPath: "/assets/vibe-learning/",
              })
              const succMap = (upRes?.data as any)?.succMap
              const assetPath = succMap && (succMap[fileName] || Object.values(succMap)[0])
              if (typeof assetPath === "string" && assetPath) {
                mdLines.push(`![${blk.title || "心智模型图"}](${assetPath})`, "")
                uploadedAssets += 1
              }
            } catch {
              // Fall through to text steps below
            }
          }
          if (blk.kind === "steps" && Array.isArray(blk.steps) && blk.steps.length > 0) {
            blk.steps.forEach((st, idx) => {
              const line = st?.say || st?.md
              if (line) mdLines.push(`${idx + 1}. ${convertCitationsToSiyuanRefs(line, qa.sources)}`)
            })
            mdLines.push("")
          }
        } else if (blk.kind === "compare" && blk.items && blk.rows) {
          const headers = ["对比维度", ...blk.items.map((x) => x.name)]
          mdLines.push(`| ${headers.join(" | ")} |`)
          mdLines.push(`| ${headers.map(() => "---").join(" | ")} |`)
          for (const row of blk.rows) {
            const vals = (row.values || []).map((v) => String(v || "").replace(/\|/g, "\\|"))
            mdLines.push(`| ${row.aspect || ""} | ${vals.join(" | ")} |`)
          }
          if (blk.bottom) mdLines.push("", `**结论**：${blk.bottom}`)
          mdLines.push("")
        } else if (blk.kind === "cause" && blk.chain) {
          blk.chain.forEach((c, idx) => mdLines.push(`${idx + 1}. ${c.text}`))
          if (blk.flip) mdLines.push(`- **反过来想**：${blk.flip}`)
          mdLines.push("")
        } else if (blk.kind === "layers" && blk.layers) {
          blk.layers.forEach((l, idx) => mdLines.push(`${"  ".repeat(idx)}- **${l.name}**${l.note ? `：${l.note}` : ""}`))
          mdLines.push("")
        } else if (blk.kind === "formula" && blk.tex) {
          mdLines.push(`$$\n${blk.tex}\n$$`, "")
          if (blk.read) mdLines.push(`> 大白话读法：${blk.read}`, "")
        } else if (blk.kind === "instance" && blk.code) {
          mdLines.push(`\`\`\`${blk.lang || ""}\n${blk.code}\n\`\`\``, "")
        }
      }
    }

    if (qa.sources.length > 0) {
      mdLines.push("### 📚 参考笔记来源")
      for (const s of qa.sources) {
        const safeTitle = (s.docTitle || s.citeId).replace(/"/g, "'")
        mdLines.push(`- [${s.citeId}] ((${s.blockId} "${safeTitle}")) — ${s.excerpt.slice(0, 90)}`)
      }
      mdLines.push("")
    }

    const finalMarkdown = mdLines.join("\n")

    if (params.mode === "append_doc" && params.targetDocId) {
      if (typeof this.kernelApi.appendBlock !== "function") {
        throw new Error("当前内核 API 不支持 appendBlock")
      }
      const res = await this.kernelApi.appendBlock(params.targetDocId, finalMarkdown, "markdown")
      if (!res || res.code !== 0) throw new Error(res?.msg || "追加写入思源文档失败")
      return { docId: params.targetDocId, uploadedAssets }
    }

    if (!params.targetNotebookId || typeof this.kernelApi.createDocWithMd !== "function") {
      throw new Error("创建新文档需要提供目标笔记本 ID")
    }
    const baseParent = (params.targetParentHpath || "").replace(/\/+$/, "")
    const safeDocName = (params.newDocTitle || qa.q).replace(/[\\/:*?"<>|]/g, " ").trim().slice(0, 48) || "Vibe笔记"
    const fullPath = `${baseParent}/${safeDocName}`
    const createRes = await this.kernelApi.createDocWithMd(params.targetNotebookId, fullPath, finalMarkdown)
    if (!createRes || createRes.code !== 0 || typeof createRes.data !== "string") {
      throw new Error(createRes?.msg || "创建思源笔记失败")
    }
    return { docId: createRes.data, uploadedAssets }
  }
}

export default VibeLearningService
