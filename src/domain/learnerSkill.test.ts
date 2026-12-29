import { describe, expect, it } from "vitest"
import {
  applySkillEvolutionDiff,
  buildSkillPromptSlice,
  createDefaultLearnerSkill,
  migrateReadingProfileToSkill,
  renderSkillProfileAsMarkdown,
  syncSkillToReadingProfile,
} from "./learnerSkill"

describe("Phase 5: LearnerSkillProfile pure domain logic", () => {
  it("migrates legacy ReadingProfile and projects back without losing boundaries", () => {
    const skill = migrateReadingProfileToSkill({
      goalText: "大模型推理；系统架构设计",
      lowPriorityText: "琐碎配置；行政通知",
      updatedAt: "2026-01-01T00:00:00Z",
    })

    expect(skill.wantToLearn).toEqual(["大模型推理", "系统架构设计"])
    expect(skill.dontWantToLearn).toEqual(["琐碎配置", "行政通知"])

    const projected = syncSkillToReadingProfile(skill)
    expect(projected.goalText).toContain("大模型推理")
    expect(projected.lowPriorityText).toContain("行政通知")
  })

  it("slices only relevant domains + depth contract into prompt within tight token budget", () => {
    const base = createDefaultLearnerSkill()
    base.dontWantToLearn = ["前端构建脚手架细节"]
    base.domains = [
      {
        id: "d-rust",
        domain: "Rust 语言",
        targetDepth: "L2_principles",
        goalStatement: "理解所有权与并发安全设计哲学",
        excludeScope: ["宏语法细节", "第三方框架 API"],
        knownConcepts: ["栈与堆内存区别"],
        weakOrMisconceptions: ["借用检查器生命周期省略规则"],
        openQuestions: [],
        updatedAt: "",
      },
      {
        id: "d-cooking",
        domain: "法式烘焙",
        targetDepth: "L1_intuition",
        goalStatement: "了解发酵原理",
        excludeScope: [],
        knownConcepts: ["酵母"],
        weakOrMisconceptions: [],
        openQuestions: [],
        updatedAt: "",
      },
    ]

    const slice = buildSkillPromptSlice(base, { topicContext: "Rust 语言的所有权与借用机制" })
    expect(slice).toContain("Rust 语言")
    expect(slice).toContain("L2 核心思想与机制原理")
    expect(slice).toContain("宏语法细节")
    expect(slice).toContain("栈与堆内存区别")
    expect(slice).toContain("借用检查器生命周期省略规则")
    expect(slice).toContain("前端构建脚手架细节")
    // Unrelated domain must NOT pollute the prompt!
    expect(slice).not.toContain("法式烘焙")
    expect(slice.length).toBeLessThanOrEqual(1800)
  })

  it("applies SkillEvolutionProposal cleanly, resolving misconceptions when mastered", () => {
    const base = createDefaultLearnerSkill()
    base.domains = [
      {
        id: "d1",
        domain: "分布式系统",
        targetDepth: "L2_principles",
        goalStatement: "掌握共识机制原理",
        excludeScope: [],
        knownConcepts: ["CAP 定理"],
        weakOrMisconceptions: ["Raft 领导者选举脑裂"],
        openQuestions: [],
        updatedAt: "",
      },
    ]

    const evolved = applySkillEvolutionDiff(base, {
      id: "ev-1",
      domain: "分布式系统",
      addKnownConcepts: ["Raft 领导者选举脑裂", "任期号 Term 作用"],
      resolveWeakConcepts: ["Raft 领导者选举脑裂"],
      addWeakOrMisconceptions: ["日志压缩 Snapshot 触发时机"],
      addExcludeScope: ["具体 RPC Protobuf 编码格式"],
      addWantToLearn: ["分布式共识算法"],
      addDontWantToLearn: ["运维部署脚本"],
      reason: "复述已掌握选举机制",
      createdAt: "2026-01-02T00:00:00Z",
    })

    const dom = evolved.domains.find((d) => d.domain === "分布式系统")!
    expect(dom.knownConcepts).toContain("任期号 Term 作用")
    expect(dom.knownConcepts).toContain("Raft 领导者选举脑裂")
    expect(dom.weakOrMisconceptions).not.toContain("Raft 领导者选举脑裂")
    expect(dom.weakOrMisconceptions).toContain("日志压缩 Snapshot 触发时机")
    expect(dom.excludeScope).toContain("具体 RPC Protobuf 编码格式")
    expect(evolved.dontWantToLearn).toContain("运维部署脚本")

    const md = renderSkillProfileAsMarkdown(evolved)
    expect(md).toContain("分布式系统")
    expect(md).toContain("具体 RPC Protobuf 编码格式")
  })
})
