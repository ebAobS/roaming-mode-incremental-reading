<!--
  - Roaming mode sidebar: hosts all roaming controls and insights inside SiYuan's dock.
  - Refactored to replace the old standalone roaming page.
-->

<script lang="ts">
  import { onDestroy, onMount } from "svelte"
  import * as SiyuanApi from "siyuan"
  import { Dialog, openMobileFileById, openTab, showMessage } from "siyuan"
  import RandomDocPlugin from "../index"
  import { storeName } from "../Constants"
  import RandomDocConfig, { FilterMode, ReviewMode } from "../models/RandomDocConfig"
  import IncrementalReviewer from "../service/IncrementalReviewer"
  import RecommendationService, { buildRecommendationConfig, type RecommendationItem } from "../service/RecommendationService"
  import FeedbackTracker from "../service/FeedbackTracker"
  import { RoamingEngine } from "../service/RoamingEngine"
  import {
    computeDampedPriorityAlignment,
    getRoamPreset,
    ROAM_PRESET_LIST,
  } from "../domain/reranker"
  import {
    EMBEDDING_NOT_CONFIGURED_CODE,
    type FeatureVector6,
    type GraduationHint,
    type RoamPresetId,
  } from "../domain/types"
  import WorkspaceWordCountService, {
    type WorkspaceWordCountSnapshot,
  } from "../service/WorkspaceWordCountService"
  import { showSettingMenu } from "../topbar"
  import { icons } from "../utils/svg"
  import PageUtil from "../utils/pageUtil"
  import MetricsPanel from "./MetricsPanel.svelte"
  import PriorityBarChart from "./PriorityBarChart.svelte"
  import PairwiseTriageModal from "./dialogs/PairwiseTriageModal.svelte"
  import PriorityDiffPreview from "./dialogs/PriorityDiffPreview.svelte"
  import AIPriorityStudio from "./dialogs/AIPriorityStudio.svelte"
  import TaxonomyFilingModal from "./dialogs/TaxonomyFilingModal.svelte"
  import DocMergeModal from "./dialogs/DocMergeModal.svelte"
  import type { PriorityChangeEntry, UndoSnapshotSource } from "../domain/types"

  export let pluginInstance: RandomDocPlugin

  const tabs = [
    { key: "filters", label: "筛选与优先级" },
    { key: "chart", label: "点状图" },
    { key: "priority", label: "优先级排序表" },
    { key: "visited", label: "已漫游文档" },
    { key: "roamingCount", label: "漫游次数排序表" },
  ]

  let activeTab = 0
  $: currentTabKey = tabs[activeTab]?.key || ""
  let isLoading = false
  let priorityInfoLoading = false
  let priorityLoading = false
  let visitedLoading = false

  let storeConfig: RandomDocConfig
  let pr: IncrementalReviewer | null = null

  let notebooks: Array<{ id: string; name: string }> = []
  let selectedNotebooks: string[] = []
  let showNotebookSelector = false
  let filterMode = FilterMode.Notebook
  let rootId = ""
  let selectedDocTitle = ""

  let selectedTags: string[] = []
  let availableTags: string[] = []
  let isTagsLoading = false
  let showTagDropdown = false
  let sqlQuery = ""

  let isDocsLoading = false
  let showDocSelector = false
  let currentLevel: "notebooks" | "docs" | "childDocs" = "notebooks"
  let selectedNotebookForDoc: { id: string; name: string } | null = null
  let rootDocsList: Array<{ id: string; title: string }> = []
  let childDocsList: Array<{ id: string; title: string }> = []
  let docNavigationStack: any[] = []
  let showManualInput = false
  let manualInputId = ""

  let currentRndId: string | undefined = undefined
  let currentRoamingDocTitle = "-"
  let currentRoamingMode = "-"
  let currentRoamingProbability = "-"
  let visitedDocCount = 0
  let remainingDocCount = 0
  let filteredDocCount = 0
  let isFilteredDocCountLoading = false
  let currentDocPriority = 5.0

  const workspaceWordCountService = new WorkspaceWordCountService(pluginInstance)
  let workspaceWordCount: WorkspaceWordCountSnapshot | null = null
  let workspaceWordCountInitialLoading = true
  let workspaceWordCountRefreshing = false
  let workspaceWordCountQueued = false
  let workspaceWordCountDestroyed = false
  let workspaceWordCountTimer: ReturnType<typeof setTimeout> | null = null
  let workspaceWordCountInterval: ReturnType<typeof setInterval> | null = null

  let priorityBarPoints: Array<{ id: string; title?: string; priority: number }> = []
  let priorityBarMin = 0
  let priorityBarMax = 10
  let draggingPriority: number | null = null
  let draggingPriorityId: string | null = null
  let isRefreshingPriority = false

  let priorityList: Array<{ id: string; title: string; priority: number; visited: boolean }> = []
  let visitedDocs: Array<{ id: string; content: string; lastTime?: string }> = []
  let roamingCountList: Array<{ id: string; title: string; roamingCount: number }> = []
  let roamingCountLoading = false
  let activeDocActionLoading = false
  const readNumberInput = (event: Event) => parseFloat((event.target as HTMLInputElement).value)
  let showSqlExamples = false
  let sqlExamples: Array<{ title: string; sql: string }> = []
  let newSqlTitle = ""
  let newSqlBody = ""
  let draggedItem: { id: string; priority: number } | null = null
  let draggedIndex = -1
  let dragOverIndex = -1

  // 推荐与 Phase 1 引擎状态
  let recommendationService: RecommendationService | null = null
  let roamingEngine: RoamingEngine | null = null
  let feedbackTracker: FeedbackTracker | null = null
  let recommendLoading = false
  let recommendations: RecommendationItem[] = []
  let recommendError = ""
  let recommendRefreshToken = 0
  let roamSessionToken = 0
  let roamPreset: RoamPresetId = "balanced"
  let roamTemperature = 0.55
  let graduationHint: GraduationHint | null = null
  let rippleProposals: PriorityChangeEntry[] = []
  let rippleHintText = ""
  let priorInitLoading = false
  let recommendRecentCount = 3
  let recommendTopCount = 2
  let recommendTopK = 8
  let recommendMaxCandidates = 120
  let recommendMaxParagraphs = 8
  let aligningRecommendationPriority = false
  let autoAlignRecommendationPriority = false
  const priorityAlignHelpText = `
阻尼软对齐（Damped EMA Alignment）：
依据当前推荐列表的综合相关性，对未锁定文档的优先级施加温和、渐进的正向牵引，避免旧版暴力拉伸把排名靠后的高相关文档砸到低分。
具体机制：
①. 自动跳过用户已锁定（🔒）的文档，保护主观定权。
②. 采用指数移动平均阻尼更新：P_new = 0.75 × P_old + 0.25 × P_target。
③. 单次最大调整幅度封顶 ±0.8，只温和提升真正相关的文档，不误伤其他文档。
  `.trim()

  type FilterHistoryState = {
    notebookIds?: string[]
    rootId?: string
    rootDocTitle?: string
    tags?: string[]
    sqlQuery?: string
  }

  type FilterHistoryItem = {
    id: string
    mode: FilterMode
    label: string
    state: FilterHistoryState
    pinned?: boolean
    timestamp: number
  }

  const MAX_FILTER_HISTORY = 10
  let filterHistory: FilterHistoryItem[] = []
  let showFilterHistory = false

  $: currentDocTitle = (() => {
    if (!rootId) {
      return "请选择文档"
    }
    if (selectedDocTitle) {
      return selectedDocTitle
    }
    const found = rootDocsList.find((d) => d.id === rootId)
    if (found?.title) {
      return found.title
    }
    return `${rootId.slice(0, 8)}...`
  })()

  const switchTab = async (index: number) => {
    activeTab = index
    const key = tabs[index]?.key
    if (key === "chart") {
      await refreshPriorityBarPoints()
    } else if (key === "priority") {
      await loadPriorityList()
    } else if (key === "visited") {
      await loadVisitedDocs()
    } else if (key === "roamingCount") {
      await loadRoamingCountList()
    }
  }

  export function triggerRoam() {
    switchTab(0)
    return doIncrementalRandomDoc()
  }

  export function openVisitedTab() {
    const visitedIndex = tabs.findIndex((tab) => tab.key === "visited")
    switchTab(visitedIndex === -1 ? 0 : visitedIndex)
  }

  export async function resetVisitedFromOutside() {
    await resetVisitedAndRefresh()
  }

  const ensureReviewer = async () => {
    if (!pr) {
      pr = new IncrementalReviewer(storeConfig, pluginInstance)
    }
    return pr
  }

  const resolveDocTitleFromBlock = (blockResult: any, fallback: string) => {
    const blockData = (blockResult as any)?.data ?? blockResult
    return blockData?.content || blockData?.name || blockData?.hPath || fallback
  }

  const refreshFilteredDocCount = async () => {
    if (!storeConfig) return
    isFilteredDocCountLoading = true
    try {
      const reviewer = await ensureReviewer()
      filteredDocCount = await reviewer.getTotalDocCount(storeConfig)
    } catch (error) {
      pluginInstance.logger.error("获取筛选文档数量失败", error)
      filteredDocCount = 0
    } finally {
      isFilteredDocCountLoading = false
    }
  }

  const refreshWorkspaceWordCount = async (): Promise<void> => {
    if (workspaceWordCountDestroyed) return
    if (workspaceWordCountRefreshing) {
      workspaceWordCountQueued = true
      return
    }

    workspaceWordCountRefreshing = true
    try {
      const snapshot = await workspaceWordCountService.getSnapshot()
      if (!workspaceWordCountDestroyed) {
        workspaceWordCount = snapshot
      }
    } catch (error) {
      if (!workspaceWordCountDestroyed) {
        pluginInstance.logger.error("统计工作空间总字数失败", error)
      }
    } finally {
      workspaceWordCountRefreshing = false
      if (workspaceWordCountDestroyed) return

      workspaceWordCountInitialLoading = false
      if (workspaceWordCountQueued) {
        workspaceWordCountQueued = false
        void refreshWorkspaceWordCount()
      }
    }
  }

  const scheduleWorkspaceWordCountRefresh = (delay = 1500) => {
    if (workspaceWordCountDestroyed) return
    if (workspaceWordCountTimer) {
      clearTimeout(workspaceWordCountTimer)
    }
    workspaceWordCountTimer = setTimeout(() => {
      workspaceWordCountTimer = null
      void refreshWorkspaceWordCount()
    }, delay)
  }

  const isWorkspaceContentChange = (command: string) => {
    const normalized = command.toLowerCase()
    return (
      normalized === "transactions" ||
      (normalized.includes("doc") && ["create", "remove", "rename", "move"].some((action) => normalized.includes(action)))
    )
  }

  const handleWorkspaceWordCountEvent = (event: CustomEvent<SiyuanApi.IWebSocketData>) => {
    const command = event.detail?.cmd
    if (typeof command === "string" && isWorkspaceContentChange(command)) {
      scheduleWorkspaceWordCountRefresh()
      if (command.toLowerCase() === "transactions" && currentRndId && feedbackTracker) {
        feedbackTracker.markDocumentEdited(currentRndId)
      }
    }
  }

  const handleWorkspaceVisibilityChange = () => {
    if (!document.hidden) {
      scheduleWorkspaceWordCountRefresh(0)
    }
  }

  const handleWorkspaceFocus = () => {
    scheduleWorkspaceWordCountRefresh(0)
  }

  const setupWorkspaceWordCountRefresh = () => {
    void refreshWorkspaceWordCount()
    pluginInstance.eventBus.on("ws-main", handleWorkspaceWordCountEvent)
    document.addEventListener("visibilitychange", handleWorkspaceVisibilityChange)
    window.addEventListener("focus", handleWorkspaceFocus)
    workspaceWordCountInterval = setInterval(() => {
      if (!document.hidden) {
        void refreshWorkspaceWordCount()
      }
    }, 60000)
  }

  const formatFullWordCount = (value?: number) => {
    return typeof value === "number" ? value.toLocaleString("zh-CN") : "—"
  }

  const formatWorkspaceWordCount = (value: number | undefined, loading: boolean) => {
    if (typeof value !== "number") return loading ? "..." : "—"
    if (value >= 100000000) {
      return `${(value / 100000000).toFixed(1).replace(/\.0$/, "")}亿`
    }
    if (value >= 10000) {
      return `${(value / 10000).toFixed(1).replace(/\.0$/, "")}万`
    }
    return value.toLocaleString("zh-CN")
  }

  const ensureRoamingEngine = () => {
    if (!roamingEngine) {
      roamingEngine = pluginInstance.roamingEngine ?? new RoamingEngine(pluginInstance)
    }
    return roamingEngine
  }

  const ensureFeedbackTracker = () => {
    if (!feedbackTracker) {
      feedbackTracker = new FeedbackTracker({
        docRepo: pluginInstance.docRepository,
        banditStore: pluginInstance.banditStore,
        getDocMarkdown: (id) => pluginInstance.kernelApi.getDocMarkdown(id),
        onGraduationHint: (hint) => {
          graduationHint = hint
        },
      })
    }
    return feedbackTracker
  }

  const ensureRecommendationService = () => {
    if (!recommendationService) {
      recommendationService = new RecommendationService(pluginInstance)
    }
    return recommendationService
  }

  const selectRoamPreset = async (presetId: RoamPresetId) => {
    const preset = getRoamPreset(presetId)
    roamPreset = preset.id
    roamTemperature = preset.defaultTemperature
    if (storeConfig) {
      storeConfig.roamPreset = roamPreset
      storeConfig.roamTemperature = roamTemperature
      await pluginInstance.saveData(storeName, storeConfig)
    }
    void refreshRecommendations()
  }

  const onRoamTemperatureChange = async () => {
    roamTemperature = Math.max(0.05, Math.min(2.0, Number(roamTemperature) || 0.55))
    if (storeConfig) {
      storeConfig.roamTemperature = roamTemperature
      await pluginInstance.saveData(storeName, storeConfig)
    }
  }

  const openTaxonomyFilingModal = async () => {
    const reviewer = await ensureReviewer()
    const filterCondition = await reviewer.buildFilterCondition(storeConfig)
    const dialog = new Dialog({
      title: "📂 迭代式目录树智能归类工作台",
      content: `<div id="roam-taxonomy-filing-host"></div>`,
      width: pluginInstance.isMobile ? "96vw" : "860px",
      destroyCallback: () => {
        comp?.$destroy()
      },
    })
    const host = dialog.element.querySelector("#roam-taxonomy-filing-host") as HTMLElement
    const comp = new TaxonomyFilingModal({
      target: host,
      props: {
        pluginInstance,
        filterCondition,
        dialog,
        onCommitted: async () => {
          await refreshFilteredDocCount()
          await refreshPriorityBarPoints()
          void refreshRecommendations()
        },
      },
    })
  }

  const openDocMergeModal = async () => {
    const reviewer = await ensureReviewer()
    const filterCondition = await reviewer.buildFilterCondition(storeConfig)
    const dialog = new Dialog({
      title: "🧩 小文档与相似文档安全合并工作台",
      content: `<div id="roam-doc-merge-host"></div>`,
      width: pluginInstance.isMobile ? "96vw" : "900px",
      destroyCallback: () => {
        comp?.$destroy()
      },
    })
    const host = dialog.element.querySelector("#roam-doc-merge-host") as HTMLElement
    const comp = new DocMergeModal({
      target: host,
      props: {
        pluginInstance,
        filterCondition,
        dialog,
        onMerged: async () => {
          await refreshFilteredDocCount()
          await refreshPriorityBarPoints()
          void refreshRecommendations()
        },
      },
    })
  }

  const openAIStudioModal = async () => {
    const reviewer = await ensureReviewer()
    const filterCondition = await reviewer.buildFilterCondition(storeConfig)
    const dialog = new Dialog({
      title: "🤖 AI 优先级编排工作室",
      content: `<div id="roam-ai-studio-host"></div>`,
      width: pluginInstance.isMobile ? "95vw" : "800px",
      destroyCallback: () => {
        comp?.$destroy()
      },
    })
    const host = dialog.element.querySelector("#roam-ai-studio-host") as HTMLElement
    const comp = new AIPriorityStudio({
      target: host,
      props: {
        pluginInstance,
        filterCondition,
        notebooks,
        dialog,
        onOpenPreview: (previewParams) => {
          openDiffPreviewDialog({
            initialTab: "preview",
            title: previewParams.title,
            source: previewParams.source,
            description: previewParams.description,
            entries: previewParams.entries,
          })
        },
      },
    })
  }

  const openPairwiseTriageModal = async () => {
    const reviewer = await ensureReviewer()
    const filterCondition = await reviewer.buildFilterCondition(storeConfig)
    const dialog = new Dialog({
      title: "⚡ 闪电理货（A/B 相对对比）",
      content: `<div id="roam-pairwise-modal-host"></div>`,
      width: pluginInstance.isMobile ? "94vw" : "760px",
      destroyCallback: () => {
        comp?.$destroy()
      },
    })
    const host = dialog.element.querySelector("#roam-pairwise-modal-host") as HTMLElement
    const comp = new PairwiseTriageModal({
      target: host,
      props: {
        pluginInstance,
        evolutionService: pluginInstance.priorityEvolutionService,
        filterCondition,
        dialog,
        onApplied: async () => {
          await refreshCurrentDocPriority()
          await refreshPriorityBarPoints()
          if (currentTabKey === "priority") await loadPriorityList()
          void refreshRecommendations()
        },
      },
    })
  }

  const openDiffPreviewDialog = (params: {
    initialTab: "preview" | "history"
    title: string
    source?: UndoSnapshotSource
    description?: string
    entries?: PriorityChangeEntry[]
  }) => {
    const dialog = new Dialog({
      title: params.title,
      content: `<div id="roam-diff-preview-host"></div>`,
      width: pluginInstance.isMobile ? "94vw" : "740px",
      destroyCallback: () => {
        comp?.$destroy()
      },
    })
    const host = dialog.element.querySelector("#roam-diff-preview-host") as HTMLElement
    const comp = new PriorityDiffPreview({
      target: host,
      props: {
        evolutionService: pluginInstance.priorityEvolutionService,
        taxonomyFilingService: pluginInstance.taxonomyFilingService,
        initialTab: params.initialTab,
        title: params.title,
        source: params.source ?? "prior_init",
        description: params.description ?? "批量优先级调整",
        entries: params.entries ?? [],
        dialog,
        onChanged: async () => {
          rippleProposals = []
          rippleHintText = ""
          await refreshCurrentDocPriority()
          await refreshPriorityBarPoints()
          if (currentTabKey === "priority") await loadPriorityList()
          void refreshRecommendations()
        },
      },
    })
  }

  const triggerStructuralPriorInit = async () => {
    if (priorInitLoading) return
    priorInitLoading = true
    try {
      const reviewer = await ensureReviewer()
      const filterCondition = await reviewer.buildFilterCondition(storeConfig)
      const proposals = await pluginInstance.priorityEvolutionService.buildStructuralPriorProposals(filterCondition)
      if (proposals.length === 0) {
        showMessage("当前筛选范围内没有可由目录/标签/双链先验初始化的默认 5.0 文档", 3500, "info")
        return
      }
      openDiffPreviewDialog({
        initialTab: "preview",
        title: "🕸️ 结构先验初始化预览",
        source: "prior_init",
        description: `基于目录/标签/双链先验初始化（共候选 ${proposals.length} 篇）`,
        entries: proposals,
      })
    } catch (error: any) {
      pluginInstance.logger.error("构建结构先验提案失败", error)
      showMessage("先验计算失败: " + (error?.message || error), 3500, "error")
    } finally {
      priorInitLoading = false
    }
  }

  const openUndoHistoryDialog = () => {
    openDiffPreviewDialog({
      initialTab: "history",
      title: "↩️ 批量操作撤销历史",
    })
  }

  const openRipplePreviewDialog = () => {
    if (rippleProposals.length === 0) return
    openDiffPreviewDialog({
      initialTab: "preview",
      title: "🌊 邻域涟漪联动预览",
      source: "ripple",
      description: rippleHintText || "邻域涟漪优先级联动",
      entries: rippleProposals,
    })
  }

  const applyGraduationAction = async (action: "evergreen" | "done" | "dismiss") => {
    const hint = graduationHint
    graduationHint = null
    if (!hint || action === "dismiss") return
    try {
      await pluginInstance.docRepository.updateDocLifecycleAttrs(hint.docId, {
        state: action,
      })
      showMessage(
        action === "done" ? "已归档并移出高频漫游队列" : "已转为常青查阅（低频回看）",
        2500,
        "info"
      )
      await refreshFilteredDocCount()
      void refreshRecommendations()
    } catch (error: any) {
      pluginInstance.logger.error("更新文档生命周期状态失败", error)
      showMessage("状态更新失败: " + (error?.message || error), 3000, "error")
    }
  }

  const resetAllVisitCounts = async () => {
    const reviewer = await ensureReviewer()
    await reviewer.resetVisited()
  }

  const syncRecommendationConfig = () => {
    const cfg = buildRecommendationConfig(storeConfig)
    recommendRecentCount = cfg.recentAnchorCount
    recommendTopCount = cfg.topAnchorCount
    recommendTopK = cfg.topK
    recommendMaxCandidates = cfg.maxCandidates
    recommendMaxParagraphs = cfg.maxParagraphs
    autoAlignRecommendationPriority = !!storeConfig?.autoAlignRecommendationPriority
    roamPreset = getRoamPreset(storeConfig?.roamPreset).id
    roamTemperature =
      typeof storeConfig?.roamTemperature === "number" && Number.isFinite(storeConfig.roamTemperature)
        ? storeConfig.roamTemperature
        : getRoamPreset(roamPreset).defaultTemperature
  }

  const persistRecommendationConfig = async () => {
    storeConfig.recentAnchorCount = recommendRecentCount
    storeConfig.topAnchorCount = recommendTopCount
    storeConfig.recommendTopK = recommendTopK
    storeConfig.recommendMaxCandidates = recommendMaxCandidates
    storeConfig.recommendMaxParagraphs = recommendMaxParagraphs
    storeConfig.autoAlignRecommendationPriority = autoAlignRecommendationPriority
    await pluginInstance.saveData(storeName, storeConfig)
  }

  const onRecommendationConfigChange = async () => {
    recommendRecentCount = Number(recommendRecentCount) || 1
    recommendTopCount = Number(recommendTopCount) || 1
    recommendTopK = Number(recommendTopK) || 3
    recommendMaxCandidates = Number(recommendMaxCandidates) || 50
    recommendMaxParagraphs = Number(recommendMaxParagraphs) || 8
    await persistRecommendationConfig()
    await refreshRecommendations()
  }

  const refreshRecommendations = async () => {
    const token = ++recommendRefreshToken
    recommendLoading = true
    recommendError = ""
    try {
      const reviewer = await ensureReviewer()
      const service = ensureRecommendationService()
      const cfg = buildRecommendationConfig(storeConfig)
      cfg.recentAnchorCount = recommendRecentCount
      cfg.topAnchorCount = recommendTopCount
      cfg.topK = recommendTopK
      cfg.maxCandidates = recommendMaxCandidates
      cfg.maxParagraphs = recommendMaxParagraphs
      const nextRecommendations = await service.getRecommendations({
        reviewer,
        config: cfg,
        mainConfig: storeConfig,
        presetId: roamPreset,
      })
      if (token !== recommendRefreshToken) {
        return
      }
      recommendations = nextRecommendations
      if (recommendations.length === 0) {
        recommendError = "暂无推荐，请先多漫游几篇文档"
      } else if (autoAlignRecommendationPriority && !aligningRecommendationPriority) {
        await alignRecommendationPriorities(true)
      }
    } catch (error: any) {
      if (token !== recommendRefreshToken) {
        return
      }
      recommendations = []
      if (error?.code === EMBEDDING_NOT_CONFIGURED_CODE) {
        recommendError = error.message
      } else {
        pluginInstance.logger.error("刷新推荐失败", error)
        recommendError = error?.message || "推荐失败"
      }
    } finally {
      if (token === recommendRefreshToken) {
        recommendLoading = false
      }
    }
  }

  const showPriorityAlignHelp = () => {
    alert(priorityAlignHelpText)
  }

  const alignRecommendationPriorities = async (silent = false) => {
    if (recommendations.length === 0) {
      showMessage("暂无推荐数据，无法对齐优先级", 3000, "info")
      return
    }

    aligningRecommendationPriority = true
    try {
      const reviewer = await ensureReviewer()
      const docIds = recommendations.map((item) => item.id)
      const priorityResults = await reviewer.batchGetDocumentPriorities(docIds)
      const priorityMap = new Map<string, number>()
      priorityResults.forEach((item) => priorityMap.set(item.docId, item.priority))

      // 使用阻尼软对齐（Damped EMA），通过 PriorityEvolutionService 自动打 Undo 快照
      const aligned = computeDampedPriorityAlignment(
        recommendations.map((item) => ({
          docId: item.id,
          currentPriority: priorityMap.get(item.id) ?? item.priority ?? 5.0,
          score: item.score,
          locked: item.meta?.lock === true,
        })),
        { alpha: 0.25, maxDelta: 0.8 }
      )

      const recTitleMap = new Map(recommendations.map((r) => [r.id, r]))
      const entries: PriorityChangeEntry[] = aligned
        .filter((item) => !item.skipped)
        .map((item) => {
          const rec = recTitleMap.get(item.docId)
          return {
            docId: item.docId,
            title: rec?.title || item.docId,
            beforePriority: item.beforePriority,
            afterPriority: item.afterPriority,
            beforeMeta: rec?.meta,
            afterMeta: rec?.meta ? { ...rec.meta, mu: item.afterPriority } : { mu: item.afterPriority },
            reason: `阻尼软对齐（综合分 ${((rec?.score ?? 0) * 100).toFixed(1)}%）`,
            locked: rec?.meta?.lock === true,
            selected: true,
          }
        })

      const applyRes = await pluginInstance.priorityEvolutionService.applyPriorityChanges(entries, {
        source: "damped_align",
        description: `阻尼软对齐 ${entries.length} 篇推荐文档`,
      })

      await refreshPriorityBarPoints()
      if (currentTabKey === "priority") {
        await loadPriorityList()
      }
      if (currentRndId && docIds.includes(currentRndId)) {
        await refreshCurrentDocPriority()
      }
      if (!silent) {
        showMessage(
          applyRes.appliedCount > 0
            ? `已阻尼软对齐 ${applyRes.appliedCount} 篇推荐文档优先级（可一键撤销）`
            : "当前推荐文档优先级已处于合理区间，无需调整",
          3000,
          "info"
        )
      }
    } catch (error: any) {
      pluginInstance.logger.error("推荐优先级对齐失败", error)
      showMessage("优先级对齐失败: " + (error?.message || error), 4000, "error")
    } finally {
      aligningRecommendationPriority = false
    }
  }

  const filterHistoryStoreKey = "sidebarFilterHistory"
  const generateHistoryId = () =>
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `fh-${Date.now()}-${Math.random().toString(16).slice(2)}`

  const normalizeHistoryState = (state: FilterHistoryState) => ({
    notebookIds: state.notebookIds ? [...state.notebookIds].sort() : undefined,
    rootId: state.rootId || "",
    rootDocTitle: state.rootDocTitle || "",
    tags: state.tags ? [...state.tags].sort() : undefined,
    sqlQuery: state.sqlQuery?.trim() || "",
  })

  const isSameHistoryEntry = (a: FilterHistoryItem, b: FilterHistoryItem) => {
    if (a.mode !== b.mode) return false
    const normalizedA = normalizeHistoryState(a.state || {})
    const normalizedB = normalizeHistoryState(b.state || {})
    return JSON.stringify(normalizedA) === JSON.stringify(normalizedB)
  }
  const getFilterModeLabel = (mode: FilterMode) => {
    switch (mode) {
      case FilterMode.Notebook:
        return "笔记本"
      case FilterMode.Root:
        return "根文档"
      case FilterMode.Tag:
        return "标签"
      case FilterMode.SQL:
        return "SQL 查询"
      default:
        return "筛选方式"
    }
  }

  const buildHistoryLabel = (mode: FilterMode, state: FilterHistoryState) => {
    switch (mode) {
      case FilterMode.Notebook: {
        if (!state.notebookIds || state.notebookIds.length === 0) {
          return "全部笔记本"
        }
        const names = state.notebookIds.map((id) => getNotebookName(id))
        return `笔记本：${names.join(" / ")}`
      }
      case FilterMode.Root:
        return `根文档：${state.rootDocTitle || state.rootId || "未选择"}`
      case FilterMode.Tag:
        return state.tags && state.tags.length > 0 ? `标签：${state.tags.join(", ")}` : "标签：未选择"
      case FilterMode.SQL: {
        const preview = (state.sqlQuery || "").trim()
        const shortPreview = preview.length > 40 ? `${preview.slice(0, 40)}...` : preview
        return preview ? `SQL：${shortPreview}` : "SQL：未填写"
      }
      default:
        return "筛选方式"
    }
  }

const sortHistory = (items: FilterHistoryItem[]) =>
    [...items].sort((a, b) => {
      if (a.pinned && !b.pinned) return -1
      if (b.pinned && !a.pinned) return 1
      return b.timestamp - a.timestamp
    })

  const buildHistoryState = (mode: FilterMode): FilterHistoryState => {
    switch (mode) {
      case FilterMode.Notebook:
        return { notebookIds: [...selectedNotebooks] }
      case FilterMode.Root:
        return { rootId, rootDocTitle: selectedDocTitle || currentDocTitle }
      case FilterMode.Tag:
        return { tags: [...selectedTags] }
      case FilterMode.SQL:
        return { sqlQuery: sqlQuery.trim() }
      default:
        return {}
    }
  }

  const persistFilterHistory = async (items: FilterHistoryItem[]) => {
    filterHistory = sortHistory(items)
    if (storeConfig) {
      ;(storeConfig as any).filterHistory = filterHistory
      await pluginInstance.saveData(storeName, storeConfig)
    }
    await pluginInstance.saveData(filterHistoryStoreKey, filterHistory)
  }

  const loadFilterHistory = async () => {
    try {
      const saved = await pluginInstance.loadData(filterHistoryStoreKey)
      const legacy = (storeConfig as any)?.filterHistory
      const source = Array.isArray(saved) ? saved : Array.isArray(legacy) ? legacy : []
      filterHistory = sortHistory(source as FilterHistoryItem[])
      if (storeConfig) {
        ;(storeConfig as any).filterHistory = filterHistory
      }
    } catch (error) {
      pluginInstance.logger.warn("加载筛选历史失败", error)
      filterHistory = []
    }
  }


  const recordFilterHistory = async (mode: FilterMode) => {
    if (!storeConfig) return
    const state = buildHistoryState(mode)
    const label = buildHistoryLabel(mode, state)
    const newEntry: FilterHistoryItem = {
      id: generateHistoryId(),
      mode,
      label,
      state,
      pinned: false,
      timestamp: Date.now(),
    }
    const existingMatch = filterHistory.find((item) => isSameHistoryEntry(item, newEntry))
    const preservedPinned = existingMatch?.pinned ?? false
    const withoutMatch = filterHistory.filter((item) => !isSameHistoryEntry(item, newEntry))
    const updated = [{ ...newEntry, pinned: preservedPinned }, ...withoutMatch]
    const pinnedItems = updated.filter((item) => item.pinned)
    const unpinnedItems = updated.filter((item) => !item.pinned).slice(0, MAX_FILTER_HISTORY)
    await persistFilterHistory([...pinnedItems, ...unpinnedItems])
  }

  const togglePinHistory = async (id: string) => {
    if (!storeConfig) return
    const updated = filterHistory.map((item) => (item.id === id ? { ...item, pinned: !item.pinned } : item))
    await persistFilterHistory(updated)
  }

  const deleteHistoryEntry = async (id: string) => {
    const updated = filterHistory.filter((item) => item.id !== id)
    await persistFilterHistory(updated)
  }

  const applyFilterHistoryItem = async (item: FilterHistoryItem) => {
    if (!item) return
    filterMode = item.mode
    await onFilterModeChange(true)
    const state = item.state || {}
    if (item.mode === FilterMode.Notebook) {
      selectedNotebooks = [...(state.notebookIds ?? [])]
      await onNotebookChange()
    } else if (item.mode === FilterMode.Root && state.rootId) {
      await selectDocument(state.rootId, state.rootDocTitle || state.rootId)
    } else if (item.mode === FilterMode.Tag) {
      selectedTags = [...(state.tags ?? [])]
      await confirmTagSelection()
    } else if (item.mode === FilterMode.SQL) {
      sqlQuery = state.sqlQuery ?? ""
      await applySqlQuery()
    }
    showFilterHistory = false
  }

  const onFilterModeChange = async (skipHistory = false) => {
    storeConfig.filterMode = filterMode
    await pluginInstance.saveData(storeName, storeConfig)
    if (filterMode === FilterMode.Tag) {
      await loadAvailableTags()
    }
    if (filterMode === FilterMode.SQL) {
      sqlQuery = storeConfig.sqlQuery || ""
    }
    if (!skipHistory) {
      await recordFilterHistory(filterMode)
    }
    await refreshFilteredDocCount()
  }

  const toggleNotebook = (notebookId: string) => {
    if (selectedNotebooks.includes(notebookId)) {
      selectedNotebooks = selectedNotebooks.filter((id) => id !== notebookId)
    } else {
      selectedNotebooks = [...selectedNotebooks, notebookId]
    }
  }

  const getNotebookName = (notebookId: string) => {
    const notebook = notebooks.find((n) => n.id === notebookId)
    return notebook ? notebook.name : "未知笔记本"
  }

  const onNotebookChange = async () => {
    storeConfig.notebookId = selectedNotebooks.join(",")
    await pluginInstance.saveData(storeName, storeConfig)
    pr = null
    await ensureReviewer()
    await recordFilterHistory(FilterMode.Notebook)
    await refreshFilteredDocCount()
  }

  const loadAvailableTags = async () => {
    if (isTagsLoading) return
    isTagsLoading = true
    try {
      const reviewer = await ensureReviewer()
      availableTags = await reviewer.getAllAvailableTags()
    } catch (error) {
      pluginInstance.logger.error("加载标签失败", error)
      availableTags = []
    } finally {
      isTagsLoading = false
    }
  }

  const toggleTag = (tag: string) => {
    selectedTags = selectedTags.includes(tag) ? selectedTags.filter((t) => t !== tag) : [...selectedTags, tag]
  }

  const confirmTagSelection = async () => {
    storeConfig.tags = selectedTags
    await pluginInstance.saveData(storeName, storeConfig)
    showTagDropdown = false
    pr = null
    await ensureReviewer()
    await recordFilterHistory(FilterMode.Tag)
    await refreshFilteredDocCount()
  }

  const clearAllTags = async () => {
    selectedTags = []
    storeConfig.tags = []
    await pluginInstance.saveData(storeName, storeConfig)
    showTagDropdown = false
    pr = null
    await ensureReviewer()
    await recordFilterHistory(FilterMode.Tag)
    await refreshFilteredDocCount()
  }

  const applySqlQuery = async () => {
    storeConfig.sqlQuery = sqlQuery || ""
    await pluginInstance.saveData(storeName, storeConfig)
    pr = null
    await ensureReviewer()
    await recordFilterHistory(FilterMode.SQL)
    await refreshFilteredDocCount()
    showMessage("已应用 SQL 筛选条件", 2000, "info")
  }

  const copySqlExample = async (sql: string) => {
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(sql)
      } else {
        const textarea = document.createElement("textarea")
        textarea.value = sql
        document.body.appendChild(textarea)
        textarea.select()
        document.execCommand("copy")
        textarea.remove()
      }
    showMessage("SQL 已复制", 2000, "info")
    } catch (error) {
      pluginInstance.logger.error("复制 SQL 失败", error)
      showMessage("复制失败，请手动复制", 2000, "error")
    }
  }

  const defaultSqlExamples: Array<{ title: string; sql: string }> = [
    { title: "基础文档查询", sql: "SELECT id FROM blocks WHERE type = 'd' AND content IS NOT NULL AND content != ''" },
    { title: "按内容关键词筛选", sql: "SELECT id FROM blocks WHERE type = 'd' AND content LIKE '%学习%'" },
    { title: "按创建时间筛选（最近7天）", sql: "SELECT id FROM blocks WHERE type = 'd' AND strftime('%Y-%m-%d', substr(created, 1, 4) || '-' || substr(created, 5, 2) || '-' || substr(created, 7, 2)) >= date('now', '-7 days')" },
    { title: "按最近更新时间排序取前50条", sql: "SELECT id FROM blocks WHERE type = 'd' ORDER BY updated DESC LIMIT 50" },
  ]

  const loadSqlExamples = async () => {
    try {
      const saved = await pluginInstance.loadData("sidebarSqlExamples")
      if (Array.isArray(saved) && saved.length > 0) {
        sqlExamples = saved as Array<{ title: string; sql: string }>
      } else {
        sqlExamples = [...defaultSqlExamples]
        await pluginInstance.saveData("sidebarSqlExamples", sqlExamples)
      }
    } catch (error) {
      pluginInstance.logger.warn("加载 SQL 示例失败，使用默认示例", error)
      sqlExamples = [...defaultSqlExamples]
    }
  }

  const addSqlExample = async () => {
    if (!newSqlTitle.trim() || !newSqlBody.trim()) {
      showMessage("请完善示例标题和SQL内容", 2000, "error")
      return
    }
    sqlExamples = [...sqlExamples, { title: newSqlTitle.trim(), sql: newSqlBody.trim() }]
    newSqlTitle = ""
    newSqlBody = ""
    await pluginInstance.saveData("sidebarSqlExamples", sqlExamples)
    showMessage("已添加示例", 2000, "info")
  }

  const removeSqlExample = async (index: number) => {
    sqlExamples = sqlExamples.filter((_, i) => i !== index)
    await pluginInstance.saveData("sidebarSqlExamples", sqlExamples)
    showMessage("已删除示例", 2000, "info")
  }

  const startDocumentSelection = () => {
    showDocSelector = true
    currentLevel = "notebooks"
    selectedNotebookForDoc = null
    rootDocsList = []
    childDocsList = []
    docNavigationStack = []
  }

  const selectNotebookForDoc = async (notebook: { id: string; name: string }) => {
    if (isDocsLoading) return
    isDocsLoading = true
    selectedNotebookForDoc = notebook
    currentLevel = "docs"
    childDocsList = []
    docNavigationStack = []

    try {
      const result = await pluginInstance.kernelApi.getRootDocs(notebook.id)
      const actualData = (result?.data ?? []) as any[]
      rootDocsList = actualData.map((doc) => ({ id: doc.id, title: doc.title || "(无标题)" }))
    } catch (error) {
      pluginInstance.logger.error("获取根文档失败", error)
      rootDocsList = []
    } finally {
      isDocsLoading = false
    }
  }

  const exploreDocument = async (docId: string, docTitle: string) => {
    if (isDocsLoading || !selectedNotebookForDoc) return
    isDocsLoading = true

    docNavigationStack.push({
      level: currentLevel,
      data: currentLevel === "docs" ? [...rootDocsList] : [...childDocsList],
    })
    currentLevel = "childDocs"

    try {
      const result = await pluginInstance.kernelApi.getChildDocs(docId, selectedNotebookForDoc.id)
      const actualData = (result?.data ?? []) as any[]
      childDocsList = actualData.map((doc) => ({ id: doc.id, title: doc.title || "(无标题)" }))
    } catch (error) {
      pluginInstance.logger.error("获取子文档失败", error)
      childDocsList = []
    } finally {
      isDocsLoading = false
    }
  }

  const backToPreviousLevel = () => {
    if (docNavigationStack.length === 0) {
      currentLevel = "docs"
      childDocsList = []
      return
    }
    const previousState = docNavigationStack.pop()
    currentLevel = previousState.level
    if (currentLevel === "docs") {
      rootDocsList = previousState.data
      childDocsList = []
    } else {
      childDocsList = previousState.data
    }
  }

  const backToNotebookSelection = () => {
    currentLevel = "notebooks"
    selectedNotebookForDoc = null
    rootDocsList = []
    childDocsList = []
    docNavigationStack = []
  }

  const selectDocument = async (docId: string, docTitle: string) => {
    rootId = docId
    selectedDocTitle = docTitle
    showDocSelector = false
    storeConfig.rootId = rootId
    storeConfig.rootDocTitle = docTitle
    pr = null
    await ensureReviewer()
    await recordFilterHistory(FilterMode.Root)
    await refreshFilteredDocCount()
  }

  const switchToManualInput = () => {
    showManualInput = true
    manualInputId = ""
  }

  const cancelManualInput = () => {
    showManualInput = false
    manualInputId = ""
  }

  const confirmManualInput = async () => {
    if (!manualInputId || manualInputId.trim() === "") {
      showMessage("请输入有效的文档ID", 3000, "error")
      return
    }
    const trimmedId = manualInputId.trim()
    try {
      const title = await pluginInstance.kernelApi.getDocTitle(trimmedId)
      await selectDocument(trimmedId, title || "")
      showManualInput = false
      showMessage(`已设置根文档: ${title || trimmedId}`, 2000, "info")
    } catch (error) {
      pluginInstance.logger.error("验证文档ID失败", error)
      const confirmed = confirm(`无法验证文档ID。是否仍使用 \"${trimmedId}\" 作为根文档？`)
      if (confirmed) {
        await selectDocument(trimmedId, "")
        showManualInput = false
      }
    }
  }

  const refreshCurrentDocPriority = async () => {
    if (!currentRndId) {
      currentDocPriority = 5.0
      return
    }
    priorityInfoLoading = true
    try {
      const reviewer = await ensureReviewer()
      const processingDocId = currentRndId
      const priority = await reviewer.getDocPriority(processingDocId)
      if (processingDocId !== currentRndId) {
        return
      }
      currentDocPriority = priority
    } catch (error) {
      pluginInstance.logger.error("获取文档优先级失败", error)
      currentDocPriority = 5.0
    } finally {
      priorityInfoLoading = false
    }
  }

  const handlePanelPriorityChange = (e: CustomEvent<{ docId?: string; priority: number; delta?: number }>) => {
    const updatedPriority = e.detail?.priority
    const targetDocId = e.detail?.docId || currentRndId
    if (typeof updatedPriority !== "number" || !Number.isFinite(updatedPriority)) return

    if (targetDocId === currentRndId) {
      const delta = typeof e.detail?.delta === "number" ? e.detail.delta : updatedPriority - currentDocPriority
      currentDocPriority = updatedPriority
      if (targetDocId && Math.abs(delta) >= 0.05) {
        void ensureFeedbackTracker().recordManualPriorityAdjustment(targetDocId, delta)
      }
      if (targetDocId && Math.abs(delta) >= 1.5) {
        void (async () => {
          try {
            const reviewer = await ensureReviewer()
            const filterCondition = await reviewer.buildFilterCondition(storeConfig)
            const proposals = await pluginInstance.priorityEvolutionService.buildRippleProposals(
              targetDocId,
              delta,
              filterCondition
            )
            if (proposals.length > 0) {
              rippleProposals = proposals
              rippleHintText = `《${currentRoamingDocTitle}》变动 ${delta > 0 ? "+" : ""}${delta.toFixed(1)}，发现 ${proposals.length} 篇双链/子文档可温和联动`
            }
          } catch {
            // Non-fatal ripple discovery
          }
        })()
      }
    }
    if (targetDocId && priorityBarPoints.length > 0) {
      priorityBarPoints = priorityBarPoints.map((point) =>
        point.id === targetDocId ? { ...point, priority: updatedPriority } : point
      )
    }
    if (targetDocId && priorityList.length > 0) {
      priorityList = priorityList
        .map((item) => (item.id === targetDocId ? { ...item, priority: updatedPriority } : item))
        .sort((a, b) => b.priority - a.priority)
    }
  }

  const handlePanelQuickFeedback = async (e: CustomEvent<{ docId: string; action: string }>) => {
    if (e.detail?.action === "archive" || e.detail?.action === "evergreen") {
      await refreshFilteredDocCount()
      void refreshRecommendations()
    }
  }

  const refreshPriorityBarPoints = async () => {
    if (!storeConfig || isRefreshingPriority) return
    const reviewer = await ensureReviewer()
    try {
      isRefreshingPriority = true
      const latestPriorityList = await reviewer.getPriorityList(storeConfig)
      priorityBarPoints = latestPriorityList
      priorityBarMin = 0
      priorityBarMax = 10
    } catch (error) {
      pluginInstance.logger.error("刷新点状图失败", error)
      priorityBarPoints = []
    } finally {
      isRefreshingPriority = false
    }
  }

  const updateDocPriorityByValue = async (docId: string, newPriority: number) => {
    const reviewer = await ensureReviewer()
    const clamped = Math.max(0, Math.min(10, newPriority))
    await reviewer.updateDocPriority(docId, clamped)
    if (docId === currentRndId) {
      currentDocPriority = clamped
    }
  }

  const handlePriorityInputInList = async (docId: string, newValue: number) => {
    newValue = parseFloat(newValue.toFixed(2))
    try {
      await updateDocPriorityByValue(docId, newValue)
      priorityList = priorityList
        .map((item) => (item.id === docId ? { ...item, priority: newValue } : item))
        .sort((a, b) => b.priority - a.priority)
      await refreshPriorityBarPoints()
    } catch (error) {
      pluginInstance.logger.error("设置优先级失败", error)
      showMessage("设置优先级失败: " + error.message, 3000, "error")
    }
  }

  const increasePriorityInList = async (docId: string) => {
    const doc = priorityList.find((d) => d.id === docId)
    if (!doc) return
    const newValue = Math.min(10, parseFloat((doc.priority + 0.1).toFixed(2)))
    await handlePriorityInputInList(docId, newValue)
  }

  const decreasePriorityInList = async (docId: string) => {
    const doc = priorityList.find((d) => d.id === docId)
    if (!doc) return
    const newValue = Math.max(0, parseFloat((doc.priority - 0.1).toFixed(2)))
    await handlePriorityInputInList(docId, newValue)
  }

  const handleDragStart = (e: DragEvent, item: { id: string; priority: number }, index: number) => {
    draggedItem = item
    draggedIndex = index
    dragOverIndex = -1
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move"
      e.dataTransfer.setData("text/plain", item.id)
    }
  }

  const handleDragOver = (e: DragEvent, index: number) => {
    e.preventDefault()
    dragOverIndex = index
  }

  const handleDragLeave = (e: DragEvent) => {
    e.preventDefault()
    dragOverIndex = -1
  }

  const handleDrop = async (e: DragEvent, dropIndex: number) => {
    e.preventDefault()
    if (draggedItem === null || draggedIndex === -1 || draggedIndex === dropIndex) {
      draggedItem = null
      draggedIndex = -1
      dragOverIndex = -1
      return
    }

    try {
      const working = [...priorityList]
      const [item] = working.splice(draggedIndex, 1)
      working.splice(dropIndex, 0, item)

      let newPriority = item.priority
      if (dropIndex === 0 && working.length > 1) {
        newPriority = working[1].priority + 1
      } else if (dropIndex === working.length - 1 && working.length > 1) {
        newPriority = working[working.length - 2].priority - 1
      } else if (working.length > 2) {
        const upper = working[dropIndex - 1]?.priority ?? 5
        const lower = working[dropIndex + 1]?.priority ?? 5
        newPriority = (upper + lower) / 2
      }
      newPriority = parseFloat(Math.max(0, Math.min(10, newPriority)).toFixed(2))

      await handlePriorityInputInList(item.id, newPriority)
    } finally {
      draggedItem = null
      draggedIndex = -1
      dragOverIndex = -1
    }
  }

  const handlePriorityBarDragging = (e: CustomEvent) => {
    draggingPriority = e.detail.priority
    draggingPriorityId = e.detail.id
  }

  const handlePriorityBarChange = async (e: CustomEvent) => {
    const { priority, id } = e.detail
    if (!id) return
    const reviewer = await ensureReviewer()
    const clamped = Math.max(0, Math.min(10, priority))
    await reviewer.updateDocPriority(id, clamped)
    if (id === currentRndId) {
      currentDocPriority = clamped
    }
    await refreshPriorityBarPoints()
    draggingPriority = null
    draggingPriorityId = null
  }

  const handleOpenDocument = async (e: CustomEvent) => {
    const docId = e.detail.id
    if (!docId) return
    try {
      await openDoc(docId)
    } catch (error) {
      pluginInstance.logger.error("打开文档失败", error)
      showMessage("打开文档失败: " + error.message, 3000, "error")
    }
  }

  const formatRoamingTime = (isoTime?: string) => {
    if (!isoTime) return ""
    const date = new Date(isoTime)
    if (Number.isNaN(date.getTime())) return ""
    const pad = (n: number) => n.toString().padStart(2, "0")
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  }

  const loadPriorityList = async () => {
    priorityLoading = true
    priorityList = []
    try {
      const reviewer = await ensureReviewer()
      const [priorityData, visited] = await Promise.all([
        reviewer.getPriorityList(storeConfig),
        reviewer.getVisitedDocs(storeConfig),
      ])
      const visitedSet = new Set(visited.map((v) => v.id))
      priorityList = priorityData
        .map((item) => ({
          ...item,
          title: item.title || "(无标题)",
          visited: visitedSet.has(item.id),
        }))
        .sort((a, b) => b.priority - a.priority)
    } catch (error) {
      pluginInstance.logger.error("加载优先级列表失败", error)
      showMessage("加载优先级列表失败: " + error.message, 3000, "error")
      priorityList = []
    } finally {
      priorityLoading = false
    }
  }

  const loadVisitedDocs = async () => {
    visitedLoading = true
    try {
      const reviewer = await ensureReviewer()
      const docs = await reviewer.getVisitedDocs(storeConfig)
      visitedDocs = await Promise.all(
        docs.map(async (doc) => {
          const lastTime = await reviewer.getRoamingLastTime(doc.id)
          return { ...doc, lastTime }
        }),
      )
      visitedDocs.sort((a, b) => {
        if (!a.lastTime && !b.lastTime) return 0
        if (!a.lastTime) return 1
        if (!b.lastTime) return -1
        return b.lastTime.localeCompare(a.lastTime)
      })
    } catch (error) {
      pluginInstance.logger.error("加载已漫游列表失败", error)
      visitedDocs = []
    } finally {
      visitedLoading = false
    }
  }

  const loadRoamingCountList = async () => {
    roamingCountLoading = true
    try {
      const reviewer = await ensureReviewer()
      const docs = await reviewer.getRoamingCountList(storeConfig)
      roamingCountList = docs.sort((a, b) => b.roamingCount - a.roamingCount)
    } catch (error) {
      pluginInstance.logger.error("Failed to load roaming count list", error)
      roamingCountList = []
    } finally {
      roamingCountLoading = false
    }
  }

  const resetRoamingCountForDoc = async (docId: string) => {
    try {
      const reviewer = await ensureReviewer()
      await reviewer.resetRoamingCount(docId)
      roamingCountList = roamingCountList
        .map((item) => (item.id === docId ? { ...item, roamingCount: 0 } : item))
        .sort((a, b) => b.roamingCount - a.roamingCount)
      showMessage("Roaming count reset to 0", 2000, "info")
    } catch (error: any) {
      pluginInstance.logger.error("Reset roaming count failed", error)
      showMessage("Reset failed: " + (error?.message || error), 3000, "error")
    }
  }

  const resetVisitedAndRefresh = async () => {
    await resetAllVisitCounts()
    if (currentTabKey === "visited") {
      await loadVisitedDocs()
    }
  }

  const openDoc = (docId: string) => {
    if (pluginInstance.isMobile) {
      return openMobileFileById(pluginInstance.app, docId, [])
    }
    return openTab({ app: pluginInstance.app, doc: { id: docId } })
  }

  const extractDocIdFromActiveEditor = (editor: any): string => {
    const protyle = editor?.protyle ?? editor
    return protyle?.block?.rootID || protyle?.block?.id || ""
  }

  const getCurrentActiveDocId = (): string => {
    try {
      // Official SiYuan plugin API: getActiveEditor() -> protyle.block.rootID
      const getActiveEditor = (SiyuanApi as any).getActiveEditor
      if (typeof getActiveEditor === "function") {
        const editor = getActiveEditor(true) || getActiveEditor(false)
        const activeDocId = extractDocIdFromActiveEditor(editor)
        if (activeDocId) {
          return activeDocId
        }
      }
    } catch (error) {
      pluginInstance.logger.error("通过 getActiveEditor 获取当前文档 ID 失败", error)
    }

    // Compatibility fallback for older Siyuan APIs.
    return PageUtil.getPageIdSync()
  }

  const runBackgroundPostRoamRefresh = (sessionToken: number) => {
    void (async () => {
      try {
        await refreshPriorityBarPoints()
        if (sessionToken !== roamSessionToken) return
        if (currentTabKey === "priority") {
          await loadPriorityList()
        } else if (currentTabKey === "visited") {
          await loadVisitedDocs()
        } else if (currentTabKey === "roamingCount") {
          await loadRoamingCountList()
        }
        if (sessionToken !== roamSessionToken) return
        await refreshRecommendations()
      } catch (error) {
        pluginInstance.logger.error("后台刷新侧栏漫游视图失败", error)
      }
    })()
  }

  const openRecommendationDoc = async (docId: string, recItem?: RecommendationItem) => {
    const sessionToken = ++roamSessionToken
    try {
      const reviewer = await ensureReviewer()
      currentRndId = docId
      const blockResult = await pluginInstance.kernelApi.getBlockByID(docId)
      currentRoamingDocTitle = resolveDocTitleFromBlock(blockResult, docId)
      currentRoamingMode = recItem ? "智能推荐" : "手动漫游"
      currentRoamingProbability = recItem ? `${(recItem.score * 100).toFixed(1)}%` : "无"

      // 优先立即打开文档，避免被侧栏图表和推荐刷新阻塞
      await openDoc(docId)

      // 静默结算上一篇会话并开启当前文档阅读追踪
      const features: FeatureVector6 = recItem?.features ?? [0.5, 0.5, 0.2, 0.5, 0.5, 0.5]
      void ensureFeedbackTracker().startSession({
        docId,
        features,
        clickedFromRecommendation: Boolean(recItem),
        enableAutoEvolution: storeConfig?.enableAutoLifecycleEvolution !== false,
      })

      if (storeConfig) {
        ;(storeConfig as any).currentRndId = docId
        await pluginInstance.saveData(storeName, storeConfig)
      }
      await Promise.all([refreshCurrentDocPriority(), reviewer.recordVisitAndRoam(docId)])
      if (sessionToken !== roamSessionToken) return

      const [total, visitedCount] = await Promise.all([
        reviewer.getTotalDocCount(storeConfig),
        reviewer.getVisitedCount(storeConfig),
      ])
      if (sessionToken !== roamSessionToken) return
      filteredDocCount = total
      visitedDocCount = visitedCount
      remainingDocCount = Math.max(total - visitedCount, 0)

      runBackgroundPostRoamRefresh(sessionToken)
    } catch (error: any) {
      pluginInstance.logger.error("打开推荐文档失败", error)
      showMessage("打开推荐文档失败: " + (error?.message || error), 3000, "error")
    }
  }

  const showMetricsForCurrentActiveDoc = async () => {
    if (isLoading || activeDocActionLoading) {
      return
    }
    const activeDocId = getCurrentActiveDocId()
    if (!activeDocId) {
      showMessage("未找到当前激活的文档，请先打开一个文档", 3000, "error")
      return
    }
    activeDocActionLoading = true
    try {
      await openRecommendationDoc(activeDocId)
    } finally {
      activeDocActionLoading = false
    }
  }

  const doIncrementalRandomDoc = async () => {
    storeConfig = await pluginInstance.loadMainConfig()
    syncRecommendationConfig()
    if (storeConfig.filterMode === FilterMode.SQL && (!storeConfig.sqlQuery || storeConfig.sqlQuery.trim() === "")) {
      showMessage("请输入SQL查询语句", 3000, "info")
      return
    }

    isLoading = true
    let newDocId: string | undefined
    let isAbsolutePriority = false
    const reviewer = await ensureReviewer()

    try {
      const total = await reviewer.getTotalDocCount(storeConfig)
      if (total === 0) {
        filteredDocCount = 0
        visitedDocCount = 0
        remainingDocCount = 0
        showMessage("没有符合条件的文档，请先准备文档后再试", 3000, "info")
        return
      }

      const engine = ensureRoamingEngine()
      const selection = await engine.selectNextDoc({
        reviewer,
        mainConfig: {
          ...storeConfig,
          roamPreset,
          roamTemperature,
        },
        recommendConfig: {
          recentAnchorCount: recommendRecentCount,
          topAnchorCount: recommendTopCount,
          topK: recommendTopK,
          maxCandidates: recommendMaxCandidates,
          maxParagraphs: recommendMaxParagraphs,
        },
      })
      newDocId = selection.docId
      isAbsolutePriority = selection.isAbsolutePriority

      currentRndId = newDocId
      const sessionToken = ++roamSessionToken
      const blockResult = await pluginInstance.kernelApi.getBlockByID(currentRndId)
      if (!blockResult) {
        showMessage("文档不存在或已删除", 3000, "error")
        currentRndId = undefined
        return
      }

      const activePreset = getRoamPreset(selection.presetId)
      currentRoamingDocTitle = resolveDocTitleFromBlock(blockResult, currentRndId)
      currentRoamingMode = isAbsolutePriority
        ? `${activePreset.icon} ${activePreset.label}（精选最高）`
        : `${activePreset.icon} ${activePreset.label}（温度 ${roamTemperature.toFixed(2)}）`
      currentRoamingProbability = `${selection.probability.toFixed(2)}%`

      // 优先非阻塞打开目标文档，让阅读体验毫秒级响应
      await openDoc(currentRndId)

      // 静默结算上一篇阅读反馈并开始追踪新文档
      void ensureFeedbackTracker().startSession({
        docId: currentRndId,
        features: selection.features,
        clickedFromRecommendation: false,
        enableAutoEvolution: storeConfig?.enableAutoLifecycleEvolution !== false,
      })

      if (storeConfig) {
        ;(storeConfig as any).currentRndId = currentRndId
        await pluginInstance.saveData(storeName, storeConfig)
      }

      const [, visitedCount] = await Promise.all([
        refreshCurrentDocPriority(),
        reviewer.getVisitedCount(storeConfig),
        reviewer.incrementRoamingCount(currentRndId).catch((error) => {
          pluginInstance.logger.error("增加漫游次数失败", error)
        }),
      ])
      if (sessionToken !== roamSessionToken) return

      const remainingCount = total - visitedCount
      visitedDocCount = visitedCount
      remainingDocCount = Math.max(remainingCount, 0)
      filteredDocCount = total

      // 侧栏点图、列表与思源 Embedding 智能推荐转为后台异步刷新
      runBackgroundPostRoamRefresh(sessionToken)
    } catch (error: any) {
      pluginInstance.logger.error("漫游失败", error)
      showMessage("漫游失败: " + (error?.message || error), 3000, "error")
      currentRndId = undefined
      currentDocPriority = 5.0
    } finally {
      isLoading = false
    }
  }

  onMount(async () => {
    setupWorkspaceWordCountRefresh()
    storeConfig = await pluginInstance.loadMainConfig()
    if (!storeConfig.reviewMode) {
      storeConfig.reviewMode = ReviewMode.Incremental
      await pluginInstance.saveData(storeName, storeConfig)
    }
    if (storeConfig.autoAlignRecommendationPriority === undefined) {
      storeConfig.autoAlignRecommendationPriority = false
      await pluginInstance.saveData(storeName, storeConfig)
    }
    syncRecommendationConfig()

    filterHistory = sortHistory((storeConfig as any).filterHistory ?? [])
    storeConfig.filterHistory = filterHistory

    const res = await pluginInstance.kernelApi.lsNotebooks()
    notebooks = (res?.data as any)?.notebooks ?? []
    notebooks = notebooks.filter((notebook) => !notebook.closed)

    if (storeConfig?.notebookId) {
      selectedNotebooks = storeConfig.notebookId.split(",").filter((id) => id.trim() !== "")
    } else if (notebooks.length > 0) {
      selectedNotebooks = notebooks.map((n) => n.id)
      storeConfig.notebookId = selectedNotebooks.join(",")
      await pluginInstance.saveData(storeName, storeConfig)
    }

    if (Array.isArray(storeConfig.tags)) {
      selectedTags = [...storeConfig.tags]
    } else if (typeof storeConfig.tags === "string") {
      selectedTags = storeConfig.tags.split(",").map((t) => t.trim()).filter(Boolean)
      storeConfig.tags = selectedTags
      await pluginInstance.saveData(storeName, storeConfig)
    }

    filterMode = storeConfig.filterMode ?? FilterMode.Notebook
    rootId = storeConfig.rootId ?? ""
    selectedDocTitle = storeConfig.rootDocTitle ?? ""
    sqlQuery = storeConfig.sqlQuery ?? ""

    if (storeConfig.reviewMode === ReviewMode.Incremental) {
      await ensureReviewer()
      const savedDocId = (storeConfig as any).currentRndId
      if (savedDocId) {
        const blockResult = await pluginInstance.kernelApi.getBlockByID(savedDocId)
        if (blockResult) {
          currentRndId = savedDocId
          currentRoamingDocTitle = resolveDocTitleFromBlock(blockResult, savedDocId)
          await refreshCurrentDocPriority()
          await refreshPriorityBarPoints()
        } else {
          ;(storeConfig as any).currentRndId = undefined
          await pluginInstance.saveData(storeName, storeConfig)
        }
      }
    }
    await loadFilterHistory()
    await loadSqlExamples()
    await refreshRecommendations()
    await refreshFilteredDocCount()
    const reviewer = await ensureReviewer()
    visitedDocCount = await reviewer.getVisitedCount(storeConfig)
    remainingDocCount = Math.max(filteredDocCount - visitedDocCount, 0)
  })

  onDestroy(() => {
    if (feedbackTracker) {
      void feedbackTracker.settleCurrentSession({
        enableAutoEvolution: storeConfig?.enableAutoLifecycleEvolution !== false,
      })
    }
    workspaceWordCountDestroyed = true
    workspaceWordCountQueued = false
    if (workspaceWordCountTimer) {
      clearTimeout(workspaceWordCountTimer)
      workspaceWordCountTimer = null
    }
    if (workspaceWordCountInterval) {
      clearInterval(workspaceWordCountInterval)
      workspaceWordCountInterval = null
    }
    pluginInstance.eventBus.off("ws-main", handleWorkspaceWordCountEvent)
    document.removeEventListener("visibilitychange", handleWorkspaceVisibilityChange)
    window.removeEventListener("focus", handleWorkspaceFocus)
  })
</script>

<div class="plugin-sidebar">
  <div class="sidebar-header">
    <div class="title-group">
      <div class="title">{pluginInstance.i18n.sidebarTitle || "漫游面板"}</div>
    </div>
    <div class="workspace-word-count" aria-label="工作空间总字数">
      <span class="word-count-item" title={`now: ${formatFullWordCount(workspaceWordCount?.now)}`}>
        now: <span class="word-count-value">{formatWorkspaceWordCount(workspaceWordCount?.now, workspaceWordCountInitialLoading)}</span>
      </span>
      <span class="word-count-item" title={`近7天: ${formatFullWordCount(workspaceWordCount?.sevenDayPeak)}`}>
        近7天: <span class="word-count-value">{formatWorkspaceWordCount(workspaceWordCount?.sevenDayPeak, workspaceWordCountInitialLoading)}</span>
      </span>
      <span class="word-count-item" title={`近1月: ${formatFullWordCount(workspaceWordCount?.thirtyDayPeak)}`}>
        近1月: <span class="word-count-value">{formatWorkspaceWordCount(workspaceWordCount?.thirtyDayPeak, workspaceWordCountInitialLoading)}</span>
      </span>
    </div>
    <div class="header-actions">
      <button class="icon-btn" on:click={() => showSettingMenu(pluginInstance)} title={pluginInstance.i18n.setting}>
        {@html icons.iconSetting}
      </button>
    </div>
  </div>

  <div class="tab-bar" style={`grid-template-columns: repeat(${tabs.length}, 1fr);`}>
    {#each tabs as tab, index}
      <button class:selected={activeTab === index} on:click={() => switchTab(index)}>{tab.label}</button>
    {/each}
  </div>

  <div class="tab-panels">
    {#if currentTabKey === "filters"}
    <div class="section filter-section">
      <div class="section-header">
        <div class="section-title filter-section-title" title="将从筛选后的文档范围中漫游">
          筛选文档：{isFilteredDocCountLoading ? "..." : filteredDocCount}
        </div>
        <div class="section-actions">
          <button class="history-button" on:click={() => (showFilterHistory = !showFilterHistory)}>筛选历史</button>
        </div>
        {#if showFilterHistory}
          <div class="filter-history-panel">
              {#if filterHistory.length === 0}
                <div class="empty-message">暂无筛选历史</div>
              {:else}
                {#each filterHistory as item (item.id)}
                  <div class="history-item">
                    <div class="history-main">
                      <button class="history-apply" on:click={() => applyFilterHistoryItem(item)}>
                        <span class="history-mode">{getFilterModeLabel(item.mode)}</span>
                        <span class="history-label">{item.label}</span>
                      </button>
                      <div class="history-actions">
                        <button
                          class="history-pin"
                          class:active-pin={item.pinned}
                          title={item.pinned ? "取消钉住" : "钉住记录"}
                          on:click={() => togglePinHistory(item.id)}
                        >
                          {item.pinned ? "📌" : "📍"}
                        </button>
                        <button
                          class="history-delete"
                          title="删除记录"
                          on:click={() => deleteHistoryEntry(item.id)}
                        >
                          🗑
                        </button>
                      </div>
                    </div>
                  </div>
                {/each}
              {/if}
            </div>
          {/if}
        </div>

        <div class="filter-row filter-main-row">
          <div class="filter-mode-block">
            <select bind:value={filterMode} class="filter-select" on:change={onFilterModeChange}>
              <option value={FilterMode.Notebook}>笔记本</option>
              <option value={FilterMode.Root}>根文档</option>
              <option value={FilterMode.Tag}>标签</option>
              <option value={FilterMode.SQL}>SQL 查询</option>
            </select>
          </div>

          <div class="filter-content-block">
            {#if filterMode === FilterMode.Notebook}
              <div class="selector-wrapper">
                <button class="filter-button" on:click={() => (showNotebookSelector = !showNotebookSelector)}>
                  {#if selectedNotebooks.length === 0}
                    笔记本：请选择
                  {:else if selectedNotebooks.length === 1}
                    {getNotebookName(selectedNotebooks[0])}
                  {:else}
                    已选{selectedNotebooks.length}个笔记本
                  {/if}
                </button>
                {#if showNotebookSelector}
                  <div class="dropdown-list">
                    {#each notebooks as notebook (notebook.id)}
                      <label class="dropdown-item">
                        <input type="checkbox" checked={selectedNotebooks.includes(notebook.id)} on:change={() => toggleNotebook(notebook.id)} />
                        {notebook.name}
                      </label>
                    {/each}
                    <div class="confirm-buttons">
                      <button class="confirm-btn" on:click={() => { showNotebookSelector = false; onNotebookChange(); }}>确定</button>
                    </div>
                  </div>
                {/if}
              </div>
            {:else if filterMode === FilterMode.Root}
              <button class="filter-button" on:click={startDocumentSelection}>{currentDocTitle}</button>
            {:else if filterMode === FilterMode.Tag}
              <div class="selector-wrapper">
                <button class="filter-button" on:click={() => { showTagDropdown = !showTagDropdown; loadAvailableTags(); }}>
                  {#if selectedTags.length === 0}
                    请选择标签
                  {:else if selectedTags.length === 1}
                    {selectedTags[0]}
                  {:else}
                    已选{selectedTags.length}个标签
                  {/if}
                </button>
                {#if showTagDropdown && !isTagsLoading}
                  <div class="dropdown-list">
                    {#if availableTags.length === 0}
                      <div class="empty-message">没有找到标签</div>
                  {:else}
                    {#each availableTags as tag}
                      <label class="dropdown-item">
                        <input type="checkbox" checked={selectedTags.includes(tag)} on:change={() => toggleTag(tag)} />
                        #{tag}
                      </label>
                    {/each}
                  {/if}
                  <div class="confirm-buttons">
                    <button class="confirm-btn" on:click={clearAllTags}>清空</button>
                    <button class="confirm-btn" on:click={confirmTagSelection}>确定</button>
                  </div>
                </div>
              {/if}
              {#if isTagsLoading}
                <div class="loading-message">加载标签...</div>
              {/if}
            </div>
            {:else if filterMode === FilterMode.SQL}
              <div class="sql-filter-wrapper">
                <label class="filter-label" for="sql-input">SQL 查询</label>
                <textarea
                  id="sql-input"
                  class="filter-sql"
                  bind:value={sqlQuery}
                  rows="4"
                  placeholder="例如：SELECT id FROM blocks WHERE type = 'd' AND content IS NOT NULL AND content != ''"
                ></textarea>
                <div class="toolbar-row">
                  <button class="secondary-button" on:click={applySqlQuery}>应用筛选</button>
                  <button class="secondary-button" on:click={() => (showSqlExamples = !showSqlExamples)}>
                    {showSqlExamples ? "收起语句库" : "查看语句库"}
                  </button>
                </div>
                {#if showSqlExamples}
                  <div class="sql-examples-block">
                    <div class="sql-example-tip">
                      <strong>💡 使用提示：</strong>
                      <ul>
                        <li>确保SQL返回的字段名是 <code>id</code>（文档ID）</li>
                        <li>可以组合多个条件创建复杂的筛选逻辑</li>
                        <li>点击 📋 按钮可快速复制SQL语句到剪贴板</li>
                      </ul>
                    </div>
                    {#each sqlExamples as example, idx}
                      <div class="sql-example-item">
                        <div class="sql-example-header">
                          <strong>{example.title}</strong>
                          <div class="sql-example-actions">
                            <button class="copy-btn" title="??" on:click={() => copySqlExample(example.sql)}>??</button>
                            <button class="copy-btn danger" title="??" on:click={() => removeSqlExample(idx)}>??</button>
                          </div>
                        </div>
                        <code>{example.sql}</code>
                      </div>
                    {/each}
                    <div class="sql-example-add">
                      <input
                        class="b3-text-field"
                        placeholder="?SQL??"
                        bind:value={newSqlTitle}
                      />
                      <textarea
                        class="filter-sql"
                        placeholder="?SQL??"
                        rows="2"
                        bind:value={newSqlBody}
                      ></textarea>
                      <button class="secondary-button" on:click={addSqlExample}>??????</button>
                    </div>
                  </div>
                {/if}
              </div>
            {/if}
          </div>
        </div>
      </div>

      <div class="section">
        {#if currentRndId && pr}
          <MetricsPanel
            pluginInstance={pluginInstance}
            docId={currentRndId}
            reviewer={pr}
            totalPriority={currentDocPriority}
            roamingDocTitle={currentRoamingDocTitle}
            roamingMode={currentRoamingMode}
            roamingProbability={currentRoamingProbability}
            visitedDocCount={visitedDocCount}
            remainingDocCount={remainingDocCount}
            on:priorityChange={handlePanelPriorityChange}
            on:quickFeedback={handlePanelQuickFeedback}
          />
        {:else if priorityInfoLoading}
          <div class="placeholder">正在加载文档优先级...</div>
        {:else}
          <div class="placeholder">点击下方“继续漫游”后，将显示当前文档优先级与漫游信息。</div>
        {/if}

        {#if graduationHint}
          <div class="graduation-hint-bar">
            <span class="graduation-hint-text">✨ {graduationHint.reason}，建议更新状态：</span>
            <div class="graduation-hint-actions">
              <button class="secondary-button mini-chip-btn" on:click={() => applyGraduationAction("evergreen")}>常青查阅</button>
              <button class="secondary-button mini-chip-btn" on:click={() => applyGraduationAction("done")}>归档移出</button>
              <button class="secondary-button mini-chip-btn" on:click={() => applyGraduationAction("dismiss")}>暂不</button>
            </div>
          </div>
        {/if}

        {#if rippleProposals.length > 0}
          <div class="graduation-hint-bar">
            <span class="graduation-hint-text">🌊 {rippleHintText}</span>
            <div class="graduation-hint-actions">
              <button class="secondary-button mini-chip-btn" on:click={openRipplePreviewDialog}>预览联动</button>
              <button class="secondary-button mini-chip-btn" on:click={() => { rippleProposals = []; rippleHintText = ""; }}>忽略</button>
            </div>
          </div>
        {/if}
      </div>

      <div class="action-section">
        <div class="workbench-tools-row">
          <button class="tool-chip-btn" on:click={openPairwiseTriageModal} title="A/B 相对对比，快速拉开全库优先级梯度">⚡ 闪电理货</button>
          <button class="tool-chip-btn" on:click={openAIStudioModal} title="阅读北极星 / Embedding主题聚类 / LLM锦标赛 / 自然语言批量调权">🤖 AI 工作室</button>
          <button class="tool-chip-btn" on:click={triggerStructuralPriorInit} disabled={priorInitLoading} title="按目录、标签与双链为默认 5.0 文档生成先验初始分（先预览再确认）">
            {priorInitLoading ? "计算中..." : "🕸️ 先验"}
          </button>
          <button class="tool-chip-btn" on:click={openUndoHistoryDialog} title="查看最近批量操作（优先级与目录移动）并支持一键撤销">↩️ 撤销</button>
        </div>
        <div class="governance-tools-row">
          <button class="tool-chip-btn" on:click={openTaxonomyFilingModal} title="迭代式人机协同目录树归类：AI试分 -> 三态审核 -> 自动学习规则 -> 逐轮越分越准">📂 目录树归类</button>
          <button class="tool-chip-btn" on:click={openDocMergeModal} title="发现相似文档与碎片小文档：用户审定先后与标题，原生块移动零断链合并">🧩 相似/小文档合并</button>
        </div>
        <div class="governance-tools-row">
          <button
            class="tool-chip-btn"
            on:click={() => pluginInstance.openVibeLearningTab()}
            title="打开全尺寸 Vibe Learning 工作台：主题推荐、块级溯源边讲边画、闭卷复述与思维模型"
          >
            🧠 Vibe 学习
          </button>
          <button
            class="tool-chip-btn"
            on:click={() => pluginInstance.openLearnerSkillModal()}
            title="维护进化型个人学习 Skill：知/未知边界、想学/不想学、掌握深度契约（L1-L4）"
          >
            🧬 学习 Skill
          </button>
          <button
            class="tool-chip-btn"
            on:click={async () => {
              if (!currentRndId) {
                showMessage("请先漫游或打开一篇文档", 2500, "info")
                return
              }
              try {
                const md = await pluginInstance.kernelApi.getDocMarkdown(currentRndId)
                pluginInstance.openSummarizePopover({
                  sourceText: md,
                  title: currentRoamingDocTitle,
                  docId: currentRndId,
                  isFullDoc: true,
                })
              } catch (err) {
                showMessage("读取文档内容失败", 3000, "error")
              }
            }}
            title="极速流式总结当前文档，并自动回填语义摘要缓存"
          >
            ✨ 总结本文
          </button>
          <button
            class="tool-chip-btn"
            on:click={async () => {
              let docIds = currentRndId ? [currentRndId] : []
              let label = currentRndId ? `当前文档：《${currentRoamingDocTitle}》` : "当前筛选范围"
              if (docIds.length === 0) {
                try {
                  const reviewer = await ensureReviewer()
                  const cond = reviewer.buildFilterCondition(storeConfig)
                  const scopeDocs = await pluginInstance.docRepository.listDocsExtended({
                    filterCondition: cond,
                    excludeDone: true,
                  })
                  docIds = scopeDocs
                    .sort((a, b) => b.priority - a.priority)
                    .slice(0, 8)
                    .map((d) => d.id)
                  label = `当前筛选域高优前 ${docIds.length} 篇文档`
                } catch {
                  // Fallback
                }
              }
              pluginInstance.openFlashcardStudio({
                scopeLabel: label,
                sourceDocIds: docIds,
                topicTitle: currentRoamingDocTitle !== "-" ? currentRoamingDocTitle : "知识库精选",
              })
            }}
            title="AI 抽提原子闪卡 -> 人工审核编辑 -> 写入思源原生 Riff 卡包（支持当前文档或筛选域）"
          >
            🃏 制作闪卡
          </button>
        </div>
        <div class="preset-bar" title="切换当前漫游与推荐心态">
          {#each ROAM_PRESET_LIST as preset}
            <button
              class="preset-pill"
              class:active={roamPreset === preset.id}
              title={preset.description}
              on:click={() => selectRoamPreset(preset.id)}
            >
              <span>{preset.icon}</span>
              <span>{preset.label}</span>
            </button>
          {/each}
        </div>
        <div class="temperature-row" title="探索度越低越偏向最高分文档，越高越倾向发散漫游">
          <span class="temperature-label">随机探索度</span>
          <input
            type="range"
            min="0.05"
            max="1.5"
            step="0.05"
            bind:value={roamTemperature}
            on:change={onRoamTemperatureChange}
            class="temperature-slider"
          />
          <span class="temperature-val">{roamTemperature.toFixed(2)}</span>
        </div>
        <div class="action-buttons-row">
          <button class="primary-button" on:click={doIncrementalRandomDoc} disabled={isLoading || activeDocActionLoading}>
          {#if isLoading}
            <span class="loading-spinner"></span> 漫游中...
          {:else}
            继续漫游
          {/if}
          </button>
          <button
            class="secondary-button current-doc-metrics-button"
            on:click={showMetricsForCurrentActiveDoc}
            disabled={isLoading || activeDocActionLoading}
          >
            {#if activeDocActionLoading}
              <span class="loading-spinner"></span> 加载中...
            {:else}
              漫游当前打开的文档
            {/if}
          </button>
        </div>
      </div>

      <div class="section recommendation-section">
        <div class="toolbar-row recommendation-toolbar">
          <h4 class="recommendation-heading">智能推荐</h4>
          {#if autoAlignRecommendationPriority}
            <span class="recommend-auto-tip">已开启自动优先级对齐</span>
          {/if}
          {#if !autoAlignRecommendationPriority}
            <div class="align-actions">
              <button
                class="secondary-button recommend-action-button align-btn"
                on:click={() => alignRecommendationPriorities()}
                disabled={recommendLoading || aligningRecommendationPriority || recommendations.length === 0}
              >
                {aligningRecommendationPriority ? "对齐中..." : "优先级对齐"}
              </button>
              <button
                class="secondary-button recommend-action-button help-btn"
                on:click={showPriorityAlignHelp}
                title="优先级对齐说明"
              >
                ?
              </button>
            </div>
          {/if}
          <button
            class="secondary-button recommend-action-button refresh-btn"
            on:click={refreshRecommendations}
            disabled={recommendLoading}
          >
            {recommendLoading ? "生成中..." : "刷新推荐"}
          </button>
        </div>
        {#if recommendLoading}
          <div class="placeholder">正在计算相似文档...</div>
        {:else if recommendations.length === 0}
          <div class="placeholder">{recommendError || "暂无推荐，请多漫游几篇试试"}</div>
        {:else}
          <ul class="recommend-list">
            {#each recommendations as item}
              <li>
                <div class="recommend-main">
                  <span
                    class="recommend-title"
                    role="button"
                    tabindex="0"
                    on:click={() => openRecommendationDoc(item.id, item)}
                    on:keydown={(e) => e.key === "Enter" && openRecommendationDoc(item.id, item)}
                  >
                    {item.title}
                  </span>
                  <span class="recommend-score">{(item.score * 100).toFixed(1)}%</span>
                </div>
                {#if item.chips && item.chips.length > 0}
                  <div class="recommend-chips">
                    {#each item.chips as chip}
                      <span class="recommend-chip chip-{chip.type}">{chip.label}</span>
                    {/each}
                  </div>
                {/if}
                <div class="recommend-sub">
                  <span>基准 {item.anchors.length} 篇</span>
                  <span class="recommend-id">{item.id.slice(0, 6)}...</span>
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {:else if currentTabKey === "chart"}
      <div class="section">
        <div class="section-title">优先级点状图（竖向）</div>
        {#if priorityBarPoints.length === 0}
          <div class="placeholder">暂无数据，先执行一次漫游或刷新。</div>
        {:else}
          <PriorityBarChart
            points={priorityBarPoints}
            currentId={currentRndId}
            minPriority={priorityBarMin}
            maxPriority={priorityBarMax}
            height={320}
            orientation="vertical"
            on:dragging={handlePriorityBarDragging}
            on:change={handlePriorityBarChange}
            on:openDocument={handleOpenDocument}
          />
        {/if}
        <div class="toolbar-row">
          <button class="secondary-button" on:click={refreshPriorityBarPoints}>刷新点图</button>
        </div>
      </div>
    {:else if currentTabKey === "priority"}
      <div class="section">
        <div class="section-title">优先级排序表</div>
        <div class="toolbar-row">
          <button class="secondary-button align-style-button align-btn" on:click={loadPriorityList} disabled={priorityLoading}>
            {priorityLoading ? "加载中..." : "刷新列表"}
          </button>
        </div>
        {#if priorityLoading}
          <div class="placeholder">正在加载优先级数据...</div>
        {:else if priorityList.length === 0}
          <div class="placeholder">暂无优先级数据。</div>
        {:else}
          <ul class="priority-list">
            {#each priorityList as doc, index}
              <li
                draggable="true"
                class:dragging={draggedIndex === index}
                class:drag-over={dragOverIndex === index}
                on:dragstart={(e) => handleDragStart(e, doc, index)}
                on:dragover={(e) => handleDragOver(e, index)}
                on:dragleave={handleDragLeave}
                on:drop={(e) => handleDrop(e, index)}
              >
                <div class="priority-main">
                  <span
                    class="priority-title"
                    role="button"
                    tabindex="0"
                    on:click={() => openDoc(doc.id)}
                    on:keydown={(e) => e.key === "Enter" && openDoc(doc.id)}
                  >{doc.title}</span>
                  <span class="priority-id">{doc.id.slice(0, 6)}...</span>
                </div>
                <div class="priority-controls">
                  <button class="priority-btn align-style-button align-btn compact" on:click={() => decreasePriorityInList(doc.id)}>-</button>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    max="10"
                    value={doc.priority}
                    on:change={(e) => handlePriorityInputInList(doc.id, readNumberInput(e))}
                  />
                  <button class="priority-btn align-style-button align-btn compact" on:click={() => increasePriorityInList(doc.id)}>+</button>
                  <span class="visited-flag">{doc.visited ? "✓" : "·"}</span>
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {:else if currentTabKey === "visited"}
      <div class="section">
        <div class="section-title">已漫游文档</div>
        <div class="toolbar-row">
          <button class="secondary-button align-style-button align-btn" on:click={loadVisitedDocs} disabled={visitedLoading}>刷新</button>
          <button class="secondary-button danger align-style-button" on:click={resetVisitedAndRefresh}>重置记录</button>
        </div>
        {#if visitedLoading}
          <div class="placeholder">加载中...</div>
        {:else if visitedDocs.length === 0}
          <div class="placeholder">暂无已漫游文档</div>
        {:else}
          <ul class="visited-list">
            {#each visitedDocs as doc}
              <li>
                <span
                  class="visited-title"
                  role="button"
                  tabindex="0"
                  on:click={() => openDoc(doc.id)}
                  on:keydown={(e) => e.key === "Enter" && openDoc(doc.id)}
                >{doc.content || "(无标题)"}</span>
                <small>{formatRoamingTime(doc.lastTime)}</small>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {:else if currentTabKey === "roamingCount"}
      <div class="section">
        <div class="section-title">漫游次数排序表</div>
        <div class="toolbar-row">
          <button class="secondary-button align-style-button align-btn" on:click={loadRoamingCountList} disabled={roamingCountLoading}>
            {roamingCountLoading ? "加载中..." : "刷新列表"}
          </button>
        </div>
        {#if roamingCountLoading}
          <div class="placeholder">正在加载漫游次数...</div>
        {:else if roamingCountList.length === 0}
          <div class="placeholder">暂无漫游次数数据</div>
        {:else}
          <ul class="roaming-count-list">
            {#each roamingCountList as doc}
              <li>
                <div class="roaming-row">
                  <div class="roaming-main">
                    <span
                      class="roaming-title"
                      role="button"
                      tabindex="0"
                      on:click={() => openDoc(doc.id)}
                      on:keydown={(e) => e.key === "Enter" && openDoc(doc.id)}
                    >{doc.title}</span>
                    <span class="roaming-id">{doc.id.slice(0, 6)}...</span>
                  </div>
                  <div class="roaming-actions">
                    <span class="roaming-count">漫游 {doc.roamingCount} 次</span>
                    <button class="secondary-button danger align-style-button compact" on:click={() => resetRoamingCountForDoc(doc.id)}>清0</button>
                  </div>
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}
  </div>

  {#if showDocSelector}
    <div class="overlay" role="button" tabindex="0" on:click={() => (showDocSelector = false)} on:keydown={(e) => e.key === "Escape" && (showDocSelector = false)}>
      <div class="tree-selector" role="none" on:click|stopPropagation on:keydown|stopPropagation>
        <div class="tree-header">
          <h3>选择根文档</h3>
          <button class="close-btn" on:click={() => (showDocSelector = false)}>×</button>
        </div>
        <div class="tree-body">
          {#if currentLevel === "notebooks"}
            <div class="tree-title">选择笔记本</div>
            <div class="tree-content">
              {#each notebooks as notebook}
                <div
                  class="tree-item"
                  role="button"
                  tabindex="0"
                  on:click={() => selectNotebookForDoc(notebook)}
                  on:keydown={(e) => e.key === "Enter" && selectNotebookForDoc(notebook)}
                >{notebook.name}</div>
              {/each}
            </div>
          {:else if currentLevel === "docs"}
            <div class="tree-toolbar">
              <button class="link-btn" on:click={backToNotebookSelection}>返回</button>
              <button class="link-btn" on:click={switchToManualInput}>输入ID</button>
            </div>
            <div class="tree-content">
              {#if isDocsLoading}
                <div class="placeholder">加载中...</div>
              {:else if rootDocsList.length === 0}
                <div class="placeholder">该笔记本下没有根文档</div>
              {:else}
                {#each rootDocsList as doc}
                  <div class="tree-item">
                    <span>{doc.title}</span>
                    <div class="tree-actions">
                      <button class="link-btn" on:click={() => exploreDocument(doc.id, doc.title)}>查看子文档</button>
                      <button class="link-btn" on:click={() => selectDocument(doc.id, doc.title)}>选择</button>
                    </div>
                  </div>
                {/each}
              {/if}
            </div>
          {:else}
            <div class="tree-toolbar">
              <button class="link-btn" on:click={backToPreviousLevel}>返回</button>
              <button class="link-btn" on:click={switchToManualInput}>输入ID</button>
            </div>
            <div class="tree-content">
              {#if isDocsLoading}
                <div class="placeholder">加载中...</div>
              {:else if childDocsList.length === 0}
                <div class="placeholder">该文档下没有子文档</div>
              {:else}
                {#each childDocsList as doc}
                  <div class="tree-item">
                    <span>{doc.title}</span>
                    <div class="tree-actions">
                      <button class="link-btn" on:click={() => exploreDocument(doc.id, doc.title)}>查看子文档</button>
                      <button class="link-btn" on:click={() => selectDocument(doc.id, doc.title)}>选择</button>
                    </div>
                  </div>
                {/each}
              {/if}
            </div>
          {/if}
        </div>
      </div>
    </div>
  {/if}

  {#if showManualInput}
    <div class="overlay" role="button" tabindex="0" on:click={cancelManualInput} on:keydown={(e) => e.key === "Escape" && cancelManualInput()}>
      <div class="manual-input" role="none" on:click|stopPropagation on:keydown|stopPropagation>
        <div class="tree-header">
          <h3>手动输入文档ID</h3>
          <button class="close-btn" on:click={cancelManualInput}>×</button>
        </div>
        <div class="manual-body">
          <label for="manual-id-input">文档ID</label>
          <input
            id="manual-id-input"
            type="text"
            class="b3-text-field"
            bind:value={manualInputId}
            placeholder="请输入文档ID"
            on:keydown={(e) => e.key === "Enter" && confirmManualInput()}
          />
          <div class="manual-actions">
            <button class="secondary-button" on:click={cancelManualInput}>取消</button>
            <button class="primary-button" on:click={confirmManualInput}>确定</button>
          </div>
        </div>
      </div>
    </div>
  {/if}
</div>

<style>
  .plugin-sidebar {
    display: flex;
    flex-direction: column;
    height: 100%;
    container-type: inline-size;
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-surface);
  }

  .sidebar-header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 6px;
    padding: 12px 16px;
    border-bottom: 1px solid var(--b3-theme-border);
    flex-shrink: 0;
  }

  .title-group {
    display: flex;
    flex: 0 1 auto;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .title {
    overflow: hidden;
    font-size: 16px;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .workspace-word-count {
    display: flex;
    flex: 1;
    flex-wrap: wrap;
    justify-content: flex-end;
    align-items: center;
    gap: 2px 8px;
    min-width: 0;
    color: var(--b3-theme-on-surface-light, var(--b3-theme-on-surface));
    font-size: 11px;
    line-height: 1.4;
  }

  .word-count-item {
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .word-count-value {
    color: var(--b3-theme-on-surface);
    font-weight: 500;
  }

  .subtitle {
    font-size: 12px;
    color: var(--b3-theme-on-surface);
  }

  .header-actions {
    display: flex;
    flex-shrink: 0;
    gap: 8px;
  }

  @container (max-width: 460px) {
    .workspace-word-count {
      flex-basis: 100%;
      order: 3;
    }

    .header-actions {
      margin-left: auto;
    }
  }

  .icon-btn {
    border: 1px solid var(--b3-theme-border);
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-surface);
    border-radius: 4px;
    padding: 6px 8px;
    cursor: pointer;
  }

  .tab-bar {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(0, 1fr));
    border-bottom: 1px solid var(--b3-theme-border);
    flex-shrink: 0;
  }

  .tab-bar button {
    background: var(--b3-theme-surface);
    border: none;
    padding: 10px 0;
    cursor: pointer;
    font-size: 13px;
    border-right: 1px solid var(--b3-theme-border);
    color: var(--b3-theme-on-surface);
  }

  .tab-bar button:last-child {
    border-right: none;
  }

  .tab-bar button.selected {
    color: var(--b3-theme-on-primary);
    font-weight: 600;
    background: var(--b3-theme-primary);
  }

  .tab-panels {
    flex: 1;
    overflow-y: auto;
    padding: 12px 16px 16px 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .section {
    border: 1px solid var(--b3-theme-border);
    border-radius: 8px;
    padding: 12px;
    background: var(--b3-theme-surface);
  }
  .filter-section {
    border: 1px solid var(--b3-theme-primary-lightest, var(--b3-theme-border));
    background: linear-gradient(180deg, var(--b3-theme-background) 0%, var(--b3-theme-surface) 100%);
    box-shadow: 0 1px 6px rgba(0, 0, 0, 0.06);
    position: relative;
    overflow: visible;
    margin: 0 auto;
    width: 100%;
    box-sizing: border-box;
  }

  .section-title {
    font-weight: 600;
    margin-bottom: 8px;
    font-size: 14px;
  }

  .section-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 10px;
  }

  .section-header .section-title {
    margin: 0;
  }

  .section-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .filter-row {
    position: relative;
    border: 1px solid var(--b3-theme-border);
    border-radius: 8px;
    padding: 10px 12px;
    background: var(--b3-theme-surface);
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 12px;
    align-items: flex-start;
    margin-bottom: 0;
    width: 100%;
    box-sizing: border-box;
  }

  .filter-main-row {
    margin-bottom: 0;
  }

  .filter-label {
    font-size: 13px;
    margin-right: 8px;
    color: var(--b3-theme-on-surface);
  }

  .filter-mode-block {
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 8px;
  }

  .filter-content-block {
    min-width: 0;
    width: 100%;
  }

  .filter-content-block {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }

  .filter-select {
    width: auto;
    min-width: 108px;
    max-width: 132px;
    padding: 6px 8px;
    font-size: 13px;
    border: 1px solid var(--b3-theme-primary-lightest, var(--b3-theme-border));
    border-radius: 6px;
    background: var(--b3-theme-background);
    color: var(--b3-theme-on-surface);
  }
  @media (max-width: 900px) {
    .filter-select {
      width: 100%;
      min-width: 0;
      max-width: 100%;
    }
  }

  .filter-section-title {
    font-size: 14px;
    font-weight: 600;
    color: var(--b3-theme-on-surface);
  }

  .history-button {
    border: 1px solid var(--b3-theme-border);
    background: var(--b3-theme-background);
    color: var(--b3-theme-on-surface);
    border-radius: 6px;
    padding: 6px 10px;
    cursor: pointer;
    font-size: 12px;
  }

  .history-button:hover {
    border-color: var(--b3-theme-primary);
    color: var(--b3-theme-primary);
  }

  .filter-history-panel {
    position: absolute;
    top: 46px;
    right: 10px;
    width: min(420px, 100%);
    max-height: 320px;
    overflow-y: auto;
    background: var(--b3-theme-background);
    border: 1px solid var(--b3-theme-border);
    border-radius: 10px;
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.14);
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    z-index: 15;
  }

  .history-item {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px;
    border: 1px solid var(--b3-theme-border);
    border-radius: 8px;
    background: var(--b3-theme-surface);
  }

  .history-main {
    width: 100%;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }

  .history-apply {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    background: transparent;
    border: none;
    cursor: pointer;
    color: var(--b3-theme-on-surface);
    text-align: left;
  }

  .history-actions {
    display: flex;
    gap: 6px;
    align-items: center;
    white-space: nowrap;
  }

  .history-mode {
    font-size: 12px;
    padding: 2px 8px;
    background: var(--b3-theme-primary-lightest, var(--b3-theme-background));
    border-radius: 999px;
    color: var(--b3-theme-on-surface);
  }

  .history-label {
    font-size: 13px;
    color: var(--b3-theme-on-surface);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    width: 100%;
  }

  .history-pin {
    border: 1px solid var(--b3-theme-border);
    background: var(--b3-theme-background);
    color: var(--b3-theme-on-surface);
    border-radius: 8px;
    padding: 6px 8px;
    cursor: pointer;
    min-width: 40px;
  }

  .history-delete {
    border: 1px solid var(--b3-theme-border);
    background: var(--b3-theme-background);
    color: var(--b3-theme-error);
    border-radius: 8px;
    padding: 6px 8px;
    cursor: pointer;
    min-width: 40px;
  }

  .history-pin.active-pin {
    border-color: var(--b3-theme-primary);
    color: var(--b3-theme-primary);
    background: var(--b3-theme-primary-lightest, var(--b3-theme-background));
  }

  .sql-filter-wrapper {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .filter-sql {
    width: 100%;
    box-sizing: border-box;
    margin-top: 4px;
    padding: 8px 10px;
    font-size: 13px;
    border: 1px solid var(--b3-theme-border);
    border-radius: 6px;
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-surface);
    resize: vertical;
  }

  .sql-examples-block {
    margin-top: 8px;
    padding: 8px;
    border: 1px solid var(--b3-theme-border);
    border-radius: 6px;
    background: var(--b3-theme-surface);
    display: flex;
    flex-direction: column;
    gap: 8px;
    color: var(--b3-theme-on-surface);
  }

  .sql-example-item {
    border: 1px solid var(--b3-theme-border);
    border-radius: 6px;
    padding: 8px;
    background: var(--b3-theme-background);
  }

  .sql-example-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 4px;
    font-size: 13px;
  }

  .sql-example-actions {
    display: flex;
    gap: 6px;
  }

  .sql-example-item code {
    display: block;
    background: var(--b3-theme-surface);
    border: 1px solid var(--b3-theme-border);
    border-radius: 4px;
    padding: 6px;
    font-family: monospace;
    font-size: 12px;
    color: var(--b3-theme-on-surface);
    white-space: pre-wrap;
    word-break: break-all;
  }

  .copy-btn {
    border: 1px solid var(--b3-theme-border);
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-surface);
    border-radius: 4px;
    padding: 2px 6px;
    cursor: pointer;
  }

  .copy-btn.danger {
    color: var(--b3-theme-error);
  }

  .sql-example-tip {
    font-size: 12px;
    color: var(--b3-theme-on-surface);
  }

  .sql-example-tip ul {
    padding-left: 16px;
    margin: 4px 0 0 0;
  }

  .sql-example-add {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 8px;
  }

  .selector-wrapper {
    position: relative;
  }

  .filter-button {
    width: 100%;
    padding: 8px 10px;
    font-size: 13px;
    color: var(--b3-theme-on-surface);
    border: 1px solid var(--b3-theme-primary-lightest, var(--b3-theme-border));
    background: linear-gradient(180deg, var(--b3-theme-background) 0%, var(--b3-theme-surface) 100%);
    border-radius: 6px;
    text-align: left;
    cursor: pointer;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.06);
    transition: border-color 0.2s ease, box-shadow 0.2s ease, background 0.2s ease;
  }

  .filter-button:hover {
    border-color: var(--b3-theme-primary);
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.08);
    background: var(--b3-theme-surface);
  }

  .dropdown-list {
    position: absolute;
    top: 100%;
    left: 0;
    right: 0;
    background: var(--b3-theme-background);
    border: 1px solid var(--b3-theme-primary-lightest, var(--b3-theme-border));
    border-radius: 8px;
    box-shadow: 0 8px 18px rgba(0, 0, 0, 0.12);
    z-index: 10;
    max-height: 240px;
    overflow-y: auto;
    color: var(--b3-theme-on-surface);
    display: flex;
    flex-direction: column;
  }

  .dropdown-item {
    display: flex;
    align-items: center;
    padding: 8px 12px;
    font-size: 13px;
    gap: 8px;
    color: var(--b3-theme-on-surface);
  }

  .dropdown-item:hover {
    background: var(--b3-theme-hover);
  }

  .confirm-buttons {
    position: sticky;
    bottom: 0;
    display: flex;
    gap: 8px;
    padding: 8px;
    border-top: 1px solid var(--b3-theme-border);
    background: linear-gradient(180deg, rgba(255, 255, 255, 0), var(--b3-theme-surface));
    margin-top: auto;
  }

  .confirm-btn {
    flex: 1;
    padding: 6px 10px;
    border: 1px solid var(--b3-theme-border);
    background: var(--b3-theme-background);
    border-radius: 4px;
    cursor: pointer;
    color: var(--b3-theme-on-surface);
  }

  .action-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .action-buttons-row {
    display: flex;
    gap: 8px;
    align-items: stretch;
  }

  .action-buttons-row .primary-button,
  .action-buttons-row .secondary-button {
    width: auto;
    flex: 1;
  }

  .current-doc-metrics-button {
    font-size: 13px;
    line-height: 1.3;
    text-align: center;
  }

  .primary-button {
    width: 100%;
    padding: 10px 16px;
    border: none;
    border-radius: 6px;
    background: var(--b3-theme-primary);
    color: var(--b3-theme-on-primary);
    font-size: 14px;
    cursor: pointer;
  }

  .primary-button:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .secondary-button {
    flex: 1;
    padding: 8px 12px;
    border: 1px solid var(--b3-theme-border);
    border-radius: 6px;
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-surface);
    cursor: pointer;
  }

  .secondary-button.danger {
    color: var(--b3-theme-error);
    border-color: var(--b3-theme-error);
  }

  .loading-spinner {
    display: inline-block;
    width: 12px;
    height: 12px;
    border: 2px solid currentColor;
    border-top-color: transparent;
    border-radius: 50%;
    animation: spin 0.6s linear infinite;
    margin-right: 6px;
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  .placeholder {
    padding: 8px 10px;
    color: var(--b3-theme-on-surface);
    opacity: 0.7;
    font-size: 13px;
  }

  .toolbar-row {
    display: flex;
    gap: 8px;
    margin: 8px 0;
    align-items: center;
  }

  .recommendation-toolbar {
    flex-wrap: wrap;
    justify-content: space-between;
  }

  .align-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .recommend-auto-tip {
    font-size: 12px;
    color: var(--b3-theme-on-surface-light);
  }

  .recommendation-heading {
    margin: 0;
    font-size: 14px;
    color: var(--b3-theme-on-surface);
    font-weight: 600;
    flex: 1 1 auto;
  }

  .recommend-action-button,
  .align-style-button {
    flex: 0 0 auto;
    display: flex;
    justify-content: center;
    align-items: center;
    border: 1px solid color-mix(in srgb, var(--b3-theme-primary) 60%, transparent);
    color: var(--b3-theme-primary);
    font-weight: 600;
    letter-spacing: 0.3px;
    min-height: 40px;
    box-shadow: 0 4px 12px color-mix(in srgb, var(--b3-theme-primary) 18%, transparent);
    transition: transform 0.2s ease, box-shadow 0.2s ease, filter 0.2s ease, color 0.2s ease, background 0.2s ease;
    background: var(--b3-theme-primary-lightest, var(--b3-theme-surface));
    border-radius: 8px;
  }

  .recommend-action-button.align-btn,
  .align-style-button.align-btn {
    background: var(--b3-theme-primary-lightest, var(--b3-theme-surface));
    border-color: var(--b3-theme-primary);
  }

  .recommend-action-button.danger,
  .align-style-button.danger {
    border-color: color-mix(in srgb, var(--b3-theme-error) 80%, transparent);
    color: var(--b3-theme-error);
    background: color-mix(in srgb, var(--b3-theme-error) 15%, var(--b3-theme-surface));
    box-shadow: 0 4px 12px color-mix(in srgb, var(--b3-theme-error) 20%, transparent);
  }

  .recommend-action-button.danger:hover:not(:disabled),
  .align-style-button.danger:hover:not(:disabled) {
    transform: translateY(-1px);
    background: var(--b3-theme-error);
    border-color: var(--b3-theme-error);
    color: var(--b3-theme-on-error, #fff);
    box-shadow: 0 10px 18px color-mix(in srgb, var(--b3-theme-error) 28%, transparent);
  }

  .recommend-action-button.compact,
  .align-style-button.compact {
    min-height: 32px;
    padding: 4px 10px;
    font-size: 13px;
  }

  .recommend-action-button.help-btn {
    width: 36px;
    min-width: 36px;
    padding: 0;
    font-weight: 700;
    background: var(--b3-theme-surface);
  }

  .recommend-action-button.refresh-btn {
    background: var(--b3-theme-primary-lighter, var(--b3-theme-primary-lightest, var(--b3-theme-surface)));
    border-color: var(--b3-theme-primary-light, var(--b3-theme-primary));
  }

  .recommend-action-button:hover:not(:disabled):not(.danger),
  .align-style-button:hover:not(:disabled):not(.danger) {
    transform: translateY(-1px);
    box-shadow: 0 10px 18px color-mix(in srgb, var(--b3-theme-primary) 28%, transparent);
    background: var(--b3-theme-primary);
    color: var(--b3-theme-on-primary, #fff);
  }

  .recommend-action-button:disabled,
  .align-style-button:disabled {
    opacity: 0.6;
    cursor: not-allowed;
    box-shadow: none;
    transform: none;
    color: var(--b3-theme-on-surface-light);
    background: var(--b3-theme-surface);
  }

  .recommend-action-button:focus-visible,
  .align-style-button:focus-visible {
    outline: 2px solid var(--b3-theme-primary);
    outline-offset: 2px;
  }

  .priority-list,
  .visited-list,
  .roaming-count-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0;
    border: 1px solid var(--b3-theme-border);
    border-radius: 8px;
    overflow: hidden;
    background: var(--b3-theme-surface);
  }

  .priority-list li,
  .visited-list li,
  .roaming-count-list li {
    border: none;
    border-bottom: 1px solid var(--b3-theme-border);
    padding: 10px 12px;
    background: var(--b3-theme-surface);
  }

  .priority-list li:last-child,
  .visited-list li:last-child,
  .roaming-count-list li:last-child {
    border-bottom: none;
  }

  .priority-list li.dragging {
    opacity: 0.85;
    background: var(--b3-theme-hover);
  }

  .priority-list li.drag-over {
    box-shadow: inset 0 0 0 1px var(--b3-theme-primary);
  }

  .priority-main {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 6px;
  }

  .priority-title {
    cursor: pointer;
    color: var(--b3-theme-primary);
  }

  .priority-controls {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .priority-controls input {
    width: 70px;
    padding: 4px 6px;
  }

  .priority-btn.align-style-button {
    width: 36px;
    min-width: 36px;
    height: 32px;
    padding: 0;
    font-size: 16px;
    font-weight: 600;
  }

  .visited-title {
    color: var(--b3-theme-primary);
    cursor: pointer;
    display: block;
  }

  .visited-list small {
    color: var(--b3-theme-on-surface);
    opacity: 0.6;
  }

  .roaming-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .roaming-main {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .roaming-title {
    color: var(--b3-theme-primary);
    cursor: pointer;
  }

  .roaming-id {
    color: var(--b3-theme-on-surface);
    opacity: 0.7;
    font-size: 12px;
  }

  .roaming-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .roaming-count {
    font-weight: 600;
  }

  .overlay {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.5);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 999;
  }

  .tree-selector,
  .manual-input {
    width: 520px;
    max-width: 90vw;
    max-height: 80vh;
    background: var(--b3-theme-background);
    border-radius: 8px;
    border: 1px solid var(--b3-theme-border);
    display: flex;
    flex-direction: column;
  }

  .tree-header {
    padding: 12px 16px;
    border-bottom: 1px solid var(--b3-theme-border);
    display: flex;
    justify-content: space-between;
    align-items: center;
  }

  .tree-body {
    padding: 0 0 12px 0;
  }

  .tree-title {
    padding: 12px 16px;
    font-weight: 600;
  }

  .tree-toolbar {
    display: flex;
    justify-content: space-between;
    padding: 12px 16px;
  }

  .tree-content {
    padding: 0 16px 12px 16px;
    max-height: 60vh;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .tree-item {
    padding: 10px 12px;
    border: 1px solid var(--b3-theme-border);
    border-radius: 6px;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }

  .tree-actions {
    display: flex;
    gap: 6px;
  }

  .link-btn {
    background: none;
    border: none;
    color: var(--b3-theme-primary);
    cursor: pointer;
  }

  .close-btn {
    background: none;
    border: none;
    font-size: 18px;
    cursor: pointer;
  }

  .manual-body {
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .manual-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  .recommendation-section {
    margin-top: 8px;
  }

  .recommend-config {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
    margin-bottom: 8px;
  }

  .recommend-config label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
    color: var(--b3-theme-on-surface);
  }

  .recommend-config input {
    width: 100%;
    padding: 6px 8px;
    border: 1px solid var(--b3-theme-border);
    border-radius: 6px;
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-surface);
  }

  .recommend-list {
    list-style: none;
    padding: 0;
    margin: 0;
    border: 1px solid var(--b3-theme-border);
    border-radius: 8px;
    overflow: hidden;
    background: var(--b3-theme-surface);
  }

  .recommend-list li {
    padding: 10px 12px;
    border-bottom: 1px solid var(--b3-theme-border);
  }

  .recommend-list li:last-child {
    border-bottom: none;
  }

  .recommend-main {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }

  .recommend-title {
    color: var(--b3-theme-primary);
    cursor: pointer;
    font-weight: 600;
  }

  .recommend-score {
    font-size: 12px;
    color: var(--b3-theme-on-surface);
    opacity: 0.8;
  }

  .recommend-sub {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-top: 4px;
    font-size: 12px;
    color: var(--b3-theme-on-surface);
    opacity: 0.85;
  }

  .recommend-id {
    font-family: monospace;
  }

  .preset-bar {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 6px;
    margin-bottom: 8px;
  }

  .preset-pill {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 3px;
    padding: 5px 4px;
    font-size: 11px;
    border-radius: 6px;
    border: 1px solid var(--b3-border-color, var(--b3-theme-border));
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-surface);
    cursor: pointer;
    transition: all 0.15s ease;
    white-space: nowrap;
  }

  .preset-pill:hover {
    border-color: var(--b3-theme-primary);
  }

  .preset-pill.active {
    background: var(--b3-theme-primary);
    color: var(--b3-theme-on-primary, #ffffff);
    border-color: var(--b3-theme-primary);
    font-weight: 600;
  }

  .temperature-row {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 10px;
    font-size: 11px;
    color: var(--b3-theme-on-surface-light, var(--b3-theme-on-surface));
  }

  .temperature-label {
    white-space: nowrap;
  }

  .temperature-slider {
    flex: 1;
    height: 4px;
    cursor: pointer;
    accent-color: var(--b3-theme-primary);
  }

  .temperature-val {
    min-width: 28px;
    text-align: right;
    font-family: monospace;
  }

  .recommend-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 5px;
  }

  .recommend-chip {
    display: inline-block;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 11px;
    line-height: 1.5;
    background: var(--b3-theme-background);
    border: 1px solid var(--b3-border-color, var(--b3-theme-border));
    color: var(--b3-theme-on-surface);
  }

  .recommend-chip.chip-graph,
  .recommend-chip.chip-semantic {
    border-color: var(--b3-theme-primary);
    color: var(--b3-theme-primary);
  }

  .graduation-hint-bar {
    margin-top: 8px;
    padding: 8px 10px;
    border-radius: 6px;
    border: 1px solid var(--b3-theme-primary);
    background: var(--b3-theme-surface);
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 12px;
  }

  .graduation-hint-text {
    color: var(--b3-theme-on-surface);
  }

  .graduation-hint-actions {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }

  .mini-chip-btn {
    padding: 2px 8px;
    font-size: 11px;
    min-height: 24px;
  }

  .workbench-tools-row {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 5px;
    margin-bottom: 6px;
  }

  .governance-tools-row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
    margin-bottom: 8px;
  }

  .tool-chip-btn {
    padding: 5px 6px;
    font-size: 11px;
    border-radius: 6px;
    border: 1px solid var(--b3-border-color, var(--b3-theme-border));
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-surface);
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    transition: border-color 0.15s ease;
  }

  .tool-chip-btn:hover:not(:disabled) {
    border-color: var(--b3-theme-primary);
    color: var(--b3-theme-primary);
  }

  .tool-chip-btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
</style>
