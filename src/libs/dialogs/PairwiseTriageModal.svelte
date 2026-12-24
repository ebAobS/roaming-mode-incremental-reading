<!--
  「闪电理货」A/B 相对对比弹窗（TrueSkill + Active Learning）
  用 0.5 秒相对直觉取代纠结绝对打分，全键盘盲操，支持单步悔棋与保存前自动生成 Undo 快照。
-->
<script lang="ts">
  import { onDestroy, onMount } from "svelte"
  import { showMessage } from "siyuan"
  import type RandomDocPlugin from "../../index"
  import type PriorityEvolutionService from "../../service/PriorityEvolutionService"
  import { sampleDocumentText } from "../../domain/docSampler"
  import {
    getDocTrueSkill,
    makePairKey,
    pickNextComparisonPair,
    updatePairwiseTrueSkill,
  } from "../../domain/rating"
  import type { DocExtendedRow, DocLifecycleState, PriorityChangeEntry } from "../../domain/types"

  export let pluginInstance: RandomDocPlugin
  export let evolutionService: PriorityEvolutionService
  export let filterCondition: string = ""
  export let dialog: any
  export let onApplied: (() => void | Promise<void>) | undefined = undefined

  interface SessionDoc {
    id: string
    title: string
    hpath: string
    roamingCount: number
    locked: boolean
    initialPriority: number
    initialState: DocLifecycleState
    initialMeta: DocExtendedRow["meta"]
    mu: number
    sigma: number
    state: DocLifecycleState
    dirty: boolean
    archivedInSession: boolean
  }

  interface HistoryStep {
    docAId: string
    docBId: string
    prevA: Pick<SessionDoc, "mu" | "sigma" | "state" | "dirty" | "archivedInSession">
    prevB: Pick<SessionDoc, "mu" | "sigma" | "state" | "dirty" | "archivedInSession">
    pairKey: string
  }

  let loading = true
  let saving = false
  let errorMsg = ""
  let docsMap = new Map<string, SessionDoc>()
  let seenPairs = new Set<string>()
  let recentDocIds: string[] = []
  let history: HistoryStep[] = []
  let previewCache = new Map<string, string>()

  let currentPair: [SessionDoc, SessionDoc] | null = null
  let previewA = ""
  let previewB = ""
  let comparisonsDone = 0

  $: changedCount = Array.from(docsMap.values()).filter((d) => d.dirty).length

  const loadPreview = async (doc: SessionDoc): Promise<string> => {
    if (previewCache.has(doc.id)) {
      return previewCache.get(doc.id) || ""
    }
    try {
      const md = await pluginInstance.kernelApi.getDocMarkdown(doc.id)
      const text = sampleDocumentText(md, doc.title, 3, 240)
      previewCache.set(doc.id, text || "（空文档）")
    } catch {
      previewCache.set(doc.id, "（无法加载内容预览）")
    }
    return previewCache.get(doc.id) || ""
  }

  const advanceNextPair = async () => {
    const activeItems = Array.from(docsMap.values()).filter((d) => !d.locked && !d.archivedInSession)
    const pair = pickNextComparisonPair(activeItems, seenPairs, recentDocIds)
    currentPair = pair
    if (!pair) {
      previewA = ""
      previewB = ""
      return
    }
    previewA = "加载预览中..."
    previewB = "加载预览中..."
    const [pA, pB] = await Promise.all([loadPreview(pair[0]), loadPreview(pair[1])])
    if (currentPair && currentPair[0].id === pair[0].id && currentPair[1].id === pair[1].id) {
      previewA = pA
      previewB = pB
    }
  }

  const snapshotDocState = (d: SessionDoc) => ({
    mu: d.mu,
    sigma: d.sigma,
    state: d.state,
    dirty: d.dirty,
    archivedInSession: d.archivedInSession,
  })

  const chooseOutcome = async (outcome: "A" | "B" | "draw") => {
    if (!currentPair || saving) return
    const [a, b] = currentPair
    const key = makePairKey(a.id, b.id)

    history = [
      ...history,
      {
        docAId: a.id,
        docBId: b.id,
        prevA: snapshotDocState(a),
        prevB: snapshotDocState(b),
        pairKey: key,
      },
    ]

    const { nextA, nextB } = updatePairwiseTrueSkill(
      { mu: a.mu, sigma: a.sigma },
      { mu: b.mu, sigma: b.sigma },
      outcome
    )

    a.mu = nextA.mu
    a.sigma = nextA.sigma
    a.dirty = true
    b.mu = nextB.mu
    b.sigma = nextB.sigma
    b.dirty = true

    seenPairs.add(key)
    recentDocIds = [...recentDocIds, a.id, b.id].slice(-8)
    comparisonsDone += 1
    docsMap = new Map(docsMap)
    await advanceNextPair()
  }

  const archiveSide = async (side: "A" | "B") => {
    if (!currentPair || saving) return
    const [a, b] = currentPair
    const target = side === "A" ? a : b
    const key = makePairKey(a.id, b.id)

    history = [
      ...history,
      {
        docAId: a.id,
        docBId: b.id,
        prevA: snapshotDocState(a),
        prevB: snapshotDocState(b),
        pairKey: key,
      },
    ]

    target.state = "done"
    target.archivedInSession = true
    target.dirty = true
    seenPairs.add(key)
    comparisonsDone += 1
    docsMap = new Map(docsMap)
    await advanceNextPair()
  }

  const skipPair = async () => {
    if (!currentPair || saving) return
    const [a, b] = currentPair
    seenPairs.add(makePairKey(a.id, b.id))
    recentDocIds = [...recentDocIds, a.id, b.id].slice(-8)
    await advanceNextPair()
  }

  const undoLastStep = async () => {
    if (history.length === 0 || saving) return
    const last = history[history.length - 1]
    history = history.slice(0, -1)

    const a = docsMap.get(last.docAId)
    const b = docsMap.get(last.docBId)
    if (a) Object.assign(a, last.prevA)
    if (b) Object.assign(b, last.prevB)
    seenPairs.delete(last.pairKey)
    comparisonsDone = Math.max(0, comparisonsDone - 1)
    docsMap = new Map(docsMap)

    if (a && b) {
      currentPair = [a, b]
      previewA = await loadPreview(a)
      previewB = await loadPreview(b)
    }
  }

  const saveAndClose = async () => {
    if (saving) return
    const dirtyDocs = Array.from(docsMap.values()).filter((d) => d.dirty)
    if (dirtyDocs.length === 0) {
      dialog?.destroy()
      return
    }

    saving = true
    try {
      const entries: PriorityChangeEntry[] = dirtyDocs.map((d) => ({
        docId: d.id,
        title: d.title,
        beforePriority: d.initialPriority,
        afterPriority: parseFloat(Math.max(0, Math.min(10, d.mu)).toFixed(4)),
        beforeState: d.initialState,
        afterState: d.state,
        beforeMeta: d.initialMeta,
        afterMeta: {
          ...d.initialMeta,
          mu: parseFloat(Math.max(0, Math.min(10, d.mu)).toFixed(3)),
          sigma: parseFloat(d.sigma.toFixed(3)),
        },
        reason: d.archivedInSession ? "闪电理货归档" : `闪电理货对比（${comparisonsDone}轮）`,
        locked: d.locked,
        selected: true,
      }))

      const res = await evolutionService.applyPriorityChanges(entries, {
        source: "pairwise",
        description: `闪电理货 ${comparisonsDone} 轮对决（更新 ${entries.length} 篇文档）`,
      })

      showMessage(`已保存 ${res.appliedCount} 篇文档的优先级更新（支持一键撤销）`, 3000, "info")
      await onApplied?.()
      dialog?.destroy()
    } catch (error: any) {
      pluginInstance.logger.error("保存闪电理货结果失败", error)
      showMessage("保存失败: " + (error?.message || error), 4000, "error")
    } finally {
      saving = false
    }
  }

  const handleKeydown = (e: KeyboardEvent) => {
    if (loading || saving || !currentPair) return
    const tag = (e.target as HTMLElement)?.tagName
    if (tag === "INPUT" || tag === "TEXTAREA") return

    if (e.key === "ArrowLeft") {
      e.preventDefault()
      void chooseOutcome("A")
    } else if (e.key === "ArrowRight") {
      e.preventDefault()
      void chooseOutcome("B")
    } else if (e.key === "ArrowDown") {
      e.preventDefault()
      void chooseOutcome("draw")
    } else if (e.key === " ") {
      e.preventDefault()
      void skipPair()
    } else if (e.key === "1") {
      e.preventDefault()
      void archiveSide("A")
    } else if (e.key === "2") {
      e.preventDefault()
      void archiveSide("B")
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault()
      void undoLastStep()
    }
  }

  onMount(async () => {
    window.addEventListener("keydown", handleKeydown)
    try {
      const rows = await evolutionService.loadDocsForPairwiseTriage(filterCondition)
      const map = new Map<string, SessionDoc>()
      for (const row of rows) {
        const rating = getDocTrueSkill(row)
        map.set(row.id, {
          id: row.id,
          title: row.title,
          hpath: row.hpath || "",
          roamingCount: row.roamingCount,
          locked: Boolean(row.meta?.lock),
          initialPriority: row.priority,
          initialState: row.state,
          initialMeta: { ...row.meta },
          mu: rating.mu,
          sigma: rating.sigma,
          state: row.state,
          dirty: false,
          archivedInSession: false,
        })
      }
      docsMap = map
      if (Array.from(map.values()).filter((d) => !d.locked).length < 2) {
        errorMsg = "当前筛选范围内可参与对比的未锁定文档不足 2 篇"
      } else {
        await advanceNextPair()
      }
    } catch (err: any) {
      errorMsg = err?.message || "加载对比文档失败"
    } finally {
      loading = false
    }
  })

  onDestroy(() => {
    window.removeEventListener("keydown", handleKeydown)
  })
</script>

<div class="pairwise-modal">
  <div class="pairwise-header">
    <div>
      <h3 class="pairwise-title">⚡ 闪电理货（A/B 相对对比）</h3>
      <p class="pairwise-sub">
        不用纠结打几分，凭直觉选出“更想先读哪篇” · 已完成 <strong>{comparisonsDone}</strong> 轮 · 涉及 <strong>{changedCount}</strong> 篇
      </p>
    </div>
    <div class="pairwise-shortcuts">
      <span>← 选左</span>
      <span>→ 选右</span>
      <span>↓ 差不多</span>
      <span>空格 跳过</span>
      <span>1/2 归档</span>
    </div>
  </div>

  {#if loading}
    <div class="pairwise-empty">正在挑选最具分辨力的文档对...</div>
  {:else if errorMsg}
    <div class="pairwise-empty">{errorMsg}</div>
  {:else if !currentPair}
    <div class="pairwise-empty">当前筛选范围内所有文档对已对比完毕！点击下方保存即可生效。</div>
  {:else}
    <div class="pairwise-arena">
      <div class="doc-card" on:click={() => chooseOutcome("A")} role="button" tabindex="0" on:keydown={(e) => e.key === "Enter" && chooseOutcome("A")}>
        <div class="doc-card-head">
          <span class="badge-side">A · 按 ← 键</span>
          <span class="badge-score">优先级 {currentPair[0].mu.toFixed(2)} · σ={currentPair[0].sigma.toFixed(2)}</span>
        </div>
        <h4 class="doc-title">{currentPair[0].title}</h4>
        {#if currentPair[0].hpath}
          <div class="doc-path">{currentPair[0].hpath}</div>
        {/if}
        <div class="doc-preview">{previewA}</div>
        <div class="doc-card-foot">
          <span>漫游 {currentPair[0].roamingCount} 次</span>
          <button class="b3-button b3-button--outline mini-btn" on:click|stopPropagation={() => archiveSide("A")}>
            ✅ 归档 (1)
          </button>
        </div>
      </div>

      <div class="vs-divider">VS</div>

      <div class="doc-card" on:click={() => chooseOutcome("B")} role="button" tabindex="0" on:keydown={(e) => e.key === "Enter" && chooseOutcome("B")}>
        <div class="doc-card-head">
          <span class="badge-side">B · 按 → 键</span>
          <span class="badge-score">优先级 {currentPair[1].mu.toFixed(2)} · σ={currentPair[1].sigma.toFixed(2)}</span>
        </div>
        <h4 class="doc-title">{currentPair[1].title}</h4>
        {#if currentPair[1].hpath}
          <div class="doc-path">{currentPair[1].hpath}</div>
        {/if}
        <div class="doc-preview">{previewB}</div>
        <div class="doc-card-foot">
          <span>漫游 {currentPair[1].roamingCount} 次</span>
          <button class="b3-button b3-button--outline mini-btn" on:click|stopPropagation={() => archiveSide("B")}>
            ✅ 归档 (2)
          </button>
        </div>
      </div>
    </div>

    <div class="mid-actions">
      <button class="b3-button b3-button--outline" on:click={() => chooseOutcome("draw")}>⚖️ 差不多 (↓)</button>
      <button class="b3-button b3-button--outline" on:click={skipPair}>⏭️ 换一对 (Space)</button>
      <button class="b3-button b3-button--outline" on:click={undoLastStep} disabled={history.length === 0}>
        ↩️ 悔棋一步
      </button>
    </div>
  {/if}

  <div class="pairwise-footer">
    <button class="b3-button b3-button--cancel" on:click={() => dialog?.destroy()} disabled={saving}>取消放弃</button>
    <button class="b3-button b3-button--text" on:click={saveAndClose} disabled={saving}>
      {saving ? "保存中..." : `保存变更 (${changedCount} 篇)`}
    </button>
  </div>
</div>

<style>
  .pairwise-modal {
    padding: 16px 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    color: var(--b3-theme-on-background);
  }

  .pairwise-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    flex-wrap: wrap;
  }

  .pairwise-title {
    margin: 0 0 4px 0;
    font-size: 16px;
  }

  .pairwise-sub {
    margin: 0;
    font-size: 12px;
    color: var(--b3-theme-on-surface-light);
  }

  .pairwise-shortcuts {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    font-size: 11px;
  }

  .pairwise-shortcuts span {
    padding: 2px 6px;
    border-radius: 4px;
    background: var(--b3-theme-surface);
    border: 1px solid var(--b3-border-color);
  }

  .pairwise-arena {
    display: grid;
    grid-template-columns: 1fr auto 1fr;
    gap: 12px;
    align-items: stretch;
  }

  .vs-divider {
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
    font-size: 13px;
    color: var(--b3-theme-primary);
  }

  .doc-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 14px;
    border-radius: 10px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    cursor: pointer;
    transition: border-color 0.15s ease, transform 0.15s ease;
    min-height: 220px;
  }

  .doc-card:hover {
    border-color: var(--b3-theme-primary);
    transform: translateY(-2px);
  }

  .doc-card-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    font-size: 11px;
  }

  .badge-side {
    font-weight: 700;
    color: var(--b3-theme-primary);
  }

  .badge-score {
    color: var(--b3-theme-on-surface-light);
    font-family: monospace;
  }

  .doc-title {
    margin: 0;
    font-size: 15px;
    line-height: 1.4;
  }

  .doc-path {
    font-size: 11px;
    color: var(--b3-theme-on-surface-light);
    word-break: break-all;
  }

  .doc-preview {
    flex: 1;
    font-size: 12px;
    line-height: 1.6;
    color: var(--b3-theme-on-surface);
    white-space: pre-wrap;
    overflow: hidden;
    max-height: 130px;
  }

  .doc-card-foot {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 11px;
    color: var(--b3-theme-on-surface-light);
    padding-top: 6px;
    border-top: 1px solid var(--b3-border-color);
  }

  .mini-btn {
    padding: 2px 8px;
    font-size: 11px;
  }

  .mid-actions {
    display: flex;
    justify-content: center;
    gap: 10px;
    flex-wrap: wrap;
  }

  .pairwise-empty {
    padding: 36px 16px;
    text-align: center;
    color: var(--b3-theme-on-surface-light);
    background: var(--b3-theme-surface);
    border-radius: 8px;
  }

  .pairwise-footer {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
    padding-top: 8px;
    border-top: 1px solid var(--b3-border-color);
  }

  @media (max-width: 700px) {
    .pairwise-arena {
      grid-template-columns: 1fr;
    }
    .vs-divider {
      padding: 2px 0;
    }
  }
</style>
