import type { Env } from "./env";
import type { QueueRow, QueueStatus, Priority, Mode, Depth } from "../shared/types";
import { utcDay } from "../shared/budget";

export async function getQueue(env: Env, limit = 100): Promise<QueueRow[]> {
  const r = await env.DB.prepare("SELECT * FROM topic_queue ORDER BY sort_order ASC, created_at ASC LIMIT ?").bind(limit).all<QueueRow>();
  return r.results ?? [];
}

export async function nextQueued(env: Env): Promise<QueueRow | null> {
  const r = await env.DB.prepare(
    "SELECT * FROM topic_queue WHERE status IN ('queued','quota_paused') ORDER BY sort_order ASC, created_at ASC LIMIT 1"
  ).all<QueueRow>();
  return (r.results ?? [])[0] ?? null;
}

export async function insertQueue(env: Env, row: Omit<QueueRow, "updated_at" | "sort_order" | "source_type" | "resource_id"> & Partial<Pick<QueueRow, "source_type" | "resource_id">>): Promise<void> {
  const bounds = await env.DB.prepare("SELECT MIN(sort_order) AS lo, MAX(sort_order) AS hi FROM topic_queue").first<{ lo: number | null; hi: number | null }>();
  const lo = bounds?.lo ?? 0, hi = bounds?.hi ?? 0;
  // now 任务始终排到最前，night 追加到末尾；用唯一值避免多条 now 同为 0 导致移动无效
  const sortOrder = row.priority === "now" ? lo - 1 : hi + 1;
  await env.DB.prepare(`INSERT INTO topic_queue
    (id,slug,title,model_id,mode,depth,priority,cover_ai_image,status,est_neurons,used_neurons,run_id,attempts,error,source_type,resource_id,sort_order,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(row.id, row.slug, row.title, row.model_id, row.mode, row.depth, row.priority, row.cover_ai_image,
      row.status, row.est_neurons, row.used_neurons, row.run_id, row.attempts, row.error,
      row.source_type ?? "search", row.resource_id ?? null, sortOrder, row.created_at, row.created_at).run();
}

/** 手动重排：与相邻任务交换 sort_order（now 任务提交时置顶，之后可自由调整） */
export async function moveQueueItem(env: Env, id: string, direction: "up" | "down"): Promise<boolean> {
  const all = await env.DB.prepare("SELECT id, sort_order FROM topic_queue ORDER BY sort_order ASC, created_at ASC").all<{ id: string; sort_order: number }>();
  const rows = all.results ?? [];
  const i = rows.findIndex(r => r.id === id);
  const j = direction === "up" ? i - 1 : i + 1;
  if (i < 0 || j < 0 || j >= rows.length) return false;
  // 旧数据里多条 now 任务可能同为 0，直接交换数值看不出变化；
  // 按当前显示顺序重排为唯一序号后再交换，保证按钮一定生效。
  const order = rows.map(r => r.id);
  [order[i], order[j]] = [order[j], order[i]];
  const now = Date.now();
  for (let k = 0; k < order.length; k++) {
    await env.DB.prepare("UPDATE topic_queue SET sort_order=?, updated_at=? WHERE id=?").bind(k, now, order[k]).run();
  }
  return true;
}

export async function getQueueRow(env: Env, id: string): Promise<QueueRow | null> {
  return await env.DB.prepare("SELECT * FROM topic_queue WHERE id=?").bind(id).first<QueueRow>() ?? null;
}

/** 用户改模型重试：重置为 queued，重算预算，清掉旧 run/error */
export async function updateQueueRetry(env: Env, id: string, model_id: string, est_neurons: number): Promise<void> {
  await env.DB.prepare(`UPDATE topic_queue SET model_id=?, est_neurons=?, status='queued',
    error=NULL, run_id=NULL, used_neurons=0, attempts=0, updated_at=? WHERE id=?`)
    .bind(model_id, est_neurons, Date.now(), id).run();
}

export async function setQueueStatus(env: Env, id: string, status: QueueStatus, extra: { run_id?: string | null; error?: string | null; used_neurons?: number } = {}): Promise<void> {
  await env.DB.prepare("UPDATE topic_queue SET status=?, run_id=COALESCE(?,run_id), error=?, used_neurons=COALESCE(?,used_neurons), updated_at=? WHERE id=?")
    .bind(status, extra.run_id ?? null, extra.error ?? null, extra.used_neurons ?? null, Date.now(), id).run();
}

export async function getLedger(env: Env, day = utcDay()): Promise<{ estimated: number; actual: number; topics_done: number; quota_paused: number }> {
  await env.DB.prepare("INSERT OR IGNORE INTO ledger (utc_day,estimated,actual,topics_done,quota_paused) VALUES (?,0,0,0,0)").bind(day).run();
  const r = await env.DB.prepare("SELECT estimated,actual,topics_done,quota_paused FROM ledger WHERE utc_day=?").bind(day).first<{ estimated: number; actual: number; topics_done: number; quota_paused: number }>();
  return r ?? { estimated: 0, actual: 0, topics_done: 0, quota_paused: 0 };
}

export async function reserveBudget(env: Env, est: number, day = utcDay()): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO ledger (utc_day,estimated,actual,topics_done,quota_paused) VALUES (?,0,0,0,0)").bind(day).run();
  await env.DB.prepare("UPDATE ledger SET estimated=estimated+?, quota_paused=0 WHERE utc_day=?").bind(est, day).run();
}

export async function releaseBudget(env: Env, est: number, day = utcDay()): Promise<void> {
  await env.DB.prepare("UPDATE ledger SET estimated=MAX(0,estimated-?) WHERE utc_day=?").bind(est, day).run();
}

export async function commitActual(env: Env, used: number, day = utcDay()): Promise<void> {
  await env.DB.prepare("UPDATE ledger SET actual=actual+?, topics_done=topics_done+1 WHERE utc_day=?").bind(used, day).run();
}

export async function pauseQuota(env: Env, day = utcDay()): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO ledger (utc_day,estimated,actual,topics_done,quota_paused) VALUES (?,0,0,0,0)").bind(day).run();
  await env.DB.prepare("UPDATE ledger SET quota_paused=1 WHERE utc_day=?").bind(day).run();
}

export async function upsertRun(env: Env, r: { run_id: string; topic_id: string; instance_id?: string | null; status: string; stage: string; detail?: string | null }): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(`INSERT INTO runs (run_id,topic_id,instance_id,status,stage,detail,started_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(run_id) DO UPDATE SET status=excluded.status, stage=excluded.stage, detail=excluded.detail,
      instance_id=COALESCE(excluded.instance_id,runs.instance_id), updated_at=excluded.updated_at`)
    .bind(r.run_id, r.topic_id, r.instance_id ?? null, r.status, r.stage, r.detail ?? null, now, now).run();
}

export interface ProgressRow {
  run_id: string;
  stage: string;
  detail: string | null;
  neurons: number;
  log: string;
  updated_at: number;
}

const progressChains = new Map<string, Promise<void>>();

async function writeProgress(env: Env, r: {
  run_id: string; stage: string; detail?: string | null; neurons?: number; line?: string
}): Promise<void> {
  const now = Date.now();
  const old = await env.DB.prepare("SELECT log FROM run_progress WHERE run_id=?").bind(r.run_id).first<{ log?: string }>();
  let log: { stage: string; detail: string; at: number }[] = [];
  try { if (old?.log) log = JSON.parse(old.log) as typeof log; } catch { /* 坏数据忽略 */ }
  if (r.line) log.push({ stage: r.stage, detail: r.line, at: now });
  log = log.slice(-40);
  await env.DB.prepare(`INSERT INTO run_progress (run_id,stage,detail,neurons,log,updated_at)
    VALUES (?,?,?,?,?,?)
    ON CONFLICT(run_id) DO UPDATE SET stage=excluded.stage, detail=excluded.detail,
      neurons=excluded.neurons, log=excluded.log, updated_at=excluded.updated_at`)
    .bind(r.run_id, r.stage, r.detail ?? null, r.neurons ?? 0, JSON.stringify(log), now).run();
}

/** 同一 run 的进度写入串行化，避免 waitUntil 并发时读改写互相覆盖日志 */
export function upsertProgress(env: Env, r: {
  run_id: string; stage: string; detail?: string | null; neurons?: number; line?: string
}): Promise<void> {
  const prev = progressChains.get(r.run_id) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(() => writeProgress(env, r));
  progressChains.set(r.run_id, next);
  return next.finally(() => {
    if (progressChains.get(r.run_id) === next) progressChains.delete(r.run_id);
  });
}

export async function getProgress(env: Env, limit = 20): Promise<ProgressRow[]> {
  const r = await env.DB.prepare("SELECT * FROM run_progress ORDER BY updated_at DESC LIMIT ?").bind(limit).all<ProgressRow>();
  return r.results ?? [];
}

export async function clearProgress(env: Env, run_id: string): Promise<void> {
  await (progressChains.get(run_id) ?? Promise.resolve());
  await env.DB.prepare("DELETE FROM run_progress WHERE run_id=?").bind(run_id).run();
}

export interface ResourceRow {
  id: string;
  title: string;
  file_name: string | null;
  page_count: number;
  pages_json: string;
  created_at: number;
}

export async function insertResource(env: Env, row: ResourceRow): Promise<void> {
  await env.DB.prepare(`INSERT INTO resources (id,title,file_name,page_count,pages_json,created_at) VALUES (?,?,?,?,?,?)`)
    .bind(row.id, row.title, row.file_name, row.page_count, row.pages_json, row.created_at).run();
}

export async function getResource(env: Env, id: string): Promise<ResourceRow | null> {
  return await env.DB.prepare("SELECT * FROM resources WHERE id=?").bind(id).first<ResourceRow>() ?? null;
}

export async function publishTopic(env: Env, row: { slug: string; title: string; mode: Mode; model_id: string; chapters: number }): Promise<void> {
  await env.DB.prepare(`INSERT INTO topics (slug,title,mode,model_id,chapters,published_at) VALUES (?,?,?,?,?,?)
    ON CONFLICT(slug) DO UPDATE SET title=excluded.title, mode=excluded.mode, model_id=excluded.model_id,
      chapters=excluded.chapters, published_at=excluded.published_at`)
    .bind(row.slug, row.title, row.mode, row.model_id, row.chapters, Date.now()).run();
}

export async function listTopics(env: Env) {
  const r = await env.DB.prepare("SELECT * FROM topics ORDER BY published_at DESC").all();
  return r.results ?? [];
}

export type NewTopic = {
  id: string; slug: string; title: string; model_id: string;
  mode: Mode; depth: Depth; priority: Priority; cover_ai_image: number; est_neurons: number;
};
