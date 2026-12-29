/**
 * Phase 6 & 7: Prompt Engineering Protocols internalized from Tasihi89/vibe-learning
 * (`topic-spec.md` & `answer-spec.md`), enhanced with:
 * - LearnerSkillProfile dynamic depth contracts & boundaries
 * - Block-level SiYuan source citations (`[S1]`, `[S2]`) & external supplement transparency
 * - Adaptive visual strategy (`auto` | `svg_first` | `structured_safe`) for universal model compatibility
 */

import { buildSkillPromptSlice } from "../domain/learnerSkill"
import type { LearnerSkillProfile, VisualPreferenceMode } from "../domain/types"
import type { VibeQAItem, VibeSourceRef, VibeTopicProject } from "../domain/vibeProtocol"
import { extractQaAnswerPlainText } from "../domain/vibeProtocol"

const buildVisualSpecDirective = (visualPref: VisualPreferenceMode, isMarginCard: boolean): string => {
  if (isMarginCard) {
    return [
      "【备注卡片极简格式】",
      "- 当前回答显示在 300px 窄侧栏卡片里：1~2 句话直接答清选中那段是什么意思、为什么，真术语加粗配大白话。",
      "- 如需配图，仅配 1 张简图（compare / cause / formula，或最多 3~4 个元素的简洁 SVG，viewBox=\"0 0 300 200\"，字号 13）。不用 steps 翻页。",
    ].join("\n")
  }

  const svgGuidance =
    visualPref === "structured_safe"
      ? [
          "【视图格式（稳健结构化优先）】",
          "- 优先使用结构化视图保证 100% 清晰无错位：",
          "  1) 因果推演：{\"t\":\"view\",\"kind\":\"cause\",\"title\":\"...\",\"chain\":[{\"text\":\"步骤1\"},{\"text\":\"步骤2\"}],\"flip\":\"反过来想：如果...\"}",
          "  2) 逐项对比：{\"t\":\"view\",\"kind\":\"compare\",\"title\":\"...\",\"items\":[{\"name\":\"A\"},{\"name\":\"B\"}],\"rows\":[{\"aspect\":\"维度\",\"values\":[\"...\",\"...\"]}],\"bottom\":\"一句话结论\"}",
          "  3) 分层嵌套：{\"t\":\"view\",\"kind\":\"layers\",\"title\":\"...\",\"layers\":[{\"name\":\"外层\",\"note\":\"...\"},{\"name\":\"内层\",\"note\":\"...\"}]}",
          "  4) 公式解读：{\"t\":\"view\",\"kind\":\"formula\",\"title\":\"...\",\"tex\":\"...\",\"parts\":[{\"sym\":\"x\",\"means\":\"...\"}],\"read\":\"大白话读法\"}",
          "  5) 逐步推导卡片：{\"t\":\"view\",\"kind\":\"steps\",\"title\":\"...\",\"steps\":[{\"say\":\"第1步变化与原因\"},{\"say\":\"第2步...\"}]}",
        ].join("\n")
      : [
          "【画图与一步步翻（Vibe Learning 核心视觉协议）】",
          "- 每次回答配 1 张图（实在讲不清最多 2 张），让学习者一眼看出「有哪几样东西、怎么连、背后哪条规律」。",
          "- 静态关系/结构用 draw：{\"t\":\"view\",\"kind\":\"draw\",\"title\":\"这张图在看什么\",\"alt\":\"画了什么、用的什么比喻\",\"svg\":\"<svg viewBox=\\\"0 0 720 320\\\">...</svg>\"}",
          "- 有先后因果或超过 3~4 样东西，用 steps（边讲边画、一步步翻）：",
          "  {\"t\":\"view\",\"kind\":\"steps\",\"title\":\"...\",\"alt\":\"...\",\"steps\":[{\"say\":\"第1页讲的话\"},{\"say\":\"第2页讲的话\"}],\"svg\":\"<svg viewBox=\\\"0 0 600 380\\\">...</svg>\"}",
          "  * 只画一张完整 SVG，新元素加 data-step=\"2\"（第2页起出现）或 data-step=\"2-2\"（仅第2页高亮圈）；图内对应讲解词包在 <g data-say=\"2\"> 中挨着变化放，翻过后自动变淡。",
          "  * 图上写完整短句，用真术语作标签+一句大白话小注，不写让人猜的暗号；不压字不出界；字号 14~16；禁止 <script>/<style>/<image>/<foreignObject>/<a>。",
          "  * 颜色使用 CSS 变量：style=\"fill:var(--accent-soft);stroke:var(--accent)\"（可用 --ink, --ink-2, --rule, --sheet, --paper, --accent, --accent-soft, --marker, --ok, --r-causes, --r-contrast）。",
          "- 若场景天然是逐项对比/因果链/嵌套层级/数学公式/代码标注，也可用内置结构化视图 compare / cause / layers / formula / instance。",
        ].join("\n")

  return svgGuidance
}

/**
 * Build prompt for preparing a Grounded Topic Brief (`topic-spec.md` adapted for SiYuan).
 */
export const buildTopicPrepareMessages = (params: {
  topicTitle: string
  userInput: string
  skill: LearnerSkillProfile
  sources: VibeSourceRef[]
  explicitDepth?: VibeTopicProject["targetDepth"]
  explicitGoal?: string
  explicitExclude?: string[]
}): Array<{ role: "system" | "user"; content: string }> => {
  const skillSlice = buildSkillPromptSlice(params.skill, {
    topicContext: `${params.topicTitle} ${params.userInput}`,
    explicitDepth: params.explicitDepth,
    explicitGoal: params.explicitGoal,
    explicitExclude: params.explicitExclude,
  })

  const sourcesBlock =
    params.sources.length > 0
      ? params.sources
          .map((s) => `[${s.citeId}] 《${s.docTitle}》(${s.hpath}): ${s.excerpt}`)
          .join("\n")
      : "（当前笔记库暂无直接命中内容，可基于通用权威原理开题）"

  return [
    {
      role: "system",
      content:
        "你是 Vibe Learning 主题开题架构师。学习者即将围绕思源知识库中的一组笔记开展深度主题学习。\n" +
        "你的任务是给导师准备一份高密度底稿（brief），并给出 3 个由浅入深、激发好奇心的起步问题（starters）。\n" +
        "严格返回一个 JSON 对象，不要 Markdown 代码块，不要额外文字：\n" +
        "{\"title\":\"6~16字清晰主题名\",\"scope\":\"一句话说清这次要弄懂什么核心模型\",\"brief\":\"400~1200字高密度导师底稿（包含：核心部件、关键真术语+大白话、常见误区、哪些来自用户笔记[S#]以及笔记目前缺了哪些关键拼图）\",\"starters\":[\"由浅入深问题1\",\"问题2\",\"问题3\"]}",
    },
    {
      role: "user",
      content:
        `【学习者 Skill 画像与深度契约】\n${skillSlice}\n\n` +
        `【主题初定】${params.topicTitle}\n【学习者原话/意图】${params.userInput}\n\n` +
        `【思源笔记库已召回依据】\n${sourcesBlock}\n\n` +
        "请生成 JSON 开题结果（严格遵守用户的掌握深度与不学边界）。",
    },
  ]
}

/**
 * Build explicit stateless context prompt for a Vibe Learning Q&A turn, margin note, or Closed-Book Retell.
 */
export const buildVibeAskMessages = (params: {
  topic: VibeTopicProject
  skill: LearnerSkillProfile
  question: string
  sources: VibeSourceRef[]
  recentQAs: VibeQAItem[]
  lineageChain: string[]
  isMarginCard?: boolean
  retellTarget?: {
    qa: VibeQAItem
    precedingGists: string[]
  }
}): Array<{ role: "system" | "user"; content: string }> => {
  const { topic, skill, question, sources, recentQAs, lineageChain, isMarginCard = false, retellTarget } = params

  const skillSlice = buildSkillPromptSlice(skill, {
    topicContext: `${topic.title} ${topic.scope} ${question}`,
    explicitDepth: topic.targetDepth,
    explicitGoal: topic.goalStatement,
    explicitExclude: topic.excludeScope,
  })

  const sourcesText =
    sources.length > 0
      ? sources
          .map((s) => `[${s.citeId}] 《${s.docTitle}》(${s.hpath})\n    摘录：${s.excerpt}`)
          .join("\n")
      : "（本次提问未在笔记库检索到直接对应块）"

  const recentText =
    recentQAs.length > 0
      ? recentQAs
          .slice(-5)
          .map((q) => `问：${q.q}\n答：${extractQaAnswerPlainText(q).slice(0, 320)}`)
          .join("\n\n")
      : "（本页暂无先前问答）"

  const visualDirective = buildVisualSpecDirective(skill.visualPreference, isMarginCard)

  const citationProtocol = [
    "【思源笔记溯源铁律（必须严格遵守）】",
    "- 凡是来自上方【思源笔记库依据】的观点、定义或案例，必须在对应句末标注角标如 `[S1]`、`[S2]`（不要编造不存在的编号）。",
    "- 若用户笔记中未覆盖某关键原理、或笔记存在模糊/偏差，请用通用可靠原理补全，并在该句自然标明「（通用原理补充）」或「（注：与笔记 [S2] 相比补充了……）」，绝不把库外知识伪装成用户笔记。",
  ].join("\n")

  const retellDirective = retellTarget
    ? [
        "\n【这是一页闭卷复述（反驳式纠错协议）】",
        "- 学习者现在看不到原回答，正凭记忆用自己的话复述他理解的模型。",
        "- 你的唯一任务：先把他脑子里的模型画出来，和正确模型对比，直面误区并改对！",
        "- 输出顺序：",
        "  1) 一条 text：1~2 句精准指出哪里讲对了、哪里想错了或漏掉了、为什么错。",
        "  2) 第一张图 view（title=\"你讲的模型\"）：忠实按他的说法和结构画，讲错的用红色（--r-contrast）标出并写对的说法，漏掉的关键部件画成虚线空框写「这里没讲到：……」。",
        "  3) 第二张图 view（title=\"修正后的完整模型：<模型名>\"）：在他那张的布局上改对，改动之处用黄色/主色（--marker / --accent）点出。（若全部讲对，只画第一张并肯定关键点，不硬找错）。",
        `\n【学习者要复述的原回答】\n问：${retellTarget.qa.q}\n答：${extractQaAnswerPlainText(retellTarget.qa)}`,
      ].join("\n")
    : ""

  const systemPrompt = [
    "你是内化于思源笔记的 Vibe Learning 认知导师。目标不是堆砌长篇讲义，而是帮学习者在脑子里搭起清晰的「心智模型」：有哪几样核心部件、怎么连接、背后哪条规律、变化后会怎样推演。",
    "【核心回答铁律】",
    "1. 只输出 JSON 行（NDJSON）：每行一个完整的 JSON 对象，不要输出 Markdown 代码块标记，不要在 JSON 外写任何多余文字。",
    "2. 支持的 JSON 块：{\"t\":\"text\",\"md\":\"...\"} 和 {\"t\":\"view\",\"kind\":\"...\",...}。",
    "3. 第一句就是直接答案与核心规律，不绕弯不铺垫；正文文字加起来不超过 4 句，剩下的交给图（steps 图内的话不计入）。同一件事不要在正文和图里重复说两遍！",
    "4. 讲真东西、用真名字：涉及的核心真术语必须加粗并紧跟一句大白话解释；绝不用比喻藏起真术语。",
    "5. 严格遵守学习者的【掌握深度契约】与【不学范围】，绝不跑偏去讲他明确排除的技术细节！",
    visualDirective,
    citationProtocol,
    retellDirective,
  ]
    .filter(Boolean)
    .join("\n\n")

  const userPrompt = [
    `【学习者 Skill 画像与深度契约】\n${skillSlice}`,
    `【当前主题】${topic.title}${topic.scope ? ` — ${topic.scope}` : ""}`,
    topic.brief ? `【主题底稿】\n${topic.brief.slice(0, 1800)}` : "",
    `【思源笔记库依据（引用时请标 [S#]）】\n${sourcesText}`,
    lineageChain.length > 0 ? `【本备注页的追问来路】\n${lineageChain.join("\n接着，")}` : "",
    `【本页最近问答】\n${recentText}`,
    `${retellTarget ? "【学习者闭卷复述的内容】" : "【学习者当前提问】"}\n${question}`,
    "请严格按 NDJSON 格式逐行输出 JSON 对象。",
  ]
    .filter(Boolean)
    .join("\n\n")

  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ]
}
