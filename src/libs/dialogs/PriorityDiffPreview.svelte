<!--
  通用 Dry-Run 变更预览确认 & 一键撤销历史弹窗
  同时复用于 Phase 2（结构先验初始化 / 邻域涟漪 / 闪电理货 / 阻尼对齐）以及 Phase 3/4 批量治理事务。
-->
<script lang="ts">
  import { onMount } from "svelte"
  import { showMessage } from "siyuan"
  import type PriorityEvolutionService from "../../service/PriorityEvolutionService"
  import type TaxonomyFilingService from "../../service/TaxonomyFilingService"
  import type { PriorityChangeEntry, UndoSnapshot, UndoSnapshotSource } from "../../domain/types"

  export let evolutionService: PriorityEvolutionService
  export let taxonomyFilingService: TaxonomyFilingService | undefined = undefined
  export let initialTab: "preview" | "history" = "preview"
  export let title: string = "变更预览与撤销历史"
  export let source: UndoSnapshotSource = "prior_init"
  export let description: string = "批量优先级调整"
  export let entries: PriorityChangeEntry[] = []
  export let dialog: any
  export let onChanged: (() => void | Promise<void>) | undefined = undefined

  let activeTab: "preview" | "history" = initialTab
  let workingEntries: PriorityChangeEntry[] = entries.map((e) => ({
    ...e,
    selected: e.locked ? false : e.selected !== false,
  }))
  let snapshots: UndoSnapshot[] = []
  let busy = false

  $: selectedCount = workingEntries.filter((e) => e.selected && !e.locked).length

  const sourceLabels: Record<UndoSnapshotSource, string> = {
    damped_align: "阻尼软对齐",
    pairwise: "闪电理货",
    ripple: "邻域涟漪",
    prior_init: "结构先验初始化",
    quick_feedback: "快捷反馈",
    ai_cluster: "AI 主题聚类",
    ai_tournament: "AI 锦标赛精排",
    ai_rubric: "AI 新文档初筛",
    ai_steer: "AI 对话调权",
    taxonomy_filing: "目录树归类",
    doc_merge: "文档合并",
  }

  const formatTime = (iso: string) => {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso
    const p = (n: number) => String(n).padStart(2, "0")
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  }

  const loadSnapshots = async () => {
    snapshots = await evolutionService.listUndoSnapshots()
  }

  const toggleAll = (checked: boolean) => {
    workingEntries = workingEntries.map((e) => ({
      ...e,
      selected: e.locked ? false : checked,
    }))
  }

  const confirmApply = async () => {
    if (busy || selectedCount === 0) return
    busy = true
    try {
      const res = await evolutionService.applyPriorityChanges(workingEntries, {
        source,
        description,
      })
      showMessage(`已应用 ${res.appliedCount} 项变更（已自动创建可撤销快照）`, 3000, "info")
      await loadSnapshots()
      await onChanged?.()
      dialog?.destroy()
    } catch (error: any) {
      showMessage("应用变更失败: " + (error?.message || error), 4000, "error")
    } finally {
      busy = false
    }
  }

  const handleUndo = async (snapshot: UndoSnapshot) => {
    if (busy) return
    busy = true
    try {
      if (snapshot.moveEntries && snapshot.moveEntries.length > 0 && taxonomyFilingService) {
        const res = await taxonomyFilingService.undoFilingSnapshot(snapshot.id)
        showMessage(`已撤销「${res.snapshot.description}」，将 ${res.restoredCount} 篇文档移回原位`, 3500, "info")
      } else {
        const res = await evolutionService.undoSnapshot(snapshot.id)
        showMessage(`已撤销「${res.snapshot.description}」，恢复 ${res.restoredCount} 篇文档`, 3000, "info")
      }
      await loadSnapshots()
      await onChanged?.()
    } catch (error: any) {
      showMessage("撤销失败: " + (error?.message || error), 4000, "error")
    } finally {
      busy = false
    }
  }

  onMount(async () => {
    await loadSnapshots()
  })
</script>

<div class="diff-modal">
  <div class="diff-header">
    <h3>{title}</h3>
    <div class="tab-switch">
      {#if entries.length > 0}
        <button class="tab-btn" class:active={activeTab === "preview"} on:click={() => (activeTab = "preview")}>
          变更预览 ({workingEntries.length})
        </button>
      {/if}
      <button class="tab-btn" class:active={activeTab === "history"} on:click={() => (activeTab = "history")}>
        撤销历史 ({snapshots.length})
      </button>
    </div>
  </div>

  {#if activeTab === "preview"}
    {#if workingEntries.length === 0}
      <div class="empty-box">当前范围内没有需要调整的文档。</div>
    {:else}
      <div class="bulk-bar">
        <span>已选 <strong>{selectedCount}</strong> / {workingEntries.length} 篇（已锁定文档自动跳过）</span>
        <div class="bulk-actions">
          <button class="b3-button b3-button--outline mini-btn" on:click={() => toggleAll(true)}>全选</button>
          <button class="b3-button b3-button--outline mini-btn" on:click={() => toggleAll(false)}>全不选</button>
        </div>
      </div>

      <div class="diff-table-wrap">
        <table class="diff-table">
          <thead>
            <tr>
              <th style="width:32px;">选</th>
              <th>文档</th>
              <th style="width:130px;">优先级变化</th>
              <th>原因</th>
            </tr>
          </thead>
          <tbody>
            {#each workingEntries as entry}
              {@const delta = entry.afterPriority - entry.beforePriority}
              <tr class:locked-row={entry.locked}>
                <td>
                  <input type="checkbox" bind:checked={entry.selected} disabled={entry.locked} />
                </td>
                <td class="title-cell">
                  {entry.title}
                  {#if entry.locked}
                    <span class="lock-tag">🔒 已锁定</span>
                  {/if}
                </td>
                <td class="delta-cell">
                  <span>{entry.beforePriority.toFixed(2)}</span>
                  <span>→</span>
                  <strong>{entry.afterPriority.toFixed(2)}</strong>
                  <span class:pos={delta > 0} class:neg={delta < 0}>
                    ({delta >= 0 ? "+" : ""}{delta.toFixed(2)})
                  </span>
                </td>
                <td class="reason-cell">{entry.reason}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>

      <div class="modal-footer">
        <button class="b3-button b3-button--cancel" on:click={() => dialog?.destroy()} disabled={busy}>取消</button>
        <button class="b3-button b3-button--text" on:click={confirmApply} disabled={busy || selectedCount === 0}>
          {busy ? "应用中..." : `确认应用 (${selectedCount} 篇)`}
        </button>
      </div>
    {/if}
  {:else}
    {#if snapshots.length === 0}
      <div class="empty-box">暂无可撤销的批量操作快照。</div>
    {:else}
      <div class="history-list">
        {#each snapshots as snap (snap.id)}
          <div class="history-card">
            <div class="history-info">
              <div class="history-top">
                <span class="source-pill">{sourceLabels[snap.source] || snap.source}</span>
                <span class="time-text">{formatTime(snap.createdAt)}</span>
              </div>
              <div class="history-desc">{snap.description}</div>
              <div class="history-meta">
                {#if snap.moveEntries && snap.moveEntries.length > 0}
                  涉及移动 {snap.moveEntries.length} 篇文档
                {:else}
                  涉及 {snap.priorityEntries?.length || 0} 篇文档
                {/if}
              </div>
            </div>
            <button class="b3-button b3-button--outline" on:click={() => handleUndo(snap)} disabled={busy}>
              ↩️ 一键撤销
            </button>
          </div>
        {/each}
      </div>
    {/if}

    <div class="modal-footer">
      <button class="b3-button b3-button--cancel" on:click={() => dialog?.destroy()}>关闭</button>
    </div>
  {/if}
</div>

<style>
  .diff-modal {
    padding: 16px 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    color: var(--b3-theme-on-background);
  }

  .diff-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }

  .diff-header h3 {
    margin: 0;
    font-size: 16px;
  }

  .tab-switch {
    display: flex;
    gap: 6px;
  }

  .tab-btn {
    padding: 4px 10px;
    font-size: 12px;
    border-radius: 6px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-surface);
    cursor: pointer;
  }

  .tab-btn.active {
    background: var(--b3-theme-primary);
    color: var(--b3-theme-on-primary, #fff);
    border-color: var(--b3-theme-primary);
  }

  .bulk-bar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 12px;
  }

  .bulk-actions {
    display: flex;
    gap: 6px;
  }

  .mini-btn {
    padding: 2px 8px;
    font-size: 11px;
  }

  .diff-table-wrap {
    max-height: 360px;
    overflow-y: auto;
    border: 1px solid var(--b3-border-color);
    border-radius: 8px;
  }

  .diff-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
  }

  .diff-table th,
  .diff-table td {
    padding: 8px 10px;
    border-bottom: 1px solid var(--b3-border-color);
    text-align: left;
  }

  .diff-table th {
    background: var(--b3-theme-surface);
    position: sticky;
    top: 0;
  }

  .locked-row {
    opacity: 0.6;
  }

  .lock-tag {
    margin-left: 6px;
    font-size: 11px;
    color: var(--b3-theme-on-surface-light);
  }

  .delta-cell {
    white-space: nowrap;
    font-family: monospace;
  }

  .pos {
    color: #16a34a;
  }

  .neg {
    color: #dc2626;
  }

  .reason-cell {
    color: var(--b3-theme-on-surface-light);
  }

  .history-list {
    max-height: 360px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .history-card {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
  }

  .history-top {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 4px;
  }

  .source-pill {
    padding: 1px 6px;
    border-radius: 4px;
    font-size: 11px;
    background: var(--b3-theme-primary);
    color: var(--b3-theme-on-primary, #fff);
  }

  .time-text,
  .history-meta {
    font-size: 11px;
    color: var(--b3-theme-on-surface-light);
  }

  .history-desc {
    font-size: 13px;
    font-weight: 500;
  }

  .empty-box {
    padding: 30px;
    text-align: center;
    color: var(--b3-theme-on-surface-light);
    background: var(--b3-theme-surface);
    border-radius: 8px;
  }

  .modal-footer {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
    padding-top: 8px;
    border-top: 1px solid var(--b3-border-color);
  }
</style>
