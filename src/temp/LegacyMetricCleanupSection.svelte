<!--
  [TEMP-CLEANUP] 临时清理界面：用于清理工作空间所有文档中的旧版文档指标属性 (custom-metric-*)。
  清理完成后可直接删除整个 src/temp 目录，并移除 RandomDocSetting.svelte 中对应的标记区块。
-->
<script lang="ts">
  import { showMessage } from "siyuan"
  import type RandomDocPlugin from "../index"
  import LegacyMetricCleanupService, {
    type LegacyMetricCleanupResult,
  } from "./LegacyMetricCleanupService"

  export let pluginInstance: RandomDocPlugin

  let isScanning = false
  let isCleaning = false
  let cleanCurrent = 0
  let cleanTotal = 0
  let cleanProgress = 0
  let lastSummary = ""

  const runLegacyMetricCleanup = async () => {
    if (isScanning || isCleaning) return

    const service = new LegacyMetricCleanupService(pluginInstance)
    lastSummary = ""
    isScanning = true

    try {
      const scanResult = await service.scanLegacyMetrics()
      isScanning = false

      if (scanResult.docCount === 0) {
        lastSummary = "扫描完成：工作空间中未发现旧版文档指标属性（custom-metric-*）。"
        showMessage(lastSummary, 4000, "info")
        return
      }

      const attrListPreview = scanResult.metricAttrNames.map(name => `• ${name}`).join("\n")
      const confirmed = window.confirm(
        `扫描到 ${scanResult.docCount} 篇文档包含旧版文档指标属性（共 ${scanResult.totalAttrCount} 个字段）：\n\n` +
          `${attrListPreview}\n\n` +
          `确定删除这些 custom-metric-* 属性字段吗？\n` +
          `（仅删除上述旧版指标字段，不会影响文档优先级 custom-priority 及漫游/访问记录）`
      )

      if (!confirmed) {
        return
      }

      isCleaning = true
      cleanCurrent = 0
      cleanTotal = scanResult.docCount
      cleanProgress = 0

      const result: LegacyMetricCleanupResult = await service.cleanupLegacyMetrics(
        scanResult.targets,
        (current, total) => {
          cleanCurrent = current
          cleanTotal = total
          cleanProgress = total > 0 ? Math.floor((current / total) * 100) : 100
        }
      )

      if (result.failedDocs > 0) {
        lastSummary = `清理完成：成功清理 ${result.cleanedDocs}/${result.totalDocs} 篇文档（共 ${result.cleanedAttrCount} 个指标字段），失败 ${result.failedDocs} 篇。`
        showMessage(lastSummary, 6000, "error")
      } else {
        lastSummary = `清理完成：已从 ${result.cleanedDocs} 篇文档中删除 ${result.cleanedAttrCount} 个旧版指标字段。`
        showMessage(lastSummary, 5000, "info")
      }
    } catch (error: any) {
      pluginInstance.logger?.error?.("清理旧版文档指标属性失败", error)
      const message = `清理旧版文档指标属性失败: ${error?.message || error}`
      lastSummary = message
      showMessage(message, 5000, "error")
    } finally {
      isScanning = false
      isCleaning = false
    }
  }
</script>

<div class="temp-cleanup-section">
  <h4>清理旧版文档指标属性（临时工具）</h4>
  <p class="temp-cleanup-help">
    扫描并删除当前工作空间所有文档中残留的旧版指标字段（<code>custom-metric-*</code>），仅移除旧版指标，保留文档优先级（<code>custom-priority</code>）及漫游/访问记录。
  </p>

  <div class="temp-cleanup-actions">
    {#if isCleaning}
      <div class="temp-cleanup-progress">
        <div class="temp-cleanup-progress-info">
          正在清理 {cleanCurrent} / {cleanTotal} 篇文档 ({cleanProgress}%)
        </div>
        <div class="temp-cleanup-progress-bar-bg">
          <div class="temp-cleanup-progress-bar" style="width: {cleanProgress}%"></div>
        </div>
      </div>
    {:else}
      <button
        type="button"
        class="temp-cleanup-button"
        on:click={runLegacyMetricCleanup}
        disabled={isScanning || isCleaning}
      >
        {isScanning ? "正在扫描旧版指标..." : "扫描并清理旧版文档指标"}
      </button>
    {/if}
  </div>

  {#if lastSummary}
    <p class="temp-cleanup-summary">{lastSummary}</p>
  {/if}
</div>

<style>
  .temp-cleanup-section {
    margin-top: 20px;
    padding: 15px;
    border: 1px dashed var(--b3-theme-primary);
    border-radius: 6px;
    background-color: var(--b3-theme-surface);
  }

  .temp-cleanup-section h4 {
    margin: 0 0 6px 0;
    font-size: 14px;
    font-weight: 600;
    color: var(--b3-theme-on-background);
  }

  .temp-cleanup-help {
    margin: 0 0 10px 0;
    font-size: 12px;
    line-height: 1.5;
    color: var(--b3-theme-on-surface-light);
  }

  .temp-cleanup-actions {
    display: flex;
    align-items: center;
  }

  .temp-cleanup-button {
    padding: 8px 16px;
    background-color: var(--b3-theme-primary);
    color: var(--b3-theme-on-primary, #fff);
    border: none;
    border-radius: 4px;
    cursor: pointer;
    font-size: 13px;
    font-weight: 500;
  }

  .temp-cleanup-button:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .temp-cleanup-progress {
    width: 100%;
  }

  .temp-cleanup-progress-info {
    margin-bottom: 6px;
    font-size: 12px;
    font-weight: 500;
    color: var(--b3-theme-on-background);
  }

  .temp-cleanup-progress-bar-bg {
    height: 10px;
    background-color: var(--b3-theme-background);
    border-radius: 5px;
    overflow: hidden;
  }

  .temp-cleanup-progress-bar {
    height: 100%;
    background-color: var(--b3-theme-primary);
    border-radius: 5px;
    transition: width 0.25s ease;
  }

  .temp-cleanup-summary {
    margin: 10px 0 0 0;
    font-size: 12px;
    color: var(--b3-theme-on-background);
  }
</style>
