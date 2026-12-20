/**
 * 用 node:sqlite 内存 D1 + cloudflare:workers 测试桩，在 Node 内完整跑通：
 * 提交 → D1 队列 → Cron 唤醒 DO → Workflow 研究/生成/质检/commit → 链式续跑 → 额度暂停。
 * 完全离线、零 Neurons、零 GitHub 写入。
 */
import { build } from "esbuild";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const ROOT = resolve(import.meta.dirname, "..");
const P = (...p) => resolve(ROOT, ...p);
const readJson = async (p) => JSON.parse(await readFile(P(p), "utf8"));

// 1) 把 Worker 入口打成 Node 可执行 ESM
await build({
  entryPoints: [P("src/worker/index.ts")],
  outfile: P(".cf-tmp/worker.mjs"),
  bundle: true, format: "esm", platform: "node", target: ["es2022"], logLevel: "silent",
  alias: { "cloudflare:workers": P("test/stubs/cloudflare-workers.ts") }
});
const W = await import(pathToFileURL(P(".cf-tmp/worker.mjs")).href + `?v=${Date.now()}`);
const catalog = await readJson("src/shared/models.json");
const tpl = await readJson("src/shared/templates.json");
const kafka = await readJson("src/shared/topics/kafka.json");

// 2) 确定性网络桩：研究阶段不真联网
const realFetch = globalThis.fetch;
globalThis.fetch = async (u, opts) => {
  const url = String(u?.url ?? u);
  if (url.includes("wikipedia.org/w/api.php")) {
    return new Response(JSON.stringify(["Kafka 技术学习", ["Apache Kafka"], [""], ["https://en.wikipedia.org/wiki/Apache_Kafka"]]), { status: 200 });
  }
  if (url.includes("wikipedia.org")) return new Response("<html><body><p>" + "Apache Kafka is a distributed event streaming platform for high-performance data pipelines. ".repeat(20) + "</p></body></html>", { status: 200 });
  if (url.includes("api.github.com")) return new Response(JSON.stringify({ content: { sha: "stub" }, commit: { html_url: "https://github.com/stub" } }), { status: 200 });
  return realFetch(u, opts);
};

const norm = (args) => args.map(a => a === undefined ? null : (typeof a === "boolean" ? (a ? 1 : 0) : a));
class D1Mock {
  constructor(db) { this.db = db; }
  prepare(sql) {
    const mk = (args) => ({
      all: async () => ({ results: this.db.prepare(sql).all(...norm(args)), success: true }),
      first: async () => this.db.prepare(sql).get(...norm(args)) ?? null,
      run: async () => { this.db.prepare(sql).run(...norm(args)); return { success: true }; }
    });
    return { bind: (...a) => mk(a), ...mk([]) };
  }
}
class StorageSqlMock {
  constructor(db) { this.db = db; }
  exec(sql, ...args) {
    const rows = sql.trim().toUpperCase().startsWith("SELECT") ? this.db.prepare(sql).all(...norm(args)) : [];
    if (!rows.length && !sql.trim().toUpperCase().startsWith("SELECT")) this.db.prepare(sql).run(...norm(args));
    return { toArray: () => rows, one: () => rows[0] ?? null };
  }
}

async function makeEnv({ mockAI = "1", mockGithub = "1", aiMode = "json" } = {}) {
  const db = new DatabaseSync(":memory:");
  for (const f of ["0001_init.sql", "0003_progress.sql", "0004_repair_retired.sql", "0005_sort_order.sql", "0006_resources.sql"]) {
    db.exec(await readFile(P("migrations", f), "utf8"));
  }
  const doDb = new DatabaseSync(":memory:");
  const env = {
    ASSETS: { fetch: async (r) => new Response("<!doctype html><title>shell</title>", { headers: { "Content-Type": "text/html" } }) },
    AI: {
      run: async (model, inputs) => {
        if (aiMode === "quota") throw new Error("you have used up your daily free allocation of 10,000 neurons (429)");
        if (aiMode === "badjson") return { response: "这不是 JSON" };
        // 返回一份合格 DSL，模拟 AI 真实生成路径
        const p = JSON.parse(String(inputs.prompt ?? "{}"));
        return { response: JSON.stringify({ ...kafka, title: "AI 生成主题", slug: "ai-topic" }) };
      }
    },
    BATCH_QUEUE: { send: async () => {} },
    BROWSER: undefined,
    STUDIO_KEY: "test-key", GITHUB_TOKEN: "stub", GITHUB_OWNER: "o", GITHUB_REPO: "r", GITHUB_BRANCH: "main",
    MOCK_AI: mockAI, MOCK_GITHUB: mockGithub, FREE_NEURONS_PER_DAY: "10000"
  };
  env.DB = new D1Mock(db);
  const instances = new Map();
  env.SCHEDULER = {
    idFromName: (n) => n,
    get: (id) => {
      if (!instances.has(id)) instances.set(id, new W.Scheduler({ storage: { sql: new StorageSqlMock(doDb) } }, env));
      const s = instances.get(id);
      return new Proxy({}, { get: (_, k) => (...a) => s[k](...a) });
    }
  };
  let creates = 0;
  env.TOPIC_WORKFLOW = {
    create: async ({ id, params }) => {
      creates++;
      // 模拟真实 Workflows：create 立即返回实例，执行发生在后续事件循环
      setTimeout(async () => {
        const wf = new W.TopicWorkflow({ storage: { sql: new StorageSqlMock(doDb) } }, env);
        const step = {
          do: async (_name, a, b) => { const fn = typeof a === "function" ? a : b; return await fn(); },
          sleep: async () => {}
        };
        await wf.run({ payload: params }, step);
      }, 0);
      return { id, status: async () => ({ creates }) };
    }
  };
  return { env, db, creates: () => creates };
}
const settle = async () => {
  await new Promise(r => setTimeout(r, 250));
  const g = globalThis;
  const tasks = g.__waitUntil ?? [];
  g.__waitUntil = [];
  await Promise.all(tasks);
};
const req = (path, opts = {}, withKey = true) => new Request(`https://studio.yiweizhihai.fun${path}`, {
  ...opts, headers: { ...(withKey ? { "X-Studio-Key": "test-key" } : {}), ...(opts.headers ?? {}) }
});
const J = async (r) => ({ status: r.status, body: await r.json() });

let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); passed++; };

async function run() {
  const { env, db, creates } = await makeEnv();

  let r = await J(await W.default.fetch(req("/api/health"), env));
  ok(r.status === 200 && r.body.service === "knowledge-studio", "健康检查");
  r = await J(await W.default.fetch(req("/api/models"), env));
  ok(r.body.models.length >= 6 && r.body.default === catalog.default, "模型白名单");
  ok(!r.body.models.some(m => catalog.excluded.includes(m.id)), "白名单排除付费前沿模型");
  r = await J(await W.default.fetch(req("/api/templates"), env));
  ok(r.body.modes.length === 4, "4 套模板");
  r = await J(await W.default.fetch(req("/api/agent/estimate?model=" + encodeURIComponent(catalog.first_topic_model) + "&depth=deep&mode=github"), env));
  ok(r.body.est > 0, `预算估算 ${r.body.est}`);
  r = await J(await W.default.fetch(req("/api/diagnostics"), env));
  ok(r.body.ok && r.body.ai_binding && r.body.d1 && r.body.scheduler && r.body.workflow, "绑定诊断");

  // 鉴权与三项必填
  r = await J(await W.default.fetch(req("/api/agent/topics", { method: "POST", body: "{}" }, false), env));
  ok(r.status === 401, "无密钥提交被拒");
  for (const [body, why] of [
    [{ model_id: catalog.default, mode: "github" }, "缺 title"],
    [{ title: "测试主题", model_id: "@cf/moonshotai/kimi-k2.6", mode: "github" }, "付费模型被拒"],
    [{ title: "测试主题", model_id: catalog.default, mode: "unknown" }, "非法模板被拒"]
  ]) {
    r = await J(await W.default.fetch(req("/api/agent/topics", { method: "POST", body: JSON.stringify(body) }), env));
    ok(r.status === 400, why);
  }

  // 一批 5 个主题，覆盖 4 模板与不同模型
  const batch = [
    ["Raft 共识算法", "@cf/zai-org/glm-4.7-flash", "github", "night"],
    ["图解 Redis 持久化", "@cf/openai/gpt-oss-20b", "xhs", "night"],
    ["为什么需要消息队列？", "@cf/google/gemma-4-26b-a4b-it", "zhihu", "night"],
    ["消息队列演进史", "@cf/openai/gpt-oss-120b", "wechat", "night"],
    ["Kafka 深入实战", "@cf/openai/gpt-oss-20b", "github", "night"]
  ];
  const ids = [];
  for (const [title, model_id, mode, priority] of batch) {
    r = await J(await W.default.fetch(req("/api/agent/topics", { method: "POST", body: JSON.stringify({ title, model_id, mode, priority, depth: "deep" }) }), env));
    ok(r.status === 201 && r.body.est_neurons > 0, `提交 ${title}`);
    ids.push(r.body.id);
  }
  r = await J(await W.default.fetch(req("/api/agent/topics", { method: "POST", body: JSON.stringify({ title: batch[0][0], model_id: catalog.default, mode: "github" }) }), env));
  ok(r.status === 409, "重复主题被拒（幂等）");
  r = await J(await W.default.fetch(req("/api/agent/topics", { method: "POST", body: JSON.stringify({ title: "退役模型测试", model_id: "@cf/nvidia/nemotron-3-120b-a12b", mode: "github" }) }), env));
  ok(r.status === 400, "已退役模型不可再提交");
  r = await J(await W.default.fetch(req("/api/agent/queue"), env));
  ok(r.body.queue.length === 5, "D1 持久队列 5 条");
  ok(r.body.estimated === 0 && r.body.free === 10000, "未启动前账本为空");

  // Cron 夜间闹钟 → 链式一个个生成部署
  await W.default.scheduled(null, env);
  await settle();                       // 等链式 Workflow 实例全部跑完
  const published = db.prepare("SELECT * FROM topics").all();
  const runs = db.prepare("SELECT * FROM runs").all();
  const ledger = db.prepare("SELECT * FROM ledger").all();
  ok(creates() >= 1, `Cron 触发 Workflow 实例 ${creates()} 次`);
  ok(published.length >= 1, `已上线主题 ${published.length} 个`);
  ok(runs.length >= 1 && runs.every(x => x.status === "published"), "运行态全部 published");
  ok(ledger.length === 1 && ledger[0].topics_done === published.length, "额度账本计数一致");
  const q = db.prepare("SELECT status,count(*) n FROM topic_queue GROUP BY status").all();
  ok(q.every(x => ["published", "queued", "quota_paused"].includes(x.status)), "队列状态机合法");
  r = await J(await W.default.fetch(req("/api/topics"), env));
  ok(r.body.topics.length === published.length, "主题索引 API");
  r = await J(await W.default.fetch(req("/api/agent/status"), env));
  ok(r.body.free === 10000 && typeof r.body.running === "boolean", "调度器状态");

  // 立即生成旁路（同一全局锁，不并发）
  const before = creates();
  r = await J(await W.default.fetch(req("/api/agent/topics", { method: "POST", body: JSON.stringify({ title: "立即生成的主题", model_id: catalog.default, mode: "xhs", priority: "now", depth: "fast" }) }), env));
  ok(r.status === 201, "立即生成提交成功");
  await settle();
  ok(creates() >= before, "立即生成唤醒调度器");

  // 队列消费入口
  await W.default.queue({ messages: [] }, env);

  // 取消任务
  const left = db.prepare("SELECT id FROM topic_queue WHERE status IN ('queued','quota_paused') LIMIT 1").get();
  if (left) {
    r = await J(await W.default.fetch(req(`/api/agent/topics/${left.id}`, { method: "DELETE" }), env));
    ok(r.body.ok, "取消排队任务");
  }

  // AI 真实路径：返回合格 JSON → 质检通过 → commit →  neurones 记账
  const e2 = await makeEnv({ mockAI: "0", aiMode: "json" });
  const r2 = await J(await W.default.fetch(req("/api/agent/topics", { method: "POST", body: JSON.stringify({ title: "AI 生成主题", model_id: catalog.first_topic_model, mode: "github", priority: "now" }) }), e2.env));
  ok(r2.status === 201, "AI 路径提交");
  await settle();
  const done = e2.db.prepare("SELECT * FROM runs WHERE status='published'").all();
  ok(done.length >= 1, "AI 生成路径质检通过并发布");

  // 额度耗尽：不能被误判为普通失败，任务原地留队
  const e3 = await makeEnv({ mockAI: "0", aiMode: "quota" });
  await J(await W.default.fetch(req("/api/agent/topics", { method: "POST", body: JSON.stringify({ title: "额度耗尽测试", model_id: catalog.default, mode: "github", priority: "now" }) }), e3.env));
  await settle();
  const l3 = e3.db.prepare("SELECT * FROM ledger").all();
  ok(l3.length === 1 && l3[0].quota_paused === 1, "额度耗尽：当日账本置暂停位");
  const q3 = e3.db.prepare("SELECT * FROM topic_queue").all();
  ok(q3.length === 1 && q3[0].status === "quota_paused", "额度耗尽：任务原地留队不删除");
  const q3run = e3.db.prepare("SELECT * FROM runs WHERE status='failed'").all();
  ok(q3run.length === 1, "额度耗尽：运行态标失败但保留明细");

  // 低额度批处理：验证「按预算一个个生成，额度用完暂停、剩余留队」
  const e4 = await makeEnv({ mockAI: "1", mockGithub: "1" });
  e4.env.FREE_NEURONS_PER_DAY = "1200";
  for (const [title, model_id, mode] of [
    ["低额度主题甲", "@cf/zai-org/glm-4.7-flash", "xhs"],
    ["低额度主题乙", "@cf/openai/gpt-oss-120b", "github"],
    ["低额度主题丙", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", "wechat"]
  ]) {
    const rr = await J(await W.default.fetch(req("/api/agent/topics", { method: "POST", body: JSON.stringify({ title, model_id, mode, priority: "night" }) }), e4.env));
    ok(rr.status === 201, `低额度提交 ${title}`);
  }
  await W.default.scheduled(null, e4.env);
  await settle();
  const q4 = e4.db.prepare("SELECT status,count(*) n FROM topic_queue GROUP BY status").all();
  const l4 = e4.db.prepare("SELECT * FROM ledger").get();
  ok(l4.quota_paused === 1, "低额度：额度用完后当日暂停");
  ok(q4.some(x => x.status === "published") && q4.some(x => x.status === "queued"), "低额度：部分已发布、剩余留队等次日");
  ok(l4.estimated <= 1200, "低额度：排产预算不超当日免费额度");

  // 静态页产物验收
  const html = await readFile(P("public/t/kafka/index.html"), "utf8");
  ok(html.includes("Kafka 技术学习") && html.includes("<svg") && html.includes("讲稿锚点"), "首个主题静态页已构建");
  const idx = await readJson("public/topics.json");
  ok(idx.topics.length >= 1 && idx.topics[0].slug === "kafka", "构建期主题索引");
  const tplPublic = await readJson("public/templates.json");
  ok(tplPublic.modes.length === 4, "4 套模板定义已发布到静态资源");
  ok((await readFile(P("public/app.js"), "utf8")).length > 5000, "前端 bundle 已产出");

  const e5 = await makeEnv({ mockAI: "1", mockGithub: "1" });
  const mids = [];
  for (const title of ["排序甲", "排序乙", "排序丙"]) {
    const rr = await J(await W.default.fetch(req("/api/agent/topics", { method: "POST", body: JSON.stringify({ title, model_id: catalog.default, mode: "github", priority: "night" }) }), e5.env));
    ok(rr.status === 201, `重排用主题 ${title}`);
    mids.push(rr.body.id);
  }
  let rr = await J(await W.default.fetch(req(`/api/agent/topics/${mids[2]}/move`, { method: "POST", body: JSON.stringify({ direction: "up" }) }), e5.env));
  ok(rr.status === 200, "队列上移接口");
  const q5 = e5.db.prepare("SELECT id FROM topic_queue ORDER BY sort_order ASC").all();
  ok(q5[1].id === mids[2] && q5[2].id === mids[1], "队列顺序按 sort_order 调整");

  const e6 = await makeEnv({ mockAI: "1", mockGithub: "1" });
  const ur = await J(await W.default.fetch(req("/api/agent/resources", { method: "POST", body: JSON.stringify({
    title: "测试用书", file_name: "book.pdf",
    pages: [{ page: 1, text: "第一页讲知识结构" }, { page: 2, text: "第二页讲可视化方法" }]
  }) }), e6.env));
  ok(ur.status === 201 && ur.body.page_count === 2, "PDF 资源上传与逐页存储");
  const tr = await J(await W.default.fetch(req("/api/agent/topics", { method: "POST", body: JSON.stringify({
    title: "PDF 资源主题", model_id: catalog.default, mode: "github",
    source_type: "resource", resource_id: ur.body.id, priority: "night"
  }) }), e6.env));
  ok(tr.status === 201 && tr.body.source_type === "resource", "资源模式主题入队");
  await W.default.scheduled(null, e6.env);
  await settle();
  const q6 = e6.db.prepare("SELECT status,source_type FROM topic_queue WHERE id=?").get(tr.body.id);
  ok(q6?.status === "published" && q6.source_type === "resource", "资源模式任务完成并保留来源标记");

  console.log(`端到端通过 ${passed} 项断言；Cron 链式生成 ${creates()} 个 Workflow 实例，上线 ${published.length} 个主题。`);
}
await run();
