import type { MessageBatch } from "@cloudflare/workers-types";
import type { Env } from "./env";
import type { Mode, SubmitPayload, Depth, Priority } from "../shared/types";
import modelsCatalog from "../shared/models.json";
import templatesCatalog from "../shared/templates.json";
import type { ModelCatalog, TemplateCatalog } from "../shared/types";
import { estimateNeurons, isFreeModel, toSlug, utcDay, recommendMode } from "../shared/budget";
import { getQueue, getLedger, insertQueue, setQueueStatus, listTopics, upsertRun } from "./db";
import { schedulerStub } from "./scheduler";
import { dailyFreeNeurons } from "./env";

export { Scheduler } from "./scheduler";
export { TopicWorkflow } from "./workflow";

const CATALOG = modelsCatalog as ModelCatalog;
const TPL = templatesCatalog as TemplateCatalog;
const MODES: Mode[] = ["xhs", "zhihu", "wechat", "github"];

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});
const fail = (msg: string, status = 400) => json({ ok: false, error: msg }, status);

function authorized(req: Request, env: Env): boolean {
  // 未配置密钥时（纯本地/只读展示）拒绝所有写操作，避免公开提交口被滥用
  if (!env.STUDIO_KEY) return false;
  return req.headers.get("X-Studio-Key") === env.STUDIO_KEY;
}

async function handleApi(req: Request, env: Env, path: string): Promise<Response> {
  const method = req.method;

  if (path === "/api/health") return json({ ok: true, service: "knowledge-studio", day: utcDay(), mock_ai: env.MOCK_AI === "1", mock_github: env.MOCK_GITHUB === "1" });
  if (path === "/api/models") return json({ default: CATALOG.default, first_topic_model: CATALOG.first_topic_model, excluded_note: CATALOG.excluded_note, models: CATALOG.models.filter(m => !m.retired), note: CATALOG.note });
  if (path === "/api/templates") return json(TPL);
  if (path === "/api/topics") return json({ topics: await listTopics(env) });
  if (path === "/api/agent/estimate" && method === "GET") {
    const u = new URL(req.url);
    const m = u.searchParams.get("model") ?? CATALOG.default;
    const d = u.searchParams.get("depth") === "fast" ? "fast" : "deep";
    const md = (u.searchParams.get("mode") ?? "github") as Mode;
    return json({ est: estimateNeurons(CATALOG, m, d, MODES.includes(md) ? md : "github", TPL) });
  }

  if (path === "/api/agent/status" && method === "GET") {
    if (!authorized(req, env)) return fail("未授权", 401);
    return json(await schedulerStub(env).status());
  }
  if (path === "/api/agent/runs" && method === "GET") {
    if (!authorized(req, env)) return fail("未授权", 401);
    const r = await env.DB.prepare("SELECT * FROM runs ORDER BY started_at DESC LIMIT 50").all();
    return json({ runs: r.results ?? [] });
  }
  if (path.startsWith("/api/agent/runs/") && method === "GET") {
    if (!authorized(req, env)) return fail("未授权", 401);
    const id = path.split("/").pop();
    const r = await env.DB.prepare("SELECT * FROM runs WHERE run_id=?").bind(id).first();
    return r ? json(r) : fail("run 不存在", 404);
  }

  /** 提交新主题：title / model_id / mode 三项必填 */
  if (path === "/api/agent/topics" && method === "POST") {
    if (!authorized(req, env)) return fail("未授权：请在设置中填写管理密钥", 401);
    let body: SubmitPayload;
    try { body = await req.json() as SubmitPayload; } catch { return fail("请求体必须是 JSON"); }
    const title = String(body.title ?? "").trim();
    const modelId = String(body.model_id ?? "");
    const mode = String(body.mode ?? "") as Mode;
    if (title.length < 2) return fail("必须输入知识主题（title 至少 2 字）");
    if (!isFreeModel(CATALOG, modelId)) return fail("必须选择 CF 免费范畴内的 AI 大模型（model_id 不在 Free 白名单）");
    if (!MODES.includes(mode)) return fail("模板必须 4 选 1：xhs / zhihu / wechat / github");
    const depth: Depth = body.depth === "fast" ? "fast" : "deep";
    const priority: Priority = body.priority === "now" ? "now" : "night";
    const slug = toSlug(title);
    const dup = await env.DB.prepare("SELECT id FROM topic_queue WHERE slug=? UNION ALL SELECT slug FROM topics WHERE slug=? LIMIT 1").bind(slug, slug).first();
    if (dup) return fail(`主题 ${slug} 已在队列或已上线，请换一个名称`, 409);

    const est = estimateNeurons(CATALOG, modelId, depth, mode, TPL);
    const row = {
      id: `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      slug, title, model_id: modelId, mode, depth, priority,
      cover_ai_image: body.cover_ai_image ? 1 : 0,
      status: "queued" as const, est_neurons: est, used_neurons: 0,
      run_id: null, attempts: 0, error: null, created_at: Date.now()
    };
    await insertQueue(env, row);
    // 立即生成：直接唤醒调度器；夜间批次则由 Cron 唤醒
    if (priority === "now") await schedulerStub(env).tick("now");
    return json({ ok: true, ...row, recommended_mode: recommendMode(title, TPL), est_neurons: est }, 201);
  }

  if (path === "/api/agent/night" && method === "POST") {
    if (!authorized(req, env)) return fail("未授权", 401);
    return json(await schedulerStub(env).tick("manual"));
  }
  if (path === "/api/agent/unlock" && method === "POST") {
    if (!authorized(req, env)) return fail("未授权", 401);
    await schedulerStub(env).unlock();
    return json({ ok: true });
  }
  if (path.startsWith("/api/agent/topics/") && method === "DELETE") {
    if (!authorized(req, env)) return fail("未授权", 401);
    const id = path.split("/").pop();
    await setQueueStatus(env, id!, "cancelled", { error: "用户取消" });
    return json({ ok: true });
  }
  if (path === "/api/agent/queue" && method === "GET") {
    if (!authorized(req, env)) return fail("未授权", 401);
    const day = utcDay(), free = dailyFreeNeurons(env);
    const [q, l] = await Promise.all([getQueue(env), getLedger(env, day)]);
    return json({ day, free, estimated: l.estimated, actual: l.actual, remaining: free - l.estimated, quota_paused: !!l.quota_paused, queue: q });
  }
  if (path === "/api/diagnostics" && method === "GET") {
    if (!authorized(req, env)) return fail("未授权", 401);
    return json({
      ok: true, ai_binding: !!env.AI, d1: !!env.DB, scheduler: !!env.SCHEDULER,
      workflow: !!env.TOPIC_WORKFLOW, queues: !!env.BATCH_QUEUE, browser_run: !!env.BROWSER,
      github_configured: !!(env.GITHUB_TOKEN && env.GITHUB_OWNER && env.GITHUB_REPO),
      mock_ai: env.MOCK_AI === "1", mock_github: env.MOCK_GITHUB === "1",
      free_neurons_per_day: dailyFreeNeurons(env)
    });
  }
  return fail("API 不存在", 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try { return await handleApi(request, env, url.pathname); }
      catch (e) { return fail(`服务端错误：${String(e)}`, 500); }
    }
    // 静态知识页由边缘直返；未命中时 ASSETS 按 SPA 处理回 index.html
    return env.ASSETS.fetch(request);
  },

  /** UTC 18:00 = 北京 02:00；Cron 只当闹钟，10ms CPU 内唤醒调度器即返回 */
  async scheduled(_event: unknown, env: Env): Promise<void> {
    await schedulerStub(env).tick("cron");
  },

  /** Queues 仅做当日批次分发，长期待办队列在 D1 */
  async queue(_batch: MessageBatch, env: Env): Promise<void> {
    await schedulerStub(env).tick("queue");
  }
};
