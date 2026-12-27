<!--
  Phase 4A 迭代式人机协同目录树归类整理工作台
  工作闭环：AI试分一小批 -> 按目标目录分组三态审核（认可/纠偏/拒绝拉黑）-> 事务落盘（支持整轮Undo）
  -> 动态更新目录Embedding质心与个人分类准则 -> 带着新经验进入下一轮，滚雪球越分越准！
-->
<script lang="ts">
  import { onDestroy, onMount } from "svelte"
  import { showMessage } from "siyuan"
  import type RandomDocPlugin from "../../index"
  import type { DirectoryNode } from "../../domain/types"
  import type {
    FilingProposalItem,
    FilingRoundResult,
  } from "../../service/TaxonomyFilingService"

  export let pluginInstance: RandomDocPlugin
  export let filterCondition: string = ""
  export let dialog: any
  export let onCommitted: (() => void | Promise<void>) | undefined = undefined

  let roundNumber = 1
  let batchSize = 12
  let maxTargetDepth = 3
  let allowNewFolder = false

  let busy = false
  let progressMsg = ""
  let abortController: AbortController | null = null

  let roundResult: FilingRoundResult | null = null
  let proposals: FilingProposalItem[] = []
  let availableTargets: DirectoryNode[] = []
  let rulebook: string[] = []
  let showRulebook = false
  let rulebookText = ""
  let targetSearch = ""
  let totalMovedSession = 0

  $: approvedOrCorrectedCount = proposals.filter(
    (p) => p.action === "approve" || p.action === "correct"
  ).length
  $: rejectedCount = proposals.filter((p) => p.action === "reject").length

  // Group proposals by their suggested target directory for fast bulk approval
  $: groupedByTarget = (() => {
    const map = new Map<string, { targetId: string; targetHpath: string; items: FilingProposalItem[] }>()
    for (const p of proposals) {
      const key = p.suggestedTargetId
      const existing = map.get(key) || {
        targetId: p.suggestedTargetId,
        targetHpath: p.suggestedTargetHpath,
        items: [],
      }
      existing.items.push(p)
      map.set(key, existing)
    }
    return Array.from(map.values()).sort((a, b) => b.items.length - a.items.length)
  })()

  $: filteredTargets = targetSearch.trim()
    ? availableTargets.filter((t) =>
        `${t.hpath} ${t.title}`.toLowerCase().includes(targetSearch.trim().toLowerCase())
      )
    : availableTargets

  const loadRound = async (nextRoundNum = roundNumber) => {
    if (busy) return
    busy = true
    abortController = new AbortController()
    progressMsg = "正在准备本轮迭代归类..."
    try {
      const { privacy } = await pluginInstance.readingProfileService.loadBundle()
      const res = await pluginInstance.taxonomyFilingService.generateNextRound({
        sourceFilterCondition: filterCondition,
        batchSize,
        maxTargetDepth,
        allowNewFolder,
        roundNumber: nextRoundNum,
        privacy,
        onProgress: (msg) => (progressMsg = msg),
        signal: abortController.signal,
      })
      roundNumber = res.roundNumber
      roundResult = res
      proposals = res.proposals
      availableTargets = res.availableTargets
      rulebook = res.rulebook
      rulebookText = res.rulebook.join("\n")

      if (res.proposals.length === 0) {
        showMessage("当前筛选范围内所有文档均已归类完成（或没有可用目标目录）！", 3500, "info")
      }
    } catch (err: any) {
      showMessage("生成归类建议失败: " + (err?.message || err), 4000, "error")
    } finally {
      busy = false
      progressMsg = ""
      abortController = null
    }
  }

  const approveWholeGroup = (targetId: string) => {
    proposals = proposals.map((p) =>
      p.suggestedTargetId === targetId
        ? { ...p, action: "approve", chosenTargetId: p.suggestedTargetId }
        : p
    )
  }

  const setItemAction = (docId: string, action: FilingProposalItem["action"]) => {
    proposals = proposals.map((p) => (p.docId === docId ? { ...p, action } : p))
  }

  const useBackupTarget = (docId: string) => {
    proposals = proposals.map((p) =>
      p.docId === docId && p.backupTargetId
        ? { ...p, action: "correct", chosenTargetId: p.backupTargetId }
        : p
    )
  }

  const onTargetChange = (docId: string, newTargetId: string) => {
    proposals = proposals.map((p) =>
      p.docId === docId
        ? {
            ...p,
            chosenTargetId: newTargetId,
            action: newTargetId === p.suggestedTargetId ? "approve" : "correct",
          }
        : p
    )
  }

  const commitAndAdvance = async (startNextImmediately = true) => {
    if (busy || proposals.length === 0) return
    if (approvedOrCorrectedCount === 0 && rejectedCount === 0) {
      showMessage("请至少勾选认可、微调或拒绝一篇文档，或直接点击“换下一批”", 3000, "info")
      return
    }

    busy = true
    progressMsg = "正在安全移动文档（保留全部双链）并沉淀经验..."
    try {
      const res = await pluginInstance.taxonomyFilingService.commitReviewRound({
        proposals,
        availableTargets,
        roundNumber,
      })
      totalMovedSession += res.movedCount
      showMessage(
        `第 ${roundNumber} 轮已落盘：移动 ${res.movedCount} 篇（认可 ${res.approvedCount} / 纠偏 ${res.correctedCount} / 拒选 ${res.rejectedCount}），支持一键撤销`,
        3500,
        "info"
      )
      await onCommitted?.()

      // Every 2 rounds or >= 3 corrections, optionally auto-refresh rulebook if chat is ready
      if (res.correctedCount >= 2 && pluginInstance.aiAdapter.getStatus().hasChatConfig) {
        progressMsg = "检测到路径纠偏，正在自动提炼更新你的个人分类准则..."
        try {
          rulebook = await pluginInstance.taxonomyFilingService.induceAndSaveRulebook()
          rulebookText = rulebook.join("\n")
        } catch {
          // Non-fatal
        }
      }

      busy = false
      progressMsg = ""

      if (startNextImmediately) {
        await loadRound(roundNumber + 1)
      } else {
        roundNumber += 1
        proposals = []
      }
    } catch (err: any) {
      showMessage("落盘失败: " + (err?.message || err), 4000, "error")
      busy = false
      progressMsg = ""
    }
  }

  const saveRulebookManual = async () => {
    const lines = rulebookText
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
    rulebook = await pluginInstance.taxonomyFilingService.saveRulebook(lines)
    rulebookText = rulebook.join("\n")
    showMessage(`已保存 ${rulebook.length} 条个人分类准则，将在下一轮立即生效`, 2500, "info")
  }

  const induceRulesNow = async () => {
    if (busy) return
    busy = true
    progressMsg = "正在根据历史审核记录提炼个人分类准则..."
    try {
      rulebook = await pluginInstance.taxonomyFilingService.induceAndSaveRulebook()
      rulebookText = rulebook.join("\n")
      showMessage(`已提炼 ${rulebook.length} 条分类准则`, 2500, "info")
    } catch (err: any) {
      showMessage("提炼准则失败: " + (err?.message || err), 3500, "error")
    } finally {
      busy = false
      progressMsg = ""
    }
  }

  onMount(async () => {
    const mem = await pluginInstance.governanceStore.getFilingMemory()
    rulebook = mem.rulebook
    rulebookText = mem.rulebook.join("\n")
  })

  onDestroy(() => {
    abortController?.abort()
  })
</script>

<div class="filing-modal">
  <div class="filing-top-bar">
    <div class="top-stats">
      <span>📂 第 <strong>{roundNumber}</strong> 轮</span>
      {#if roundResult}
        <span>待归类 <strong>{roundResult.totalUnfiled}</strong> 篇 · 累计已归类 <strong>{roundResult.totalFiled}</strong> 篇</span>
      {/if}
      {#if totalMovedSession > 0}
        <span class="highlight-stat">本次已移动 {totalMovedSession} 篇</span>
      {/if}
    </div>
    <div class="top-controls">
      <label class="inline-opt">
        每批
        <input class="b3-text-field num-sm" type="number" min="4" max="24" bind:value={batchSize} />
        篇
      </label>
      <label class="inline-opt">
        目标最大深度
        <input class="b3-text-field num-sm" type="number" min="1" max="6" bind:value={maxTargetDepth} />
      </label>
      <label class="inline-opt" title="关闭时严格只分到已有目录，绝不擅自建新目录">
        <input type="checkbox" bind:checked={allowNewFolder} />
        允许提议新目录
      </label>
      <button class="b3-button b3-button--outline mini-btn" on:click={() => (showRulebook = !showRulebook)}>
        📜 分类准则 ({rulebook.length})
      </button>
      <button class="b3-button b3-button--text mini-btn" on:click={() => loadRound(roundNumber)} disabled={busy}>
        {proposals.length > 0 ? "重新试分本轮" : "开始本轮试分"}
      </button>
    </div>
  </div>

  {#if showRulebook}
    <div class="rulebook-box">
      <div class="rulebook-head">
        <strong>📜 我的个人分类准则（每行一条，AI 每轮试分均严格遵守）</strong>
        <div class="rulebook-btns">
          <button class="b3-button b3-button--outline mini-btn" on:click={induceRulesNow} disabled={busy}>✨ 从历史纠偏提炼</button>
          <button class="b3-button b3-button--text mini-btn" on:click={saveRulebookManual} disabled={busy}>保存准则</button>
        </div>
      </div>
      <textarea
        class="b3-text-field rulebook-ta"
        rows="4"
        bind:value={rulebookText}
        placeholder="例如：&#10;1. 所有论文笔记统一归入 /科研/论文精读&#10;2. 报错排查与工具使用统一归入 /工具箱/排错"
      ></textarea>
    </div>
  {/if}

  {#if busy}
    <div class="progress-bar-msg">⏳ {progressMsg || "处理中..."}</div>
  {/if}

  {#if proposals.length === 0 && !busy}
    <div class="empty-stage">
      <p>点击上方 <strong>「开始本轮试分」</strong>，AI 将先抽取最具代表性的跨主题「校准批」进行试分类。</p>
      <p class="sub-tip">你只需勾选满意项（或随手微调少数路径），系统落盘后会自动学习你的目录品味，下一轮准确率迅速飙升！</p>
    </div>
  {:else if proposals.length > 0}
    <div class="search-row">
      <input
        class="b3-text-field search-input"
        type="text"
        bind:value={targetSearch}
        placeholder="过滤微调下拉框中的目标目录路径..."
      />
      <span class="summary-chip">
        将移动 <strong>{approvedOrCorrectedCount}</strong> 篇 · 拒绝换下轮 <strong>{rejectedCount}</strong> 篇
      </span>
    </div>

    <div class="groups-scroll">
      {#each groupedByTarget as group (group.targetId)}
        <div class="target-group">
          <div class="group-header">
            <div class="group-title">
              📁 目标路径：<strong>{group.targetHpath}</strong>
              <span class="group-count">({group.items.length} 篇)</span>
            </div>
            <button class="b3-button b3-button--outline mini-btn" on:click={() => approveWholeGroup(group.targetId)}>
              ✓ 整组全选认可
            </button>
          </div>

          {#each group.items as item (item.docId)}
            <div class="proposal-row" class:row-approved={item.action === "approve"} class:row-corrected={item.action === "correct"} class:row-rejected={item.action === "reject"}>
              <div class="proposal-main">
                <div class="doc-head">
                  <strong class="doc-name">{item.title}</strong>
                  <span class="conf-badge" class:high={item.confidence >= 0.78}>
                    置信 {(item.confidence * 100).toFixed(0)}%
                  </span>
                  {#if item.childDocCount > 0}
                    <span class="warn-badge">📁 含 {item.childDocCount} 篇子文档（将随同移动）</span>
                  {/if}
                </div>
                <div class="doc-meta">原路径：{item.currentHpath} · 理由：{item.reason}</div>
                {#if item.proposedNewPath}
                  <label class="new-folder-opt">
                    <input type="checkbox" bind:checked={item.approveNewFolder} />
                    🆕 AI 建议新建目录：<code>{item.proposedNewPath}</code>（勾选批准创建）
                  </label>
                {/if}
              </div>

              <div class="proposal-controls">
                <div class="tri-btns">
                  <button class="tri-btn" class:on={item.action === "approve"} on:click={() => setItemAction(item.docId, "approve")}>✅ 认可</button>
                  <button class="tri-btn" class:on={item.action === "correct"} on:click={() => setItemAction(item.docId, "correct")}>✏️ 改选</button>
                  <button class="tri-btn" class:on={item.action === "reject"} on:click={() => setItemAction(item.docId, "reject")} title="标记此路径不对，下轮不再推荐">⏭️ 拒绝</button>
                  <button class="tri-btn" class:on={item.action === "skip"} on:click={() => setItemAction(item.docId, "skip")}>暂不动</button>
                </div>

                {#if item.action === "correct" || item.backupTargetId}
                  <div class="correct-row">
                    {#if item.backupTargetId && item.action !== "correct"}
                      <button class="b3-button b3-button--outline mini-btn" on:click={() => useBackupTarget(item.docId)}>
                        切第2候选：{item.backupTargetHpath}
                      </button>
                    {/if}
                    {#if item.action === "correct"}
                      <select
                        class="b3-select target-select"
                        value={item.chosenTargetId}
                        on:change={(e) => onTargetChange(item.docId, e.currentTarget.value)}
                      >
                        {#each filteredTargets as t (t.id)}
                          <option value={t.id}>{t.hpath || t.title}</option>
                        {/each}
                      </select>
                    {/if}
                  </div>
                {/if}
              </div>
            </div>
          {/each}
        </div>
      {/each}
    </div>
  {/if}

  <div class="filing-footer">
    <button class="b3-button b3-button--cancel" on:click={() => dialog?.destroy()} disabled={busy}>关闭</button>
    {#if proposals.length > 0}
      <button class="b3-button b3-button--outline" on:click={() => commitAndAdvance(false)} disabled={busy}>
        仅落实本轮 ({approvedOrCorrectedCount} 篇)
      </button>
      <button class="b3-button b3-button--text" on:click={() => commitAndAdvance(true)} disabled={busy}>
        🚀 落实并带着新经验进下一轮
      </button>
    {/if}
  </div>
</div>

<style>
  .filing-modal {
    padding: 14px 18px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    color: var(--b3-theme-on-background);
  }

  .filing-top-bar {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--b3-theme-surface);
    border: 1px solid var(--b3-border-color);
  }

  .top-stats {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    font-size: 12px;
  }

  .highlight-stat {
    color: var(--b3-theme-primary);
    font-weight: 600;
  }

  .top-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    font-size: 12px;
  }

  .inline-opt {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .num-sm {
    width: 48px;
    padding: 2px 4px;
  }

  .rulebook-box {
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--b3-theme-primary);
    background: var(--b3-theme-surface);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .rulebook-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    font-size: 12px;
  }

  .rulebook-btns {
    display: flex;
    gap: 6px;
  }

  .rulebook-ta {
    width: 100%;
    box-sizing: border-box;
    font-size: 12px;
  }

  .progress-bar-msg {
    padding: 8px 12px;
    border-radius: 6px;
    border: 1px solid var(--b3-theme-primary);
    background: var(--b3-theme-surface);
    font-size: 12px;
  }

  .empty-stage {
    padding: 36px 20px;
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

  .search-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    font-size: 12px;
  }

  .search-input {
    flex: 1;
    font-size: 12px;
  }

  .groups-scroll {
    max-height: 400px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .target-group {
    border: 1px solid var(--b3-border-color);
    border-radius: 8px;
    overflow: hidden;
    background: var(--b3-theme-surface);
  }

  .group-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 8px 12px;
    background: var(--b3-theme-background);
    border-bottom: 1px solid var(--b3-border-color);
    font-size: 12px;
  }

  .group-count {
    color: var(--b3-theme-on-surface-light);
  }

  .proposal-row {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--b3-border-color);
  }

  .proposal-row:last-child {
    border-bottom: none;
  }

  .row-approved {
    border-left: 3px solid #16a34a;
  }

  .row-corrected {
    border-left: 3px solid #2563eb;
  }

  .row-rejected {
    border-left: 3px solid #dc2626;
    opacity: 0.78;
  }

  .proposal-main {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .doc-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }

  .doc-name {
    font-size: 13px;
  }

  .conf-badge {
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10px;
    background: var(--b3-theme-background);
    border: 1px solid var(--b3-border-color);
  }

  .conf-badge.high {
    border-color: #16a34a;
    color: #16a34a;
  }

  .warn-badge {
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10px;
    border: 1px solid #d97706;
    color: #d97706;
  }

  .doc-meta {
    font-size: 11px;
    color: var(--b3-theme-on-surface-light);
  }

  .new-folder-opt {
    font-size: 11px;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--b3-theme-primary);
  }

  .proposal-controls {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 6px;
    min-width: 220px;
  }

  .tri-btns {
    display: flex;
    gap: 4px;
  }

  .tri-btn {
    padding: 3px 6px;
    font-size: 11px;
    border-radius: 5px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-background);
    color: var(--b3-theme-on-surface);
    cursor: pointer;
  }

  .tri-btn.on {
    background: var(--b3-theme-primary);
    color: var(--b3-theme-on-primary, #fff);
    border-color: var(--b3-theme-primary);
  }

  .correct-row {
    width: 100%;
    display: flex;
    justify-content: flex-end;
  }

  .target-select {
    max-width: 240px;
    font-size: 11px;
  }

  .mini-btn {
    padding: 2px 8px;
    font-size: 11px;
  }

  .filing-footer {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--b3-border-color);
  }
</style>
