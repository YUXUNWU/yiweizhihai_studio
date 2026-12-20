import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { dailyFreeNeurons } from "./env";
import { utcDay, estimateNeurons } from "../shared/budget";
import modelsCatalog from "../shared/models.json";
import templatesCatalog from "../shared/templates.json";
import type { ModelCatalog, TemplateCatalog } from "../shared/types";
import { nextQueued, getLedger, reserveBudget, releaseBudget, commitActual, pauseQuota,
  setQueueStatus, upsertRun, publishTopic, getQueue, clearProgress, getQueueRow } from "./db";

const CATALOG = modelsCatalog as ModelCatalog;
const TPL = templatesCatalog as TemplateCatalog;

export interface TickResult {
  status: "started" | "empty" | "busy" | "quota_paused" | "quota_reserved_full";
  run_id?: string;
  topic?: string;
  remaining?: number;
  day?: string;
  detail?: string;
}

/**
 * 全局唯一单线程实例（idFromName("scheduler")）：
 * 负责取队首、额度账本、全局互斥锁。重活一律交给 Workflow，
 * 避免「在 DO 请求路径里跑多分钟 AI 任务」这一反模式。
 */
export class Scheduler extends DurableObject<Env> {
  private sql() { return this.ctx.storage.sql; }

  private getFlag(k: string): string | null {
    const r = this.sql().exec("SELECT v FROM state WHERE k=?", k).toArray() as { v: string }[];
    return r[0]?.v ?? null;
  }
  private setFlag(k: string, v: string) {
    this.sql().exec("INSERT INTO state(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, v);
  }
  private ensure() {
    this.sql().exec("CREATE TABLE IF NOT EXISTS state(k TEXT PRIMARY KEY, v TEXT)");
  }

  private currentState(): { run_id?: string; topic_id?: string; est?: number; day?: string; started_at?: number } {
    try { return JSON.parse(this.getFlag("current") ?? "{}"); } catch { return {}; }
  }

  /** 当前 Workflow 实例是否仍在排队/运行/等待；已结束或查无实例视为假 */
  private async isCurrentRunActive(): Promise<boolean> {
    const cur = this.currentState();
    if (!cur.run_id) return false;
    const binding = this.env.TOPIC_WORKFLOW;
    if (typeof binding.get !== "function") return true;
    try {
      const inst = await binding.get(cur.run_id);
      const s = await inst.status() as { status?: string };
      return ["queued", "running", "paused", "waiting", "waitingForPause"].includes(String(s?.status ?? "unknown"));
    } catch {
      // 查询失败（实例已过期/存储异常）时按最后活动时间兜底，避免永久死锁
      const startedAt = cur.started_at ?? 0;
      return startedAt > 0 && Date.now() - startedAt < 30 * 60_000;
    }
  }

  /** 实例已终止但未回写：清锁，并把残留 running 任务落为 failed、释放预算 */
  private async recoverStaleLock(): Promise<void> {
    const cur = this.currentState();
    try {
      if (cur.topic_id) {
        const row = await getQueueRow(this.env, cur.topic_id);
        if (row?.status === "running") {
          const detail = "Workflow 实例已结束但未回写，系统已自动释放全局锁";
          if (cur.est) await releaseBudget(this.env, cur.est, cur.day ?? utcDay());
          await setQueueStatus(this.env, cur.topic_id, "failed", { error: detail, run_id: null });
          if (cur.run_id) {
            await upsertRun(this.env, {
              run_id: cur.run_id, topic_id: cur.topic_id, status: "failed", stage: "error", detail
            });
            await clearProgress(this.env, cur.run_id);
          }
        }
      }
    } catch { /* 恢复失败也要继续清锁，避免阻塞队列 */ }
    this.setFlag("running", "0");
    this.setFlag("current", "{}");
  }

  /** 夜间 Cron / 手动触发 / 立即生成 / 链式续跑，全部走同一个入口 */
  async tick(trigger = "cron"): Promise<TickResult> {
    this.ensure();
    const day = utcDay();
    const free = dailyFreeNeurons(this.env);
    const ledger = await getLedger(this.env, day);

    if (this.getFlag("running") === "1" && trigger !== "force") {
      if (await this.isCurrentRunActive()) {
        return { status: "busy", day, detail: "已有主题正在生成，全局串行锁生效" };
      }
      await this.recoverStaleLock();
    }
    const usage = await this.aiUsage();
    const realRemaining = usage.used == null ? null : Math.max(0, free - usage.used);
    if (ledger.quota_paused) {
      return { status: "quota_paused", day, remaining: realRemaining ?? 0, detail: "今日免费额度已暂停，等待下一个 UTC 日切" };
    }

    const row = await nextQueued(this.env);
    if (!row) return { status: "empty", day, remaining: realRemaining ?? free - ledger.estimated };

    const est = estimateNeurons(CATALOG, row.model_id, row.depth, row.mode, TPL);
    // 配置了 CF 用量接口时，剩余额度以 CF 实测用量为准；未配置才退回本地账本预算
    const remaining = realRemaining ?? (free - ledger.estimated);
    if (remaining < est) {
      await pauseQuota(this.env, day);
      return { status: "quota_reserved_full", day, remaining, detail: `剩余 ${remaining} Neurons < 本主题预算 ${est}，任务原地留队` };
    }

    const runId = `run-${Date.now().toString(36)}-${row.slug}`;
    // 先落运行态、预留预算并上锁，再创建 Workflow：
    // 避免实例极快失败时 finish 先于 tick 收尾，导致 running 标志被后写覆盖或预算漏释放
    await setQueueStatus(this.env, row.id, "running", { run_id: runId, error: null });
    await upsertRun(this.env, { run_id: runId, topic_id: row.id, status: "running", stage: "queued", detail: `trigger=${trigger}` });
    this.setFlag("current", JSON.stringify({ run_id: runId, topic_id: row.id, est, day, started_at: Date.now() }));
    await reserveBudget(this.env, est, day);
    this.setFlag("running", "1");
    try {
      await this.env.TOPIC_WORKFLOW.create({
        id: runId,
        params: {
          topic_id: row.id, run_id: runId, title: row.title, slug: row.slug,
          mode: row.mode, model_id: row.model_id, depth: row.depth,
          cover_ai_image: !!row.cover_ai_image, trigger,
          source_type: row.source_type, resource_id: row.resource_id
        }
      });
    } catch (e) {
      await releaseBudget(this.env, est, day);
      await setQueueStatus(this.env, row.id, "queued", { run_id: null, error: `Workflow 创建失败：${String(e)}` });
      this.setFlag("running", "0");
      this.setFlag("current", "{}");
      return { status: "busy", day, detail: `Workflow 创建失败：${String(e)}` };
    }

    return { status: "started", run_id: runId, topic: row.title, remaining: remaining - est, day };
  }

  /** Workflow 结束后回写；成功后链式启动下一个，直到额度用完或队列空 */
  async finish(input: {
    run_id: string; topic_id: string; ok: boolean; neurons?: number;
    error?: string | null; quota?: boolean; retired?: boolean; topic?: unknown;
  }): Promise<{ chained: TickResult }> {
    this.ensure();
    const day = utcDay();
    const state = JSON.parse(this.getFlag("current") ?? "{}") as { run_id?: string; est?: number };
    const est = state.est ?? 0;
    const neurons = input.neurons ?? 0;

    try {
      await upsertRun(this.env, {
        run_id: input.run_id, topic_id: input.topic_id,
        status: input.ok ? "published" : "failed",
        stage: input.ok ? "deployed" : "error",
        detail: input.error ?? null
      });

      if (input.ok) {
        await commitActual(this.env, neurons, day);
        await setQueueStatus(this.env, input.topic_id, "published", { used_neurons: neurons, error: null });
        const t = input.topic as { slug: string; title: string; mode: "xhs" | "zhihu" | "wechat" | "github"; model_id: string; chapters: unknown[] } | undefined;
        if (t) await publishTopic(this.env, { slug: t.slug, title: t.title, mode: t.mode, model_id: t.model_id, chapters: t.chapters?.length ?? 0 });
      } else if (input.quota) {
        await releaseBudget(this.env, est, day);
        await pauseQuota(this.env, day);
        let detail = input.error ?? "额度耗尽";
        const usage = await this.aiUsage();
        if (usage.used != null) {
          const free = dailyFreeNeurons(this.env);
          const left = Math.max(0, free - usage.used);
          if (left > 0) {
            detail = `${detail}（CF 实测已用 ${Math.round(usage.used)} / 免费 ${free}，剩余约 ${Math.round(left)} Neurons：上游配额状态与实测用量不一致）`;
          }
        }
        await setQueueStatus(this.env, input.topic_id, "quota_paused", { error: detail });
      } else {
        await releaseBudget(this.env, est, day);
        // 非额度类失败（含模型退役）落到 failed 终态，不再自动回队阻塞后续任务；
        // 用户在队列里改模型重试即可重新入队。
        await setQueueStatus(this.env, input.topic_id, "failed", {
          error: input.error ?? "生成失败", run_id: null
        });
      }
      await clearProgress(this.env, input.run_id);
    } finally {
      // 任何回写异常都必须清锁，否则队列会永久停摆
      this.setFlag("running", "0");
      this.setFlag("current", "{}");
    }

    // 成功或终态失败都要继续跑下一条，避免一个坏任务卡住整个队列
    if (!input.quota) {
      return { chained: await this.tick("chain") };
    }
    return { chained: { status: "quota_paused", day } };
  }

  async status(): Promise<{ day: string; free: number; estimated: number; actual: number; quota_paused: boolean; running: boolean; queue: unknown[]; ai_used: number | null; ai_remaining: number | null; ai_usage_cached_at: number | null }> {
    this.ensure();
    const day = utcDay(), free = dailyFreeNeurons(this.env);
    const l = await getLedger(this.env, day);
    const usage = await this.aiUsage();
    return {
      day, free, estimated: l.estimated, actual: l.actual, quota_paused: !!l.quota_paused,
      running: this.getFlag("running") === "1", queue: await getQueue(this.env, 50),
      ai_used: usage.used,
      ai_remaining: usage.used == null ? null : Math.max(0, Math.round(free - usage.used)),
      ai_usage_cached_at: usage.cached_at ?? null
    };
  }

  /**
   * 查询 Cloudflare GraphQL Analytics 当天真实 Workers AI Neurons 用量。
   * 需要 secret CF_ANALYTICS_TOKEN（Account Analytics Read）与变量 CF_ACCOUNT_ID；未配置时返回 null。
   * 结果在 DO state 缓存 60 秒，避免前端轮询打爆 GraphQL 限额；Analytics 可能有分钟级延迟。
   */
  async aiUsage(): Promise<{ used: number | null; count?: number; cached_at?: number; error?: string }> {
    this.ensure();
    const day = utcDay();
    let cache: { day?: string; used?: number; count?: number; at?: number } = {};
    try { cache = JSON.parse(this.getFlag("ai_usage") ?? "{}"); } catch { /* ignore */ }
    if (cache.day === day && typeof cache.used === "number" && cache.at && Date.now() - cache.at < 60_000) {
      return { used: cache.used, count: cache.count, cached_at: cache.at };
    }
    const token = this.env.CF_ANALYTICS_TOKEN, account = this.env.CF_ACCOUNT_ID;
    if (!token || !account) return { used: null };
    try {
      const start = `${day}T00:00:00Z`;
      const end = new Date(Date.parse(start) + 86400000).toISOString();
      const query = `query($accountTag: string!, $start: Time!, $end: Time!) {
        viewer { accounts(filter: {accountTag: $accountTag}) {
          aiInferenceAdaptiveGroups(limit: 10000, filter: {datetime_geq: $start, datetime_leq: $end}) {
            count
            sum { totalNeurons }
          }
        } }
      }`;
      const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables: { accountTag: account, start, end } })
      });
      if (!res.ok) throw new Error(`CF GraphQL HTTP ${res.status}`);
      const j = await res.json() as {
        data?: { viewer?: { accounts?: { aiInferenceAdaptiveGroups?: { count?: number; sum?: { totalNeurons?: number } }[] }[] } };
        errors?: unknown;
      };
      if (j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 180));
      const groups = j.data?.viewer?.accounts?.[0]?.aiInferenceAdaptiveGroups ?? [];
      let used = 0, count = 0;
      for (const g of groups) { used += Number(g.sum?.totalNeurons ?? 0); count += Number(g.count ?? 0); }
      const at = Date.now();
      this.setFlag("ai_usage", JSON.stringify({ day, used, count, at }));
      return { used, count, cached_at: at };
    } catch (e) {
      return { used: null, error: String((e as Error)?.message ?? e).slice(0, 180) };
    }
  }

  async isRunning(): Promise<boolean> {
    this.ensure();
    if (this.getFlag("running") !== "1") return false;
    if (await this.isCurrentRunActive()) return true;
    await this.recoverStaleLock();
    return false;
  }

  async unlock(): Promise<void> { this.ensure(); this.setFlag("running", "0"); this.setFlag("current", "{}"); }
}

export function schedulerStub(env: Env) {
  return env.SCHEDULER.get(env.SCHEDULER.idFromName("scheduler"));
}
