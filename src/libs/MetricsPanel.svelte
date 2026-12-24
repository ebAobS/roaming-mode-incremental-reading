<!--
  - Copyright (c) 2025, ebAobS . All rights reserved.
  - DO NOT ALTER OR REMOVE COPYRIGHT NOTICES OR THIS FILE HEADER.
  -
  - This code is free software; you can redistribute it and/or modify it
  - under the terms of the GNU General Public License version 2 only, as
  - published by the Free Software Foundation.  ebAobS designates this
  - particular file as subject to the "Classpath" exception as provided
  - by ebAobS in the LICENSE file that accompanied this code.
  -
  - This code is distributed in the hope that it will be useful, but WITHOUT
  - ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
  - FITNESS FOR A PARTICULAR PURPOSE.  See the GNU General Public License
  - version 2 for more details (a copy is included in the LICENSE file that
  - accompanied this code).
  -
  - You should have received a copy of the GNU General Public License version
  - 2 along with this work; if not, write to the Free Software Foundation,
  - Inc., 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA.
  -
  - Please contact ebAobS, ebAobs@outlook.com
  - or visit https://github.com/ebAobS/roaming-mode-incremental-reading if you need additional information or have any
  - questions.
  -->

<script lang="ts">
  import { createEventDispatcher } from "svelte"
  import RandomDocPlugin from "../index"
  import IncrementalReviewer, { DEFAULT_PRIORITY, MAX_PRIORITY, MIN_PRIORITY } from "../service/IncrementalReviewer"
  import { isLocked, toggleLock } from "../stores/lockStore"

  // props
  export let pluginInstance: RandomDocPlugin
  export let docId: string = ""
  export let reviewer: IncrementalReviewer
  export let totalPriority: number = DEFAULT_PRIORITY
  export let forceExpanded: boolean = false  // 强制展开模式，用于移动端弹窗 - 移动端空间有限，弹窗内默认展开
  export let roamingDocTitle: string = "-"
  export let roamingMode: string = "-"
  export let roamingProbability: string = "-"
  export let visitedDocCount: number = 0
  export let remainingDocCount: number = 0

  // state
  let isLoading = true
  let errorMessage: string = ""
  let roamingCount: number = 0
  let roamingLastTime: string = "-"
  let editingPriority: boolean = false
  let priorityInputValue: string = DEFAULT_PRIORITY.toFixed(2)
  let lastLoadedDocId: string = ""

  // 可折叠状态 - 移动端默认折叠节省空间，但弹窗模式强制展开
  let isCollapsed: boolean = forceExpanded ? false : (typeof window !== 'undefined' && window.innerWidth <= 768)

  const dispatch = createEventDispatcher()

  function setPriorityInput(val: number) {
    const safeVal = Number.isFinite(val) ? val : DEFAULT_PRIORITY
    priorityInputValue = safeVal.toFixed(2)
  }

  // 折叠切换 - 强制展开模式禁用折叠功能
  function toggleCollapse() {
    if (!forceExpanded) {
      isCollapsed = !isCollapsed
    }
  }

  // 同步外部传入的 totalPriority 到输入框（编辑时不覆盖用户输入）
  $: if (!isLoading && !editingPriority) {
    setPriorityInput(totalPriority)
  }

  // 当文档ID变化时重新加载优先级和漫游信息
  $: if (docId && reviewer && docId !== lastLoadedDocId) {
    lastLoadedDocId = docId
    void loadDocPriorityInfo(docId)
  }

  async function loadDocPriorityInfo(targetDocId: string) {
    if (!targetDocId || !reviewer) {
      errorMessage = "缺少文档ID或审阅器实例"
      isLoading = false
      return
    }

    errorMessage = ""
    isLoading = true

    try {
      pluginInstance.logger.info(`开始加载文档 ${targetDocId} 的优先级与漫游信息`)

      const fetchedPriority = await reviewer.getDocPriority(targetDocId)
      if (targetDocId !== docId) {
        return
      }
      totalPriority = fetchedPriority
      setPriorityInput(totalPriority)

      try {
        roamingCount = await reviewer.getRoamingCount(targetDocId)
      } catch (error) {
        pluginInstance.logger.error(`获取文档 ${targetDocId} 的漫游次数失败:`, error)
        roamingCount = 0
      }

      try {
        const last = await reviewer.getRoamingLastTime(targetDocId)
        if (last) {
          const d = new Date(last)
          const y = d.getFullYear()
          const m = (d.getMonth() + 1).toString().padStart(2, '0')
          const day = d.getDate().toString().padStart(2, '0')
          const h = d.getHours().toString().padStart(2, '0')
          const min = d.getMinutes().toString().padStart(2, '0')
          roamingLastTime = `${y}-${m}-${day} ${h}:${min}`
        } else {
          roamingLastTime = "-"
        }
      } catch (error) {
        pluginInstance.logger.error(`获取文档 ${targetDocId} 的上次访问时间失败:`, error)
        roamingLastTime = "-"
      }
    } catch (error: any) {
      if (targetDocId !== docId) {
        return
      }
      errorMessage = `加载优先级数据失败: ${error.message}`
      pluginInstance.logger.error(`加载文档 ${targetDocId} 优先级数据失败:`, error)
    } finally {
      if (targetDocId === docId) {
        isLoading = false
      }
    }
  }

  async function persistPriority(newValue: number) {
    if ($isLocked || !docId || !reviewer) return
    const clamped = Math.max(MIN_PRIORITY, Math.min(MAX_PRIORITY, newValue))
    totalPriority = clamped
    setPriorityInput(clamped)

    try {
      await reviewer.updateDocPriority(docId, clamped)
      dispatch("priorityChange", { docId, priority: clamped })
    } catch (error: any) {
      errorMessage = `更新优先级失败: ${error.message}`
      pluginInstance.logger.error(errorMessage, error)
    }
  }

  function increasePriority() {
    if ($isLocked) return
    let v = parseFloat(priorityInputValue)
    if (isNaN(v)) v = totalPriority
    v = Math.min(MAX_PRIORITY, v + 1)
    void persistPriority(v)
  }

  function decreasePriority() {
    if ($isLocked) return
    let v = parseFloat(priorityInputValue)
    if (isNaN(v)) v = totalPriority
    v = Math.max(MIN_PRIORITY, v - 1)
    void persistPriority(v)
  }

  async function handlePriorityInput() {
    editingPriority = false
    const newValue = parseFloat(priorityInputValue)
    if (isNaN(newValue)) {
      setPriorityInput(totalPriority)
      return
    }
    await persistPriority(newValue)
  }
</script>

<div class="metrics-panel">
  <div
    class="metrics-title"
    class:collapsed={isCollapsed}
    on:click={toggleCollapse}
    style="cursor: {forceExpanded ? 'default' : 'pointer'};"
  >
    <div class="title-left">
      <h3>文档优先级 {forceExpanded ? '' : (isCollapsed ? '▼' : '▲')}</h3>
      <button class="lock-btn" on:click|stopPropagation={toggleLock} title={$isLocked ? '点击解锁编辑' : '点击锁定编辑'}>
        {#if $isLocked}
          🔒
        {:else}
          🔓
        {/if}
      </button>
    </div>
    <div class="priority-edit-row">
      <span class="priority-label">优先级</span>
      <div class="priority-edit-group">
        <button class="priority-btn" on:click|stopPropagation={decreasePriority} disabled={$isLocked}>-</button>
        <input id="priority-input" type="number" min="0" max="10" step="0.01"
          bind:value={priorityInputValue}
          on:focus={() => (editingPriority = true)}
          on:blur={handlePriorityInput}
          on:keydown={(e) => e.key === 'Enter' && handlePriorityInput()}
          on:click|stopPropagation
          class="priority-input"
          disabled={$isLocked}
          readonly={$isLocked}
        />
        <button class="priority-btn" on:click|stopPropagation={increasePriority} disabled={$isLocked}>+</button>
      </div>
    </div>
  </div>

  {#if !isCollapsed}
    {#if isLoading}
      <div class="loading-message">
        正在加载优先级数据...
      </div>
    {:else if errorMessage}
      <div class="error-message">
        {errorMessage}
      </div>
    {:else}
      <div class="roaming-count-section">
        <div class="roaming-last roaming-doc" title="展卷乃无言的情意，也是命中注定的机遇，穿越星辰大海来见你，三秋霜雪印马蹄。">
          当前漫游文档：{roamingDocTitle}
        </div>
        <div class="roaming-last">
          漫游方式：{roamingMode}
        </div>
        <div class="roaming-last">
          漫游概率：{roamingProbability}
        </div>
        <div class="roaming-count">
          漫游次数：{roamingCount}
        </div>
        <div class="roaming-last">
          上次漫游时间：{roamingLastTime}
        </div>
        <div class="roaming-last">
          已漫游文档：{visitedDocCount}
        </div>
        <div class="roaming-last">
          剩余需漫游文档：{remainingDocCount}
        </div>
      </div>
    {/if}
  {/if}
</div>

<style>
  .metrics-panel {
    margin-top: 12px;
    padding: 10px 12px;
    border: 1px solid var(--b3-border-color);
    border-radius: 4px;
    background-color: var(--b3-theme-background);
    font-size: 13px;
    box-shadow: var(--b3-dialog-shadow);
    line-height: 1.5;
  }

  .metrics-title {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 10px;
    border-bottom: 1px solid var(--b3-border-color);
    padding-bottom: 8px;
  }

  .metrics-title.collapsed {
    margin-bottom: 0;
    padding-bottom: 0;
    border-bottom: none;
  }

  .priority-edit-row {
    display: flex;
    align-items: center;
    flex: 1;
    justify-content: flex-end;
    gap: 8px;
  }

  .priority-label {
    font-size: 13px;
    color: var(--b3-theme-primary);
    font-weight: bold;
    margin-top: 2px;
    margin-left: 2px;
    margin-right: 4px;
  }

  .priority-edit-group {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 2px;
  }

  .priority-btn {
    width: 24px;
    height: 24px;
    border-radius: 3px;
    border: 1px solid var(--b3-theme-primary);
    background-color: var(--b3-theme-background);
    cursor: pointer;
    font-size: 14px;
    line-height: 1;
    padding: 0;
    color: var(--b3-theme-primary);
    font-weight: bold;
    transition: background 0.2s;
  }

  .priority-btn:hover {
    background: var(--b3-theme-primary-light);
  }

  .priority-input {
    width: 48px;
    text-align: center;
    margin: 0 4px;
    padding: 2px 4px;
    border-radius: 3px;
    border: 1px solid var(--b3-theme-primary);
    font-weight: bold;
    font-size: 13px;
    background-color: var(--b3-theme-surface);
    color: var(--b3-theme-primary);
  }

  .metrics-title h3 {
    margin: 0;
    font-size: 14px;
    color: var(--b3-theme-on-surface);
  }

  .title-left {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .lock-btn {
    background: none;
    border: none;
    cursor: pointer;
    font-size: 14px;
    padding: 2px 4px;
    border-radius: 3px;
    opacity: 0.7;
    transition: opacity 0.2s ease;
  }

  .lock-btn:hover {
    opacity: 1;
    background-color: var(--b3-theme-surface-light);
  }

  .priority-btn:disabled,
  .priority-input:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .priority-input:readonly {
    background-color: var(--b3-theme-surface-light);
    color: var(--b3-theme-on-surface-light);
  }

  .roaming-count-section {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
  }

  .roaming-count,
  .roaming-last {
    font-size: 12px;
    color: var(--b3-theme-on-surface-light);
    font-weight: normal;
  }

  .roaming-doc {
    max-width: 100%;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    cursor: help;
  }

  .loading-message {
    padding: 10px;
    text-align: center;
    color: var(--b3-theme-primary);
    font-style: italic;
    font-size: 13px;
    border: 1px solid var(--b3-theme-primary-lighter);
    border-radius: 4px;
    margin: 8px 0;
    background-color: var(--b3-theme-primary-lightest);
  }

  .error-message {
    padding: 10px;
    text-align: center;
    color: var(--b3-theme-error);
    font-style: italic;
    font-size: 13px;
    border: 1px solid var(--b3-theme-error-lighter);
    border-radius: 4px;
    margin: 8px 0;
    background-color: var(--b3-theme-error-lightest);
  }

  @media (max-width: 768px) {
    .metrics-panel {
      margin-top: 16px;
      padding: 14px 16px;
      line-height: 1.6;
    }

    .metrics-title {
      margin-bottom: 14px;
      padding-bottom: 10px;
    }

    .roaming-count,
    .roaming-last {
      font-size: 13px;
      line-height: 1.4;
    }
  }

  @media (max-width: 480px) {
    .metrics-panel {
      margin-top: 20px;
      padding: 16px 18px;
    }

    .metrics-title {
      margin-bottom: 16px;
      padding-bottom: 12px;
    }
  }
</style>
