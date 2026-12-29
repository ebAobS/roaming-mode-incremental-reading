/**
 * Core domain types shared across recommendation, priority evolution,
 * taxonomy filing, and document merge pipelines.
 */

export type DocLifecycleState = "inbox" | "reading" | "evergreen" | "done"

export type VectorLike = Float32Array | readonly number[]

export interface DocBasicInfo {
  id: string
  title: string
  box?: string
  path?: string
  hpath?: string
  updated?: string
  created?: string
  tag?: string
}

export interface DocPriorityRow extends DocBasicInfo {
  priority: number
  needsRepair: boolean
  rawPriority?: string
}

export interface DocVectorRecord {
  docId: string
  updatedHash: string
  modelFingerprint: string
  title: string
  box: string
  path: string
  sampleText: string
  charCount: number
  vector: Float32Array
  aiSummary?: string
  cachedAt: string
}

export interface DocRefEdge {
  sourceDocId: string
  targetDocId: string
  weight: number
}

export interface DirectoryNode {
  id: string
  title: string
  box: string
  path: string
  hpath: string
  depth: number
  childDocCount: number
}

export interface SemanticSearchHit {
  docId: string
  blockId: string
  title: string
  content: string
  score: number
  box: string
  path: string
  hpath: string
}

export interface SiyuanOpenAIConfigSnapshot {
  apiBaseURL: string
  apiKey: string
  apiModel: string
  apiTimeout: number
  apiMaxTokens: number
  embeddingEnabled: boolean
  embeddingAPIBaseURL: string
  embeddingAPIKey: string
  embeddingAPIModel: string
  embeddingAPITimeout: number
  embeddingDimensions: number
  embeddingBatchSize: number
  rerankEnabled: boolean
  rerankAPIBaseURL: string
  rerankAPIKey: string
  rerankAPIModel: string
}

export interface SiyuanAIStatus {
  hasChatConfig: boolean
  hasEmbeddingConfig: boolean
  hasRerankConfig: boolean
  chatModel: string
  embeddingModel: string
  embeddingModelFingerprint: string
  embeddingGuideMessage: string
}

export const EMBEDDING_NOT_CONFIGURED_CODE = "EMBEDDING_NOT_CONFIGURED"

export class EmbeddingNotConfiguredError extends Error {
  public readonly code = EMBEDDING_NOT_CONFIGURED_CODE

  constructor(
    message = "未检测到思源内置 Embedding 配置，请先前往「思源设置 → AI → 语义搜索」配置 Embedding 模型"
  ) {
    super(message)
    this.name = "EmbeddingNotConfiguredError"
  }
}

export type RoamPresetId = "focus" | "follow" | "explore" | "balanced"

/**
 * 6-dimensional normalized feature vector in [0, 1]^6:
 * [0] priority  - long-term effective priority (P_eff / 10)
 * [1] semantic  - SiYuan Embedding semantic relevance
 * [2] graph     - SiYuan refs PPR + authority centrality
 * [3] freshness - anti-fatigue cooldown & dormancy recovery
 * [4] explore   - uncertainty / low-exposure exploration bonus
 * [5] effort    - document length / reading-effort match
 */
export type FeatureVector6 = [number, number, number, number, number, number]

export interface RoamPresetConfig {
  id: RoamPresetId
  label: string
  icon: string
  description: string
  weights: FeatureVector6
  defaultTemperature: number
  mmrLambda: number
  banditBlend: number
  exploreSlots: number
  preferredEffort: "any" | "short" | "deep"
}

export interface DocPriorityMeta {
  lock?: boolean
  mu?: number
  sigma?: number
  deepReadCount?: number
  skipStreak?: number
  cooldownUntil?: string
  lastCharCount?: number
  filedParentId?: string
}

export interface DocExtendedRow extends DocPriorityRow {
  roamingCount: number
  roamingLast: string
  visited: boolean
  state: DocLifecycleState
  meta: DocPriorityMeta
}

export type ExplainChipType = "priority" | "semantic" | "graph" | "freshness" | "explore" | "effort"

export interface ExplainChip {
  type: ExplainChipType
  label: string
}

export interface RankedDocCandidate {
  id: string
  title: string
  box: string
  path: string
  priority: number
  score: number
  features: FeatureVector6
  chips: ExplainChip[]
  anchors: string[]
  isExploreSlot?: boolean
  isDirectGraphLink?: boolean
  vector?: Float32Array
  state: DocLifecycleState
  meta: DocPriorityMeta
  roamingCount: number
  roamingLast: string
}

export interface BanditModelState {
  dim: number
  A: number[][]
  b: number[]
  decayGamma: number
  totalUpdates: number
  updatedAt: string
}

export interface GraduationHint {
  docId: string
  reason: string
  deepReadCount: number
}

export type UndoSnapshotSource =
  | "damped_align"
  | "pairwise"
  | "ripple"
  | "prior_init"
  | "quick_feedback"
  | "ai_cluster"
  | "ai_tournament"
  | "ai_rubric"
  | "ai_steer"
  | "taxonomy_filing"
  | "doc_merge"
  | "vibe_topic_feedback"

export interface PriorityChangeEntry {
  docId: string
  title: string
  beforePriority: number
  afterPriority: number
  beforeState?: DocLifecycleState
  afterState?: DocLifecycleState
  beforeMeta?: DocPriorityMeta
  afterMeta?: DocPriorityMeta
  reason: string
  locked?: boolean
  selected?: boolean
}

export interface PrioritySnapshotRecord {
  docId: string
  title?: string
  beforePriority: number
  afterPriority: number
  beforeState?: DocLifecycleState
  afterState?: DocLifecycleState
  beforeMeta?: DocPriorityMeta
  afterMeta?: DocPriorityMeta
}

export interface MoveSnapshotRecord {
  docId: string
  title?: string
  fromPath: string
  fromParentId: string
  toParentId: string
}

export interface UndoSnapshot {
  id: string
  source: UndoSnapshotSource
  description: string
  createdAt: string
  priorityEntries?: PrioritySnapshotRecord[]
  moveEntries?: MoveSnapshotRecord[]
}

export interface ReadingProfile {
  goalText: string
  lowPriorityText: string
  updatedAt: string
  autoDrafted?: boolean
}

export interface AIPrivacyConfig {
  excludedNotebookIds: string[]
  excludedTags: string[]
}

export interface TopicCluster {
  id: string
  name: string
  description: string
  memberDocIds: string[]
  representativeDocIds: string[]
  representativeTitles: string[]
  avgPriority: number
  targetPriority: number
  centroid: Float32Array
}

export interface RubricEvaluation {
  docId: string
  goalAlignment: number
  infoDensity: number
  urgency: number
  suggestedPriority: number
  summary: string
  suggestedState: DocLifecycleState
  reason: string
}

export interface SteeringRule {
  query: string
  action: "set" | "delta" | "archive"
  value?: number
  maxCharCount?: number
  minCharCount?: number
  reason: string
}

export interface SteeringIntentPlan {
  summary: string
  rules: SteeringRule[]
}

export type MasteryDepthLevel = "L1_intuition" | "L2_principles" | "L3_practice" | "L4_mastery"
export type LearningModeId = "thematic_goal" | "doc_deep_dive" | "curiosity_qa"
export type VisualPreferenceMode = "auto" | "svg_first" | "structured_safe"

export interface DomainSkillEntry {
  id: string
  domain: string
  targetDepth: MasteryDepthLevel
  goalStatement: string
  excludeScope: string[]
  knownConcepts: string[]
  weakOrMisconceptions: string[]
  openQuestions: string[]
  updatedAt: string
}

export interface LearnerSkillProfile {
  schemaVersion: 2
  defaultMode: LearningModeId
  pedagogyPreferences: string
  visualPreference: VisualPreferenceMode
  wantToLearn: string[]
  dontWantToLearn: string[]
  domains: DomainSkillEntry[]
  mirrorDocId?: string
  updatedAt: string
}

export interface SkillEvolutionProposal {
  id: string
  domain: string
  targetDepth?: MasteryDepthLevel
  goalStatement?: string
  addKnownConcepts: string[]
  resolveWeakConcepts: string[]
  addWeakOrMisconceptions: string[]
  addExcludeScope: string[]
  addWantToLearn: string[]
  addDontWantToLearn: string[]
  reason: string
  createdAt: string
}

export interface RiffDeckInfo {
  id: string
  name: string
  size: number
  created?: string
  updated?: string
}




