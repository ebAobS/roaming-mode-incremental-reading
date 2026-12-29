<!--
  Phase 6: Save a Vibe Learning Q&A turn (with uploaded SVG assets & native `((blockId))` links)
  into a chosen SiYuan Note path, reusing Phase 4A directory centroids for smart path suggestions.
-->
<script lang="ts">
  import { onMount } from "svelte"
  import { openTab, showMessage } from "siyuan"
  import type RandomDocPlugin from "../../index"
  import type { DirectoryNode } from "../../domain/types"
  import type { VibeQAItem, VibeTopicProject } from "../../domain/vibeProtocol"

  export let pluginInstance: RandomDocPlugin
  export let topic: VibeTopicProject
  export let qa: VibeQAItem
  export let dialog: any

  let mode: "new_child_doc" | "append_doc" = "new_child_doc"
  let notebooks: Array<{ id: string; name: string }> = []
  let suggestedDirs: DirectoryNode[] = []
  let sourceDocsInfo: Array<{ id: string; title: string; hpath: string }> = []

  let selectedNotebookId = ""
  let targetParentHpath = "/Vibe学习沉淀"
  let newDocTitle = (qa.q || topic.title).slice(0, 40)
  let selectedAppendDocId = topic.sourceDocIds[0] || ""
  let loading = true
  let saving = false

  const pickSuggestedDir = (dir: DirectoryNode) => {
    mode = "new_child_doc"
    selectedNotebookId = dir.box
    targetParentHpath = dir.hpath || `/${dir.title}`
  }

  const doSave = async () => {
    saving = true
    try {
      const res = await pluginInstance.vibeLearningService.saveQAToSiyuanNote({
        topic,
        qa,
        mode,
        targetDocId: mode === "append_doc" ? selectedAppendDocId : undefined,
        targetNotebookId: mode === "new_child_doc" ? selectedNotebookId : undefined,
        targetParentHpath: mode === "new_child_doc" ? targetParentHpath : undefined,
        newDocTitle: mode === "new_child_doc" ? newDocTitle : undefined,
      })
      showMessage(
        `已写入思源笔记${res.uploadedAssets > 0 ? `（含 ${res.uploadedAssets} 张 SVG 模型图资产与原块双链）` : "（已自动生成原块双链）"}`,
        3500,
        "info"
      )
      dialog?.destroy()
      openTab({ app: pluginInstance.app, doc: { id: res.docId } })
    } catch (err: any) {
      showMessage("保存失败: " + (err?.message || err), 4000, "error")
    } finally {
      saving = false
    }
  }

  onMount(async () => {
    try {
      const [nbRes, dirs, basics] = await Promise.all([
        pluginInstance.kernelApi.lsNotebooks(),
        pluginInstance.vibeLearningService.suggestTargetDirectoriesForQA({ qa, topic }).catch(() => []),
        topic.sourceDocIds.length > 0 ? pluginInstance.docRepository.getDocsBasicInfo(topic.sourceDocIds) : Promise.resolve([]),
      ])
      const list = ((nbRes?.data as any)?.notebooks || []).filter((n: any) => !n.closed)
      notebooks = list.map((n: any) => ({ id: n.id, name: n.name }))
      suggestedDirs = dirs
      sourceDocsInfo = basics.map((b) => ({ id: b.id, title: b.title, hpath: b.hpath || `/${b.title}` }))

      if (dirs.length > 0) {
        selectedNotebookId = dirs[0].box
        targetParentHpath = dirs[0].hpath || `/${dirs[0].title}`
      } else if (notebooks.length > 0) {
        selectedNotebookId = notebooks[0].id
      }
      if (sourceDocsInfo.length > 0 && !selectedAppendDocId) {
        selectedAppendDocId = sourceDocsInfo[0].id
      }
    } finally {
      loading = false
    }
  })
</script>

<div class="save-modal">
  <div class="save-summary">
    <strong>📥 将本次问答沉淀到思源笔记</strong>
    <div class="sub">所有 <code>[S#]</code> 将自动转为思源原生块引用 <code>((blockId))</code>；模型图将作为 SVG 资产上传并嵌入。</div>
  </div>

  {#if loading}
    <div class="loading-tip">正在用目录语义质心推荐最佳存放路径...</div>
  {:else}
    {#if suggestedDirs.length > 0}
      <div class="sug-box">
        <div class="label-sm">✨ 智能推荐目标路径（点击即选中）：</div>
        <div class="sug-chips">
          {#each suggestedDirs as dir (dir.id)}
            <button
              type="button"
              class="sug-chip"
              class:active={mode === "new_child_doc" && targetParentHpath === (dir.hpath || `/${dir.title}`)}
              on:click={() => pickSuggestedDir(dir)}
            >
              📁 {dir.hpath || dir.title}
            </button>
          {/each}
        </div>
      </div>
    {/if}

    <div class="mode-switch">
      <label>
        <input type="radio" bind:group={mode} value="new_child_doc" />
        新建子文档存放
      </label>
      <label>
        <input type="radio" bind:group={mode} value="append_doc" disabled={sourceDocsInfo.length === 0} />
        追加到本主题源文档末尾
      </label>
    </div>

    {#if mode === "new_child_doc"}
      <div class="field-group">
        <span class="label-sm">目标笔记本</span>
        <select class="b3-select" bind:value={selectedNotebookId}>
          {#each notebooks as nb}
            <option value={nb.id}>{nb.name}</option>
          {/each}
        </select>

        <span class="label-sm">父目录路径（思源人类可读路径，如 /大模型LLM/原理）</span>
        <input class="b3-text-field" type="text" bind:value={targetParentHpath} />

        <span class="label-sm">新建文档标题</span>
        <input class="b3-text-field" type="text" bind:value={newDocTitle} />
      </div>
    {:else}
      <div class="field-group">
        <span class="label-sm">选择要追加的源文档</span>
        <select class="b3-select" bind:value={selectedAppendDocId}>
          {#each sourceDocsInfo as d}
            <option value={d.id}>{d.title} ({d.hpath})</option>
          {/each}
        </select>
      </div>
    {/if}
  {/if}

  <div class="save-footer">
    <button type="button" class="b3-button b3-button--cancel" on:click={() => dialog?.destroy()} disabled={saving}>取消</button>
    <button type="button" class="b3-button b3-button--text" on:click={doSave} disabled={saving || loading}>
      {saving ? "写入中..." : "✅ 确认写入思源"}
    </button>
  </div>
</div>

<style>
  .save-modal {
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    color: var(--b3-theme-on-background);
  }
  .save-summary {
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--b3-theme-surface);
    border: 1px solid var(--b3-border-color);
  }
  .sub {
    font-size: 11.5px;
    color: var(--b3-theme-on-surface-light);
    margin-top: 4px;
  }
  .sug-box {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .sug-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .sug-chip {
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-background);
    border-radius: 14px;
    padding: 4px 10px;
    font-size: 12px;
    cursor: pointer;
  }
  .sug-chip.active {
    border-color: var(--b3-theme-primary);
    background: var(--b3-theme-primary-lightest);
    color: var(--b3-theme-primary);
    font-weight: 600;
  }
  .mode-switch {
    display: flex;
    gap: 16px;
    font-size: 12.5px;
  }
  .field-group {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .label-sm {
    font-size: 11.5px;
    color: var(--b3-theme-on-surface-light);
  }
  .save-footer {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding-top: 6px;
    border-top: 1px solid var(--b3-border-color);
  }
  .loading-tip {
    font-size: 12px;
    color: var(--b3-theme-on-surface-light);
    padding: 12px 0;
  }
</style>
