<!--
  AI 优先级编排工作室（零配置复用思源内置 Chat + Embedding）
  4 大核心工作流：
  1) 阅读北极星（Reading Profile）与隐私护栏
  2) Embedding 自动主题聚类调权 & 锚点语义传播（大库极速低成本）
  3) LLM Setwise 锦标赛 + Bradley-Terry 精排 & Rubric 新文档初筛
  4) 自然语言对话式批量调权（Steering）
  所有变更均强制先走 Dry-Run 预览确认，并自动写入可撤销快照。
-->
<script lang="ts">
  import { onDestroy, onMount } from "svelte"
  import { showMessage } from "siyuan"
  import type RandomDocPlugin from "../../index"
  import type {
    AIPrivacyConfig,
    DocExtendedRow,
    PriorityChangeEntry,
    ReadingProfile,
    SiyuanAIStatus,
    TopicCluster,
    UndoSnapshotSource,
  } from "../../domain/types"

  export let pluginInstance: RandomDocPlugin
  export let filterCondition: string = ""
  export let notebooks: Array<{ id: string; name: string }> = []
  export let dialog: any
  export let onOpenPreview: (params: {
    title: string
    source: UndoSnapshotSource
    description: string
    entries: PriorityChangeEntry[]
  }) => void

  type StudioTab = "profile" | "cluster" | "llm" | "steer"
  let activeTab: StudioTab = "profile"

  let aiStatus: SiyuanAIStatus = pluginInstance.aiAdapter.getStatus()
  let scopeDocs: DocExtendedRow[] = []
  let loadingDocs = true
  let busy = false
  let progressText = ""
  let abortController: AbortController | null = null

  // Tab 1: Reading Profile & Privacy
  let goalText = ""
  let lowPriorityText = ""
  let excludedNotebookIds: string[] = []
  let excludedTagsInput = "私密, 日记, private"

  // Tab 2: Embedding Cluster & Anchor Propagation
  let clusterCountInput = 0 // 0 = auto
  let clusters: TopicCluster[] = []
  let clusterMetaTip = ""
  let propagationOnlyDefault = true

  // Tab 3: Tournament & Rubric
  let tournamentMaxDocs = 24
  let rubricMaxDocs = 15
  let rubricOnlyUntriaged = true

  // Tab 4: Natural Language Steering
  let steeringInstruction = ""
  const steeringExamples = [
    "把和 AI、大模型、Agent 相关的文档优先级提高到 8.0 以上",
    "找出和过时通知、账号注册、行政事务相关的文档，降到 2 分并归档",
    "把和系统设计、分布式、架构相关的笔记优先级统一 +1.5",
  ]

  const buildCurrentProfile = (): ReadingProfile => ({
    goalText: goalText.trim(),
    lowPriorityText: lowPriorityText.trim(),
    updatedAt: new Date().toISOString(),
  })

  const buildCurrentPrivacy = (): AIPrivacyConfig => ({
    excludedNotebookIds: [...excludedNotebookIds],
    excludedTags: excludedTagsInput
      .split(/[,，\s]+/)
      .map((t) => t.replace(/^#+|#+$/g, "").trim())
      .filter(Boolean),
  })

  const cancelRunning = () => {
    if (abortController) {
      abortController.abort()
      abortController = null
    }
    busy = false
    progressText = ""
  }

  const saveProfileAndPrivacy = async () => {
    await pluginInstance.readingProfileService.saveProfile(buildCurrentProfile())
    await pluginInstance.readingProfileService.savePrivacy(buildCurrentPrivacy())
    showMessage("已保存阅读北极星与隐私黑名单", 2500, "info")
  }

  const autoDraftProfile = async () => {
    if (busy) return
    if (!aiStatus.hasChatConfig) {
      showMessage("请先在「思源设置 → AI」配置对话模型", 3500, "error")
      return
    }
    busy = true
    progressText = "正在分析高优与低优笔记，自动草拟阅读北极星..."
    try {
      await pluginInstance.readingProfileService.savePrivacy(buildCurrentPrivacy())
      const drafted = await pluginInstance.readingProfileService.draftProfileFromLibrary(scopeDocs)
      goalText = drafted.goalText
      lowPriorityText = drafted.lowPriorityText
      showMessage("已自动草拟阅读北极星，可按需微调后保存", 3000, "info")
    } catch (error: any) {
      showMessage("自动草拟失败: " + (error?.message || error), 4000, "error")
    } finally {
      busy = false
      progressText = ""
    }
  }

  const toggleExcludedNotebook = (nbId: string) => {
    excludedNotebookIds = excludedNotebookIds.includes(nbId)
      ? excludedNotebookIds.filter((id) => id !== nbId)
      : [...excludedNotebookIds, nbId]
  }

  const runClustering = async () => {
    if (busy) return
    if (!aiStatus.hasEmbeddingConfig) {
      showMessage(aiStatus.embeddingGuideMessage, 4000, "error")
      return
    }
    busy = true
    abortController = new AbortController()
    progressText = "正在增量同步思源 Embedding 向量并执行主题聚类..."
    try {
      const res = await pluginInstance.embeddingClusterService.clusterDocuments(scopeDocs, {
        privacy: buildCurrentPrivacy(),
        clusterCount: clusterCountInput > 0 ? clusterCountInput : undefined,
        signal: abortController.signal,
      })
      clusters = res.clusters
      clusterMetaTip = `已聚为 ${res.clusters.length} 个主题（覆盖 ${res.totalProcessed} 篇 · 缓存命中 ${res.cacheHits} 篇 · 新计算 ${res.newlyEmbedded} 篇 · 隐私跳过 ${res.privacyExcludedCount} 篇）`
      showMessage(`聚类完成，共生成 ${res.clusters.length} 个主题簇`, 2500, "info")
    } catch (error: any) {
      showMessage("主题聚类失败: " + (error?.message || error), 4000, "error")
    } finally {
      busy = false
      progressText = ""
      abortController = null
    }
  }

  const previewClusterChanges = async () => {
    if (clusters.length === 0) return
    const cachedMap = await pluginInstance.docVectorStore.getMany(scopeDocs.map((d) => d.id))
    const vecMap = new Map<string, Float32Array>()
    for (const [id, rec] of cachedMap.entries()) {
      vecMap.set(id, rec.vector)
    }
    const entries = await pluginInstance.embeddingClusterService.buildClusterPriorityProposals(
      clusters,
      scopeDocs,
      vecMap
    )
    if (entries.length === 0) {
      showMessage("请先拖动至少一个主题簇的目标优先级滑块", 2500, "info")
      return
    }
    onOpenPreview({
      title: "🗂️ 主题聚类批量定调预览",
      source: "ai_cluster",
      description: `AI 主题聚类定调（候选 ${entries.length} 篇）`,
      entries,
    })
  }

  const runAnchorPropagation = async () => {
    if (busy) return
    if (!aiStatus.hasEmbeddingConfig) {
      showMessage(aiStatus.embeddingGuideMessage, 4000, "error")
      return
    }
    busy = true
    abortController = new AbortController()
    progressText = "正在通过思源 Embedding 向量执行正负锚点与北极星传播..."
    try {
      const res = await pluginInstance.embeddingClusterService.buildAnchorPropagationProposals(
        scopeDocs,
        buildCurrentProfile(),
        {
          privacy: buildCurrentPrivacy(),
          onlyDefaultPriority: propagationOnlyDefault,
          signal: abortController.signal,
        }
      )
      if (res.proposals.length === 0) {
        showMessage("暂无可传播更新的文档（请先配置阅读北极星或手动评分几篇种子文档）", 3500, "info")
        return
      }
      onOpenPreview({
        title: "🧭 Embedding 语义锚点传播预览",
        source: "ai_cluster",
        description: `Embedding 锚点传播（命中缓存 ${res.cacheHits} 篇，新向量 ${res.newlyEmbedded} 篇）`,
        entries: res.proposals,
      })
    } catch (error: any) {
      showMessage("语义锚点传播失败: " + (error?.message || error), 4000, "error")
    } finally {
      busy = false
      progressText = ""
      abortController = null
    }
  }

  const runTournament = async () => {
    if (busy) return
    if (!aiStatus.hasChatConfig) {
      showMessage("请先在「思源设置 → AI」配置对话模型", 3500, "error")
      return
    }
    busy = true
    abortController = new AbortController()
    progressText = "正在准备核心队列锦标赛..."
    try {
      const res = await pluginInstance.llmPriorityService.runSetwiseTournament(
        scopeDocs,
        buildCurrentProfile(),
        {
          privacy: buildCurrentPrivacy(),
          maxDocs: tournamentMaxDocs,
          onProgress: (_d, _t, msg) => (progressText = msg),
          signal: abortController.signal,
        }
      )
      if (res.proposals.length === 0) {
        showMessage("当前核心队列暂无可精排调整项", 3000, "info")
        return
      }
      onOpenPreview({
        title: "🏆 LLM 锦标赛 Bradley-Terry 精排预览",
        source: "ai_tournament",
        description: `LLM Setwise 锦标赛（${res.windowsExecuted} 轮滑动窗口，${res.proposals.length} 篇）`,
        entries: res.proposals,
      })
    } catch (error: any) {
      showMessage("锦标赛精排失败: " + (error?.message || error), 4000, "error")
    } finally {
      busy = false
      progressText = ""
      abortController = null
    }
  }

  const runRubric = async () => {
    if (busy) return
    if (!aiStatus.hasChatConfig) {
      showMessage("请先在「思源设置 → AI」配置对话模型", 3500, "error")
      return
    }
    busy = true
    abortController = new AbortController()
    progressText = "正在执行新文档 Rubric 多维初筛..."
    try {
      const res = await pluginInstance.llmPriorityService.runRubricTriage(
        scopeDocs,
        buildCurrentProfile(),
        {
          privacy: buildCurrentPrivacy(),
          maxDocs: rubricMaxDocs,
          onlyUntriaged: rubricOnlyUntriaged,
          onProgress: (_d, _t, msg) => (progressText = msg),
          signal: abortController.signal,
        }
      )
      if (res.proposals.length === 0) {
        showMessage("当前范围内没有待初筛的文档", 3000, "info")
        return
      }
      onOpenPreview({
        title: "📋 LLM Rubric 初筛预览",
        source: "ai_rubric",
        description: `AI 多维量表初筛（评估 ${res.evaluations.length} 篇，并缓存精炼摘要）`,
        entries: res.proposals,
      })
    } catch (error: any) {
      showMessage("新文档初筛失败: " + (error?.message || error), 4000, "error")
    } finally {
      busy = false
      progressText = ""
      abortController = null
    }
  }

  const runSteering = async () => {
    if (busy || !steeringInstruction.trim()) return
    if (!aiStatus.hasChatConfig || !aiStatus.hasEmbeddingConfig) {
      showMessage("自然语言批量调权需要同时在思源中配置对话模型与 Embedding 模型", 4000, "error")
      return
    }
    busy = true
    abortController = new AbortController()
    progressText = "正在解析自然语言指令并召回匹配文档..."
    try {
      const res = await pluginInstance.llmPriorityService.planAndBuildSteeringProposals(
        steeringInstruction,
        scopeDocs,
        {
          privacy: buildCurrentPrivacy(),
          onProgress: (_d, _t, msg) => (progressText = msg),
          signal: abortController.signal,
        }
      )
      if (res.proposals.length === 0) {
        showMessage(`已解析计划「${res.plan.summary}」，但当前筛选范围内未命中需要变更的未锁定文档`, 4000, "info")
        return
      }
      onOpenPreview({
        title: "💬 自然语言批量调权预览",
        source: "ai_steer",
        description: `对话调权：${res.plan.summary}`,
        entries: res.proposals,
      })
    } catch (error: any) {
      showMessage("自然语言调权失败: " + (error?.message || error), 4000, "error")
    } finally {
      busy = false
      progressText = ""
      abortController = null
    }
  }

  onMount(async () => {
    aiStatus = pluginInstance.aiAdapter.getStatus()
    try {
      const [bundle, docs] = await Promise.all([
        pluginInstance.readingProfileService.loadBundle(),
        pluginInstance.docRepository.listDocsExtended({
          filterCondition,
          excludeVisited: false,
          excludeDone: false,
        }),
      ])
      goalText = bundle.profile.goalText
      lowPriorityText = bundle.profile.lowPriorityText
      excludedNotebookIds = [...bundle.privacy.excludedNotebookIds]
      excludedTagsInput = bundle.privacy.excludedTags.join(", ")
      scopeDocs = docs
    } catch (err: any) {
      showMessage("加载工作室数据失败: " + (err?.message || err), 3500, "error")
    } finally {
      loadingDocs = false
    }
  })

  onDestroy(() => {
    if (abortController) {
      abortController.abort()
    }
  })
</script>

<div class="ai-studio">
  <div class="status-banner">
    <div class="status-pills">
      <span class="status-pill" class:ok={aiStatus.hasChatConfig}>
        {aiStatus.hasChatConfig ? `🤖 Chat: ${aiStatus.chatModel}` : "⚠️ 未检测到思源对话模型"}
      </span>
      <span class="status-pill" class:ok={aiStatus.hasEmbeddingConfig}>
        {aiStatus.hasEmbeddingConfig ? `🧭 Embedding: ${aiStatus.embeddingModel}` : "⚠️ 未检测到思源 Embedding"}
      </span>
      <span class="status-pill">📚 范围文档：{loadingDocs ? "..." : scopeDocs.length} 篇</span>
    </div>
  </div>

  <div class="studio-tabs">
    <button class:active={activeTab === "profile"} on:click={() => (activeTab = "profile")}>🧭 北极星与隐私</button>
    <button class:active={activeTab === "cluster"} on:click={() => (activeTab = "cluster")}>🗂️ 主题聚类与传播</button>
    <button class:active={activeTab === "llm"} on:click={() => (activeTab = "llm")}>🏆 锦标赛与初筛</button>
    <button class:active={activeTab === "steer"} on:click={() => (activeTab = "steer")}>💬 对话调权</button>
  </div>

  {#if busy}
    <div class="progress-banner">
      <span>⏳ {progressText || "处理中..."}</span>
      <button class="b3-button b3-button--outline mini-btn" on:click={cancelRunning}>取消</button>
    </div>
  {/if}

  <div class="studio-body">
    {#if activeTab === "profile"}
      <div class="card-block">
        <div class="block-head">
          <h4>阅读北极星（Reading Profile）</h4>
          <button class="b3-button b3-button--outline mini-btn" on:click={autoDraftProfile} disabled={busy || loadingDocs}>
            ✨ AI 从笔记自动草拟
          </button>
        </div>
        <p class="tip">用自然语言写下你当前阶段的学习重心，所有 AI 排序、初筛与锚点传播都会围绕它对齐，告别盲打分。</p>
        <label class="field-label">当前核心关注重心（高优先级方向）</label>
        <textarea
          class="b3-text-field studio-textarea"
          rows="3"
          bind:value={goalText}
          placeholder="例如：近两个月重点攻克 AI Agent 决策架构、分布式系统与认知科学；希望优先读有原创深度的体系化笔记。"
        ></textarea>

        <label class="field-label">应压低优先级的类型（低优先级方向）</label>
        <textarea
          class="b3-text-field studio-textarea"
          rows="2"
          bind:value={lowPriorityText}
          placeholder="例如：过时的行政通知、随手剪藏的碎片新闻、已完成的历史项目记录。"
        ></textarea>
      </div>

      <div class="card-block">
        <h4>🛡️ 隐私黑名单（命中文档永不发往云端 AI）</h4>
        <label class="field-label">排除标签（逗号或空格分隔）</label>
        <input class="b3-text-field full-input" type="text" bind:value={excludedTagsInput} placeholder="私密, 日记, private" />

        {#if notebooks.length > 0}
          <label class="field-label" style="margin-top:8px;">排除笔记本</label>
          <div class="nb-grid">
            {#each notebooks as nb}
              <label class="nb-check">
                <input
                  type="checkbox"
                  checked={excludedNotebookIds.includes(nb.id)}
                  on:change={() => toggleExcludedNotebook(nb.id)}
                />
                <span>{nb.name}</span>
              </label>
            {/each}
          </div>
        {/if}

        <div class="block-actions">
          <button class="b3-button b3-button--text" on:click={saveProfileAndPrivacy} disabled={busy}>保存设置</button>
        </div>
      </div>

    {:else if activeTab === "cluster"}
      <div class="card-block">
        <h4>🗂️ Embedding 自动主题聚类（大库一键宏观分级）</h4>
        <p class="tip">把上千篇文档自动聚成若干语义主题簇，你只需拖动主题滑块，即可一次性为全库定调。</p>
        <div class="inline-row">
          <label class="inline-field">
            <span>主题簇数（0=自动）</span>
            <input class="b3-text-field num-input" type="number" min="0" max="24" bind:value={clusterCountInput} />
          </label>
          <button class="b3-button b3-button--text" on:click={runClustering} disabled={busy || loadingDocs}>
            开始向量聚类
          </button>
          {#if clusters.length > 0}
            <button class="b3-button b3-button--outline" on:click={previewClusterChanges} disabled={busy}>
              生成变更预览 ({clusters.length} 簇)
            </button>
          {/if}
        </div>
        {#if clusterMetaTip}
          <div class="meta-tip">{clusterMetaTip}</div>
        {/if}

        {#if clusters.length > 0}
          <div class="cluster-list">
            {#each clusters as cluster (cluster.id)}
              <div class="cluster-card">
                <div class="cluster-top">
                  <strong>{cluster.name}</strong>
                  <span class="cluster-count">{cluster.memberDocIds.length} 篇 · 现均分 {cluster.avgPriority.toFixed(1)}</span>
                </div>
                <div class="cluster-desc">{cluster.description}</div>
                <div class="cluster-reps">代表：{cluster.representativeTitles.slice(0, 3).join(" / ")}</div>
                <div class="cluster-slider-row">
                  <span>目标优先级</span>
                  <input type="range" min="0" max="10" step="0.5" bind:value={cluster.targetPriority} />
                  <strong>{cluster.targetPriority.toFixed(1)}</strong>
                </div>
              </div>
            {/each}
          </div>
        {/if}
      </div>

      <div class="card-block">
        <h4>🧭 锚点语义传播（Rocchio / k-NN）</h4>
        <p class="tip">结合你的「阅读北极星」与已手动评分的高/低分种子文档，在向量空间毫秒级推算其余未评文档的平滑优先级。</p>
        <div class="inline-row">
          <label class="nb-check">
            <input type="checkbox" bind:checked={propagationOnlyDefault} />
            <span>仅针对默认 5.0 的未评文档</span>
          </label>
          <button class="b3-button b3-button--outline" on:click={runAnchorPropagation} disabled={busy || loadingDocs}>
            生成锚点传播预览
          </button>
        </div>
      </div>

    {:else if activeTab === "llm"}
      <div class="card-block">
        <h4>🏆 LLM Setwise 锦标赛 + Bradley-Terry 全局精排</h4>
        <p class="tip">每次 8 篇随机乱序相对排序 + 重叠窗口，彻底克服单篇打分扎堆和位置偏置，适合精修核心待读队列。</p>
        <div class="inline-row">
          <label class="inline-field">
            <span>参与精排文档数（Top N）</span>
            <input class="b3-text-field num-input" type="number" min="4" max="80" bind:value={tournamentMaxDocs} />
          </label>
          <span class="tip-inline">预计调用约 {Math.max(1, Math.ceil(tournamentMaxDocs / 4))} 次对话模型</span>
          <button class="b3-button b3-button--text" on:click={runTournament} disabled={busy || loadingDocs}>
            启动锦标赛精排
          </button>
        </div>
      </div>

      <div class="card-block">
        <h4>📋 新文档多维量表（Rubric）增量初筛</h4>
        <p class="tip">按“目标契合度 / 信息密度 / 紧迫度”三维度为新入库文档给出初评，并顺手缓存 20 字精炼摘要供后续复用。</p>
        <div class="inline-row">
          <label class="inline-field">
            <span>本次初筛上限</span>
            <input class="b3-text-field num-input" type="number" min="1" max="60" bind:value={rubricMaxDocs} />
          </label>
          <label class="nb-check">
            <input type="checkbox" bind:checked={rubricOnlyUntriaged} />
            <span>仅筛选默认 5.0 / Inbox 新文档</span>
          </label>
          <button class="b3-button b3-button--outline" on:click={runRubric} disabled={busy || loadingDocs}>
            开始 Rubric 初筛
          </button>
        </div>
      </div>

    {:else if activeTab === "steer"}
      <div class="card-block">
        <h4>💬 自然语言对话式批量调权</h4>
        <p class="tip">直接用一句话指挥系统重组整批文档优先级（通过思源语义检索精准召回，先预览勾选再应用，支持一键撤销）。</p>
        <textarea
          class="b3-text-field studio-textarea"
          rows="3"
          bind:value={steeringInstruction}
          placeholder="输入你的调权指令..."
        ></textarea>
        <div class="example-chips">
          {#each steeringExamples as ex}
            <button class="ex-chip" on:click={() => (steeringInstruction = ex)}>{ex}</button>
          {/each}
        </div>
        <div class="block-actions">
          <button class="b3-button b3-button--text" on:click={runSteering} disabled={busy || loadingDocs || !steeringInstruction.trim()}>
            ✨ 解析并生成变更预览
          </button>
        </div>
      </div>
    {/if}
  </div>

  <div class="studio-footer">
    <button class="b3-button b3-button--cancel" on:click={() => dialog?.destroy()}>关闭</button>
  </div>
</div>

<style>
  .ai-studio {
    padding: 14px 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    color: var(--b3-theme-on-background);
  }

  .status-banner {
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--b3-theme-surface);
    border: 1px solid var(--b3-border-color);
  }

  .status-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    font-size: 12px;
  }

  .status-pill {
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--b3-theme-background);
    border: 1px solid var(--b3-border-color);
  }

  .status-pill.ok {
    border-color: var(--b3-theme-primary);
    color: var(--b3-theme-primary);
  }

  .studio-tabs {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 6px;
  }

  .studio-tabs button {
    padding: 7px 6px;
    font-size: 12px;
    border-radius: 6px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-surface);
    cursor: pointer;
  }

  .studio-tabs button.active {
    background: var(--b3-theme-primary);
    color: var(--b3-theme-on-primary, #fff);
    border-color: var(--b3-theme-primary);
    font-weight: 600;
  }

  .progress-banner {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 8px 12px;
    border-radius: 6px;
    background: var(--b3-theme-surface);
    border: 1px solid var(--b3-theme-primary);
    font-size: 12px;
  }

  .studio-body {
    max-height: 440px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .card-block {
    padding: 12px 14px;
    border-radius: 8px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .card-block h4 {
    margin: 0;
    font-size: 14px;
  }

  .block-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }

  .tip,
  .tip-inline,
  .meta-tip {
    margin: 0;
    font-size: 12px;
    color: var(--b3-theme-on-surface-light);
  }

  .field-label {
    font-size: 12px;
    font-weight: 500;
  }

  .studio-textarea,
  .full-input {
    width: 100%;
    box-sizing: border-box;
    font-size: 12px;
  }

  .nb-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 14px;
  }

  .nb-check {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    cursor: pointer;
  }

  .inline-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
  }

  .inline-field {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
  }

  .num-input {
    width: 68px;
  }

  .cluster-list {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    max-height: 240px;
    overflow-y: auto;
  }

  .cluster-card {
    padding: 8px 10px;
    border-radius: 6px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-background);
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
  }

  .cluster-top {
    display: flex;
    justify-content: space-between;
    gap: 6px;
  }

  .cluster-count,
  .cluster-desc,
  .cluster-reps {
    font-size: 11px;
    color: var(--b3-theme-on-surface-light);
  }

  .cluster-slider-row {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 4px;
    font-size: 11px;
  }

  .cluster-slider-row input {
    flex: 1;
    accent-color: var(--b3-theme-primary);
  }

  .example-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .ex-chip {
    padding: 3px 8px;
    font-size: 11px;
    border-radius: 999px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-background);
    color: var(--b3-theme-on-surface);
    cursor: pointer;
    text-align: left;
  }

  .ex-chip:hover {
    border-color: var(--b3-theme-primary);
    color: var(--b3-theme-primary);
  }

  .block-actions {
    display: flex;
    justify-content: flex-end;
    margin-top: 4px;
  }

  .mini-btn {
    padding: 2px 8px;
    font-size: 11px;
  }

  .studio-footer {
    display: flex;
    justify-content: flex-end;
    padding-top: 8px;
    border-top: 1px solid var(--b3-border-color);
  }

  @media (max-width: 680px) {
    .studio-tabs {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .cluster-list {
      grid-template-columns: 1fr;
    }
  }
</style>
