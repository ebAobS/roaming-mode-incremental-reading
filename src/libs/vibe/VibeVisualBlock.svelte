<!--
  Phase 6 & 7: Adaptive Vibe Learning Visual Renderer.
  Supports: draw (safe DOMPurify SVG), steps (progressive whiteboard data-step/data-say + fallback cards),
  compare, cause, layers, formula (KaTeX), and instance (annotated code/config).
-->
<script lang="ts">
  import { afterUpdate, onMount } from "svelte"
  import katex from "katex"
  import { sanitizeVibeSvg, type VibeVisualBlock } from "../../domain/vibeProtocol"

  export let block: VibeVisualBlock
  export let idPrefix: string = "vl"
  export let showKeepButton: boolean = false
  export let onToggleKeep: (() => void) | undefined = undefined

  let stepIndex = 0
  let svgHostEl: HTMLElement | null = null

  $: stepsList = Array.isArray(block.steps) ? block.steps.filter((s) => s && (s.say || s.md)) : []
  $: cleanSvg = block.svg ? sanitizeVibeSvg(block.svg, idPrefix) : ""
  $: hasValidSvg = Boolean(cleanSvg && cleanSvg.includes("<svg"))

  $: if (stepsList.length > 0 && stepIndex >= stepsList.length) {
    stepIndex = stepsList.length - 1
  }

  $: katexHtml = (() => {
    if (block.kind !== "formula" || !block.tex) return ""
    try {
      return katex.renderToString(block.tex, { throwOnError: false, displayMode: true })
    } catch {
      return `<code>${block.tex}</code>`
    }
  })()

  const applySvgStepVisibility = () => {
    if (!svgHostEl || block.kind !== "steps") return
    const currentStepNum = stepIndex + 1

    svgHostEl.querySelectorAll("[data-step]").forEach((el) => {
      const raw = el.getAttribute("data-step") || ""
      const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(raw)
      if (!m) return
      const start = Number(m[1])
      const end = m[2] != null ? Number(m[2]) : Infinity
      const hidden = currentStepNum < start || currentStepNum > end
      el.classList.toggle("vl-st-off", hidden)
    })

    svgHostEl.querySelectorAll("[data-say]").forEach((el) => {
      const n = parseInt(el.getAttribute("data-say") || "", 10)
      if (!Number.isFinite(n)) return
      el.classList.toggle("vl-st-off", currentStepNum < n)
      el.classList.toggle("vl-st-said", currentStepNum > n)
    })
  }

  const goStep = (next: number) => {
    if (stepsList.length === 0) return
    stepIndex = Math.max(0, Math.min(stepsList.length - 1, next))
    queueMicrotask(applySvgStepVisibility)
  }

  onMount(applySvgStepVisibility)
  afterUpdate(applySvgStepVisibility)
</script>

<figure class="vl-fig vl-kind-{block.kind}">
  <div class="vl-fig-head">
    {#if block.title}
      <div class="vl-fig-title">{block.title}</div>
    {/if}
    {#if showKeepButton && onToggleKeep}
      <button
        type="button"
        class="vl-keep-btn"
        class:kept={Boolean(block.kept)}
        on:click={onToggleKeep}
        title={block.kept ? "已收进思维模型（点击取消）" : "收进思维模型库"}
      >
        {block.kept ? "🔖 已收进思维模型" : "🔖 收进思维模型"}
      </button>
    {/if}
  </div>

  {#if block.kind === "draw"}
    {#if hasValidSvg}
      <div class="vl-svg-wrap">{@html cleanSvg}</div>
    {:else if block.alt}
      <div class="vl-fallback-box">📐 模型描述：{block.alt}</div>
    {/if}
  {:else if block.kind === "steps"}
    {#if hasValidSvg}
      <div class="vl-svg-wrap" bind:this={svgHostEl}>{@html cleanSvg}</div>
    {/if}
    {#if stepsList.length > 0}
      <div class="vl-step-caption">
        <span class="vl-step-badge">第 {stepIndex + 1} / {stepsList.length} 步</span>
        <span>{stepsList[stepIndex]?.say || stepsList[stepIndex]?.md || ""}</span>
      </div>
      {#if stepsList.length > 1}
        <div class="vl-step-bar">
          <button type="button" class="b3-button b3-button--outline vl-sm" disabled={stepIndex <= 0} on:click={() => goStep(stepIndex - 1)}>
            ← 上一步
          </button>
          <div class="vl-dots">
            {#each stepsList as _s, idx}
              <button
                type="button"
                class="vl-dot"
                class:on={idx === stepIndex}
                on:click={() => goStep(idx)}
                aria-label="第 {idx + 1} 步"
              ></button>
            {/each}
          </div>
          <button
            type="button"
            class="b3-button b3-button--outline vl-sm"
            disabled={stepIndex >= stepsList.length - 1}
            on:click={() => goStep(stepIndex + 1)}
          >
            下一步 →
          </button>
        </div>
      {/if}
    {/if}
  {:else if block.kind === "compare" && block.items && block.rows}
    <div class="vl-table-wrap">
      <table class="vl-table">
        <thead>
          <tr>
            <th>维度</th>
            {#each block.items as it}
              <th>{it.name}</th>
            {/each}
          </tr>
        </thead>
        <tbody>
          {#each block.rows as r}
            <tr>
              <td class="vl-aspect">{r.aspect || ""}</td>
              {#each block.items as _it, j}
                <td>{r.values?.[j] ?? ""}</td>
              {/each}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    {#if block.bottom}
      <div class="vl-bottom">💡 {block.bottom}</div>
    {/if}
  {:else if block.kind === "cause" && block.chain}
    <div class="vl-cause">
      {#each block.chain as step, idx}
        {#if idx > 0}
          <div class="vl-cause-arrow">↓ 所以</div>
        {/if}
        <div class="vl-cause-node">{step.text}</div>
      {/each}
      {#if block.flip}
        <div class="vl-cause-flip"><strong>反过来想：</strong>{block.flip}</div>
      {/if}
    </div>
  {:else if block.kind === "layers" && block.layers}
    <div class="vl-layers">
      {#each block.layers as layer, idx}
        <div class="vl-layer-box" style="margin-left: {idx * 14}px;">
          <strong>{layer.name}</strong>
          {#if layer.note}
            <span class="vl-layer-note">{layer.note}</span>
          {/if}
        </div>
      {/each}
    </div>
  {:else if block.kind === "formula"}
    <div class="vl-formula">
      <div class="vl-katex">{@html katexHtml}</div>
      {#if block.parts && block.parts.length > 0}
        <div class="vl-f-parts">
          {#each block.parts as p}
            <span class="vl-f-chip"><code>{p.sym}</code> = {p.means}</span>
          {/each}
        </div>
      {/if}
      {#if block.read}
        <div class="vl-bottom">🗣️ 大白话读法：{block.read}</div>
      {/if}
    </div>
  {:else if block.kind === "instance"}
    {#if block.code}
      <pre class="vl-code"><code>{block.code}</code></pre>
      {#if block.marks && block.marks.length > 0}
        <ul class="vl-code-marks">
          {#each block.marks as mk}
            <li><strong>第 {mk.line} 行</strong>：{mk.note}</li>
          {/each}
        </ul>
      {/if}
    {:else if block.rows}
      <div class="vl-kv-list">
        {#each block.rows as r}
          <div class="vl-kv-row"><span>{r.label}</span><code>{r.value}</code></div>
        {/each}
      </div>
    {/if}
  {/if}
</figure>

<style>
  .vl-fig {
    margin: 10px 0;
    padding: 12px 14px;
    border-radius: 10px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-background);
    --ink: var(--b3-theme-on-background, #1f2328);
    --ink-2: var(--b3-theme-on-surface-light, #57606a);
    --ink-3: #8c959f;
    --rule: var(--b3-border-color, #d0d7de);
    --sheet: var(--b3-theme-background, #ffffff);
    --paper: var(--b3-theme-surface, #f6f8fa);
    --code-bg: var(--b3-theme-surface, #eff2f5);
    --accent: var(--b3-theme-primary, #2563eb);
    --accent-soft: var(--b3-theme-primary-lightest, #dbeafe);
    --marker: #fef08a;
    --ok: #16a34a;
    --r-causes: #ea580c;
    --r-contrast: #dc2626;
  }
  .vl-fig-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
  }
  .vl-fig-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--b3-theme-on-background);
  }
  .vl-keep-btn {
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-background);
    border-radius: 12px;
    padding: 2px 8px;
    font-size: 11px;
    cursor: pointer;
  }
  .vl-keep-btn.kept {
    border-color: var(--b3-theme-primary);
    background: var(--b3-theme-primary-lightest);
    color: var(--b3-theme-primary);
    font-weight: 600;
  }
  .vl-svg-wrap {
    width: 100%;
    overflow-x: auto;
    display: flex;
    justify-content: center;
  }
  .vl-svg-wrap :global(svg) {
    width: 100%;
    max-width: 720px;
    height: auto;
    display: block;
  }
  .vl-svg-wrap :global(.vl-st-off) {
    opacity: 0 !important;
    pointer-events: none;
    transition: opacity 0.2s ease;
  }
  .vl-svg-wrap :global(.vl-st-said) {
    opacity: 0.35 !important;
    transition: opacity 0.25s ease;
  }
  .vl-step-caption {
    margin-top: 8px;
    padding: 8px 10px;
    border-radius: 6px;
    background: var(--b3-theme-surface);
    font-size: 12.5px;
    line-height: 1.55;
    display: flex;
    align-items: baseline;
    gap: 8px;
  }
  .vl-step-badge {
    flex-shrink: 0;
    font-size: 11px;
    font-weight: 600;
    color: var(--b3-theme-primary);
    background: var(--b3-theme-primary-lightest);
    padding: 1px 6px;
    border-radius: 10px;
  }
  .vl-step-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-top: 8px;
    gap: 8px;
  }
  .vl-dots {
    display: flex;
    gap: 6px;
  }
  .vl-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    border: none;
    background: var(--b3-border-color);
    cursor: pointer;
    padding: 0;
  }
  .vl-dot.on {
    background: var(--b3-theme-primary);
    transform: scale(1.25);
  }
  .vl-sm {
    font-size: 11px;
    padding: 2px 8px;
  }
  .vl-table-wrap {
    overflow-x: auto;
  }
  .vl-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
  }
  .vl-table th,
  .vl-table td {
    border: 1px solid var(--b3-border-color);
    padding: 6px 8px;
    text-align: left;
  }
  .vl-table th {
    background: var(--b3-theme-surface);
  }
  .vl-aspect {
    font-weight: 600;
    white-space: nowrap;
  }
  .vl-bottom {
    margin-top: 8px;
    font-size: 12px;
    color: var(--b3-theme-on-surface);
    padding: 6px 8px;
    border-left: 3px solid var(--b3-theme-primary);
    background: var(--b3-theme-surface);
  }
  .vl-cause {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 4px;
  }
  .vl-cause-node {
    padding: 8px 10px;
    border-radius: 6px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    font-size: 12.5px;
  }
  .vl-cause-arrow {
    text-align: center;
    font-size: 11px;
    color: var(--b3-theme-primary);
    font-weight: 600;
  }
  .vl-cause-flip {
    margin-top: 6px;
    padding: 6px 10px;
    border-radius: 6px;
    background: rgba(234, 88, 12, 0.08);
    border: 1px dashed rgba(234, 88, 12, 0.4);
    font-size: 12px;
  }
  .vl-layers {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .vl-layer-box {
    padding: 7px 10px;
    border-radius: 6px;
    border-left: 3px solid var(--b3-theme-primary);
    background: var(--b3-theme-surface);
    font-size: 12.5px;
    display: flex;
    gap: 8px;
    align-items: baseline;
  }
  .vl-layer-note {
    font-size: 12px;
    color: var(--b3-theme-on-surface-light);
  }
  .vl-katex {
    overflow-x: auto;
    padding: 6px 0;
  }
  .vl-f-parts {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 4px;
  }
  .vl-f-chip {
    font-size: 12px;
    padding: 2px 8px;
    border-radius: 10px;
    background: var(--b3-theme-surface);
    border: 1px solid var(--b3-border-color);
  }
  .vl-code {
    margin: 0;
    padding: 10px;
    border-radius: 6px;
    background: var(--b3-theme-surface);
    overflow-x: auto;
    font-size: 12px;
  }
  .vl-code-marks {
    margin: 6px 0 0 18px;
    padding: 0;
    font-size: 12px;
  }
  .vl-kv-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .vl-kv-row {
    display: flex;
    justify-content: space-between;
    padding: 4px 8px;
    background: var(--b3-theme-surface);
    border-radius: 4px;
    font-size: 12px;
  }
  .vl-fallback-box {
    padding: 10px;
    border-radius: 6px;
    background: var(--b3-theme-surface);
    font-size: 12px;
    color: var(--b3-theme-on-surface-light);
  }
</style>
