export type Mode = "xhs" | "zhihu" | "wechat" | "github";
export type Depth = "fast" | "deep";
export type Priority = "night" | "now";
export type QueueStatus =
  | "queued"
  | "running"
  | "quota_paused"
  | "published"
  | "failed"
  | "cancelled";

export type ComponentName =
  | "cover-card"
  | "qa-card"
  | "narrative-block"
  | "readme-block"
  | "concept-graph"
  | "topology"
  | "parameter-panel"
  | "state-machine"
  | "timeline"
  | "compare-matrix"
  | "step-demo";

/** 组件通用数据形状；AI 只填 props 与 script，不写 HTML/JS */
export interface ChapterProps {
  nodes?: { id: string; label: string; desc?: string; group?: string }[];
  edges?: { from: string; to: string; label?: string }[];
  states?: { id: string; label: string; desc?: string }[];
  transitions?: { from: string; to: string; event: string; desc?: string }[];
  steps?: { label: string; text: string; code?: string }[];
  rows?: { label: string; cells: string[] }[];
  columns?: string[];
  events?: { at: string; label: string; desc?: string }[];
  params?: { key: string; label: string; min: number; max: number; value: number; unit?: string }[];
  bullets?: string[];
  paragraphs?: string[];
  code?: string;
  analogy?: string;
  question?: string;
  answer?: string;
  kicker?: string;
  takeaway?: string;
}

export interface Chapter {
  id: string;
  title: string;
  component: ComponentName;
  props: ChapterProps;
  /** 讲稿锚点：录制时按章打点，成片自动带章节时间戳 */
  script: string;
  sources: string[];
}

/** 主题 DSL：受 schema 约束、构建期渲染、Git 可 diff、可回滚 */
export interface TopicDSL {
  slug: string;
  title: string;
  mode: Mode;
  model_id: string;
  depth: Depth;
  summary: string;
  tags: string[];
  chapters: Chapter[];
  generated_at?: number;
  generated_by?: string;
}

export interface ModelInfo {
  id: string;
  label: string;
  license: string;
  neurons_in_per_m: number;
  neurons_out_per_m: number;
  tier: string;
  strength: string;
  recommended: string;
  retired: boolean;
}

export interface ModelCatalog {
  note: string;
  default: string;
  first_topic_model: string;
  excluded: string[];
  excluded_note: string;
  models: ModelInfo[];
}

export interface TemplateDef {
  id: Mode;
  label: string;
  tagline: string;
  layout: string;
  components: ComponentName[];
  script_style: string;
  platforms: string[];
  min_chapters: number;
  max_chapters: number;
  max_script_chars: number;
  required_first: ComponentName;
  required_last: ComponentName;
  must_have_question: boolean;
  must_have_sources: boolean;
  required_sections?: string[];
  auto_keywords: string[];
}

export interface TemplateCatalog {
  note: string;
  modes: TemplateDef[];
}

export interface SubmitPayload {
  title: string;
  model_id: string;
  mode: Mode;
  depth?: Depth;
  priority?: Priority;
  cover_ai_image?: boolean;
  source_type?: "search" | "resource";
  resource_id?: string;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  score: number;
  matrix: Record<string, boolean>;
  interactionKinds: string[];
}

export interface QueueRow {
  id: string;
  slug: string;
  title: string;
  model_id: string;
  mode: Mode;
  depth: Depth;
  priority: Priority;
  cover_ai_image: number;
  status: QueueStatus;
  est_neurons: number;
  used_neurons: number;
  run_id: string | null;
  attempts: number;
  error: string | null;
  source_type: "search" | "resource";
  resource_id: string | null;
  sort_order: number;
  created_at: number;
  updated_at: number;
}
