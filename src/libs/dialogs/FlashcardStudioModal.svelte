<!--
  Phase 8: Review & Edit Native SiYuan Riff Flashcard Studio Modal.
  Lets the user configure card count/type, generate Skill-aligned atomic drafts,
  inline-edit every front/back/cloze card, pick or create a native SiYuan Riff deck,
  and commit directly via `/api/riff/addRiffCards` with source backlinks.
-->
<script lang="ts">
  import { onDestroy, onMount } from "svelte"
  import { openTab, showMessage } from "siyuan"
  import type RandomDocPlugin from "../../index"
  import type { FlashcardDraft, FlashcardType } from "../../domain/flashcardBuilder"
  import type { RiffDeckInfo } from "../../domain/types"

  export let pluginInstance: RandomDocPlugin
  export let scopeLabel: string = "当前内容"
  export let sourceText: string = ""
  export let sourceDocIds: string[] = []
  export let sourceBlockId: string = ""
  export let topicTitle: string = ""
  export let dialog: any

  let decks: RiffDeckInfo[] = []
  let selectedDeckId = ""
  let newDeckName = ""
  let creatingDeck = false

  let notebooks: Array<{ id: string; name: string }> = []
  let destinationMode: "deck_doc" | "append_source_doc" = sourceDocIds.length > 0 ? "append_source_doc" : "deck_doc"
  let targetNotebookId = ""
  let targetDocPath = `/_AI闪卡库/${(topicTitle || "闪卡合集").replace(/[\\/:*?"<>|]/g, " ").slice(0, 28)}`
  let markSourceSaturated = true

  let desiredCount = 6
  let preferredType: FlashcardType | "mixed" = "mixed"
  let cards: FlashcardDraft[] = []
  let busy = false
  let committing = false
  let abortController: AbortController | null = null

  $: selectedCount = cards.filter((c) => c.selected && c.front.trim()).length

  const generateCards = async () => {
    if (busy) return
    busy = true
    abortController = new AbortController()
    try {
      cards = await pluginInstance.flashcardStudioService.generateDrafts({
        sourceText: sourceText || undefined,
        sourceDocIds: sourceDocIds.length > 0 ? sourceDocIds : undefined,
        sourceBlockId: sourceBlockId || undefined,
        topicTitle: topicTitle || undefined,
        count: desiredCount,
        preferredType,
        signal: abortController.signal,
      })
      if (cards.length === 0) {
        showMessage("未能从当前内容提炼出有效闪卡，请尝试调整范围", 3000, "info")
      }
    } catch (err: any) {
      if (!abortController?.signal.aborted) {
        showMessage("生成闪卡失败: " + (err?.message || err), 4000, "error")
      }
    } finally {
      busy = false
      abortController = null
    }
  }

  const createNewDeck = async () => {
    const name = newDeckName.trim()
    if (!name || creatingDeck) return
    creatingDeck = true
    try {
      const created = await pluginInstance.flashcardStudioService.createDeck(name)
      decks = [created, ...decks]
      selectedDeckId = created.id
      newDeckName = ""
      showMessage(`已创建思源卡包「${created.name}」`, 2500, "info")
    } catch (err: any) {
      showMessage("创建卡包失败: " + (err?.message || err), 3500, "error")
    } finally {
      creatingDeck = false
    }
  }

  const updateCard = (id: string, patch: Partial<FlashcardDraft>) => {
    cards = cards.map((c) => (c.id === id ? { ...c, ...patch } : c))
  }

  const removeCard = (id: string) => {
    cards = cards.filter((c) => c.id !== id)
  }

  const addBlankCard = () => {
    cards = [
      ...cards,
      {
        id: `fc-manual-${Date.now().toString(36)}`,
        type: "qa",
        front: "",
        back: "",
        sourceDocId: sourceDocIds[0],
        sourceDocTitle: topicTitle || scopeLabel,
        sourceBlockId: sourceBlockId || undefined,
        tags: [],
        selected: true,
      },
    ]
  }

  const commitCards = async () => {
    if (committing || selectedCount === 0) return
    if (!selectedDeckId) {
      showMessage("请先选择或新建一个思源闪卡卡包", 3000, "error")
      return
    }
    committing = true
    try {
      const res = await pluginInstance.flashcardStudioService.commitApprovedCards({
        cards,
        deckId: selectedDeckId,
        destinationMode,
        targetDocId: destinationMode === "append_source_doc" ? sourceDocIds[0] : undefined,
        targetNotebookId: destinationMode === "deck_doc" ? targetNotebookId : undefined,
        targetDocPath: destinationMode === "deck_doc" ? targetDocPath : undefined,
        markSourceDocsSaturated: markSourceSaturated,
        sourceDocIds,
      })
      showMessage(`已成功写入并注册 ${res.createdCardCount} 张思源原生闪卡！`, 3500, "info")
      dialog?.destroy()
      openTab({ app: pluginInstance.app, doc: { id: res.targetDocId } })
    } catch (err: any) {
      showMessage("写入闪卡失败: " + (err?.message || err), 4000, "error")
    } finally {
      committing = false
    }
  }

  onMount(async () => {
    const [deckList, nbRes] = await Promise.all([
      pluginInstance.flashcardStudioService.listDecks().catch(() => []),
      pluginInstance.kernelApi.lsNotebooks().catch(() => null),
    ])
    decks = deckList
    if (decks.length > 0) selectedDeckId = decks[0].id
    const nbs = ((nbRes?.data as any)?.notebooks || []).filter((n: any) => !n.closed)
    notebooks = nbs.map((n: any) => ({ id: n.id, name: n.name }))
    if (notebooks.length > 0) targetNotebookId = notebooks[0].id
  })

  onDestroy(() => {
    abortController?.abort()
  })
</script>

<div class="fc-modal">
  <div class="fc-top">
    <div class="fc-scope">
      <strong>🃏 审核编辑式 AI 闪卡工作台</strong>
      <span>范围：{scopeLabel}（自动遵循你的个人学习 Skill 深度契约，拒绝死记硬背）</span>
    </div>

    <div class="fc-controls">
      <label class="opt">
        生成张数
        <input class="b3-text-field num-sm" type="number" min="2" max="15" bind:value={desiredCount} />
      </label>
      <label class="opt">
        卡型
        <select class="b3-select sm-sel" bind:value={preferredType}>
          <option value="mixed">混合（问答 + 挖空）</option>
          <option value="qa">仅问答卡（列表折叠）</option>
          <option value="cloze">仅挖空卡（==高亮==）</option>
        </select>
      </label>
      <button type="button" class="b3-button b3-button--text sm-btn" on:click={generateCards} disabled={busy}>
        {busy ? "⏳ 正在生成草稿..." : cards.length > 0 ? "🔄 重新生成草稿" : "✨ 生成闪卡草稿"}
      </button>
      <button type="button" class="b3-button b3-button--outline sm-btn" on:click={addBlankCard}>
        + 手动加一张
      </button>
    </div>
  </div>

  <div class="fc-deck-bar">
    <div class="deck-row">
      <span class="lbl">目标思源卡包：</span>
      <select class="b3-select sm-sel" bind:value={selectedDeckId}>
        {#if decks.length === 0}
          <option value="">（当前无卡包，请在右侧新建）</option>
        {:else}
          {#each decks as d (d.id)}
            <option value={d.id}>{d.name} ({d.size}张)</option>
          {/each}
        {/if}
      </select>
      <input class="b3-text-field sm-in" type="text" bind:value={newDeckName} placeholder="新卡包名..." />
      <button type="button" class="b3-button b3-button--outline sm-btn" on:click={createNewDeck} disabled={creatingDeck}>
        + 新建卡包
      </button>
    </div>

    <div class="dest-row">
      <label class="opt">
        <input type="radio" bind:group={destinationMode} value="deck_doc" />
        存入专用闪卡文档
      </label>
      <label class="opt">
        <input type="radio" bind:group={destinationMode} value="append_source_doc" disabled={sourceDocIds.length === 0} />
        追加到源文档末尾
      </label>
      {#if destinationMode === "deck_doc"}
        <select class="b3-select sm-sel" bind:value={targetNotebookId}>
          {#each notebooks as nb}
            <option value={nb.id}>{nb.name}</option>
          {/each}
        </select>
        <input class="b3-text-field path-in" type="text" bind:value={targetDocPath} />
      {/if}
    </div>
  </div>

  <div class="fc-list">
    {#if cards.length === 0}
      <div class="fc-empty">
        点击上方 <strong>「✨ 生成闪卡草稿」</strong>，AI 将根据你的掌握深度提炼高价值原子卡；每一张均可自由修改后再入库。
      </div>
    {:else}
      {#each cards as card, idx (card.id)}
        <div class="fc-item" class:unchecked={!card.selected}>
          <div class="fc-item-head">
            <label class="opt">
              <input
                type="checkbox"
                checked={card.selected}
                on:change={(e) => updateCard(card.id, { selected: e.currentTarget.checked })}
              />
              <strong>#{idx + 1}</strong>
            </label>
            <select
              class="b3-select sm-sel"
              value={card.type}
              on:change={(e) => updateCard(card.id, { type: e.currentTarget.value === "cloze" ? "cloze" : "qa" })}
            >
              <option value="qa">问答卡（Q/A）</option>
              <option value="cloze">挖空卡（==填空==）</option>
            </select>
            <button type="button" class="del-btn" on:click={() => removeCard(card.id)}>删除</button>
          </div>

          <div class="fc-fields">
            <textarea
              class="b3-text-field fc-ta"
              rows="2"
              value={card.front}
              on:input={(e) => updateCard(card.id, { front: e.currentTarget.value })}
              placeholder={card.type === "cloze" ? "使用 ==关键概念== 包裹需要挖空的词..." : "正面问题（Q）..."}
            ></textarea>
            <textarea
              class="b3-text-field fc-ta"
              rows="2"
              value={card.back}
              on:input={(e) => updateCard(card.id, { back: e.currentTarget.value })}
              placeholder={card.type === "cloze" ? "补充说明（可选）..." : "背面答案（A）..."}
            ></textarea>
          </div>
        </div>
      {/each}
    {/if}
  </div>

  <div class="fc-footer">
    <label class="opt">
      <input type="checkbox" bind:checked={markSourceSaturated} />
      制卡后标记源文档已进入复习饱和态（助力渐进阅读毕业）
    </label>
    <div class="footer-btns">
      <button type="button" class="b3-button b3-button--cancel" on:click={() => dialog?.destroy()} disabled={committing}>关闭</button>
      <button
        type="button"
        class="b3-button b3-button--text"
        on:click={commitCards}
        disabled={committing || selectedCount === 0}
      >
        {committing ? "写入注册中..." : `✅ 确认写入思源卡包 (${selectedCount} 张)`}
      </button>
    </div>
  </div>
</div>

<style>
  .fc-modal {
    padding: 14px 18px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    max-height: 84vh;
    color: var(--b3-theme-on-background);
  }
  .fc-top,
  .fc-deck-bar {
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--b3-theme-surface);
    border: 1px solid var(--b3-border-color);
    display: flex;
    flex-direction: column;
    gap: 8px;
    font-size: 12px;
  }
  .fc-scope {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .fc-scope span {
    font-size: 11.5px;
    color: var(--b3-theme-on-surface-light);
  }
  .fc-controls,
  .deck-row,
  .dest-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .opt {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 12px;
  }
  .num-sm {
    width: 54px;
    padding: 2px 4px;
  }
  .sm-sel {
    font-size: 12px;
    padding: 2px 6px;
  }
  .sm-in {
    width: 120px;
    font-size: 12px;
    padding: 2px 6px;
  }
  .path-in {
    flex: 1;
    min-width: 160px;
    font-size: 12px;
    padding: 2px 6px;
  }
  .sm-btn {
    font-size: 12px;
    padding: 3px 9px;
  }
  .fc-list {
    flex: 1;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-height: 180px;
  }
  .fc-empty {
    padding: 32px 16px;
    text-align: center;
    font-size: 13px;
    color: var(--b3-theme-on-surface-light);
    background: var(--b3-theme-surface);
    border-radius: 8px;
  }
  .fc-item {
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-background);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .fc-item.unchecked {
    opacity: 0.55;
  }
  .fc-item-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .del-btn {
    margin-left: auto;
    border: none;
    background: transparent;
    color: var(--b3-theme-on-surface-light);
    font-size: 11.5px;
    cursor: pointer;
  }
  .fc-fields {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  @media (max-width: 680px) {
    .fc-fields {
      grid-template-columns: 1fr;
    }
  }
  .fc-ta {
    width: 100%;
    box-sizing: border-box;
    font-size: 12.5px;
  }
  .fc-footer {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--b3-border-color);
  }
  .footer-btns {
    display: flex;
    gap: 8px;
  }
</style>
