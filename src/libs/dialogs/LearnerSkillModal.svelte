<!--
  Phase 5: Unified Evolving Learner Skill Profile Modal.
  Single source of truth for:
  1) Default learning mode, visual preference, and pedagogy style
  2) Want-to-learn & Don't-want-to-learn boundaries (synced to ReadingProfile / priority engine)
  3) Per-domain mastery depth contracts (L1-L4), exclude details, known concepts, and weak/misconceptions
  4) Optional one-click sync to a human-readable SiYuan mirror document
-->
<script lang="ts">
  import { onMount } from "svelte"
  import { openTab, showMessage } from "siyuan"
  import type RandomDocPlugin from "../../index"
  import {
    createDefaultLearnerSkill,
    LEARNING_MODE_META,
    MASTERY_DEPTH_META,
    splitBoundaryText,
  } from "../../domain/learnerSkill"
  import type {
    DomainSkillEntry,
    LearnerSkillProfile,
    LearningModeId,
    MasteryDepthLevel,
    VisualPreferenceMode,
  } from "../../domain/types"

  export let pluginInstance: RandomDocPlugin
  export let notebooks: Array<{ id: string; name: string }> = []
  export let dialog: any
  export let onSaved: ((skill: LearnerSkillProfile) => void) | undefined = undefined

  let skill: LearnerSkillProfile = createDefaultLearnerSkill()
  let wantText = ""
  let dontWantText = ""
  let loading = true
  let saving = false
  let syncingMirror = false
  let selectedMirrorNotebookId = ""

  // New domain draft
  let newDomainName = ""
  let newDomainDepth: MasteryDepthLevel = "L2_principles"
  let newDomainGoal = ""
  let newDomainExclude = ""

  const depthOptions: MasteryDepthLevel[] = ["L1_intuition", "L2_principles", "L3_practice", "L4_mastery"]
  const modeOptions: LearningModeId[] = ["thematic_goal", "doc_deep_dive", "curiosity_qa"]
  const visualOptions: Array<{ id: VisualPreferenceMode; label: string; tip: string }> = [
    { id: "auto", label: "智能自适应（推荐）", tip: "结合手绘 SVG 逐步翻页与结构化视图，SVG 异常时自动无损降级" },
    { id: "svg_first", label: "白板手绘 SVG 优先", tip: "尽量用原版 Vibe Learning 手绘 SVG + 逐页翻页讲解" },
    { id: "structured_safe", label: "高稳结构化图优先", tip: "优先使用对比表/因果链/分层图/公式卡片，弱模型零翻车" },
  ]

  const parseTagList = (raw: string): string[] =>
    raw
      .split(/[,，、;\n；]+/)
      .map((s) => s.trim())
      .filter(Boolean)

  const addDomainEntry = () => {
    const name = newDomainName.trim()
    if (!name) {
      showMessage("请先填写领域或主题名称（如：Rust 编程语言）", 2500, "error")
      return
    }
    const entry: DomainSkillEntry = {
      id: `dom-${Date.now().toString(36)}`,
      domain: name,
      targetDepth: newDomainDepth,
      goalStatement: newDomainGoal.trim(),
      excludeScope: parseTagList(newDomainExclude),
      knownConcepts: [],
      weakOrMisconceptions: [],
      openQuestions: [],
      updatedAt: new Date().toISOString(),
    }
    skill = { ...skill, domains: [entry, ...skill.domains] }
    newDomainName = ""
    newDomainGoal = ""
    newDomainExclude = ""
  }

  const removeDomain = (id: string) => {
    skill = { ...skill, domains: skill.domains.filter((d) => d.id !== id) }
  }

  const updateDomainField = (id: string, field: keyof DomainSkillEntry, value: any) => {
    skill = {
      ...skill,
      domains: skill.domains.map((d) => (d.id === id ? { ...d, [field]: value } : d)),
    }
  }

  const saveAll = async () => {
    saving = true
    try {
      const next: LearnerSkillProfile = {
        ...skill,
        wantToLearn: splitBoundaryText(wantText),
        dontWantToLearn: splitBoundaryText(dontWantText),
      }
      const saved = await pluginInstance.readingProfileService.saveLearnerSkill(next)
      skill = saved
      onSaved?.(saved)
      showMessage("已保存个人学习 Skill（已同步至阅读北极星与优先级引擎）", 3000, "info")
    } catch (err: any) {
      showMessage("保存失败: " + (err?.message || err), 4000, "error")
    } finally {
      saving = false
    }
  }

  const syncToMirrorDoc = async () => {
    const nbId = selectedMirrorNotebookId || notebooks[0]?.id
    if (!nbId) {
      showMessage("请先选择一个目标笔记本用于存放 Skill 镜像文档", 3000, "error")
      return
    }
    syncingMirror = true
    try {
      await saveAll()
      const res = await pluginInstance.readingProfileService.syncSkillToSiyuanDoc({
        kernelApi: pluginInstance.kernelApi,
        notebookId: nbId,
      })
      skill = await pluginInstance.readingProfileService.loadLearnerSkill()
      showMessage(res.created ? "已创建思源学习 Skill 镜像文档" : "已同步最新 Skill 到思源镜像文档", 3000, "info")
      openTab({ app: pluginInstance.app, doc: { id: res.docId } })
    } catch (err: any) {
      showMessage("同步思源文档失败: " + (err?.message || err), 4000, "error")
    } finally {
      syncingMirror = false
    }
  }

  onMount(async () => {
    try {
      skill = await pluginInstance.readingProfileService.loadLearnerSkill()
      wantText = skill.wantToLearn.join("\n")
      dontWantText = skill.dontWantToLearn.join("\n")
      if (notebooks.length === 0) {
        const res = await pluginInstance.kernelApi.lsNotebooks()
        const list = ((res?.data as any)?.notebooks || []).filter((n: any) => !n.closed)
        notebooks = list.map((n: any) => ({ id: n.id, name: n.name }))
      }
      selectedMirrorNotebookId = notebooks[0]?.id || ""
    } finally {
      loading = false
    }
  })
</script>

<div class="skill-modal">
  {#if loading}
    <div class="loading-box">正在加载个人学习 Skill 档案...</div>
  {:else}
    <div class="skill-intro">
      <strong>🧬 进化型个人学习 Skill</strong>
      <span>统一驱动 Vibe Learning 讲解深度、闭卷复述纠偏、AI 闪卡粒度与漫游优先级对齐（唯一真相源）。</span>
    </div>

    <div class="skill-grid">
      <div class="card">
        <h4>1. 全局学习模式与表达风格</h4>
        <div class="mode-row">
          {#each modeOptions as mid}
            <button
              type="button"
              class="chip-btn"
              class:active={skill.defaultMode === mid}
              on:click={() => (skill = { ...skill, defaultMode: mid })}
              title={LEARNING_MODE_META[mid].description}
            >
              {LEARNING_MODE_META[mid].icon} {LEARNING_MODE_META[mid].label}
            </button>
          {/each}
        </div>
        <div class="sub-label">视觉画图策略</div>
        <div class="mode-row">
          {#each visualOptions as v}
            <button
              type="button"
              class="chip-btn"
              class:active={skill.visualPreference === v.id}
              on:click={() => (skill = { ...skill, visualPreference: v.id })}
              title={v.tip}
            >
              {v.label}
            </button>
          {/each}
        </div>
        <div class="sub-label">认知与讲解偏好</div>
        <textarea
          class="b3-text-field full-ta"
          rows="2"
          bind:value={skill.pedagogyPreferences}
          placeholder="例如：先讲设计动机和底层因果，术语配大白话，不废话..."
        ></textarea>
      </div>

      <div class="card">
        <h4>2. 想学与不想学边界（同步驱动优先级引擎）</h4>
        <div class="sub-label">✅ 想学 / 高优先级方向（每行一条）</div>
        <textarea
          class="b3-text-field full-ta"
          rows="3"
          bind:value={wantText}
          placeholder="例如：&#10;大模型架构与推理机制&#10;政治经济学底层分析框架"
        ></textarea>
        <div class="sub-label">🚫 不想学 / 显式压低方向（每行一条）</div>
        <textarea
          class="b3-text-field full-ta"
          rows="3"
          bind:value={dontWantText}
          placeholder="例如：&#10;前端框架琐碎配置细节&#10;过时新闻与行政事务"
        ></textarea>
      </div>
    </div>

    <div class="card domains-card">
      <h4>3. 分领域知与未知边界 & 目标掌握深度契约</h4>
      <div class="new-domain-bar">
        <input class="b3-text-field" type="text" bind:value={newDomainName} placeholder="领域/主题（如：Rust 语言）" />
        <select class="b3-select" bind:value={newDomainDepth}>
          {#each depthOptions as d}
            <option value={d}>{MASTERY_DEPTH_META[d].label}</option>
          {/each}
        </select>
        <input
          class="b3-text-field"
          type="text"
          bind:value={newDomainGoal}
          placeholder="目标陈述（如：只掌握所有权设计思想与机制）"
        />
        <input
          class="b3-text-field"
          type="text"
          bind:value={newDomainExclude}
          placeholder="不学细节（逗号分隔，如：宏语法, API参数）"
        />
        <button type="button" class="b3-button b3-button--outline" on:click={addDomainEntry}>+ 添加领域</button>
      </div>

      {#if skill.domains.length === 0}
        <div class="empty-tip">尚未添加分领域契约。你也可以直接开始 Vibe Learning，闭卷复述后系统会自动提议演化沉淀。</div>
      {:else}
        <div class="domain-list">
          {#each skill.domains as dom (dom.id)}
            <div class="domain-item">
              <div class="dom-head">
                <strong>{dom.domain}</strong>
                <select
                  class="b3-select sm-sel"
                  value={dom.targetDepth}
                  on:change={(e) => updateDomainField(dom.id, "targetDepth", e.currentTarget.value)}
                >
                  {#each depthOptions as d}
                    <option value={d}>{MASTERY_DEPTH_META[d].label}</option>
                  {/each}
                </select>
                <button type="button" class="b3-button b3-button--cancel sm-del" on:click={() => removeDomain(dom.id)}>删除</button>
              </div>
              <div class="dom-fields">
                <input
                  class="b3-text-field"
                  type="text"
                  value={dom.goalStatement}
                  on:input={(e) => updateDomainField(dom.id, "goalStatement", e.currentTarget.value)}
                  placeholder="目标掌握边界..."
                />
                <input
                  class="b3-text-field"
                  type="text"
                  value={dom.excludeScope.join("、")}
                  on:change={(e) => updateDomainField(dom.id, "excludeScope", parseTagList(e.currentTarget.value))}
                  placeholder="明确不学细节（逗号/顿号分隔）"
                />
                <input
                  class="b3-text-field"
                  type="text"
                  value={dom.knownConcepts.join("、")}
                  on:change={(e) => updateDomainField(dom.id, "knownConcepts", parseTagList(e.currentTarget.value))}
                  placeholder="✅ 已知概念（逗号/顿号分隔）"
                />
                <input
                  class="b3-text-field"
                  type="text"
                  value={dom.weakOrMisconceptions.join("、")}
                  on:change={(e) =>
                    updateDomainField(dom.id, "weakOrMisconceptions", parseTagList(e.currentTarget.value))}
                  placeholder="⚠️ 薄弱 / 历史误区（逗号/顿号分隔）"
                />
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </div>

    <div class="skill-footer">
      <div class="mirror-box">
        <select class="b3-select sm-sel" bind:value={selectedMirrorNotebookId}>
          {#each notebooks as nb}
            <option value={nb.id}>{nb.name}</option>
          {/each}
        </select>
        <button type="button" class="b3-button b3-button--outline" on:click={syncToMirrorDoc} disabled={syncingMirror}>
          {syncingMirror ? "同步中..." : skill.mirrorDocId ? "📄 同步更新思源镜像文档" : "📄 生成思源镜像文档"}
        </button>
      </div>
      <div class="footer-right">
        <button type="button" class="b3-button b3-button--cancel" on:click={() => dialog?.destroy()}>关闭</button>
        <button type="button" class="b3-button b3-button--text" on:click={saveAll} disabled={saving}>
          {saving ? "保存中..." : "💾 保存 Skill"}
        </button>
      </div>
    </div>
  {/if}
</div>

<style>
  .skill-modal {
    padding: 14px 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    max-height: 82vh;
    overflow-y: auto;
    color: var(--b3-theme-on-background);
  }
  .skill-intro {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--b3-theme-surface);
    border: 1px solid var(--b3-border-color);
    font-size: 12px;
  }
  .skill-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  @media (max-width: 720px) {
    .skill-grid {
      grid-template-columns: 1fr;
    }
  }
  .card {
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-background);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .card h4 {
    margin: 0 0 4px 0;
    font-size: 13px;
  }
  .sub-label {
    font-size: 11px;
    color: var(--b3-theme-on-surface-light);
    margin-top: 2px;
  }
  .mode-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .chip-btn {
    border: 1px solid var(--b3-border-color);
    background: var(--b3-theme-surface);
    color: var(--b3-theme-on-background);
    border-radius: 14px;
    padding: 4px 10px;
    font-size: 12px;
    cursor: pointer;
  }
  .chip-btn.active {
    border-color: var(--b3-theme-primary);
    background: var(--b3-theme-primary-lightest);
    color: var(--b3-theme-primary);
    font-weight: 600;
  }
  .full-ta {
    width: 100%;
    box-sizing: border-box;
    font-size: 12px;
  }
  .new-domain-bar {
    display: grid;
    grid-template-columns: 1.1fr 1.1fr 1.4fr 1.2fr auto;
    gap: 6px;
    align-items: center;
  }
  .domain-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 6px;
  }
  .domain-item {
    padding: 8px 10px;
    border-radius: 6px;
    background: var(--b3-theme-surface);
    border: 1px solid var(--b3-border-color);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .dom-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .dom-head strong {
    flex: 1;
    font-size: 13px;
  }
  .dom-fields {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
  }
  .sm-sel {
    font-size: 12px;
    padding: 2px 6px;
  }
  .sm-del {
    font-size: 11px;
    padding: 2px 8px;
  }
  .empty-tip {
    font-size: 12px;
    color: var(--b3-theme-on-surface-light);
    padding: 10px 4px;
  }
  .skill-footer {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding-top: 6px;
    border-top: 1px solid var(--b3-border-color);
  }
  .mirror-box,
  .footer-right {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .loading-box {
    padding: 24px;
    text-align: center;
    font-size: 13px;
  }
</style>
