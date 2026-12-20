import type { ExecutionContext, MessageBatch } from "@cloudflare/workers-types";
import type { Env } from "./env";
import type { Mode, SubmitPayload, Depth, Priority } from "../shared/types";
import modelsCatalog from "../shared/models.json";
import templatesCatalog from "../shared/templates.json";
import type { ModelCatalog, TemplateCatalog } from "../shared/types";
import { estimateNeurons, isFreeModel, toSlug, utcDay, recommendMode } from "../shared/budget";
import { getQueue, getLedger, insertQueue, setQueueStatus, listTopics, upsertRun, getProgress,
  getQueueRow, updateQueueRetry, moveQueueItem, insertResource, getResource } from "./db";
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

async function handleApi(req: Request, env: Env, path: string, ctx?: ExecutionContext): Promise<Response> {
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

  /** PDF 资源上传：前端提取每页文本后存 D1，生成阶段以此替代搜索爬取 */
  if (path === "/api/agent/resources" && method === "POST") {
    if (!authorized(req, env)) return fail("未授权：请在设置中填写管理密钥", 401);
    const b = await req.json().catch(() => ({})) as {
      title?: string; file_name?: string; pages?: { page?: number; text?: string }[]
    };
    const title = String(b.title ?? "").trim();
    if (title.length < 2) return fail("资源标题至少 2 字");
    const raw = Array.isArray(b.pages) ? b.pages : [];
    if (!raw.length || raw.length > 800) return fail("PDF 页数需在 1~800 之间");
    const pages = raw.map((p, i) => ({
      page: Math.max(1, Math.floor(Number(p?.page) || i + 1)),
      text: String(p?.text ?? "").slice(0, 20000)
    })).filter(p => p.text.trim().length > 0);
    if (!pages.length) return fail("未提取到可生成的文字（扫描版 PDF 需先 OCR）");
    const id = `res-${crypto.randomUUID()}`;
    await insertResource(env, {
      id, title, file_name: String(b.file_name ?? "").slice(0, 200) || null,
      page_count: raw.length, pages_json: JSON.stringify(pages), created_at: Date.now()
    });
    return json({ ok: true, id, page_count: pages.length, chars: pages.reduce((n, p) => n + p.text.length, 0) }, 201);
  }

  /** 队列项改模型重试：模型退役/生成失败后原地重跑，不必重新提交主题 */
  const retryMatch = path.match(/^\/api\/agent\/topics\/([^/]+)\/retry$/);
  if (retryMatch && method === "POST") {
    if (!authorized(req, env)) return fail("未授权：请在设置中填写管理密钥", 401);
    const id = decodeURIComponent(retryMatch[1]);
    const b = await req.json().catch(() => ({})) as { model_id?: string };
    const modelId = typeof b.model_id === "string" ? b.model_id : "";
    if (!isFreeModel(CATALOG, modelId)) return fail(`模型不在免费白名单或已退役：${modelId}`);
    const row = await getQueueRow(env, id);
    if (!row) return fail("队列任务不存在");
    if (!["failed", "queued", "quota_paused"].includes(row.status)) return fail("当前状态不能重试");
    const est = estimateNeurons(CATALOG, modelId, row.depth, row.mode, TPL);
    await updateQueueRetry(env, id, modelId, est);
    const busy = await schedulerStub(env).isRunning();
    if (row.priority === "now" && !busy) {
      const wake = schedulerStub(env).tick("now");
      if (ctx) ctx.waitUntil(wake); else await wake;
    }
    return json({ ok: true, id, model_id: modelId, est_neurons: est, status: "queued", busy });
  }

  /** 队列手动重排：上移 / 下移一位 */
  const moveMatch = path.match(/^\/api\/agent\/topics\/([^/]+)\/move$/);
  if (moveMatch && method === "POST") {
    if (!authorized(req, env)) return fail("未授权：请在设置中填写管理密钥", 401);
    const id = decodeURIComponent(moveMatch[1]);
    const b = await req.json().catch(() => ({})) as { direction?: string };
    if (b.direction !== "up" && b.direction !== "down") return fail("direction 必须为 up 或 down");
    const moved = await moveQueueItem(env, id, b.direction);
    return moved ? json({ ok: true, id, direction: b.direction }) : fail("已在边界，无法继续移动");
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
    const sourceType: "search" | "resource" = body.source_type === "resource" ? "resource" : "search";
    const resourceId = sourceType === "resource" ? String(body.resource_id ?? "") : null;
    if (sourceType === "resource" && !resourceId) return fail("PDF 资源模式必须上传资源并带 resource_id");
    if (resourceId && !(await getResource(env, resourceId))) return fail("PDF 资源不存在或已过期，请重新上传");
    const slug = toSlug(title);
    const dup = await env.DB.prepare("SELECT id FROM topic_queue WHERE slug=? UNION ALL SELECT slug FROM topics WHERE slug=? LIMIT 1").bind(slug, slug).first();
    if (dup) return fail(`主题 ${slug} 已在队列或已上线，请换一个名称`, 409);

    const estBase = estimateNeurons(CATALOG, modelId, depth, mode, TPL);
    // PDF 模式逐章调用 AI，预算相应上调，避免低估导致当日额度提前暂停
    const est = sourceType === "resource" ? Math.ceil(estBase * 1.8) : estBase;
    const row = {
      id: `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      slug, title, model_id: modelId, mode, depth, priority,
      cover_ai_image: body.cover_ai_image ? 1 : 0,
      status: "queued" as const, est_neurons: est, used_neurons: 0,
      run_id: null, attempts: 0, error: null,
      source_type: sourceType, resource_id: resourceId,
      created_at: Date.now()
    };
    await insertQueue(env, row);
    const busy = await schedulerStub(env).isRunning();
    // 立即生成只是把任务放到队首：后台唤醒调度器，不阻塞提交响应。
    // 已有任务执行中时不重复唤醒，当前任务 finish 后会链式启动这个置顶任务。
    if (priority === "now" && !busy) {
      const wake = schedulerStub(env).tick("now");
      if (ctx) ctx.waitUntil(wake); else await wake;
    }
    return json({ ok: true, ...row, busy, recommended_mode: recommendMode(title, TPL), est_neurons: est }, 201);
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
    const [q, l, progress, running, usage] = await Promise.all([
      getQueue(env), getLedger(env, day), getProgress(env, 20), schedulerStub(env).isRunning(), schedulerStub(env).aiUsage()
    ]);
    return json({
      day, free, estimated: l.estimated, actual: l.actual,
      remaining: l.quota_paused ? 0 : Math.max(0, free - l.estimated), quota_paused: !!l.quota_paused,
      ai_used: usage.used,
      ai_remaining: usage.used == null ? null : Math.max(0, Math.round(free - usage.used)),
      ai_usage_cached_at: usage.cached_at ?? null,
      ai_usage_error: usage.error ?? null,
      running, progress, queue: q
    });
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
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try { return await handleApi(request, env, url.pathname, ctx); }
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
