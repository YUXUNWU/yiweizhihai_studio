/** Workflows / DO / Assets 的最小运行时接口，避免绑定类型版本差异与全局 DOM 类型冲突 */
export interface WorkflowInstance { id: string; status(): Promise<unknown>; }
export interface WorkflowBinding {
  create(options?: { id?: string; params?: unknown }): Promise<WorkflowInstance>;
  /** 查询实例（Cloudflare 真实绑定提供；测试桩可省略） */
  get?(id: string): Promise<WorkflowInstance>;
}

/** Browser Run 可选绑定：配置存在时才作为抓取回退 */
export interface BrowserBinding { fetch(url: string): Promise<Response>; }

/** 调度器 DO 的 RPC 面（tick / finish / status / unlock / isRunning） */
export interface SchedulerStub {
  tick(trigger?: string): Promise<unknown>;
  finish(input: unknown): Promise<unknown>;
  status(): Promise<unknown>;
  isRunning(): Promise<boolean>;
  unlock(): Promise<void>;
  aiUsage(): Promise<{ used: number | null; count?: number; cached_at?: number; error?: string }>;
}
export interface SchedulerNamespace {
  idFromName(name: string): string;
  get(id: string): SchedulerStub;
}

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  AI: {
    run(model: string, inputs: Record<string, unknown>, options?: { gateway?: { id: string } }): Promise<unknown>;
  };
  DB: import("@cloudflare/workers-types").D1Database;
  SCHEDULER: SchedulerNamespace;
  TOPIC_WORKFLOW: WorkflowBinding;
  BATCH_QUEUE: import("@cloudflare/workers-types").Queue<unknown>;
  BROWSER?: BrowserBinding;

  STUDIO_KEY?: string;
  GITHUB_TOKEN?: string;
  /** 可选：查询 Cloudflare GraphQL Analytics 真实 Workers AI 用量 */
  CF_ACCOUNT_ID?: string;
  CF_ANALYTICS_TOKEN?: string;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_BRANCH: string;
  MOCK_AI: string;
  MOCK_GITHUB: string;
  FREE_NEURONS_PER_DAY: string;
  RESEARCH_SOURCES?: string;
}

export const isMockAI = (env: Env) => env.MOCK_AI === "1";
export const isMockGithub = (env: Env) => env.MOCK_GITHUB === "1";
export const dailyFreeNeurons = (env: Env) => Number(env.FREE_NEURONS_PER_DAY ?? "10000") || 10000;
