<!--
  Phase 5: Fast Streaming Summarize Modal / Popover.
  Triggered from editor selection context menu, block icon menu, sidebar, or hotkey.
  Supports 3 one-click styles (TL;DR / Bullets / Feynman Principles), instant copy,
  in-place insertion into SiYuan, or hand-off to Vibe Learning / Flashcard Studio.
-->
<script lang="ts">
  import { onDestroy, onMount } from "svelte"
  import { showMessage } from "siyuan"
  import type RandomDocPlugin from "../../index"
  import { SUMMARIZE_STYLES, type SummarizeStyle } from "../../service/QuickSummarizeService"

  export let pluginInstance: RandomDocPlugin
  export let sourceText: string
  export let title: string = ""
  export let docId: string = ""
  export let blockId: string = ""
  export let isFullDoc: boolean = false
  export let initialStyle: SummarizeStyle = "bullets"
  export let dialog: any
  export let onOpenVibe: ((seedQuestion: string) => void) | undefined = undefined
  export let onOpenFlashcards: (() => void) | undefined = undefined

  let style: SummarizeStyle = initialStyle
  let outputText = ""
  let loading = false
  let errorMsg = ""
  let inserting = false
  let abortController: AbortController | null = null

  const runSummarize = async (nextStyle: SummarizeStyle) => {
    style = nextStyle
    if (abortController) {
      abortController.abort()
    }
    abortController = new AbortController()
    loading = true
    errorMsg = ""
    outputText = ""

    try {
      const full = await pluginInstance.quickSummarizeService.summarize({
        text: sourceText,
        style: nextStyle,
        title,
        docId: docId || undefined,
        isFullDoc,
        onDelta: (_delta, acc) => {
          outputText = acc
        },
        signal: abortController.signal,
      })
      outputText = full
    } catch (err: any) {
      if (!abortController?.signal.aborted) {
        errorMsg = err?.message || String(err)
      }
    } finally {
      loading = false
    }
  }

  const copyResult = async () => {
    if (!outputText.trim()) return
    try {
      await navigator.clipboard.writeText(outputText)
      showMessage("已复制摘要到剪贴板", 2000, "info")
    } catch {
      showMessage("复制失败，请手动选中复制", 2500, "error")
    }
  }

  const insertIntoDoc = async (position: "before_block" | "after_block" | "doc_top") => {
    if (!outputText.trim() || inserting) return
    inserting = true
    try {
      await pluginInstance.quickSummarizeService.insertSummaryIntoSiyuan({
        summaryMarkdown: outputText,
        style,
        position,
        blockId: blockId || undefined,
        docId: docId || undefined,
      })
      showMessage("已将摘要块写入思源笔记", 2500, "info")
    } catch (err: any) {
      showMessage("写入失败: " + (err?.message || err), 3500, "error")
    } finally {
      inserting = false
    }
  }

  onMount(() => {
    void runSummarize(style)
  })

  onDestroy(() => {
    abortController?.abort()
  })
</script>

<div class="sum-modal">
  <div class="sum-header">
    <div class="style-tabs">
      {#each SUMMARIZE_STYLES as s}
        <button
          type="button"
          class="style-pill"
          class:active={style === s.id}
          on:click={() => runSummarize(s.id)}
          title={s.description}
        >
          {s.icon} {s.label}
        </button>
      {/each}
    </div>
    <div class="src-meta">
      {title ? `《${title}》` : "选中片段"} · {sourceText.length} 字
    </div>
  </div>

  <div class="sum-body">
    {#if errorMsg}
      <div class="err-box">❌ {errorMsg}</div>
    {:else if !outputText && loading}
      <div class="loading-tip">⏳ 正在流式提炼核心内容...</div>
    {:else}
      <pre class="sum-preview">{outputText}{#if loading}▍{/if}</pre>
    {/if}
  </div>

  <div class="sum-footer">
    <div class="left-acts">
      <button type="button" class="b3-button b3-button--outline sm-btn" on:click={copyResult} disabled={!outputText || loading}>
        📋 复制
      </button>
      {#if blockId}
        <button
          type="button"
          class="b3-button b3-button--outline sm-btn"
          on:click={() => insertIntoDoc("before_block")}
          disabled={!outputText || loading || inserting}
        >
          ⬆️ 插到原文上方
        </button>
        <button
          type="button"
          class="b3-button b3-button--outline sm-btn"
          on:click={() => insertIntoDoc("after_block")}
          disabled={!outputText || loading || inserting}
        >
          ⬇️ 插到原文下方
        </button>
      {:else if docId}
        <button
          type="button"
          class="b3-button b3-button--outline sm-btn"
          on:click={() => insertIntoDoc("doc_top")}
          disabled={!outputText || loading || inserting}
        >
          ⬆️ 插到文档开头
        </button>
      {/if}
    </div>

    <div class="right-acts">
      {#if onOpenVibe}
        <button
          type="button"
          class="b3-button b3-button--outline sm-btn"
          on:click={() => {
            dialog?.destroy()
            onOpenVibe?.(`请帮我画图讲透这段内容的核心模型：${title || sourceText.slice(0, 60)}`)
          }}
        >
          🧠 转 Vibe 讲透
        </button>
      {/if}
      {#if onOpenFlashcards}
        <button
          type="button"
          class="b3-button b3-button--outline sm-btn"
          on:click={() => {
            dialog?.destroy()
            onOpenFlashcards?.()
          }}
        >
          🃏 制闪卡
        </button>
      {/if}
      <button type="button" class="b3-button b3-button--cancel sm-btn" on:click={() => dialog?.destroy()}>关闭</button>
    </div>
  </div>
</div>

<style>
  .sum-modal {
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    color: var(--b3-theme-on-background);
  }
  .sum-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .style-tabs {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .style-pill {
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-background);
    border-radius: 14px;
    padding: 4px 10px;
    font-size: 12px;
    cursor: pointer;
  }
  .style-pill.active {
    border-color: var(--b3-theme-primary);
    background: var(--b3-theme-primary-lightest);
    color: var(--b3-theme-primary);
    font-weight: 600;
  }
  .src-meta {
    font-size: 11px;
    color: var(--b3-theme-on-surface-light);
  }
  .sum-body {
    min-height: 120px;
    max-height: 46vh;
    overflow-y: auto;
    padding: 12px;
    border-radius: 8px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
  }
  .sum-preview {
    margin: 0;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: inherit;
    font-size: 13px;
    line-height: 1.65;
  }
  .loading-tip {
    font-size: 13px;
    color: var(--b3-theme-on-surface-light);
  }
  .err-box {
    color: var(--b3-theme-error);
    font-size: 12px;
  }
  .sum-footer {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .left-acts,
  .right-acts {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .sm-btn {
    font-size: 12px;
    padding: 4px 8px;
  }
</style>
