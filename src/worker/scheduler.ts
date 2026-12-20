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
    if (ledger.quota_paused) {
      return { status: "quota_paused", day, remaining: Math.max(0, free - ledger.actual), detail: "今日免费额度已暂停，等待下一个 UTC 日切" };
    }

    const row = await nextQueued(this.env);
    if (!row) return { status: "empty", day, remaining: free - ledger.estimated };

    const est = estimateNeurons(CATALOG, row.model_id, row.depth, row.mode, TPL);
    const remaining = free - ledger.estimated;
    if (remaining < est) {
      await pauseQuota(this.env, day);
      return { status: "quota_reserved_full", day, remaining, detail: `剩余 ${remaining} Neurons < 本主题预算 ${est}，任务原地留队` };
    }

    const runId = `run-${Date.now().toString(36)}-${row.slug}`;
    // 先落运行态再创建实例：避免 Workflow 极快完成时 finalize 回写被后写的 running 覆盖
    await setQueueStatus(this.env, row.id, "running", { run_id: runId, error: null });
    await upsertRun(this.env, { run_id: runId, topic_id: row.id, status: "running", stage: "queued", detail: `trigger=${trigger}` });
    this.setFlag("current", JSON.stringify({ run_id: runId, topic_id: row.id, est, day, started_at: Date.now() }));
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
      await setQueueStatus(this.env, row.id, "queued", { run_id: null, error: `Workflow 创建失败：${String(e)}` });
      this.setFlag("current", "{}");
      return { status: "busy", day, detail: `Workflow 创建失败：${String(e)}` };
    }

    await reserveBudget(this.env, est, day);
    this.setFlag("running", "1");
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
        await setQueueStatus(this.env, input.topic_id, "quota_paused", { error: input.error ?? "额度耗尽" });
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

  async status(): Promise<{ day: string; free: number; estimated: number; actual: number; quota_paused: boolean; running: boolean; queue: unknown[] }> {
    this.ensure();
    const day = utcDay(), free = dailyFreeNeurons(this.env);
    const l = await getLedger(this.env, day);
    return {
      day, free, estimated: l.estimated, actual: l.actual, quota_paused: !!l.quota_paused,
      running: this.getFlag("running") === "1", queue: await getQueue(this.env, 50)
    };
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
