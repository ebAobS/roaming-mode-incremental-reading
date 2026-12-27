<!--
  Phase 4B 小文档与相似文档安全无损智能合并工作台
  用户完全掌控：勾选成员 / 调整合并先后顺序 / 选择旧标题或AI新标题 / 选择原生无损块移动或AI融稿预览。
-->
<script lang="ts">
  import { onDestroy } from "svelte"
  import { showMessage } from "siyuan"
  import type RandomDocPlugin from "../../index"
  import type {
    EnrichedMergeProposal,
    MergeExecutionMode,
  } from "../../service/DocumentMergeService"

  export let pluginInstance: RandomDocPlugin
  export let filterCondition: string = ""
  export let dialog: any
  export let onMerged: (() => void | Promise<void>) | undefined = undefined

  let similarityThreshold = 0.80
  let maxSmallCharCount = 300
  let enableLlmEnrich = true

  let busy = false
  let progressMsg = ""
  let abortController: AbortController | null = null

  let proposals: EnrichedMergeProposal[] = []
  let activeIndex = 0
  let scanStats = ""

  // Per-proposal interactive review state
  let mergeMode: MergeExecutionMode = "lossless_move"
  let insertSectionHeadings = true
  let softArchiveSources = true
  let titleChoiceMode: "doc" | "ai" | "custom" = "doc"
  let selectedTitleValue = ""
  let customTitle = ""
  let synthesizedDraft = ""
  let draftLoading = false

  $: activeProposal = proposals[activeIndex] || null
  $: selectedDocs = activeProposal ? activeProposal.docs.filter((d) => d.selected) : []
  $: totalIncomingRefs = selectedDocs.slice(1).reduce((s, d) => s + d.incomingDocRefs, 0)
  $: totalChildDocs = selectedDocs.slice(1).reduce((s, d) => s + d.childDocCount, 0)
  $: effectiveTitle =
    titleChoiceMode === "custom"
      ? customTitle.trim() || selectedDocs[0]?.title || ""
      : selectedTitleValue || selectedDocs[0]?.title || ""

  const relationBadges: Record<EnrichedMergeProposal["relationLabel"], string> = {
    duplicate: "🔁 高度重复",
    complementary: "🧩 主题互补",
    fragment: "📎 碎片归并",
  }

  const syncSelectionDefaults = (proposal: EnrichedMergeProposal | null) => {
    synthesizedDraft = ""
    mergeMode = "lossless_move"
    if (!proposal) return
    titleChoiceMode = "doc"
    selectedTitleValue = proposal.docs[0]?.title || ""
    customTitle = proposal.suggestedTitles[0] || proposal.docs[0]?.title || ""
  }

  const selectProposal = (idx: number) => {
    activeIndex = idx
    syncSelectionDefaults(proposals[idx] || null)
  }

  const startScan = async () => {
    if (busy) return
    busy = true
    abortController = new AbortController()
    progressMsg = "正在扫描相似文档与短碎片文档..."
    try {
      const { privacy } = await pluginInstance.readingProfileService.loadBundle()
      const res = await pluginInstance.documentMergeService.scanProposals({
        filterCondition,
        similarityThreshold,
        maxSmallCharCount,
        enableLlmEnrich,
        privacy,
        onProgress: (msg) => (progressMsg = msg),
        signal: abortController.signal,
      })
      proposals = res.proposals
      activeIndex = 0
      syncSelectionDefaults(proposals[0] || null)
      scanStats = `已扫描 ${res.totalScanned} 篇 · 发现 ${res.proposals.length} 组待审提案（过滤模板误报 ${res.filteredFalsePositives} 组 · 隐私跳过 ${res.privacyExcludedCount} 篇）`
      if (proposals.length === 0) {
        showMessage("当前筛选范围内暂未发现需要合并的相似文档或短碎片文档", 3500, "info")
      }
    } catch (err: any) {
      showMessage("扫描合并提案失败: " + (err?.message || err), 4000, "error")
    } finally {
      busy = false
      progressMsg = ""
      abortController = null
    }
  }

  const moveDocOrder = (index: number, delta: -1 | 1) => {
    if (!activeProposal) return
    const nextIdx = index + delta
    if (nextIdx < 0 || nextIdx >= activeProposal.docs.length) return
    const arr = [...activeProposal.docs]
    const [moved] = arr.splice(index, 1)
    arr.splice(nextIdx, 0, moved)
    activeProposal.docs = arr
    proposals = [...proposals]
    if (titleChoiceMode === "doc" && !arr.some((d) => d.selected && d.title === selectedTitleValue)) {
      selectedTitleValue = arr.find((d) => d.selected)?.title || ""
    }
  }

  const toggleDocSelected = (docId: string) => {
    if (!activeProposal) return
    activeProposal.docs = activeProposal.docs.map((d) =>
      d.docId === docId ? { ...d, selected: !d.selected } : d
    )
    proposals = [...proposals]
  }

  const generateAiDraft = async () => {
    if (!activeProposal || selectedDocs.length < 2 || draftLoading) return
    draftLoading = true
    try {
      synthesizedDraft = await pluginInstance.documentMergeService.generateDraftForPreview(
        selectedDocs.map((d) => d.docId),
        effectiveTitle
      )
      showMessage("AI 去重融稿草稿已生成，请在下方审阅或微调后确认执行", 3000, "info")
    } catch (err: any) {
      showMessage("生成 AI 融稿失败: " + (err?.message || err), 4000, "error")
    } finally {
      draftLoading = false
    }
  }

  const rejectCurrentProposal = async () => {
    if (!activeProposal || busy) return
    await pluginInstance.documentMergeService.rejectProposal(activeProposal.docs.map((d) => d.docId))
    proposals = proposals.filter((_, idx) => idx !== activeIndex)
    activeIndex = Math.min(activeIndex, Math.max(0, proposals.length - 1))
    syncSelectionDefaults(proposals[activeIndex] || null)
    showMessage("已加入拒绝名单，今后不再提议合并该组合", 2500, "info")
  }

  const skipCurrentProposal = () => {
    if (proposals.length <= 1) return
    activeIndex = (activeIndex + 1) % proposals.length
    syncSelectionDefaults(proposals[activeIndex] || null)
  }

  const executeCurrentMerge = async () => {
    if (!activeProposal || selectedDocs.length < 2 || busy) return
    if (mergeMode === "ai_synthesize" && !synthesizedDraft.trim()) {
      showMessage("请先点击“生成 AI 融稿预览”审核草稿内容", 3000, "info")
      return
    }

    busy = true
    progressMsg = "正在备份原文并执行安全无损合并..."
    try {
      const res = await pluginInstance.documentMergeService.executeMerge({
        orderedDocIds: selectedDocs.map((d) => d.docId),
        targetTitle: effectiveTitle,
        mode: mergeMode,
        insertSectionHeadings,
        synthesizedMarkdown: mergeMode === "ai_synthesize" ? synthesizedDraft : undefined,
        softArchiveSources,
      })

      showMessage(
        `合并成功！《${res.hostTitle}》已无损迁入 ${res.movedBlockCount} 个块，${res.archivedSourceCount} 篇源文档已软归档（原文已备份）`,
        4000,
        "info"
      )
      proposals = proposals.filter((_, idx) => idx !== activeIndex)
      activeIndex = Math.min(activeIndex, Math.max(0, proposals.length - 1))
      syncSelectionDefaults(proposals[activeIndex] || null)
      await onMerged?.()
    } catch (err: any) {
      showMessage("执行合并失败: " + (err?.message || err), 4500, "error")
    } finally {
      busy = false
      progressMsg = ""
    }
  }

  onDestroy(() => {
    abortController?.abort()
  })
</script>

<div class="merge-modal">
  <div class="merge-top">
    <div class="scan-controls">
      <label class="opt">
        相似阈值
        <input class="b3-text-field num-sm" type="number" min="0.65" max="0.95" step="0.02" bind:value={similarityThreshold} />
      </label>
      <label class="opt">
        小文档上限(字)
        <input class="b3-text-field num-sm" type="number" min="80" max="800" step="50" bind:value={maxSmallCharCount} />
      </label>
      <label class="opt">
        <input type="checkbox" bind:checked={enableLlmEnrich} />
        AI 去误报并提炼标题
      </label>
      <button class="b3-button b3-button--text mini-btn" on:click={startScan} disabled={busy}>
        {busy ? "扫描中..." : "🔍 扫描合并提案"}
      </button>
    </div>
    {#if scanStats}
      <div class="scan-stats">{scanStats}</div>
    {/if}
  </div>

  {#if busy}
    <div class="progress-msg">⏳ {progressMsg || "处理中..."}</div>
  {/if}

  {#if proposals.length === 0 && !busy}
    <div class="empty-box">
      <p>点击上方 <strong>「扫描合并提案」</strong>，系统将基于思源 Embedding 与双链图谱同时发现「相似/重复文档」与「短碎片归并」候选。</p>
      <p class="sub-tip">默认自动保护 #原子笔记#、#闪卡#、#日记# 与含子文档节点；默认采用原生块移动零断链，旧文档移入归档区绝不直接物理删除。</p>
    </div>
  {:else if activeProposal}
    <div class="merge-workspace">
      <div class="proposal-queue">
        {#each proposals as p, idx (p.id)}
          <button class="queue-item" class:active={idx === activeIndex} on:click={() => selectProposal(idx)}>
            <div class="q-badge">{relationBadges[p.relationLabel]} · {(p.similarity * 100).toFixed(0)}%</div>
            <div class="q-title">{p.docs[0]?.title} 等 {p.docs.length} 篇</div>
          </button>
        {/each}
      </div>

      <div class="proposal-detail">
        <div class="detail-head">
          <div>
            <span class="rel-pill">{relationBadges[activeProposal.relationLabel]}</span>
            <span class="reason-txt">{activeProposal.reason}</span>
          </div>
          <div class="head-btns">
            <button class="b3-button b3-button--outline mini-btn" on:click={skipCurrentProposal} disabled={proposals.length <= 1}>跳过</button>
            <button class="b3-button b3-button--outline mini-btn" on:click={rejectCurrentProposal} disabled={busy}>🚫 永不再提</button>
          </div>
        </div>

        <div class="section-box">
          <h5>1. 勾选参与文档 & 调整合并先后顺序（第 1 篇作为主宿主保留原路径与 ID）</h5>
          <div class="doc-order-list">
            {#each activeProposal.docs as doc, idx (doc.docId)}
              <div class="doc-order-row" class:unchecked={!doc.selected}>
                <input type="checkbox" checked={doc.selected} on:change={() => toggleDocSelected(doc.docId)} />
                <div class="order-btns">
                  <button class="ord-btn" on:click={() => moveDocOrder(idx, -1)} disabled={idx === 0} title="上移">↑</button>
                  <button class="ord-btn" on:click={() => moveDocOrder(idx, 1)} disabled={idx === activeProposal.docs.length - 1} title="下移">↓</button>
                </div>
                <div class="doc-order-info">
                  <div class="doc-order-top">
                    <span class="role-tag">{idx === 0 && doc.selected ? "主宿主" : "并入"}</span>
                    <strong>{doc.title}</strong>
                    <span class="meta-sm">{doc.charCount}字 · P={doc.priority.toFixed(1)}</span>
                    {#if doc.incomingDocRefs > 0}
                      <span class="warn-sm">🔗 {doc.incomingDocRefs} 处文档反链</span>
                    {/if}
                    {#if doc.childDocCount > 0}
                      <span class="warn-sm">📁 {doc.childDocCount} 子文档</span>
                    {/if}
                  </div>
                  <div class="doc-snip">{doc.snippet}</div>
                </div>
              </div>
            {/each}
          </div>
        </div>

        <div class="section-box">
          <h5>2. 选择合并后标题</h5>
          <div class="title-options">
            {#each selectedDocs as d (d.docId)}
              <label class="radio-opt">
                <input
                  type="radio"
                  name="mergeTitle"
                  checked={titleChoiceMode === "doc" && selectedTitleValue === d.title}
                  on:change={() => {
                    titleChoiceMode = "doc"
                    selectedTitleValue = d.title
                  }}
                />
                <span>沿用：《{d.title}》</span>
              </label>
            {/each}
            {#each activeProposal.suggestedTitles as aiTitle}
              <label class="radio-opt">
                <input
                  type="radio"
                  name="mergeTitle"
                  checked={titleChoiceMode === "ai" && selectedTitleValue === aiTitle}
                  on:change={() => {
                    titleChoiceMode = "ai"
                    selectedTitleValue = aiTitle
                  }}
                />
                <span>✨ AI 建议：《{aiTitle}》</span>
              </label>
            {/each}
            <label class="radio-opt custom-opt">
              <input
                type="radio"
                name="mergeTitle"
                checked={titleChoiceMode === "custom"}
                on:change={() => (titleChoiceMode = "custom")}
              />
              <span>自定义：</span>
              <input
                class="b3-text-field custom-title-input"
                type="text"
                bind:value={customTitle}
                on:focus={() => (titleChoiceMode = "custom")}
                placeholder="输入新标题..."
              />
            </label>
          </div>
        </div>

        <div class="section-box">
          <h5>3. 合并方式与数据安全保障</h5>
          <div class="mode-options">
            <label class="radio-opt">
              <input type="radio" bind:group={mergeMode} value="lossless_move" />
              <span>🛡️ <strong>无损块级迁移（推荐）</strong>：原生 <code>moveBlock</code> 物理移入子块，保留 100% Block ID 与外部块双链零断裂</span>
            </label>
            {#if mergeMode === "lossless_move"}
              <label class="sub-check">
                <input type="checkbox" bind:checked={insertSectionHeadings} />
                在每篇并入内容前插入 <code>## 原文档标题</code> 分节标题
              </label>
            {/if}
            <label class="radio-opt">
              <input type="radio" bind:group={mergeMode} value="ai_synthesize" />
              <span>✨ <strong>AI 智能去重融稿</strong>：按指定顺序消除重复、重组大纲，先预览编辑草稿再写入</span>
            </label>
            {#if mergeMode === "ai_synthesize"}
              <div class="synth-box">
                <button class="b3-button b3-button--outline mini-btn" on:click={generateAiDraft} disabled={draftLoading || selectedDocs.length < 2}>
                  {draftLoading ? "正在生成 AI 融稿..." : "✨ 生成 / 重新生成 AI 融稿预览"}
                </button>
                <textarea
                  class="b3-text-field synth-ta"
                  rows="6"
                  bind:value={synthesizedDraft}
                  placeholder="点击上方按钮生成去重融稿草稿，你可以直接在此微调后再确认合并..."
                ></textarea>
              </div>
            {/if}
            <label class="sub-check">
              <input type="checkbox" bind:checked={softArchiveSources} />
              合并后将源文档软归档至 <code>/_已合并文档归档</code> 并移出漫游池（不物理删除，且自动备份原文）
            </label>
          </div>

          {#if totalIncomingRefs > 0 || totalChildDocs > 0}
            <div class="safety-alert">
              ⚠️ 安全提示：被并入文档包含
              {#if totalIncomingRefs > 0}<strong>{totalIncomingRefs} 处文档级外部反链</strong>（将在源文档保留重定向跳转存根）{/if}
              {#if totalIncomingRefs > 0 && totalChildDocs > 0}，且包含{/if}
              {#if totalChildDocs > 0}<strong>{totalChildDocs} 篇子文档</strong>（将自动安全挂载到主宿主文档下）{/if}。
            </div>
          {/if}
        </div>
      </div>
    </div>
  {/if}

  <div class="merge-footer">
    <button class="b3-button b3-button--cancel" on:click={() => dialog?.destroy()} disabled={busy}>关闭</button>
    {#if activeProposal}
      <button
        class="b3-button b3-button--text"
        on:click={executeCurrentMerge}
        disabled={busy || selectedDocs.length < 2}
      >
        {busy ? "执行中..." : `确认合并 (${selectedDocs.length} 篇 → 《${effectiveTitle}》)`}
      </button>
    {/if}
  </div>
</div>

<style>
  .merge-modal {
    padding: 14px 18px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    color: var(--b3-theme-on-background);
  }

  .merge-top {
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--b3-theme-surface);
    border: 1px solid var(--b3-border-color);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .scan-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    font-size: 12px;
  }

  .opt {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .num-sm {
    width: 60px;
    padding: 2px 4px;
  }

  .scan-stats {
    font-size: 11px;
    color: var(--b3-theme-on-surface-light);
  }

  .progress-msg {
    padding: 8px 12px;
    border-radius: 6px;
    border: 1px solid var(--b3-theme-primary);
    background: var(--b3-theme-surface);
    font-size: 12px;
  }

  .empty-box {
    padding: 34px 20px;
    text-align: center;
    background: var(--b3-theme-surface);
    border-radius: 8px;
    font-size: 13px;
  }

  .sub-tip {
    font-size: 12px;
    color: var(--b3-theme-on-surface-light);
    margin-top: 6px;
  }

  .merge-workspace {
    display: grid;
    grid-template-columns: 190px 1fr;
    gap: 12px;
    max-height: 440px;
  }

  .proposal-queue {
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 6px;
    border-right: 1px solid var(--b3-border-color);
    padding-right: 8px;
  }

  .queue-item {
    text-align: left;
    padding: 8px;
    border-radius: 6px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-surface);
    cursor: pointer;
  }

  .queue-item.active {
    border-color: var(--b3-theme-primary);
    background: var(--b3-theme-background);
  }

  .q-badge {
    font-size: 10px;
    color: var(--b3-theme-primary);
    margin-bottom: 3px;
  }

  .q-title {
    font-size: 12px;
    font-weight: 500;
    line-height: 1.35;
  }

  .proposal-detail {
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding-right: 4px;
  }

  .detail-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .rel-pill {
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    background: var(--b3-theme-primary);
    color: var(--b3-theme-on-primary, #fff);
    margin-right: 6px;
  }

  .reason-txt {
    font-size: 12px;
    color: var(--b3-theme-on-surface-light);
  }

  .head-btns {
    display: flex;
    gap: 6px;
  }

  .section-box {
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .section-box h5 {
    margin: 0;
    font-size: 12px;
    color: var(--b3-theme-on-surface);
  }

  .doc-order-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .doc-order-row {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 7px 8px;
    border-radius: 6px;
    background: var(--b3-theme-background);
    border: 1px solid var(--b3-border-color);
  }

  .doc-order-row.unchecked {
    opacity: 0.5;
  }

  .order-btns {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .ord-btn {
    padding: 0 5px;
    font-size: 10px;
    border: 1px solid var(--b3-border-color);
    border-radius: 3px;
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-surface);
    cursor: pointer;
  }

  .ord-btn:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }

  .doc-order-info {
    flex: 1;
    min-width: 0;
  }

  .doc-order-top {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    font-size: 12px;
  }

  .role-tag {
    padding: 1px 5px;
    border-radius: 4px;
    font-size: 10px;
    background: var(--b3-theme-primary);
    color: var(--b3-theme-on-primary, #fff);
  }

  .meta-sm {
    font-size: 11px;
    color: var(--b3-theme-on-surface-light);
    font-family: monospace;
  }

  .warn-sm {
    font-size: 10px;
    color: #d97706;
  }

  .doc-snip {
    margin-top: 3px;
    font-size: 11px;
    color: var(--b3-theme-on-surface-light);
    line-height: 1.4;
  }

  .title-options,
  .mode-options {
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 12px;
  }

  .radio-opt,
  .sub-check {
    display: flex;
    align-items: center;
    gap: 6px;
    cursor: pointer;
  }

  .sub-check {
    padding-left: 18px;
    font-size: 11px;
    color: var(--b3-theme-on-surface-light);
  }

  .custom-title-input {
    flex: 1;
    max-width: 300px;
    font-size: 12px;
  }

  .synth-box {
    padding-left: 18px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .synth-ta {
    width: 100%;
    box-sizing: border-box;
    font-size: 12px;
  }

  .safety-alert {
    padding: 8px 10px;
    border-radius: 6px;
    border: 1px solid #d97706;
    font-size: 11px;
    color: #b45309;
    background: var(--b3-theme-background);
  }

  .mini-btn {
    padding: 2px 8px;
    font-size: 11px;
  }

  .merge-footer {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
    padding-top: 8px;
    border-top: 1px solid var(--b3-border-color);
  }

  @media (max-width: 720px) {
    .merge-workspace {
      grid-template-columns: 1fr;
    }
    .proposal-queue {
      border-right: none;
      border-bottom: 1px solid var(--b3-border-color);
      padding-right: 0;
      padding-bottom: 8px;
      flex-direction: row;
      overflow-x: auto;
    }
    .queue-item {
      min-width: 150px;
    }
  }
</style>
