/*
 * Copyright (c) 2025, ebAobS . All rights reserved.
 * DO NOT ALTER OR REMOVE COPYRIGHT NOTICES OR THIS FILE HEADER.
 *
 * This code is free software; you can redistribute it and/or modify it
 * under the terms of the GNU General Public License version 2 only, as
 * published by the Free Software Foundation.  ebAobS designates this
 * particular file as subject to the "Classpath" exception as provided
 * by ebAobS in the LICENSE file that accompanied this code.
 *
 * This code is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
 * FITNESS FOR A PARTICULAR PURPOSE.  See the GNU General Public License
 * version 2 for more details (a copy is included in the LICENSE file that
 * accompanied this code).
 *
 * You should have received a copy of the GNU General Public License version
 * 2 along with this work; if not, write to the Free Software Foundation,
 * Inc., 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA.
 *
 * Please contact ebAobS, ebAobs@outlook.com
 * or visit https://github.com/ebAobS/roaming-mode-incremental-reading if you need additional information or have any
 * questions.
 */

/**
 * ========================================
 * 漫游式渐进阅读插件入口文件
 * ========================================
 * 
 * 本文件是漫游式渐进阅读插件的核心入口点，实现了插件的初始化和基础功能。
 * 
 * ## 文件结构
 * 1. 插件类定义 - RandomDocPlugin 类是整个插件的主体
 * 2. 插件生命周期方法 - 包括 onload 方法用于初始化插件
 * 3. 工具方法 - 包括配置加载等辅助功能
 */

import { App, Dialog, getFrontend, IModel, IObject, openTab, Plugin, showMessage } from "siyuan"
import { simpleLogger } from "zhi-lib-base"

import "../index.styl"
import { isDev, storeName } from "./Constants"
import { initTopbar, registerCommand } from "./topbar"
import KernelApi from "./api/kernel-api"
import IncrementalReviewer from "./service/IncrementalReviewer"
import { SiyuanAIAdapter } from "./ai/SiyuanAIAdapter"
import { EmbeddingSyncService } from "./ai/EmbeddingSyncService"
import { ReadingProfileService } from "./ai/ReadingProfileService"
import { EmbeddingClusterService } from "./ai/EmbeddingClusterService"
import { LlmPriorityService } from "./ai/LlmPriorityService"
import { LlmFilingService } from "./ai/LlmFilingService"
import { LlmMergeService } from "./ai/LlmMergeService"
import { GroundedBlockRetriever } from "./ai/GroundedBlockRetriever"
import { LlmFlashcardService } from "./ai/LlmFlashcardService"
import { DocVectorStore } from "./storage/DocVectorStore"
import { SiyuanDocRepository } from "./storage/SiyuanDocRepository"
import { BanditStore } from "./storage/BanditStore"
import { UndoSnapshotStore } from "./storage/UndoSnapshotStore"
import { GovernanceStore } from "./storage/GovernanceStore"
import { VibeStore } from "./storage/VibeStore"
import { RoamingEngine } from "./service/RoamingEngine"
import { PriorityEvolutionService } from "./service/PriorityEvolutionService"
import { TaxonomyFilingService } from "./service/TaxonomyFilingService"
import { DocumentMergeService } from "./service/DocumentMergeService"
import { QuickSummarizeService } from "./service/QuickSummarizeService"
import { VibeLearningService } from "./service/VibeLearningService"
import { FlashcardStudioService } from "./service/FlashcardStudioService"
import { ROAM_PRESETS } from "./domain/reranker"
import type { LearningModeId, RoamPresetId } from "./domain/types"
import { initFloatingButton } from "./floatingButton"
import PluginSidebar from "./libs/PluginSidebar.svelte"
import VibeWorkspaceTab from "./libs/vibe/VibeWorkspaceTab.svelte"
import LearnerSkillModal from "./libs/dialogs/LearnerSkillModal.svelte"
import SummarizePopover from "./libs/dialogs/SummarizePopover.svelte"
import FlashcardStudioModal from "./libs/dialogs/FlashcardStudioModal.svelte"
import RandomDocConfig, { FilterMode, ReviewMode } from "./models/RandomDocConfig"
import { icons } from "./utils/svg"

/**
 * 1. 漫游式渐进阅读插件类
 * 继承自思源笔记的 Plugin 基类，提供核心插件功能
 */
export default class RandomDocPlugin extends Plugin {
  /** 1.1 插件日志记录器 */
  public logger
  /** 1.1.1 日志底层实例 */
  private baseLogger
  /** 1.1.2 是否启用调试日志 */
  private debugLogEnabled = false
  /** 1.2 是否为移动设备标志 */
  public isMobile: boolean
  /** 1.3 内核API封装，用于与思源内核交互 */
  public kernelApi: KernelApi
  /** 1.3.1 高性能思源数据仓库 */
  public docRepository: SiyuanDocRepository
  /** 1.3.2 思源原生 AI / Embedding 只读适配器 */
  public aiAdapter: SiyuanAIAdapter
  /** 1.3.3 跨端文档增量向量缓存 */
  public docVectorStore: DocVectorStore
  /** 1.3.4 单用户 Contextual Bandit 在线偏好存储 */
  public banditStore: BanditStore
  /** 1.3.5 通用事务撤销快照存储 */
  public undoSnapshotStore: UndoSnapshotStore
  /** 1.3.6 Phase 1 统一推荐与漫游引擎 */
  public roamingEngine: RoamingEngine
  /** 1.3.7 Phase 2 优先级演化与事务编排服务 */
  public priorityEvolutionService: PriorityEvolutionService
  /** 1.3.8 Phase 3 向量增量同步服务 */
  public embeddingSyncService: EmbeddingSyncService
  /** 1.3.9 Phase 3 阅读北极星与隐私配置服务 */
  public readingProfileService: ReadingProfileService
  /** 1.3.10 Phase 3 Embedding 主题聚类与锚点传播服务 */
  public embeddingClusterService: EmbeddingClusterService
  /** 1.3.11 Phase 3 LLM 锦标赛、Rubric 初筛与自然语言调权服务 */
  public llmPriorityService: LlmPriorityService
  /** 1.3.12 Phase 4 治理经验与安全备份存储 */
  public governanceStore: GovernanceStore
  /** 1.3.13 Phase 4A 迭代式目录树归类服务 */
  public taxonomyFilingService: TaxonomyFilingService
  /** 1.3.14 Phase 4B 小文档与相似文档安全无损合并服务 */
  public documentMergeService: DocumentMergeService
  /** 1.3.15 Phase 5-8 Vibe Learning 持久化存储 */
  public vibeStore: VibeStore
  /** 1.3.16 Phase 6 思源块级 Embedding 溯源检索器 */
  public groundedBlockRetriever: GroundedBlockRetriever
  /** 1.3.17 Phase 5 极速流式总结服务 */
  public quickSummarizeService: QuickSummarizeService
  /** 1.3.18 Phase 6-7 Vibe Learning 深度建构学习服务 */
  public vibeLearningService: VibeLearningService
  /** 1.3.19 Phase 8 审核编辑式思源原生闪卡工作台服务 */
  public flashcardStudioService: FlashcardStudioService
  private boundContentMenuHandler?: (event: any) => void
  private boundBlockMenuHandler?: (event: any) => void

  /** 1.4 自定义标签页对象 */
  public customTabObject: () => IModel
  /** 1.5 标签页实例引用 */
  public tabInstance
  /** 1.6 标签页内容实例引用 */
  public tabContentInstance
  /** 1.7 移动端对话框引用 */
  public mobileDialog
  /** 1.8 最大化窗口容器引用 */
  public fullscreenContainer: HTMLElement | null = null
  /** 1.9 最大化窗口模式消息显示函数 */
  public showFullscreenMessage: any = null
  /** 1.10 主页面浮动按钮引用 */
  public floatingButton: HTMLElement | null = null
  /** 1.11 页面观察器引用 */
  public pageObserver: MutationObserver | null = null
  /** 1.12 侧边栏面板实例引用 */
  public dockInstance: any = null
  /** 1.13 侧边栏组件实例引用 */
  public dockContentInstance: any = null

  /**
   * 1.12 清理所有已存在的漫游实例
   * 确保在创建新实例前清理旧实例，避免重复显示
   */
  private cleanupExistingInstances() {
    try {
      // 清理标签页内容实例
      if (this.tabContentInstance) {
        this.tabContentInstance.$destroy()
        this.tabContentInstance = null
        this.logger.info("已清理标签页内容实例")
      }

      // 清理全屏容器
      if (this.fullscreenContainer) {
        this.fullscreenContainer.remove()
        this.fullscreenContainer = null
        this.logger.info("已清理全屏容器")
      }

      // 清理消息容器
      const messageContainer = document.getElementById("fullscreen-message-container")
      if (messageContainer) {
        messageContainer.remove()
        this.logger.info("已清理消息容器")
      }

      // 清理可能存在的全屏容器
      const existingFullscreenContainer = document.getElementById("fullscreen-random-doc")
      if (existingFullscreenContainer) {
        existingFullscreenContainer.remove()
        this.logger.info("已清理已存在的全屏容器")
      }

      // 清理自定义消息函数
      if (this.showFullscreenMessage) {
        delete this.showFullscreenMessage
        this.logger.info("已清理自定义消息函数")
      }

      // 清理标签页实例引用
      if (this.tabInstance) {
        delete this.tabInstance
        this.logger.info("已清理标签页实例引用")
      }

    } catch (error) {
      this.logger.error("清理已存在实例时出错:", error)
    }
  }

  /**
   * 1.7 插件构造函数
   * 初始化插件基础设施
   * 
   * @param options 插件初始化选项
   */
  constructor(options: { app: App; id: string; name: string; i18n: IObject }) {
    super(options)

    // 1.7.1 初始化日志记录器
    this.baseLogger = simpleLogger("index", "incremental-reading", isDev)
    this.logger = this.createLoggerProxy()
    // 1.7.2 检测前端环境
    const frontEnd = getFrontend()
    this.isMobile = frontEnd === "mobile" || frontEnd === "browser-mobile"
    // 1.7.3 初始化内核API及统一 Phase 0 基础设施
    this.kernelApi = new KernelApi()
    this.docRepository = new SiyuanDocRepository(this.kernelApi)
    this.aiAdapter = new SiyuanAIAdapter({ kernelApi: this.kernelApi })
    this.docVectorStore = new DocVectorStore()
    this.banditStore = new BanditStore(this)
    this.undoSnapshotStore = new UndoSnapshotStore(this)
    this.roamingEngine = new RoamingEngine(this, {
      docRepo: this.docRepository,
      aiAdapter: this.aiAdapter,
      vectorStore: this.docVectorStore,
      banditStore: this.banditStore,
    })
    this.priorityEvolutionService = new PriorityEvolutionService({
      docRepo: this.docRepository,
      undoStore: this.undoSnapshotStore,
      kernelApi: this.kernelApi,
    })
    this.embeddingSyncService = new EmbeddingSyncService({
      aiAdapter: this.aiAdapter,
      vectorStore: this.docVectorStore,
      getDocMarkdown: (docId) => this.kernelApi.getDocMarkdown(docId),
    })
    this.readingProfileService = new ReadingProfileService({
      storage: this,
      aiAdapter: this.aiAdapter,
    })
    this.embeddingClusterService = new EmbeddingClusterService({
      aiAdapter: this.aiAdapter,
      embeddingSync: this.embeddingSyncService,
    })
    this.llmPriorityService = new LlmPriorityService({
      aiAdapter: this.aiAdapter,
      docRepo: this.docRepository,
      vectorStore: this.docVectorStore,
      embeddingSync: this.embeddingSyncService,
      getDocMarkdown: (docId) => this.kernelApi.getDocMarkdown(docId),
    })
    this.governanceStore = new GovernanceStore(this)
    this.taxonomyFilingService = new TaxonomyFilingService({
      kernelApi: this.kernelApi,
      docRepo: this.docRepository,
      aiAdapter: this.aiAdapter,
      vectorStore: this.docVectorStore,
      embeddingSync: this.embeddingSyncService,
      llmFiling: new LlmFilingService(this.aiAdapter),
      governanceStore: this.governanceStore,
      undoStore: this.undoSnapshotStore,
    })
    this.documentMergeService = new DocumentMergeService({
      kernelApi: this.kernelApi,
      docRepo: this.docRepository,
      aiAdapter: this.aiAdapter,
      embeddingSync: this.embeddingSyncService,
      llmMerge: new LlmMergeService(this.aiAdapter),
      governanceStore: this.governanceStore,
    })
    this.vibeStore = new VibeStore(this)
    this.groundedBlockRetriever = new GroundedBlockRetriever({
      kernelApi: this.kernelApi,
      docRepo: this.docRepository,
      aiAdapter: this.aiAdapter,
    })
    this.quickSummarizeService = new QuickSummarizeService({
      aiAdapter: this.aiAdapter,
      profileService: this.readingProfileService,
      vectorStore: this.docVectorStore,
      kernelApi: this.kernelApi,
    })
    this.vibeLearningService = new VibeLearningService({
      kernelApi: this.kernelApi,
      docRepo: this.docRepository,
      aiAdapter: this.aiAdapter,
      vectorStore: this.docVectorStore,
      embeddingSync: this.embeddingSyncService,
      clusterService: this.embeddingClusterService,
      profileService: this.readingProfileService,
      retriever: this.groundedBlockRetriever,
      vibeStore: this.vibeStore,
    })
    this.flashcardStudioService = new FlashcardStudioService({
      kernelApi: this.kernelApi,
      docRepo: this.docRepository,
      profileService: this.readingProfileService,
      llmFlashcard: new LlmFlashcardService(this.aiAdapter),
    })
  }

  /**
   * 2. 插件加载方法
   * 当插件被思源笔记加载时调用，用于初始化插件功能
   */
  async onload() {
    const initConfig = await this.loadMainConfig()
    this.setDebugLogEnabled(initConfig?.enableDebugLog === true)

    // 2.1 初始化顶栏按钮
    await initTopbar(this)
    // 2.2 注册插件命令（快捷键）
    await registerCommand(this)
    // 2.3 初始化主页面浮动按钮（手机端友好）
    await initFloatingButton(this)
    // 2.4 注册 Vibe Learning 全尺寸主标签页与编辑器快捷菜单
    this.registerVibeLearningTabAndMenus()
    // 2.5 初始化侧边栏面板
    await this.initSidebar()
  }

  private registerVibeLearningTabAndMenus() {
    const self = this
    this.addTab({
      type: "vibe-learning",
      init() {
        const mountEl = document.createElement("div")
        mountEl.style.height = "100%"
        mountEl.style.width = "100%"
        this.element.innerHTML = ""
        this.element.appendChild(mountEl)
        const d = (this.data || {}) as any
        const comp = new VibeWorkspaceTab({
          target: mountEl,
          props: {
            pluginInstance: self,
            initialTopicId: d.topicId || "",
            initialSeedQuestion: d.seedQuestion || "",
            initialSourceDocIds: Array.isArray(d.sourceDocIds) ? d.sourceDocIds : [],
            initialMode: d.mode || "thematic_goal",
          },
        })
        ;(this as any).__vibeComp = comp
      },
      destroy() {
        const comp = (this as any).__vibeComp
        if (comp && typeof comp.$destroy === "function") {
          comp.$destroy()
        }
      },
    })

    // 编辑器划选文本右键菜单：极速 Summarize / 用 Vibe 讲透 / 制作闪卡
    this.boundContentMenuHandler = (event: any) => {
      const detail = event?.detail
      const menu = detail?.menu
      const range: Range | undefined = detail?.range
      const selectedText = range?.toString?.()?.trim() || window.getSelection?.()?.toString?.()?.trim() || ""
      if (!menu || selectedText.length < 4) return

      const protyle = detail?.protyle
      const rootDocId = protyle?.block?.rootID || ""
      const blockEl = (range?.startContainer?.parentElement || range?.startContainer as any)?.closest?.("[data-node-id]")
      const blockId = blockEl?.getAttribute?.("data-node-id") || ""

      menu.addSeparator()
      menu.addItem({
        icon: "iconSparkles",
        label: "✨ 极速总结 (Summarize)",
        click: () => {
          this.openSummarizePopover({
            sourceText: selectedText,
            docId: rootDocId,
            blockId,
            isFullDoc: false,
          })
        },
      })
      menu.addItem({
        icon: "iconLight",
        label: "🧠 用 Vibe Learning 讲透这段",
        click: () => {
          this.openVibeLearningTab({
            seedQuestion: `请结合我的笔记画图讲透这段内容：${selectedText.slice(0, 180)}`,
            sourceDocIds: rootDocId ? [rootDocId] : [],
            mode: "doc_deep_dive",
          })
        },
      })
      menu.addItem({
        icon: "iconRiffCard",
        label: "🃏 从选中内容制作闪卡",
        click: () => {
          this.openFlashcardStudio({
            scopeLabel: "编辑器选中片段",
            sourceText: selectedText,
            sourceDocIds: rootDocId ? [rootDocId] : [],
            sourceBlockId: blockId,
          })
        },
      })
    }

    // 块图标菜单：支持单块/多块极速 Summarize、Vibe 钻取与制闪卡
    this.boundBlockMenuHandler = (event: any) => {
      const detail = event?.detail
      const menu = detail?.menu
      const blockElements: HTMLElement[] = Array.isArray(detail?.blockElements) ? detail.blockElements : []
      if (!menu || blockElements.length === 0) return

      const rootDocId = detail?.protyle?.block?.rootID || ""
      const firstBlockId = blockElements[0]?.getAttribute?.("data-node-id") || ""
      const combinedText = blockElements
        .map((el) => (el.textContent || "").trim())
        .filter(Boolean)
        .join("\n\n")
      if (combinedText.length < 4) return

      menu.addSeparator()
      menu.addItem({
        icon: "iconSparkles",
        label: "✨ 极速总结选中块",
        click: () => {
          this.openSummarizePopover({
            sourceText: combinedText,
            docId: rootDocId,
            blockId: firstBlockId,
            isFullDoc: false,
          })
        },
      })
      menu.addItem({
        icon: "iconRiffCard",
        label: "🃏 从选中块制作闪卡",
        click: () => {
          this.openFlashcardStudio({
            scopeLabel: `选中 ${blockElements.length} 个块`,
            sourceText: combinedText,
            sourceDocIds: rootDocId ? [rootDocId] : [],
            sourceBlockId: firstBlockId,
          })
        },
      })
    }

    this.eventBus?.on?.("open-menu-content", this.boundContentMenuHandler)
    this.eventBus?.on?.("click-blockicon", this.boundBlockMenuHandler)
  }

  public openVibeLearningTab(options: {
    topicId?: string
    seedQuestion?: string
    sourceDocIds?: string[]
    mode?: LearningModeId
  } = {}) {
    openTab({
      app: this.app,
      custom: {
        id: `${this.name}vibe-learning`,
        icon: "iconLight",
        title: "Vibe Learning",
        data: options,
      },
    })
  }

  public openLearnerSkillModal() {
    const dialog = new Dialog({
      title: "🧬 进化型个人学习 Skill",
      content: `<div id="rm-learner-skill-host"></div>`,
      width: "820px",
    })
    const host = dialog.element.querySelector("#rm-learner-skill-host") as HTMLElement
    const comp = new LearnerSkillModal({
      target: host,
      props: { pluginInstance: this, dialog },
    })
    const origDestroy = dialog.destroy.bind(dialog)
    dialog.destroy = (opts?: any) => {
      comp.$destroy()
      origDestroy(opts)
    }
  }

  public openSummarizePopover(params: {
    sourceText: string
    title?: string
    docId?: string
    blockId?: string
    isFullDoc?: boolean
  }) {
    if (!params.sourceText || !params.sourceText.trim()) {
      showMessage("没有可总结的文本内容", 2500, "error")
      return
    }
    const dialog = new Dialog({
      title: "✨ 极速 Summarize",
      content: `<div id="rm-summarize-host"></div>`,
      width: "640px",
    })
    const host = dialog.element.querySelector("#rm-summarize-host") as HTMLElement
    const comp = new SummarizePopover({
      target: host,
      props: {
        pluginInstance: this,
        sourceText: params.sourceText,
        title: params.title || "",
        docId: params.docId || "",
        blockId: params.blockId || "",
        isFullDoc: params.isFullDoc === true,
        dialog,
        onOpenVibe: (seedQuestion) => {
          this.openVibeLearningTab({
            seedQuestion,
            sourceDocIds: params.docId ? [params.docId] : [],
            mode: "doc_deep_dive",
          })
        },
        onOpenFlashcards: () => {
          this.openFlashcardStudio({
            scopeLabel: params.title ? `《${params.title}》` : "选中片段",
            sourceText: params.sourceText,
            sourceDocIds: params.docId ? [params.docId] : [],
            sourceBlockId: params.blockId || "",
            topicTitle: params.title || "",
          })
        },
      },
    })
    const origDestroy = dialog.destroy.bind(dialog)
    dialog.destroy = (opts?: any) => {
      comp.$destroy()
      origDestroy(opts)
    }
  }

  public openFlashcardStudio(params: {
    scopeLabel: string
    sourceText?: string
    sourceDocIds?: string[]
    sourceBlockId?: string
    topicTitle?: string
  }) {
    const dialog = new Dialog({
      title: "🃏 审核编辑式 AI 闪卡工作台",
      content: `<div id="rm-flashcard-host"></div>`,
      width: "820px",
    })
    const host = dialog.element.querySelector("#rm-flashcard-host") as HTMLElement
    const comp = new FlashcardStudioModal({
      target: host,
      props: {
        pluginInstance: this,
        scopeLabel: params.scopeLabel,
        sourceText: params.sourceText || "",
        sourceDocIds: params.sourceDocIds || [],
        sourceBlockId: params.sourceBlockId || "",
        topicTitle: params.topicTitle || "",
        dialog,
      },
    })
    const origDestroy = dialog.destroy.bind(dialog)
    dialog.destroy = (opts?: any) => {
      comp.$destroy()
      origDestroy(opts)
    }
  }

  /**
   * 2.1 插件卸载方法
   * 当插件被关闭或应用退出时调用，用于清理资源
   */
  onunload() {
    if (this.boundContentMenuHandler) {
      this.eventBus?.off?.("open-menu-content", this.boundContentMenuHandler)
    }
    if (this.boundBlockMenuHandler) {
      this.eventBus?.off?.("click-blockicon", this.boundBlockMenuHandler)
    }
    // 2.1.1 清理文档总数缓存
    // IncrementalReviewer.clearAllCache() // 方法不存在，暂时注释
    
    // 2.1.2 清理浮动按钮
    if (this.floatingButton) {
      import("./floatingButton").then(({ removeFloatingButton }) => {
        removeFloatingButton(this)
      })
    }
    
    // 2.1.3 清理侧边栏面板
    if (this.dockContentInstance) {
      this.dockContentInstance.$destroy()
      this.dockContentInstance = null
    }
    
    this.logger.info("插件已卸载，缓存已清理")
  }

  // openSetting() {
  //   showSettingMenu(this)
  // }

  /**
   * 3. 工具方法
   */
  
  /**
   * 3.1 安全的加载配置
   * 确保即使配置加载失败也返回一个有效对象
   *
   * @param storeName 存储键名
   * @returns 配置对象
   */
  public async safeLoad(storeName: string) {
    let storeConfig = await this.loadData(storeName)

    // 确保返回的是对象且不是 null
    if (!storeConfig || typeof storeConfig !== "object" || Array.isArray(storeConfig)) {
      // 导入配置模型以获取默认值
      storeConfig = new RandomDocConfig()
    }

    return storeConfig
  }

  private resolveStorageName(storageName?: string, fallbackName?: string) {
    if (typeof storageName === "string" && storageName.trim().length > 0) {
      return storageName.trim()
    }
    if (typeof fallbackName === "string" && fallbackName.trim().length > 0) {
      return fallbackName.trim()
    }
    throw new Error("Invalid storage name")
  }

  private isPlainObject(value: unknown): value is Record<string, any> {
    return !!value && typeof value === "object" && !Array.isArray(value)
  }

  private clampNumber(value: unknown, fallback: number, min?: number, max?: number) {
    const parsed = typeof value === "number" ? value : Number(value)
    if (!Number.isFinite(parsed)) {
      return fallback
    }

    let normalized = parsed
    if (typeof min === "number") {
      normalized = Math.max(min, normalized)
    }
    if (typeof max === "number") {
      normalized = Math.min(max, normalized)
    }
    return normalized
  }

  private hasMeaningfulConfigChanges(original: unknown, normalized: unknown) {
    try {
      return JSON.stringify(original) !== JSON.stringify(normalized)
    } catch (_error) {
      return true
    }
  }

  public normalizeMainConfig(rawConfig: unknown) {
    const defaultConfig = new RandomDocConfig()
    const normalizedConfig = new RandomDocConfig()

    if (this.isPlainObject(rawConfig)) {
      Object.assign(normalizedConfig, rawConfig)
    }

    normalizedConfig.notebookId =
      typeof normalizedConfig.notebookId === "string" ? normalizedConfig.notebookId : ""
    normalizedConfig.sqlQuery =
      typeof normalizedConfig.sqlQuery === "string" ? normalizedConfig.sqlQuery : ""
    normalizedConfig.reviewMode =
      normalizedConfig.reviewMode === ReviewMode.Incremental
        ? normalizedConfig.reviewMode
        : ReviewMode.Incremental
    normalizedConfig.filterMode = Object.values(FilterMode).includes(normalizedConfig.filterMode)
      ? normalizedConfig.filterMode
      : FilterMode.Notebook
    normalizedConfig.rootId = typeof normalizedConfig.rootId === "string" ? normalizedConfig.rootId : ""
    normalizedConfig.rootDocTitle =
      typeof normalizedConfig.rootDocTitle === "string" ? normalizedConfig.rootDocTitle : ""
    normalizedConfig.tags = Array.isArray(normalizedConfig.tags)
      ? normalizedConfig.tags
          .map((tag) => (typeof tag === "string" ? tag.trim() : ""))
          .filter((tag) => tag.length > 0)
      : typeof normalizedConfig.tags === "string"
        ? normalizedConfig.tags
            .split(",")
            .map((tag) => tag.trim())
            .filter((tag) => tag.length > 0)
        : []
    normalizedConfig.filterHistory = Array.isArray(normalizedConfig.filterHistory)
      ? normalizedConfig.filterHistory
      : []
    delete (normalizedConfig as any).incrementalConfigId
    normalizedConfig.excludeVisited = normalizedConfig.excludeVisited !== false
    normalizedConfig.recentAnchorCount = Math.max(
      1,
      this.clampNumber(normalizedConfig.recentAnchorCount, defaultConfig.recentAnchorCount)
    )
    normalizedConfig.topAnchorCount = Math.max(
      1,
      this.clampNumber(normalizedConfig.topAnchorCount, defaultConfig.topAnchorCount)
    )
    normalizedConfig.recommendTopK = Math.max(
      1,
      this.clampNumber(normalizedConfig.recommendTopK, defaultConfig.recommendTopK)
    )
    normalizedConfig.recommendMaxCandidates = Math.max(
      1,
      this.clampNumber(normalizedConfig.recommendMaxCandidates, defaultConfig.recommendMaxCandidates)
    )
    normalizedConfig.recommendMaxParagraphs = Math.max(
      1,
      this.clampNumber(normalizedConfig.recommendMaxParagraphs, defaultConfig.recommendMaxParagraphs)
    )
    normalizedConfig.autoAlignRecommendationPriority = normalizedConfig.autoAlignRecommendationPriority === true
    normalizedConfig.autoResetOnStartup = normalizedConfig.autoResetOnStartup === true
    normalizedConfig.enableDebugLog = normalizedConfig.enableDebugLog === true
    normalizedConfig.autoReloadWhenEmpty = normalizedConfig.autoReloadWhenEmpty === true
    normalizedConfig.absolutePriorityProb = this.clampNumber(
      normalizedConfig.absolutePriorityProb,
      defaultConfig.absolutePriorityProb,
      0,
      1
    )
    normalizedConfig.roamPreset =
      typeof normalizedConfig.roamPreset === "string" && normalizedConfig.roamPreset in ROAM_PRESETS
        ? (normalizedConfig.roamPreset as RoamPresetId)
        : defaultConfig.roamPreset
    normalizedConfig.roamTemperature = this.clampNumber(
      normalizedConfig.roamTemperature,
      defaultConfig.roamTemperature,
      0.05,
      2.0
    )
    normalizedConfig.enableAutoLifecycleEvolution = normalizedConfig.enableAutoLifecycleEvolution !== false
    normalizedConfig.excludeDoneDocs = normalizedConfig.excludeDoneDocs !== false

    return normalizedConfig
  }

  public async safeLoadWithDefault<T>(
    storageName: string | undefined,
    createDefault: () => T,
    fallbackName?: string
  ) {
    const resolvedStorageName = this.resolveStorageName(storageName, fallbackName)

    try {
      const storeConfig = await this.loadData(resolvedStorageName)
      if (storeConfig === null || storeConfig === undefined) {
        return createDefault()
      }
      return storeConfig as T
    } catch (error) {
      this.baseLogger.warn(`Load data failed for ${resolvedStorageName}, using default config`, error)
      return createDefault()
    }
  }

  public async loadMainConfig() {
    const rawConfig = await this.safeLoadWithDefault(storeName, () => new RandomDocConfig(), storeName)
    const normalizedConfig = this.normalizeMainConfig(rawConfig)

    if (this.hasMeaningfulConfigChanges(rawConfig, normalizedConfig)) {
      try {
        await this.saveData(storeName, normalizedConfig)
      } catch (error) {
        this.baseLogger.warn("Persist normalized main config failed", error)
      }
    }

    return normalizedConfig
  }

  public async saveMainConfig(config: unknown) {
    const normalizedConfig = this.normalizeMainConfig(config)
    await this.saveData(storeName, normalizedConfig)
    return normalizedConfig
  }

  public setDebugLogEnabled(enabled: boolean) {
    this.debugLogEnabled = !!enabled
    if (this.kernelApi && typeof this.kernelApi.setDebugLogEnabled === "function") {
      this.kernelApi.setDebugLogEnabled(this.debugLogEnabled)
    }
  }

  public isDebugLogEnabled() {
    return this.debugLogEnabled
  }

  private createLoggerProxy() {
    return {
      info: (...args: any[]) => {
        if (this.debugLogEnabled) {
          this.baseLogger.info(...args)
        }
      },
      warn: (...args: any[]) => {
        if (this.debugLogEnabled) {
          this.baseLogger.warn(...args)
        }
      },
      error: (...args: any[]) => {
        if (this.debugLogEnabled) {
          this.baseLogger.error(...args)
        }
      },
      debug: (...args: any[]) => {
        if (this.debugLogEnabled) {
          this.baseLogger.debug(...args)
        }
      }
    }
  }

  /**
   * 3.2 初始化侧边栏面板
   * 在思源笔记侧边栏中创建一个新的面板用于显示插件相关内容
   */
  private async initSidebar() {
    try {
      const DOCK_TYPE = "plugin_sidebar"
      const pluginInstance = this // 保存插件实例引用，用于闭包
      // 构建完整的 data-type，格式：插件名 + type
      const fullDockType = `${this.name}${DOCK_TYPE}`
      
      // 3.2.1 添加侧边栏面板
      // 注意：icon 字段只支持内置图标名称字符串，不支持 SVG，需要在 init 中手动设置
      const dockResult = this.addDock({
        config: {
          position: "RightTop",
          size: { width: 300, height: 0 },
          icon: "iconRefresh",
          title: this.i18n.sidebarTitle || "漫游式渐进阅读",
        },
        data: {
          id: DOCK_TYPE,
        },
        type: DOCK_TYPE,
        init: function() {
          // 初始化时创建组件实例
          // 注意：这里的 this 指向 IDockModel，不是插件实例
          const dockModel = this as any
          
          // 3.2.1.1 设置自定义 SVG 图标
          // 延迟执行以确保 DOM 已完全渲染
          setTimeout(() => {
            try {
              // 通过 data-type 属性找到对应的 dock item
              const dockItem = document.querySelector(`span[data-type="${fullDockType}"]`) as HTMLElement
              
              if (dockItem) {
                // 查找 SVG 元素
                let svgElement = dockItem.querySelector('svg')
                
                if (svgElement) {
                  // 创建临时容器来解析 SVG 字符串
                  const tempDiv = document.createElement('div')
                  tempDiv.innerHTML = icons.iconBook.trim()
                  const newSvg = tempDiv.querySelector('svg')
                  
                  if (newSvg) {
                    // 设置新 SVG 的属性
                    newSvg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
                    newSvg.setAttribute('viewBox', '0 0 448 512')
                    newSvg.setAttribute('width', '1em')
                    newSvg.setAttribute('height', '1em')
                    
                    // 直接替换整个 SVG 元素（包括内部的 use 标签）
                    svgElement.outerHTML = newSvg.outerHTML
                    pluginInstance.logger.info("自定义 SVG 图标设置成功")
                  } else {
                    pluginInstance.logger.warn("无法解析 SVG 图标字符串")
                  }
                } else {
                  // 如果没有找到 SVG 元素，创建一个新的
                  const tempDiv = document.createElement('div')
                  tempDiv.innerHTML = icons.iconBook.trim()
                  const newSvg = tempDiv.querySelector('svg')
                  
                  if (newSvg) {
                    newSvg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
                    newSvg.setAttribute('viewBox', '0 0 448 512')
                    newSvg.setAttribute('width', '1em')
                    newSvg.setAttribute('height', '1em')
                    
                    // 插入到 dock item 的开头
                    if (dockItem.firstChild) {
                      dockItem.insertBefore(newSvg, dockItem.firstChild)
                    } else {
                      dockItem.appendChild(newSvg)
                    }
                    pluginInstance.logger.info("自定义 SVG 图标通过创建新元素设置成功")
                  }
                }
              } else {
                pluginInstance.logger.warn(`无法找到 dock item，选择器: span[data-type="${fullDockType}"]`)
              }
            } catch (iconError) {
              pluginInstance.logger.error("设置自定义图标失败:", iconError)
            }
          }, 100)
          
          // 3.2.1.2 创建侧边栏内容组件
          if (dockModel && dockModel.element) {
            pluginInstance.dockContentInstance = new PluginSidebar({
              target: dockModel.element as HTMLElement,
              props: {
                pluginInstance: pluginInstance,
              },
            })
            pluginInstance.logger.info("侧边栏面板组件已创建", {
              hasElement: !!dockModel.element,
              elementType: dockModel.element?.tagName
            })
          } else {
            pluginInstance.logger.error("侧边栏面板初始化失败：element 不可用", {
              hasDockModel: !!dockModel,
              hasElement: !!(dockModel && dockModel.element)
            })
          }
        },
        destroy: function() {
          // 销毁时清理组件实例
          // 注意：这里的 this 指向 IDockModel
          if (pluginInstance.dockContentInstance) {
            pluginInstance.dockContentInstance.$destroy()
            pluginInstance.dockContentInstance = null
            pluginInstance.logger.info("侧边栏面板组件已销毁")
          }
        },
      })

      // 保存 dock model 引用
      this.dockInstance = dockResult.model

      this.logger.info("侧边栏面板初始化成功", {
        hasModel: !!dockResult.model,
        hasElement: !!(dockResult.model && dockResult.model.element),
        fullDockType: fullDockType
      })
    } catch (error) {
      this.logger.error("初始化侧边栏面板失败:", error)
    }
  }
}
