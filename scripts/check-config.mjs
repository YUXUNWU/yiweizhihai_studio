/** 不依赖 wrangler CLI 的配置结构化校验：绑定、双入口、模板、模型、迁移表 */
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import assert from "node:assert/strict";
const ROOT = resolve(import.meta.dirname, "..");
const P = (...p) => resolve(ROOT, ...p);
const readJson = async (p) => JSON.parse(await readFile(P(p), "utf8"));
const stripComments = (s) => s.split("\n").map(l => l.replace(/\s\/\/.*$/, "")).join("\n");
let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; };

const cfg = JSON.parse(stripComments(await readFile(P("wrangler.jsonc"), "utf8")));
ok(cfg.name === "knowledge-studio", "Worker 名与 Workers Builds 一致");
ok(cfg.main === "src/worker/index.ts", "入口文件");
ok(cfg.workers_dev === true, "workers_dev 显式开启");
ok(Array.isArray(cfg.routes) && cfg.routes.some(r => r.pattern === "studio.yiweizhihai.fun" && r.custom_domain), "国内自定义域名入口");
ok(cfg.assets?.binding === "ASSETS" && cfg.assets.directory === "./public", "Static Assets 绑定");
ok(cfg.ai?.binding === "AI", "Workers AI 绑定");
ok(cfg.d1_databases?.[0]?.binding === "DB" && cfg.d1_databases[0].database_name === "studio-db", "D1 绑定");
ok(cfg.durable_objects?.bindings?.[0]?.name === "SCHEDULER" && cfg.migrations?.[0]?.new_sqlite_classes?.includes("Scheduler"), "调度器 DO + SQLite 迁移");
ok(cfg.workflows?.[0]?.binding === "TOPIC_WORKFLOW" && cfg.workflows[0].class_name === "TopicWorkflow", "Workflow 绑定");
ok(cfg.queues?.producers?.[0]?.binding === "BATCH_QUEUE" && cfg.queues.consumers?.[0]?.queue === "topic-batch", "Queues 生产/消费");
ok(cfg.triggers?.crons?.[0] === "0 18 * * *", "夜间 Cron（UTC 18:00 = 北京 02:00）");
ok(cfg.observability?.enabled === true, "可观测性开启");
ok(cfg.vars?.FREE_NEURONS_PER_DAY === "10000", "免费额度口径");
ok(cfg.vars?.MOCK_AI === "0" && cfg.vars?.MOCK_GITHUB === "0", "线上默认走真实 AI/GitHub（本地 .dev.vars 覆盖为 1）");

const models = await readJson("src/shared/models.json");
const tpls = await readJson("src/shared/templates.json");
ok(models.models.length >= 6 && models.models.some(m => m.id === models.default), "模型白名单含默认模型");
ok(models.models.some(m => m.id === models.first_topic_model), "首个主题模型在白名单");
ok(models.excluded.length >= 3, "付费前沿模型已排除");
ok(tpls.modes.length === 4 && ["xhs", "zhihu", "wechat", "github"].every(m => tpls.modes.some(t => t.id === m)), "4 套模板齐全");
for (const t of tpls.modes) ok(t.components.length >= 3 && t.min_chapters < t.max_chapters, `${t.label} 组件与章节区间`);

const topics = (await readdir(P("src/shared/topics"))).filter(f => f.endsWith(".json"));
ok(topics.includes("kafka.json"), "首个落地主题 Kafka 技术学习");
const kafka = await readJson("src/shared/topics/kafka.json");
ok(kafka.mode === "github" && kafka.model_id === models.first_topic_model, "Kafka 模板与模型选型");
ok(kafka.chapters.length >= 8, "Kafka 章节数量");

const sql = await readFile(P("migrations/0001_init.sql"), "utf8");
for (const t of ["topic_queue", "runs", "ledger", "topics"]) ok(sql.includes(`CREATE TABLE IF NOT EXISTS ${t}`), `迁移含 ${t} 表`);
const progressSql = await readFile(P("migrations/0003_progress.sql"), "utf8");
ok(progressSql.includes("CREATE TABLE IF NOT EXISTS run_progress"), "迁移含实时进度表");
const html = await readFile(P("public/t/kafka/index.html"), "utf8");
ok(html.includes("<svg") && html.includes("data-component=") && html.includes("讲稿锚点"), "Kafka 静态页含 SVG/组件/讲稿锚点");

console.log(`配置与数据源校验通过 ${n} 项`);
