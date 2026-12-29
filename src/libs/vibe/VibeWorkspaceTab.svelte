<!--
  Phase 6 & 7: Native SiYuan Full-Tab Vibe Learning Workspace.
  Internalizes Tasihi89/vibe-learning's 3-column learning science UX:
  - Home Launcher: Recommended topics (from directories + Embedding clusters + priorities + Skill),
    1-Primary + 2-Auxiliary learning modes, active projects, and Mental Models gallery.
  - Learning Workspace: Left TOC & Bound Source Docs | Center Streaming Whiteboard Q&A with clickable
    `[S1]` block citations, selection-anchored follow-up bar, MindMap overlay, Closed-Book Retell
    (hiding original answer + refutation double-diagram), post-retell Skill Evolution Diff bar,
    and Priority Bidirectional Feedback | Right Margin-Note Cards rail.
-->
<script lang="ts">
  import { onDestroy, onMount } from "svelte"
  import { Dialog, openTab, showMessage } from "siyuan"
  import type RandomDocPlugin from "../../index"
  import { LEARNING_MODE_META, MASTERY_DEPTH_META } from "../../domain/learnerSkill"
  import type {
    LearningModeId,
    MasteryDepthLevel,
    PriorityChangeEntry,
    SkillEvolutionProposal,
  } from "../../domain/types"
  import type { VibeTopicCandidate } from "../../domain/vibeTopicRanker"
  import type { VibeTopicPriorityAction } from "../../domain/vibePriorityBridge"
  import {
    extractQaAnswerPlainText,
    type VibeAnchor,
    type VibeAnswerBlock,
    type VibeKeptModelItem,
    type VibeQAItem,
    type VibeSourceRef,
    type VibeTopicProject,
  } from "../../domain/vibeProtocol"
  import VibeVisualBlockView from "./VibeVisualBlock.svelte"
  import SaveToNoteModal from "./SaveToNoteModal.svelte"
  import LearnerSkillModal from "../dialogs/LearnerSkillModal.svelte"
  import PriorityDiffPreview from "../dialogs/PriorityDiffPreview.svelte"

  export let pluginInstance: RandomDocPlugin
  export let initialTopicId: string = ""
  export let initialSeedQuestion: string = ""
  export let initialSourceDocIds: string[] = []
  export let initialMode: LearningModeId = "thematic_goal"

  // Global view state
  let view: "home" | "topic" = "home"
  let topics: VibeTopicProject[] = []
  let keptModels: VibeKeptModelItem[] = []
  let candidates: VibeTopicCandidate[] = []
  let loadingCandidates = false
  let includeClusters = false

  // Home launcher form
  let launchMode: LearningModeId = initialMode
  let launchInput = initialSeedQuestion
  let launchDepth: MasteryDepthLevel = "L2_principles"
  let launchGoal = ""
  let launchExclude = ""
  let launching = false

  // Active topic state
  let activeTopic: VibeTopicProject | null = null
  let qas: VibeQAItem[] = []
  let boundSourceDocs: Array<{ id: string; title: string; hpath: string; priority: number }> = []
  let currentThread = "" // "" = root page, "__retells__" = retell gallery, otherwise thread ID
  let retellDraftTargetQaId = ""
  let navHistory: string[] = []
  let showMindMap = false
  let showSourcePanel = true

  // Streaming & input state
  let askInput = ""
  let isStreaming = false
  let streamingMarginThread: string | null = null
  let streamQuestion = ""
  let streamBlocks: VibeAnswerBlock[] = []
  let streamPartial: VibeAnswerBlock | null = null
  let streamSources: VibeSourceRef[] = []
  let abortController: AbortController | null = null

  // Margin note draft & active card
  let activeMarginThread: string | null = null
  let draftMargin: { threadId: string; anchor: VibeAnchor } | null = null
  let marginInputs: Record<string, string> = {}

  // Selection floating bar state
  let selectionBar: { qaId: string; text: string; start: number; end: number; x: number; y: number } | null = null

  // Phase 7: Post-retell Skill evolution Diff proposal & Priority feedback menu
  let pendingEvolution: SkillEvolutionProposal | null = null
  let extractingEvolution = false
  let showPriorityMenu = false

  const depthList: MasteryDepthLevel[] = ["L1_intuition", "L2_principles", "L3_practice", "L4_mastery"]

  // Derived page QAs & threads
  $: qaById = new Map(qas.map((q) => [q.id, q]))
  $: pageQAs = currentThread === "__retells__" ? [] : qas.filter((q) => (q.thread || "") === currentThread)
  $: retellThreads = Array.from(
    new Set(qas.filter((q) => q.retell && q.thread).map((q) => q.thread!))
  )
  $: activeRetellTargetQa = (() => {
    if (retellDraftTargetQaId) return qaById.get(retellDraftTargetQaId) || null
    const head = pageQAs.find((q) => q.retell)
    return head?.retell ? qaById.get(head.retell.qaId) || null : null
  })()
  $: activeAnchor = (() => {
    if (!currentThread || currentThread === "__retells__") return null
    const head = pageQAs.find((q) => q.anchor)
    return head?.anchor || null
  })()
  $: marginNotesForCurrentPage = (() => {
    const ids = new Set(pageQAs.map((q) => q.id))
    const seen = new Set<string>()
    const out: Array<{ threadId: string; anchor: VibeAnchor; items: VibeQAItem[] }> = []
    for (const q of qas) {
      if (q.thread && q.anchor && ids.has(q.anchor.qaId) && !seen.has(q.thread)) {
        seen.add(q.thread)
        out.push({
          threadId: q.thread,
          anchor: q.anchor,
          items: qas.filter((x) => x.thread === q.thread),
        })
      }
    }
    if (draftMargin && ids.has(draftMargin.anchor.qaId) && !seen.has(draftMargin.threadId)) {
      out.push({ threadId: draftMargin.threadId, anchor: draftMargin.anchor, items: [] })
    }
    return out
  })()

  $: branchPages = (() => {
    const seen = new Set<string>()
    const out: Array<{ threadId: string; label: string; parentThread: string; count: number }> = []
    for (const q of qas) {
      if (q.thread && q.anchor && !seen.has(q.thread)) {
        seen.add(q.thread)
        const parentQa = qaById.get(q.anchor.qaId)
        out.push({
          threadId: q.thread,
          label: q.anchor.text.slice(0, 22),
          parentThread: parentQa?.thread || "",
          count: qas.filter((x) => x.thread === q.thread).length,
        })
      }
    }
    return out
  })()

  const loadHomeData = async () => {
    const [tList, models] = await Promise.all([
      pluginInstance.vibeStore.listTopics(),
      pluginInstance.vibeStore.listKeptModels(),
    ])
    topics = tList
    keptModels = models
  }

  const scanCandidates = async (withClusters = false) => {
    loadingCandidates = true
    includeClusters = withClusters
    try {
      candidates = await pluginInstance.vibeLearningService.discoverRecommendedTopics({
        includeClusters: withClusters,
      })
    } catch (err: any) {
      showMessage("扫描推荐主题失败: " + (err?.message || err), 3500, "error")
    } finally {
      loadingCandidates = false
    }
  }

  const openTopic = async (topicId: string, thread = "") => {
    const t = await pluginInstance.vibeStore.getTopic(topicId)
    if (!t) return
    activeTopic = t
    currentThread = thread
    retellDraftTargetQaId = ""
    navHistory = []
    pendingEvolution = null
    showMindMap = false
    showPriorityMenu = false
    qas = await pluginInstance.vibeStore.listQAs(t.id)
    view = "topic"

    if (t.sourceDocIds.length > 0) {
      try {
        const all = await pluginInstance.docRepository.listDocsExtended({ excludeDone: false })
        const set = new Set(t.sourceDocIds)
        boundSourceDocs = all
          .filter((d) => set.has(d.id))
          .map((d) => ({ id: d.id, title: d.title, hpath: d.hpath || `/${d.title}`, priority: d.priority }))
      } catch {
        boundSourceDocs = []
      }
    } else {
      boundSourceDocs = []
    }
  }

  const navigateThread = (nextThread: string, pushHistory = true) => {
    if (pushHistory && nextThread !== currentThread) {
      navHistory = [...navHistory, currentThread]
    }
    currentThread = nextThread
    retellDraftTargetQaId = ""
    selectionBar = null
    showMindMap = false
  }

  const goBack = () => {
    if (showMindMap) {
      showMindMap = false
      return
    }
    if (navHistory.length > 0) {
      const prev = navHistory[navHistory.length - 1]
      navHistory = navHistory.slice(0, -1)
      currentThread = prev
      retellDraftTargetQaId = ""
    } else if (currentThread) {
      currentThread = ""
      retellDraftTargetQaId = ""
    } else {
      view = "home"
      void loadHomeData()
    }
  }

  const launchFromInput = async (override?: {
    title: string
    userInput: string
    mode: LearningModeId
    docIds: string[]
    autoAskFirst?: boolean
  }) => {
    const raw = (override?.userInput ?? launchInput).trim()
    const title = (override?.title ?? raw).trim()
    if (!title) {
      showMessage("请先输入想学的主题或问题，或从下方推荐主题中点选", 2500, "error")
      return
    }
    launching = true
    try {
      const excludeList = launchExclude
        .split(/[,，、;；]+/)
        .map((s) => s.trim())
        .filter(Boolean)

      const topic = await pluginInstance.vibeLearningService.createAndPrepareTopic({
        title,
        userInput: raw || title,
        mode: override?.mode ?? launchMode,
        targetDepth: launchDepth,
        goalStatement: launchGoal.trim() || undefined,
        excludeScope: excludeList,
        sourceDocIds: override?.docIds ?? initialSourceDocIds,
        allowGlobalSearch: (override?.mode ?? launchMode) === "curiosity_qa",
      })
      launchInput = ""
      await loadHomeData()
      await openTopic(topic.id)

      if (override?.autoAskFirst || (override?.mode ?? launchMode) !== "thematic_goal") {
        await sendQuestion(raw || `请帮我搭起「${topic.title}」的核心心智模型`)
      }
    } catch (err: any) {
      showMessage("创建 Vibe 学习主题失败: " + (err?.message || err), 4000, "error")
    } finally {
      launching = false
    }
  }

  const sendQuestion = async (
    text: string,
    opts: { thread?: string; anchor?: VibeAnchor; isMarginCard?: boolean } = {}
  ) => {
    const qText = text.trim()
    if (!qText || !activeTopic || isStreaming) return

    const targetThread = opts.thread ?? currentThread
    const isRetellTurn = Boolean(retellDraftTargetQaId || activeRetellTargetQa)
    const retellQaId = retellDraftTargetQaId || activeRetellTargetQa?.id

    if (!opts.isMarginCard) {
      askInput = ""
      activeMarginThread = null
      streamingMarginThread = null
    } else if (opts.thread) {
      marginInputs = { ...marginInputs, [opts.thread]: "" }
      streamingMarginThread = opts.thread
    }

    isStreaming = true
    streamQuestion = qText
    streamBlocks = []
    streamPartial = null
    streamSources = []
    abortController = new AbortController()

    try {
      const savedQa = await pluginInstance.vibeLearningService.askInTopic({
        topicId: activeTopic.id,
        question: qText,
        thread: targetThread || undefined,
        anchor: opts.anchor,
        retellQaId: isRetellTurn ? retellQaId : undefined,
        isMarginCard: opts.isMarginCard,
        signal: abortController.signal,
        onStreamUpdate: (st) => {
          streamBlocks = st.blocks
          streamPartial = st.partial
          streamSources = st.sources
        },
      })
      qas = await pluginInstance.vibeStore.listQAs(activeTopic.id)
      if (draftMargin && draftMargin.threadId === targetThread) {
        draftMargin = null
      }
      if (retellDraftTargetQaId) {
        retellDraftTargetQaId = ""
      }

      // Phase 7: After a Closed-Book Retell turn, automatically draft an evidence-driven Skill evolution Diff
      if (isRetellTurn && activeTopic) {
        extractingEvolution = true
        pluginInstance.vibeLearningService
          .extractSkillEvolutionFromRetell({
            topic: activeTopic,
            retellQa: savedQa,
            originalQa: retellQaId ? qaById.get(retellQaId) : undefined,
          })
          .then((prop) => {
            pendingEvolution = prop
          })
          .catch(() => {})
          .finally(() => {
            extractingEvolution = false
          })
      }
    } catch (err: any) {
      if (!abortController?.signal.aborted) {
        showMessage("AI 回答失败: " + (err?.message || err), 4000, "error")
      }
    } finally {
      isStreaming = false
      streamingMarginThread = null
      streamQuestion = ""
      streamBlocks = []
      streamPartial = null
      abortController = null
    }
  }

  const stopStreaming = () => {
    abortController?.abort()
  }

  const startClosedBookRetell = (sourceQaId: string) => {
    // Reopen existing retell page if already started
    const existing = qas.find((q) => q.retell?.qaId === sourceQaId && q.thread)
    if (existing?.thread) {
      navigateThread(existing.thread)
      return
    }
    const newThreadId = `rt-${Date.now().toString(36)}`
    navHistory = [...navHistory, currentThread]
    currentThread = newThreadId
    retellDraftTargetQaId = sourceQaId
    pendingEvolution = null
  }

  const handleMouseUpInAnswer = (qaId: string, event: MouseEvent) => {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed) {
      selectionBar = null
      return
    }
    const text = sel.toString().trim()
    if (text.length < 2 || text.length > 260) {
      selectionBar = null
      return
    }
    selectionBar = {
      qaId,
      text,
      start: 0,
      end: text.length,
      x: event.clientX,
      y: Math.max(60, event.clientY - 46),
    }
  }

  const createMarginFromSelection = () => {
    if (!selectionBar) return
    const threadId = `mn-${Date.now().toString(36)}`
    draftMargin = {
      threadId,
      anchor: {
        qaId: selectionBar.qaId,
        start: selectionBar.start,
        end: selectionBar.end,
        text: selectionBar.text,
      },
    }
    activeMarginThread = threadId
    selectionBar = null
    window.getSelection()?.removeAllRanges()
  }

  const toggleAllowGlobalSearch = async () => {
    if (!activeTopic) return
    activeTopic = await pluginInstance.vibeStore.upsertTopic({
      ...activeTopic,
      allowGlobalSearch: !activeTopic.allowGlobalSearch,
    })
  }

  const addHighlightMark = async () => {
    if (!selectionBar || !activeTopic) return
    const targetQa = qaById.get(selectionBar.qaId)
    if (!targetQa) return
    const nextMarks = [
      ...(targetQa.marks || []),
      { start: selectionBar.start, end: selectionBar.end, text: selectionBar.text },
    ]
    await pluginInstance.vibeStore.saveQA(activeTopic.id, { ...targetQa, marks: nextMarks })
    qas = await pluginInstance.vibeStore.listQAs(activeTopic.id)
    selectionBar = null
    window.getSelection()?.removeAllRanges()
    showMessage("已标黄记录该重点句", 2000, "info")
  }

  const quickMarkSkillFromQA = (qa: VibeQAItem, kind: "known" | "too_detailed") => {
    if (!activeTopic) return
    const snippet = qa.q.slice(0, 28)
    pendingEvolution = {
      id: `sk-quick-${Date.now().toString(36)}`,
      domain: activeTopic.title,
      targetDepth: activeTopic.targetDepth,
      addKnownConcepts: kind === "known" ? [snippet] : [],
      resolveWeakConcepts: [],
      addWeakOrMisconceptions: [],
      addExcludeScope: kind === "too_detailed" ? [snippet] : [],
      addWantToLearn: [],
      addDontWantToLearn: [],
      reason: kind === "known" ? "用户快速确认已掌握该概念" : "用户标记该细节超出目标深度，后续跳过",
      createdAt: new Date().toISOString(),
    }
  }

  const openCitationInSiyuan = (ref: VibeSourceRef) => {
    openTab({
      app: pluginInstance.app,
      doc: {
        id: ref.blockId || ref.docId,
        action: ["cb-get-hl", "cb-get-context"],
      },
      position: "right",
    })
  }

  const openSaveToNote = (qa: VibeQAItem) => {
    if (!activeTopic) return
    const dialog = new Dialog({
      title: "📥 沉淀问答到思源笔记",
      content: `<div id="vl-save-note-host"></div>`,
      width: "620px",
    })
    const host = dialog.element.querySelector("#vl-save-note-host") as HTMLElement
    const comp = new SaveToNoteModal({
      target: host,
      props: { pluginInstance, topic: activeTopic, qa, dialog },
    })
    const origDestroy = dialog.destroy.bind(dialog)
    dialog.destroy = (opts?: any) => {
      comp.$destroy()
      origDestroy(opts)
    }
  }

  const openLearnerSkillModal = () => {
    const dialog = new Dialog({
      title: "🧬 进化型个人学习 Skill",
      content: `<div id="vl-skill-host"></div>`,
      width: "820px",
    })
    const host = dialog.element.querySelector("#vl-skill-host") as HTMLElement
    const comp = new LearnerSkillModal({
      target: host,
      props: { pluginInstance, dialog },
    })
    const origDestroy = dialog.destroy.bind(dialog)
    dialog.destroy = (opts?: any) => {
      comp.$destroy()
      origDestroy(opts)
    }
  }

  const confirmSkillEvolution = async () => {
    if (!pendingEvolution) return
    try {
      await pluginInstance.readingProfileService.applyEvolutionProposal(pendingEvolution)
      showMessage(`已将本次复述成果演化写入个人学习 Skill（${pendingEvolution.domain}）`, 3000, "info")
      pendingEvolution = null
    } catch (err: any) {
      showMessage("更新 Skill 失败: " + (err?.message || err), 3500, "error")
    }
  }

  const triggerTopicPriorityFeedback = async (action: VibeTopicPriorityAction) => {
    if (!activeTopic) return
    showPriorityMenu = false
    try {
      const plan = await pluginInstance.vibeLearningService.buildTopicPriorityFeedback({
        topicId: activeTopic.id,
        action,
      })

      if (plan.skillProposal) {
        pendingEvolution = plan.skillProposal
      }

      if (plan.entries.length === 0) {
        showMessage("本主题暂无需要调整的未锁定源文档", 2500, "info")
        return
      }

      const dialog = new Dialog({
        title: `⚖️ ${plan.description}`,
        content: `<div id="vl-priority-diff-host"></div>`,
        width: "760px",
      })
      const host = dialog.element.querySelector("#vl-priority-diff-host") as HTMLElement
      const comp = new PriorityDiffPreview({
        target: host,
        props: {
          pluginInstance,
          title: plan.description,
          source: "vibe_topic_feedback",
          description: plan.description,
          entries: plan.entries as PriorityChangeEntry[],
          dialog,
          onApplied: async () => {
            if (plan.banditReward !== 0) {
              try {
                await pluginInstance.banditStore.recordFeedback([0.8, 0.7, 0.5, 0.5, 0.3, 0.5], plan.banditReward)
              } catch {
                // Non-fatal
              }
            }
            if (activeTopic && (action === "graduate_evergreen" || action === "graduate_done")) {
              activeTopic = await pluginInstance.vibeStore.upsertTopic({
                ...activeTopic,
                status: "graduated",
              })
            }
            if (activeTopic) {
              await openTopic(activeTopic.id, currentThread)
            }
          },
        },
      })
      const origDestroy = dialog.destroy.bind(dialog)
      dialog.destroy = (opts?: any) => {
        comp.$destroy()
        origDestroy(opts)
      }
    } catch (err: any) {
      showMessage("生成主题优先级反馈失败: " + (err?.message || err), 4000, "error")
    }
  }

  const openFlashcardsForTopic = (focusText?: string, focusTitle?: string) => {
    if (!activeTopic) return
    const text =
      focusText ||
      qas
        .slice(-6)
        .map((q) => `问：${q.q}\n答：${extractQaAnswerPlainText(q)}`)
        .join("\n\n")
    pluginInstance.openFlashcardStudio({
      scopeLabel: focusTitle || `Vibe 主题：《${activeTopic.title}》`,
      sourceText: text,
      sourceDocIds: activeTopic.sourceDocIds,
      topicTitle: activeTopic.title,
    })
  }

  const toggleKeepModel = async (qaId: string, blockIdx: number) => {
    if (!activeTopic) return
    const kept = await pluginInstance.vibeStore.toggleKeepMentalModel(activeTopic.id, qaId, blockIdx)
    qas = await pluginInstance.vibeStore.listQAs(activeTopic.id)
    showMessage(kept ? "已收进「思维模型」库" : "已从「思维模型」移除", 2000, "info")
  }

  const deleteTopicCard = async (topicId: string) => {
    await pluginInstance.vibeStore.softDeleteTopic(topicId)
    await loadHomeData()
    showMessage("已移入回收区（软删除）", 2000, "info")
  }

  /**
   * Render Markdown text safely with interactive `[S#]` citation chips.
   */
  const splitTextWithCitations = (md: string, sources: VibeSourceRef[]) => {
    const byCite = new Map(sources.map((s) => [s.citeId.toUpperCase(), s]))
    const parts: Array<{ type: "text"; value: string } | { type: "cite"; ref: VibeSourceRef }> = []
    const regex = /\[(S\d+)\]/gi
    let last = 0
    let match: RegExpExecArray | null
    while ((match = regex.exec(md)) !== null) {
      if (match.index > last) {
        parts.push({ type: "text", value: md.slice(last, match.index) })
      }
      const ref = byCite.get(match[1].toUpperCase())
      if (ref) {
        parts.push({ type: "cite", ref })
      } else {
        parts.push({ type: "text", value: match[0] })
      }
      last = match.index + match[0].length
    }
    if (last < md.length) {
      parts.push({ type: "text", value: md.slice(last) })
    }
    return parts
  }

  onMount(async () => {
    await loadHomeData()
    if (initialTopicId) {
      await openTopic(initialTopicId)
    } else if (initialSeedQuestion && initialSourceDocIds.length > 0) {
      await launchFromInput({
        title: initialSeedQuestion.slice(0, 28),
        userInput: initialSeedQuestion,
        mode: initialMode,
        docIds: initialSourceDocIds,
        autoAskFirst: true,
      })
    } else {
      void scanCandidates(false)
    }
  })

  onDestroy(() => {
    abortController?.abort()
  })
</script>

<div class="vl-root">
  {#if view === "home"}
    <div class="vl-home">
      <div class="vl-home-head">
        <div>
          <h2>🧠 Vibe Learning 知识建构工作台</h2>
          <p class="vl-sub">以你的思源笔记为锚点（时刻标注块级来源），边讲边画搭起心智模型，通过闭卷复述纠偏并持续进化个人学习 Skill。</p>
        </div>
        <button type="button" class="b3-button b3-button--outline" on:click={openLearnerSkillModal}>
          🧬 个人学习 Skill
        </button>
      </div>

      <div class="vl-launcher">
        <div class="vl-mode-bar">
          {#each ["thematic_goal", "doc_deep_dive", "curiosity_qa"] as m}
            <button
              type="button"
              class="vl-pill"
              class:on={launchMode === m}
              on:click={() => (launchMode = m)}
              title={LEARNING_MODE_META[m].description}
            >
              {LEARNING_MODE_META[m].icon} {LEARNING_MODE_META[m].label}
            </button>
          {/each}
        </div>

        <div class="vl-launch-main">
          <input
            class="b3-text-field vl-launch-input"
            type="text"
            bind:value={launchInput}
            placeholder={launchMode === "thematic_goal"
              ? "输入你想攻坚的主题（或直接点击下方知识库推荐主题）..."
              : "写一句你想弄懂的问题，系统将自动检索思源笔记库相关块作为依据..."}
            on:keydown={(e) => {
              if (e.key === "Enter" && !e.isComposing) void launchFromInput()
            }}
          />
          <button
            type="button"
            class="b3-button b3-button--text"
            disabled={launching}
            on:click={() => launchFromInput()}
          >
            {launching ? "开题中..." : "开始学习 →"}
          </button>
        </div>

        <div class="vl-depth-row">
          <select class="b3-select vl-sel" bind:value={launchDepth}>
            {#each depthList as d}
              <option value={d}>{MASTERY_DEPTH_META[d].label}</option>
            {/each}
          </select>
          <input
            class="b3-text-field vl-goal-in"
            type="text"
            bind:value={launchGoal}
            placeholder="明确目标（可选，如：只掌握设计思想与核心机制）"
          />
          <input
            class="b3-text-field vl-ex-in"
            type="text"
            bind:value={launchExclude}
            placeholder="不学细节（可选，如：语法糖, API参数）"
          />
        </div>
      </div>

      <section class="vl-section">
        <div class="vl-sec-head">
          <h3>🎯 知识库推荐攻坚主题（结合优先级 + 目录/聚类 + 个人 Skill）</h3>
          <div class="vl-sec-acts">
            <button type="button" class="b3-button b3-button--outline vl-sm" disabled={loadingCandidates} on:click={() => scanCandidates(false)}>
              刷新目录主题
            </button>
            <button type="button" class="b3-button b3-button--outline vl-sm" disabled={loadingCandidates} on:click={() => scanCandidates(true)}>
              ✨ 叠加 Embedding 聚类发现
            </button>
          </div>
        </div>
        {#if loadingCandidates}
          <div class="vl-muted">正在结合优先级与目录/聚类计算推荐指数...</div>
        {:else if candidates.length === 0}
          <div class="vl-muted">暂无推荐主题，可直接在上方输入框自由开题。</div>
        {:else}
          <div class="vl-card-grid">
            {#each candidates as cand (cand.id)}
              <div class="vl-cand-card">
                <div class="vl-cand-top">
                  <span class="vl-tag">{cand.sourceType === "cluster" ? "✨ 语义簇" : "📁 目录"}</span>
                  <span class="vl-score">推荐 {(cand.readinessScore * 100).toFixed(0)}</span>
                </div>
                <div class="vl-cand-title">{cand.title}</div>
                <div class="vl-cand-meta">{cand.docCount} 篇 · 均分 P={cand.avgPriority.toFixed(1)} · {cand.reason}</div>
                <button
                  type="button"
                  class="b3-button b3-button--outline vl-sm"
                  disabled={launching}
                  on:click={() =>
                    launchFromInput({
                      title: cand.title,
                      userInput: `围绕「${cand.title}」（${cand.subtitle}）建立核心心智模型`,
                      mode: "thematic_goal",
                      docIds: cand.docIds,
                    })}
                >
                  🚀 以此主题开题
                </button>
              </div>
            {/each}
          </div>
        {/if}
      </section>

      {#if topics.length > 0}
        <section class="vl-section">
          <h3>📚 我的学习项目 ({topics.length})</h3>
          <div class="vl-card-grid">
            {#each topics as t (t.id)}
              <div class="vl-topic-card" class:grad={t.status === "graduated"}>
                <div class="vl-cand-top">
                  <span class="vl-tag">{MASTERY_DEPTH_META[t.targetDepth]?.shortLabel || t.targetDepth}</span>
                  {#if t.status === "graduated"}
                    <span class="vl-grad-badge">🎓 已毕业</span>
                  {/if}
                </div>
                <button type="button" class="vl-topic-open" on:click={() => openTopic(t.id)}>
                  <strong>{t.title}</strong>
                  <div class="vl-cand-meta">{t.scope || "点击进入学习页"} · 绑定 {t.sourceDocIds.length} 篇源笔记</div>
                </button>
                <div class="vl-card-foot">
                  <span class="vl-muted-xs">{t.updatedAt.slice(0, 10)}</span>
                  <button type="button" class="vl-link-del" on:click={() => deleteTopicCard(t.id)}>移除</button>
                </div>
              </div>
            {/each}
          </div>
        </section>
      {/if}

      {#if keptModels.length > 0}
        <section class="vl-section">
          <h3>🔖 收藏的思维模型 ({keptModels.length})</h3>
          <div class="vl-model-grid">
            {#each keptModels as item (item.qaId + ":" + item.blockIndex)}
              <div class="vl-model-card">
                <div class="vl-model-head">
                  <strong>{item.block.title || "思维模型"}</strong>
                  <button type="button" class="vl-link-btn" on:click={() => openTopic(item.topicId)}>
                    出自《{item.topicTitle}》→
                  </button>
                </div>
                <VibeVisualBlockView block={item.block} idPrefix={"km-" + item.qaId + "-" + item.blockIndex} />
              </div>
            {/each}
          </div>
        </section>
      {/if}
    </div>
  {:else if activeTopic}
    <!-- TOP BAR -->
    <header class="vl-topbar">
      <div class="vl-tb-left">
        <button type="button" class="b3-button b3-button--outline vl-sm" on:click={() => { view = "home"; void loadHomeData() }}>
          🏠 首页
        </button>
        {#if currentThread || showMindMap}
          <button type="button" class="b3-button b3-button--outline vl-sm" on:click={goBack}>← 返回</button>
        {/if}
        <button type="button" class="vl-title-btn" on:click={() => navigateThread("")}>
          <strong>{activeTopic.title}</strong>
          <span class="vl-depth-chip">{MASTERY_DEPTH_META[activeTopic.targetDepth]?.shortLabel}</span>
        </button>
      </div>

      <div class="vl-tb-right">
        <button type="button" class="b3-button b3-button--outline vl-sm" on:click={() => (showMindMap = !showMindMap)}>
          🗺️ 导图
        </button>
        {#if retellThreads.length > 0}
          <button type="button" class="b3-button b3-button--outline vl-sm" on:click={() => navigateThread("__retells__")}>
            🔁 复述 ({retellThreads.length})
          </button>
        {/if}
        <div class="vl-prio-wrap">
          <button type="button" class="b3-button b3-button--outline vl-sm" on:click={() => (showPriorityMenu = !showPriorityMenu)}>
            ⚖️ 主题优先级
          </button>
          {#if showPriorityMenu}
            <div class="vl-prio-pop">
              <button type="button" on:click={() => triggerTopicPriorityFeedback("boost_topic")}>🔥 设为近期攻坚（拉升源文档优先级）</button>
              <button type="button" on:click={() => triggerTopicPriorityFeedback("graduate_evergreen")}>🌲 已达目标深度（转常青 + 降权）</button>
              <button type="button" on:click={() => triggerTopicPriorityFeedback("graduate_done")}>🎓 掌握毕业（归档源文档）</button>
              <button type="button" on:click={() => triggerTopicPriorityFeedback("deprioritize_drop")}>🚫 暂不想学（压低优先级 + 写入 Skill）</button>
            </div>
          {/if}
        </div>
        <button type="button" class="b3-button b3-button--outline vl-sm" on:click={() => openFlashcardsForTopic()}>
          🃏 制闪卡
        </button>
        <button type="button" class="b3-button b3-button--outline vl-sm" on:click={openLearnerSkillModal}>
          🧬 Skill
        </button>
      </div>
    </header>

    {#if showMindMap}
      <div class="vl-mindmap-overlay">
        <div class="vl-mm-head">
          <strong>🗺️ 学习脉络地图（点击任意节点跳转）</strong>
          <button type="button" class="b3-button b3-button--cancel vl-sm" on:click={() => (showMindMap = false)}>关闭导图</button>
        </div>
        <div class="vl-mm-grid">
          <div class="vl-mm-col">
            <button type="button" class="vl-mm-node root" on:click={() => navigateThread("")}>
              <strong>主线：{activeTopic.title}</strong>
              <span>{qas.filter((q) => !q.thread).length} 条问答</span>
            </button>
          </div>
          <div class="vl-mm-col">
            {#each branchPages as br (br.threadId)}
              <button type="button" class="vl-mm-node" on:click={() => navigateThread(br.threadId)}>
                <strong>💬 「{br.label}」</strong>
                <span>{br.count} 条追问</span>
              </button>
            {/each}
            {#each retellThreads as rt (rt)}
              <button type="button" class="vl-mm-node retell" on:click={() => navigateThread(rt)}>
                <strong>🔁 闭卷复述页</strong>
                <span>{qas.filter((q) => q.thread === rt).length} 轮纠偏</span>
              </button>
            {/each}
          </div>
        </div>
      </div>
    {/if}

    <!-- 3-COLUMN WORKSPACE -->
    <div class="vl-workspace">
      <!-- LEFT TOC & SOURCES -->
      <aside class="vl-left">
        <div class="vl-toc-sec">
          <div class="vl-sec-lbl">目录脉络</div>
          <button type="button" class="vl-toc-item" class:now={currentThread === ""} on:click={() => navigateThread("")}>
            📄 {activeTopic.title}
          </button>
          {#each branchPages as br (br.threadId)}
            <button
              type="button"
              class="vl-toc-item sub"
              class:now={currentThread === br.threadId}
              on:click={() => navigateThread(br.threadId)}
            >
              ↳ {br.label}
            </button>
          {/each}
          {#if retellThreads.length > 0}
            <button
              type="button"
              class="vl-toc-item"
              class:now={currentThread === "__retells__"}
              on:click={() => navigateThread("__retells__")}
            >
              🔁 复述合集 ({retellThreads.length})
            </button>
          {/if}
        </div>

        <div class="vl-src-sec">
          <button type="button" class="vl-sec-toggle" on:click={() => (showSourcePanel = !showSourcePanel)}>
            📚 绑定源笔记 ({boundSourceDocs.length}) {showSourcePanel ? "▾" : "▸"}
          </button>
          {#if showSourcePanel}
            <label class="vl-global-toggle" title="开启后每次提问会同时检索全库相关块；关闭则严格聚焦本主题绑定文档">
              <input type="checkbox" checked={activeTopic.allowGlobalSearch} on:change={toggleAllowGlobalSearch} />
              <span>允许扩展检索全库</span>
            </label>
            <div class="vl-src-list">
              {#if boundSourceDocs.length === 0}
                <div class="vl-muted-xs">自由模式：每次自动检索全库相关块</div>
              {:else}
                {#each boundSourceDocs as doc (doc.id)}
                  <button
                    type="button"
                    class="vl-src-doc"
                    on:click={() => openTab({ app: pluginInstance.app, doc: { id: doc.id }, position: "right" })}
                    title="在右侧分屏打开原笔记：{doc.hpath}"
                  >
                    <span class="vl-src-name">{doc.title}</span>
                    <span class="vl-src-p">P={doc.priority.toFixed(1)}</span>
                  </button>
                {/each}
              {/if}
            </div>
          {/if}
        </div>
      </aside>

      <!-- CENTER STREAM -->
      <main class="vl-center">
        <div class="vl-stream">
          {#if currentThread === "__retells__"}
            <div class="vl-retell-gallery">
              <h3>🔁 本主题全部闭卷复述 ({retellThreads.length})</h3>
              {#each retellThreads as rt (rt)}
                {@const items = qas.filter((q) => q.thread === rt)}
                {@const head = items[0]}
                {@const srcQa = head?.retell ? qaById.get(head.retell.qaId) : null}
                <button type="button" class="vl-rt-card" on:click={() => navigateThread(rt)}>
                  <strong>复述：{srcQa?.q || "原回答"}</strong>
                  <p>{head?.q?.slice(0, 100) || ""}</p>
                  <span>{items.length} 轮纠偏 · {head?.at?.slice(0, 10)}</span>
                </button>
              {/each}
            </div>
          {:else}
            {#if activeRetellTargetQa}
              <div class="vl-retell-banner">
                <div>
                  <strong>🔁 闭卷复述模式（已刻意隐藏原回答，请凭脑中模型用自己的话讲一遍）</strong>
                  <div class="vl-sub">复述目标：「{activeRetellTargetQa.q}」</div>
                </div>
                <button
                  type="button"
                  class="b3-button b3-button--outline vl-sm"
                  on:click={() => navigateThread(activeRetellTargetQa?.thread || "")}
                >
                  👁️ 看原回答
                </button>
              </div>
            {:else if activeAnchor}
              <div class="vl-anchor-banner">
                <div class="vl-quote-line">「{activeAnchor.text}」</div>
                <button type="button" class="vl-link-btn" on:click={goBack}>← 回到原文页</button>
              </div>
            {/if}

            {#if pageQAs.length === 0 && !isStreaming}
              <div class="vl-empty-stage">
                <h2>{activeTopic.title}</h2>
                {#if activeTopic.scope}
                  <p class="vl-lead">{activeTopic.scope}</p>
                {/if}
                {#if activeTopic.excludeScope.length > 0}
                  <div class="vl-exclude-tip">🚫 本次深度边界跳过：{activeTopic.excludeScope.join("、")}</div>
                {/if}
                {#if activeTopic.starters.length > 0 && !activeRetellTargetQa}
                  <div class="vl-starters">
                    {#each activeTopic.starters as st}
                      <button type="button" class="vl-starter-btn" on:click={() => sendQuestion(st)}>
                        💡 {st}
                      </button>
                    {/each}
                  </div>
                {/if}
              </div>
            {/if}

            {#each pageQAs as qa (qa.id)}
              <article class="vl-qa">
                <div class="vl-q">{qa.q}</div>
                <div class="vl-a" role="region" aria-label="AI 回答" on:mouseup={(e) => handleMouseUpInAnswer(qa.id, e)}>
                  <div class="vl-qa-actions">
                    {#if !activeRetellTargetQa}
                      <button type="button" class="vl-act-btn" on:click={() => startClosedBookRetell(qa.id)} title="闭卷复述检验理解">
                        🔁 复述
                      </button>
                    {/if}
                    <button type="button" class="vl-act-btn" on:click={() => quickMarkSkillFromQA(qa, "known")} title="将本概念提议加入个人 Skill 已知边界">
                      ✅ 已懂
                    </button>
                    <button type="button" class="vl-act-btn" on:click={() => quickMarkSkillFromQA(qa, "too_detailed")} title="标记偏细，加入该领域不学范围">
                      🚫 太细
                    </button>
                    <button type="button" class="vl-act-btn" on:click={() => openSaveToNote(qa)} title="沉淀到思源笔记">
                      📥 存思源
                    </button>
                    <button
                      type="button"
                      class="vl-act-btn"
                      on:click={() => openFlashcardsForTopic(`问：${qa.q}\n答：${extractQaAnswerPlainText(qa)}`, qa.q)}
                      title="基于本轮问答制闪卡"
                    >
                      🃏 制卡
                    </button>
                  </div>

                  {#each qa.blocks as blk, bIdx}
                    {#if blk.t === "text"}
                      <p class="vl-text-para">
                        {#each splitTextWithCitations(blk.md, qa.sources) as seg}
                          {#if seg.type === "cite"}
                            <button
                              type="button"
                              class="vl-cite-chip"
                              title="📘 《{seg.ref.docTitle}》({seg.ref.hpath})：{seg.ref.excerpt}"
                              on:click={() => openCitationInSiyuan(seg.ref)}
                            >
                              [{seg.ref.citeId}]
                            </button>
                          {:else}
                            {seg.value}
                          {/if}
                        {/each}
                      </p>
                    {:else if blk.t === "view"}
                      <VibeVisualBlockView
                        block={blk}
                        idPrefix={"qa-" + qa.id + "-" + bIdx}
                        showKeepButton={Boolean(activeRetellTargetQa)}
                        onToggleKeep={() => toggleKeepModel(qa.id, bIdx)}
                      />
                    {/if}
                  {/each}

                  {#if qa.marks && qa.marks.length > 0}
                    <div class="vl-marks-row">
                      {#each qa.marks as mk}
                        <span class="vl-hl-pill">🖍️ {mk.text.slice(0, 48)}</span>
                      {/each}
                    </div>
                  {/if}

                  {#if qa.sources.length > 0 || qa.hasExternalSupplement}
                    <details class="vl-sources-foot">
                      <summary>
                        📘 笔记库溯源 ({qa.sources.length} 块){qa.hasExternalSupplement ? " · 🌐 含通用原理补充" : ""}
                      </summary>
                      <div class="vl-sources-list">
                        {#each qa.sources as s (s.citeId + s.blockId)}
                          <button type="button" class="vl-source-row" on:click={() => openCitationInSiyuan(s)}>
                            <span class="vl-cite-tag">[{s.citeId}]</span>
                            <strong>《{s.docTitle}》</strong>
                            <span class="vl-source-ex">{s.excerpt.slice(0, 95)}</span>
                          </button>
                        {/each}
                      </div>
                    </details>
                  {/if}
                </div>
              </article>
            {/each}

            {#if isStreaming && !streamingMarginThread}
              <article class="vl-qa streaming">
                <div class="vl-q">{streamQuestion}</div>
                <div class="vl-a">
                  {#each streamBlocks as blk, bIdx}
                    {#if blk.t === "text"}
                      <p class="vl-text-para">{blk.md}</p>
                    {:else if blk.t === "view"}
                      <VibeVisualBlockView block={blk} idPrefix={"st-" + bIdx} />
                    {/if}
                  {/each}
                  {#if streamPartial}
                    {#if streamPartial.t === "text"}
                      <p class="vl-text-para">{streamPartial.md}▍</p>
                    {:else if streamPartial.t === "view"}
                      <VibeVisualBlockView block={streamPartial} idPrefix="st-partial" />
                    {/if}
                  {/if}
                  <div class="vl-stream-status">⏳ 边讲边画中（已检索 {streamSources.length} 条思源笔记依据）...</div>
                </div>
              </article>
            {/if}

            <!-- Phase 7: Post-Retell Soft Closure & Skill Evolution Diff Bar -->
            {#if pendingEvolution || extractingEvolution}
              <div class="vl-evo-bar">
                {#if extractingEvolution}
                  <span>🧬 正在根据本次闭卷复述提炼个人 Skill 演化建议...</span>
                {:else if pendingEvolution}
                  <div class="vl-evo-content">
                    <strong>🧬 个人学习 Skill 演化提案（{pendingEvolution.domain}）</strong>
                    <div class="vl-evo-tags">
                      {#each pendingEvolution.addKnownConcepts as c}
                        <span class="evo-chip ok">+ 已掌握：{c}</span>
                      {/each}
                      {#each pendingEvolution.addWeakOrMisconceptions as w}
                        <span class="evo-chip warn">+ 记录盲区：{w}</span>
                      {/each}
                      {#each pendingEvolution.addExcludeScope as ex}
                        <span class="evo-chip drop">+ 跳过细节：{ex}</span>
                      {/each}
                      {#each pendingEvolution.addDontWantToLearn as d}
                        <span class="evo-chip drop">+ 不想学：{d}</span>
                      {/each}
                    </div>
                  </div>
                  <div class="vl-evo-acts">
                    <button type="button" class="b3-button b3-button--text vl-sm" on:click={confirmSkillEvolution}>
                      ✅ 确认写入 Skill
                    </button>
                    <button type="button" class="b3-button b3-button--outline vl-sm" on:click={() => openFlashcardsForTopic()}>
                      🃏 把误区制闪卡
                    </button>
                    <button type="button" class="b3-button b3-button--outline vl-sm" on:click={() => triggerTopicPriorityFeedback("graduate_evergreen")}>
                      🎓 主题毕业调权
                    </button>
                    <button type="button" class="b3-button b3-button--cancel vl-sm" on:click={() => (pendingEvolution = null)}>
                      忽略
                    </button>
                  </div>
                {/if}
              </div>
            {/if}
          {/if}
        </div>

        {#if currentThread !== "__retells__"}
          <div class="vl-composer">
            <textarea
              class="b3-text-field vl-ask-ta"
              rows="2"
              bind:value={askInput}
              placeholder={activeRetellTargetQa
                ? "凭记忆用自己的话复述你理解的模型（哪里卡壳直接写出来，AI 会画出你的模型并纠偏）..."
                : "继续追问（Enter 发送，Shift+Enter 换行；划选上方回答任意文字可在右侧开备注追问）..."}
              on:keydown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
                  e.preventDefault()
                  void sendQuestion(askInput)
                }
              }}
            ></textarea>
            {#if isStreaming}
              <button type="button" class="b3-button b3-button--cancel" on:click={stopStreaming}>⏹ 停止</button>
            {:else}
              <button type="button" class="b3-button b3-button--text" disabled={!askInput.trim()} on:click={() => sendQuestion(askInput)}>
                {activeRetellTargetQa ? "提交复述" : "发送 ↑"}
              </button>
            {/if}
          </div>
        {/if}
      </main>

      <!-- RIGHT MARGIN NOTES RAIL -->
      <aside class="vl-right">
        <div class="vl-sec-lbl">划选备注追问 ({marginNotesForCurrentPage.length})</div>
        {#if marginNotesForCurrentPage.length === 0}
          <div class="vl-muted-xs">在中间回答里用鼠标划选任意没看懂的词句，即可在此长出备注卡片追问。</div>
        {:else}
          {#each marginNotesForCurrentPage as note (note.threadId)}
            <div class="vl-margin-card" class:active={activeMarginThread === note.threadId}>
              <div class="vl-mc-head">
                <div class="vl-mc-quote">「{note.anchor.text.slice(0, 70)}」</div>
                {#if note.items.length > 0}
                  <button type="button" class="vl-link-btn" on:click={() => navigateThread(note.threadId)}>
                    展开整页 →
                  </button>
                {/if}
              </div>
              {#each note.items as item (item.id)}
                <div class="vl-mc-q">{item.q}</div>
                <div class="vl-mc-a">{extractQaAnswerPlainText(item).slice(0, 220)}</div>
              {/each}
              {#if isStreaming && streamingMarginThread === note.threadId}
                <div class="vl-mc-q">{streamQuestion}</div>
                <div class="vl-mc-a">
                  {#if streamBlocks.length > 0 && streamBlocks[0].t === "text"}
                    {streamBlocks[0].md}
                  {:else if streamPartial && streamPartial.t === "text"}
                    {streamPartial.md}▍
                  {:else}
                    ⏳ 正在简短回答...
                  {/if}
                </div>
              {/if}
              <div class="vl-mc-foot">
                <input
                  class="b3-text-field vl-mc-in"
                  type="text"
                  value={marginInputs[note.threadId] || ""}
                  placeholder="针对这段追问（回车发送）..."
                  on:input={(e) => (marginInputs = { ...marginInputs, [note.threadId]: e.currentTarget.value })}
                  on:keydown={(e) => {
                    if (e.key === "Enter" && !e.isComposing) {
                      activeMarginThread = note.threadId
                      void sendQuestion(marginInputs[note.threadId] || "", {
                        thread: note.threadId,
                        anchor: note.anchor,
                        isMarginCard: true,
                      })
                    }
                  }}
                />
              </div>
            </div>
          {/each}
        {/if}
      </aside>
    </div>
  {/if}

  {#if selectionBar}
    <div class="vl-selbar" style="left: {selectionBar.x}px; top: {selectionBar.y}px;">
      <button type="button" on:click={createMarginFromSelection}>💬 追问备注</button>
      <button type="button" on:click={addHighlightMark}>🖍️ 标黄</button>
      <button
        type="button"
        on:click={() => {
          const t = selectionBar?.text || ""
          selectionBar = null
          openFlashcardsForTopic(t, t.slice(0, 24))
        }}
      >
        🃏 制闪卡
      </button>
      <button type="button" on:click={() => (selectionBar = null)}>✕</button>
    </div>
  {/if}
</div>

<style>
  .vl-root {
    height: 100%;
    display: flex;
    flex-direction: column;
    background: var(--b3-theme-background);
    color: var(--b3-theme-on-background);
    overflow: hidden;
    position: relative;
  }
  .vl-home {
    flex: 1;
    overflow-y: auto;
    padding: 20px 28px;
    max-width: 1120px;
    width: 100%;
    margin: 0 auto;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .vl-home-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
  }
  .vl-home-head h2 {
    margin: 0 0 4px 0;
  }
  .vl-sub {
    margin: 0;
    font-size: 12.5px;
    color: var(--b3-theme-on-surface-light);
  }
  .vl-launcher {
    padding: 14px;
    border-radius: 12px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .vl-mode-bar {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .vl-pill {
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-background);
    color: var(--b3-theme-on-background);
    border-radius: 16px;
    padding: 4px 12px;
    font-size: 12px;
    cursor: pointer;
  }
  .vl-pill.on {
    border-color: var(--b3-theme-primary);
    background: var(--b3-theme-primary-lightest);
    color: var(--b3-theme-primary);
    font-weight: 600;
  }
  .vl-launch-main {
    display: flex;
    gap: 8px;
  }
  .vl-launch-input {
    flex: 1;
    font-size: 14px;
    padding: 8px 12px;
  }
  .vl-depth-row {
    display: grid;
    grid-template-columns: 190px 1fr 1fr;
    gap: 8px;
  }
  .vl-section h3 {
    margin: 0 0 10px 0;
    font-size: 14px;
  }
  .vl-sec-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    margin-bottom: 10px;
  }
  .vl-sec-head h3 {
    margin: 0;
  }
  .vl-sec-acts {
    display: flex;
    gap: 6px;
  }
  .vl-card-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
    gap: 10px;
  }
  .vl-cand-card,
  .vl-topic-card {
    padding: 12px;
    border-radius: 10px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .vl-topic-card.grad {
    opacity: 0.85;
  }
  .vl-cand-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 11px;
  }
  .vl-tag {
    padding: 1px 6px;
    border-radius: 8px;
    background: var(--b3-theme-primary-lightest);
    color: var(--b3-theme-primary);
    font-weight: 600;
  }
  .vl-score {
    color: var(--b3-theme-on-surface-light);
    font-weight: 600;
  }
  .vl-grad-badge {
    color: #16a34a;
    font-weight: 600;
  }
  .vl-cand-title {
    font-weight: 600;
    font-size: 13.5px;
  }
  .vl-cand-meta {
    font-size: 11.5px;
    color: var(--b3-theme-on-surface-light);
    line-height: 1.45;
  }
  .vl-topic-open {
    border: none;
    background: transparent;
    text-align: left;
    padding: 0;
    cursor: pointer;
    color: inherit;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .vl-card-foot {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-top: auto;
    padding-top: 4px;
  }
  .vl-link-del,
  .vl-link-btn {
    border: none;
    background: transparent;
    color: var(--b3-theme-primary);
    cursor: pointer;
    font-size: 11.5px;
    padding: 0;
  }
  .vl-link-del {
    color: var(--b3-theme-on-surface-light);
  }
  .vl-model-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(380px, 1fr));
    gap: 12px;
  }
  .vl-model-card {
    padding: 10px;
    border-radius: 10px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
  }
  .vl-model-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 12.5px;
    margin-bottom: 6px;
  }
  .vl-topbar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 8px 14px;
    border-bottom: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    gap: 8px;
    flex-wrap: wrap;
  }
  .vl-tb-left,
  .vl-tb-right {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .vl-title-btn {
    border: none;
    background: transparent;
    color: inherit;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 14px;
  }
  .vl-depth-chip {
    font-size: 11px;
    padding: 1px 7px;
    border-radius: 10px;
    background: var(--b3-theme-primary-lightest);
    color: var(--b3-theme-primary);
  }
  .vl-prio-wrap {
    position: relative;
  }
  .vl-prio-pop {
    position: absolute;
    right: 0;
    top: 32px;
    z-index: 40;
    min-width: 240px;
    background: var(--b3-theme-background);
    border: 1px solid var(--b3-border-color);
    border-radius: 8px;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.16);
    display: flex;
    flex-direction: column;
    padding: 4px;
  }
  .vl-prio-pop button {
    border: none;
    background: transparent;
    color: inherit;
    text-align: left;
    padding: 7px 10px;
    font-size: 12px;
    border-radius: 6px;
    cursor: pointer;
  }
  .vl-prio-pop button:hover {
    background: var(--b3-theme-surface);
  }
  .vl-workspace {
    flex: 1;
    display: grid;
    grid-template-columns: 220px minmax(0, 1fr) 290px;
    min-height: 0;
  }
  @media (max-width: 960px) {
    .vl-workspace {
      grid-template-columns: 1fr;
    }
    .vl-left,
    .vl-right {
      display: none;
    }
  }
  .vl-left,
  .vl-right {
    border-right: 1px solid var(--b3-border-color);
    padding: 12px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
    background: var(--b3-theme-surface);
  }
  .vl-right {
    border-right: none;
    border-left: 1px solid var(--b3-border-color);
  }
  .vl-sec-lbl {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--b3-theme-on-surface-light);
    margin-bottom: 4px;
  }
  .vl-toc-item {
    display: block;
    width: 100%;
    text-align: left;
    border: none;
    background: transparent;
    color: inherit;
    padding: 5px 8px;
    border-radius: 6px;
    font-size: 12px;
    cursor: pointer;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .vl-toc-item.sub {
    padding-left: 18px;
    font-size: 11.5px;
  }
  .vl-toc-item.now {
    background: var(--b3-theme-primary-lightest);
    color: var(--b3-theme-primary);
    font-weight: 600;
  }
  .vl-sec-toggle {
    width: 100%;
    text-align: left;
    border: none;
    background: transparent;
    color: var(--b3-theme-on-surface-light);
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    padding: 4px 0;
  }
  .vl-src-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .vl-src-doc {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 6px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-background);
    color: inherit;
    border-radius: 6px;
    padding: 5px 8px;
    font-size: 11.5px;
    cursor: pointer;
    text-align: left;
  }
  .vl-src-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .vl-src-p {
    flex-shrink: 0;
    font-size: 10.5px;
    color: var(--b3-theme-primary);
  }
  .vl-center {
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .vl-stream {
    flex: 1;
    overflow-y: auto;
    padding: 18px 24px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .vl-retell-banner,
  .vl-anchor-banner {
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--b3-theme-primary);
    background: var(--b3-theme-primary-lightest);
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    font-size: 12.5px;
  }
  .vl-empty-stage {
    padding: 20px 8px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .vl-empty-stage h2 {
    margin: 0;
  }
  .vl-lead {
    margin: 0;
    font-size: 13.5px;
    color: var(--b3-theme-on-surface-light);
  }
  .vl-exclude-tip {
    font-size: 12px;
    color: var(--b3-theme-on-surface-light);
  }
  .vl-starters {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 6px;
  }
  .vl-starter-btn {
    text-align: left;
    padding: 10px 14px;
    border-radius: 8px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    color: inherit;
    font-size: 13px;
    cursor: pointer;
  }
  .vl-starter-btn:hover {
    border-color: var(--b3-theme-primary);
  }
  .vl-qa {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .vl-q {
    align-self: flex-end;
    max-width: 85%;
    padding: 8px 14px;
    border-radius: 12px 12px 2px 12px;
    background: var(--b3-theme-primary-lightest);
    color: var(--b3-theme-on-background);
    font-size: 13.5px;
    font-weight: 500;
  }
  .vl-a {
    position: relative;
    padding: 14px 16px;
    border-radius: 10px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
  }
  .vl-qa-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
    margin-bottom: 6px;
  }
  .vl-act-btn {
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-background);
    color: var(--b3-theme-on-surface);
    border-radius: 10px;
    padding: 2px 8px;
    font-size: 11px;
    cursor: pointer;
  }
  .vl-act-btn:hover {
    border-color: var(--b3-theme-primary);
    color: var(--b3-theme-primary);
  }
  .vl-text-para {
    margin: 0 0 8px 0;
    font-size: 13.5px;
    line-height: 1.7;
    white-space: pre-wrap;
  }
  .vl-cite-chip {
    display: inline-block;
    border: none;
    background: var(--b3-theme-primary-lightest);
    color: var(--b3-theme-primary);
    border-radius: 4px;
    padding: 0 5px;
    margin: 0 2px;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
  }
  .vl-sources-foot {
    margin-top: 8px;
    font-size: 12px;
    color: var(--b3-theme-on-surface-light);
  }
  .vl-sources-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: 6px;
  }
  .vl-source-row {
    display: flex;
    gap: 6px;
    align-items: baseline;
    text-align: left;
    border: none;
    background: var(--b3-theme-background);
    color: inherit;
    padding: 4px 8px;
    border-radius: 6px;
    font-size: 11.5px;
    cursor: pointer;
  }
  .vl-cite-tag {
    color: var(--b3-theme-primary);
    font-weight: 600;
  }
  .vl-source-ex {
    color: var(--b3-theme-on-surface-light);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .vl-stream-status {
    font-size: 11.5px;
    color: var(--b3-theme-primary);
    margin-top: 6px;
  }
  .vl-evo-bar {
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--b3-theme-primary);
    background: var(--b3-theme-surface);
    display: flex;
    flex-direction: column;
    gap: 8px;
    font-size: 12px;
  }
  .vl-evo-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 4px;
  }
  .evo-chip {
    padding: 2px 8px;
    border-radius: 10px;
    font-size: 11.5px;
  }
  .evo-chip.ok {
    background: rgba(22, 163, 74, 0.14);
    color: #16a34a;
  }
  .evo-chip.warn {
    background: rgba(234, 88, 12, 0.14);
    color: #ea580c;
  }
  .evo-chip.drop {
    background: rgba(220, 38, 38, 0.14);
    color: #dc2626;
  }
  .vl-evo-acts {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .vl-composer {
    padding: 10px 18px;
    border-top: 1px solid var(--b3-border-color);
    display: flex;
    gap: 8px;
    align-items: flex-end;
    background: var(--b3-theme-surface);
  }
  .vl-ask-ta {
    flex: 1;
    font-size: 13px;
    resize: none;
  }
  .vl-margin-card {
    padding: 10px;
    border-radius: 8px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-background);
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 12px;
  }
  .vl-margin-card.active {
    border-color: var(--b3-theme-primary);
  }
  .vl-mc-head {
    display: flex;
    justify-content: space-between;
    gap: 6px;
  }
  .vl-mc-quote {
    font-size: 11.5px;
    color: var(--b3-theme-primary);
    font-weight: 500;
  }
  .vl-mc-q {
    font-weight: 600;
    font-size: 12px;
  }
  .vl-mc-a {
    font-size: 11.5px;
    color: var(--b3-theme-on-surface-light);
    line-height: 1.5;
  }
  .vl-mc-in {
    width: 100%;
    box-sizing: border-box;
    font-size: 12px;
  }
  .vl-selbar {
    position: fixed;
    z-index: 99;
    display: flex;
    gap: 4px;
    padding: 4px 6px;
    border-radius: 8px;
    background: var(--b3-theme-background);
    border: 1px solid var(--b3-theme-primary);
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
  }
  .vl-selbar button {
    border: none;
    background: transparent;
    color: inherit;
    font-size: 12px;
    padding: 3px 8px;
    border-radius: 6px;
    cursor: pointer;
  }
  .vl-selbar button:hover {
    background: var(--b3-theme-surface);
  }
  .vl-mindmap-overlay {
    padding: 14px 20px;
    border-bottom: 1px solid var(--b3-border-color);
    background: var(--b3-theme-background);
  }
  .vl-mm-head {
    display: flex;
    justify-content: space-between;
    margin-bottom: 10px;
  }
  .vl-mm-grid {
    display: flex;
    gap: 16px;
    overflow-x: auto;
  }
  .vl-mm-col {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 220px;
  }
  .vl-mm-node {
    text-align: left;
    padding: 8px 12px;
    border-radius: 8px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    color: inherit;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: 12px;
  }
  .vl-mm-node.root {
    border-color: var(--b3-theme-primary);
  }
  .vl-mm-node.retell {
    border-color: #16a34a;
  }
  .vl-retell-gallery {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .vl-rt-card {
    text-align: left;
    padding: 12px;
    border-radius: 8px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    color: inherit;
    cursor: pointer;
  }
  .vl-muted {
    font-size: 12.5px;
    color: var(--b3-theme-on-surface-light);
  }
  .vl-muted-xs {
    font-size: 11px;
    color: var(--b3-theme-on-surface-light);
  }
  .vl-sm {
    font-size: 12px;
    padding: 3px 9px;
  }
  .vl-global-toggle {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    color: var(--b3-theme-on-surface-light);
    margin: 2px 0 6px 0;
  }
  .vl-marks-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 6px;
  }
  .vl-hl-pill {
    font-size: 11.5px;
    padding: 2px 8px;
    border-radius: 6px;
    background: rgba(254, 240, 138, 0.55);
    color: var(--b3-theme-on-background);
  }
</style>
