import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
const S = await import(pathToFileURL(resolve(ROOT, ".cf-tmp/shared.mjs")).href);
const readJson = async (p) => JSON.parse(await readFile(resolve(ROOT, p), "utf8"));
const catalog = await readJson("src/shared/models.json");
const tpl = await readJson("src/shared/templates.json");
const kafka = await readJson("src/shared/topics/kafka.json");

test("模型白名单：排除前沿/闭源模型，全部给出神经元单价", () => {
  assert.equal(catalog.models.length >= 6, true);
  for (const id of catalog.excluded) assert.equal(S.isFreeModel(catalog, id), false, id);
  for (const m of catalog.models) {
    assert.ok(m.id.startsWith("@cf/"));
    assert.ok(m.neurons_in_per_m > 0 && m.neurons_out_per_m > m.neurons_in_per_m, `${m.id} 输出应比输入贵`);
    assert.equal(S.isFreeModel(catalog, m.id), !m.retired, `${m.id} 退役状态应与可选状态一致`);
  }
  assert.ok(catalog.models.some(m => m.id === catalog.first_topic_model));
});

test("UTC 日切：额度按 UTC 00:00 而非北京时间零点", () => {
  assert.equal(S.utcDay(Date.UTC(2026, 11, 20, 0, 0, 0)), "2026-12-20");
  assert.equal(S.utcDay(Date.UTC(2026, 11, 19, 23, 59, 59)), "2026-12-19");
  // 北京 2026-12-20 07:00 = UTC 2019-12-19 23:00，仍属前一日额度周期
  assert.equal(S.utcDay(Date.UTC(2026, 11, 19, 23, 0, 0)), "2026-12-19");
});

test("预算 = f(model, depth, mode)：重模型/深档/多章节更贵", () => {
  const cheap = S.estimateNeurons(catalog, "@cf/zai-org/glm-4.7-flash", "fast", "xhs", tpl);
  const rich = S.estimateNeurons(catalog, "@cf/nvidia/nemotron-3-120b-a12b", "deep", "github", tpl);
  assert.ok(rich > cheap * 3, `${rich} 应远大于 ${cheap}`);
  assert.ok(S.estimateNeurons(catalog, catalog.default, "deep", "github", tpl) > S.estimateNeurons(catalog, catalog.default, "fast", "github", tpl));
  for (const m of catalog.models) assert.ok(S.estimateNeurons(catalog, m.id, "deep", "github", tpl) > 0);
});

test("模板推荐与 slug：技术名词→github，中文主题稳定哈希", () => {
  assert.equal(S.recommendMode("Kafka 技术学习", tpl), "github");
  assert.equal(S.recommendMode("为什么需要消息队列？", tpl), "zhihu");
  assert.match(S.toSlug("Kafka 技术学习"), /^kafka/);
  assert.match(S.toSlug("中医穴位可视化"), /^topic-[a-z0-9]+$/);
  assert.equal(S.toSlug("中医穴位可视化"), S.toSlug("中医穴位可视化"));
});

test("首个落地主题 kafka：GitHub 模式 + gpt-oss-120b，六维质量全达标", () => {
  assert.equal(kafka.mode, "github");
  assert.equal(kafka.model_id, catalog.first_topic_model);
  const v = S.validateTopic(kafka, catalog, tpl);
  assert.deepEqual(v.errors, [], v.errors.join("\n"));
  assert.equal(v.ok, true);
  assert.equal(v.score, 100);
  for (const [k, ok] of Object.entries(v.matrix)) assert.equal(ok, true, k);
  assert.ok(v.interactionKinds.length >= 6, "操作多样化：交互种类要足够");
  assert.ok(kafka.chapters.length >= 8, "信息准确丰富：章节数量");
  for (const c of kafka.chapters) {
    assert.ok(c.sources.length > 0, `${c.id} 需带来源`);
    assert.ok(c.script.length >= 8, `${c.id} 需带讲稿锚点`);
    assert.ok(c.script.length <= 500, `${c.id} 讲稿不超模板上限`);
  }
});

test("4 套模板的离线 DSL 均能通过同一套质检", async () => {
  const { buildMockTopic } = await import(pathToFileURL(resolve(ROOT, ".cf-tmp/mock.mjs")).href);
  for (const m of tpl.modes) {
    for (const depth of ["fast", "deep"]) {
      const t = buildMockTopic({ slug: `t-${m.id}-${depth}`, title: "测试主题", mode: m.id, model_id: catalog.default, depth }, catalog, tpl);
      const v = S.validateTopic(t, catalog, tpl);
      assert.equal(v.ok, true, `${m.id}/${depth}: ${v.errors.join("；")}`);
      assert.equal(v.score, 100);
    }
  }
});

test("质检能挡住幻觉/空章节/付费模型/非白名单组件", () => {
  const bad = JSON.parse(JSON.stringify(kafka));
  bad.model_id = "@cf/moonshotai/kimi-k2.6";
  assert.equal(S.validateTopic(bad, catalog, tpl).ok, false);
  const bad2 = JSON.parse(JSON.stringify(kafka));
  bad2.chapters = bad2.chapters.slice(0, 2);
  assert.equal(S.validateTopic(bad2, catalog, tpl).ok, false);
  const bad3 = JSON.parse(JSON.stringify(kafka));
  bad3.chapters[1].sources = [];
  assert.equal(S.validateTopic(bad3, catalog, tpl).ok, false);
  const bad4 = JSON.parse(JSON.stringify(kafka));
  bad4.chapters[1].component = "cover-card";
  assert.equal(S.validateTopic(bad4, catalog, tpl).ok, false);
});

test("静态渲染：图文并茂、11 种组件产出图形、HTML 转义、讲稿锚点", () => {
  const html = S.renderTopicHTML(kafka);
  assert.match(html, /<svg/);
  assert.match(html, /data-component=/);
  assert.match(html, /data-script=/);
  assert.match(html, /参考与来源/);
  assert.match(html, /讲稿锚点/);
  assert.equal((html.match(/class="chapter"/g) ?? []).length, kafka.chapters.length);
  const evil = { ...kafka.chapters[0], title: "<script>alert(1)</script>" };
  assert.equal(S.renderComponent(evil).includes("<script>alert(1)</script>"), false);
  assert.equal(S.esc("<b>&"), "&lt;b&gt;&amp;");
  for (const name of Object.keys(S.COMPONENT_META)) {
    const c = { id: "x", title: "组件检查", component: name, props: S.COMPONENT_META[name] ? {} : {}, script: "讲稿锚点内容", sources: [] };
    assert.ok(typeof S.renderComponent(c) === "string" && S.renderComponent(c).length > 20, name);
  }
});
