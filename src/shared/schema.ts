import type { ModelCatalog, TemplateCatalog, TopicDSL, ValidationResult, Mode } from "./types";
import { COMPONENT_META } from "./component-meta";
import { isFreeModel } from "./budget";

const MODES: Mode[] = ["xhs", "zhihu", "wechat", "github"];

/** 每个组件要正确演示所需的最小 props 字段 */
const REQUIRED_PROPS: Record<string, string[]> = {
  "concept-graph": ["nodes"],
  "topology": ["nodes"],
  "parameter-panel": ["params"],
  "state-machine": ["states", "transitions"],
  "timeline": ["events"],
  "compare-matrix": ["rows", "columns"],
  "step-demo": ["steps"],
  "qa-card": ["question"],
  "cover-card": ["kicker"],
  "narrative-block": ["paragraphs"],
  "readme-block": ["bullets"]
};

export function validateTopic(
  topic: TopicDSL,
  catalog: ModelCatalog,
  tpl: TemplateCatalog,
  opts: { strictModel?: boolean } = {}
): ValidationResult {
  const errors: string[] = [];
  const t = tpl.modes.find(m => m.id === topic.mode);

  if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(topic.slug || "")) errors.push("slug 非法（小写字母/数字/连字符，2–48 位）");
  if (!topic.title || topic.title.trim().length < 2) errors.push("title 缺失");
  if (!MODES.includes(topic.mode) || !t) errors.push(`mode 非法，必须是 ${MODES.join("/")} 之一`);
  if ((opts.strictModel ?? true) && !isFreeModel(catalog, topic.model_id)) errors.push(`model_id 不在 Free 白名单：${topic.model_id}`);
  if (!["fast", "deep"].includes(topic.depth)) errors.push("depth 非法");
  if (!topic.summary || topic.summary.length < 20) errors.push("summary 过短（信息准确丰富要求）");
  if (!Array.isArray(topic.tags) || topic.tags.length < 2) errors.push("tags 至少 2 个");

  const chapters = Array.isArray(topic.chapters) ? topic.chapters : [];
  if (t) {
    if (chapters.length < t.min_chapters) errors.push(`章节数 ${chapters.length} < ${t.min_chapters}（${t.label}）`);
    if (chapters.length > t.max_chapters) errors.push(`章节数 ${chapters.length} > ${t.max_chapters}（${t.label}）`);
    if (chapters.length && chapters[0].component !== t.required_first) errors.push(`首章组件必须是 ${t.required_first}`);
    if (chapters.length && chapters[chapters.length - 1].component !== t.required_last) errors.push(`末章组件必须是 ${t.required_last}`);
    if (t.required_sections) {
      for (const sec of t.required_sections) {
        if (!chapters.some(c => c.title.includes(sec) || c.id.includes(sec.toLowerCase()))) errors.push(`缺少必带章节：${sec}`);
      }
    }
  }

  const ids = new Set<string>();
  const kinds = new Set<string>();
  let visualOk = true, textOk = true, sourcesOk = true, animatedOk = true, scriptOk = true, analogyCount = 0, interactionsOk = true;

  for (const [i, c] of chapters.entries()) {
    const where = `第 ${i + 1} 章(${c?.id ?? "?"})`;
    if (!c?.id || ids.has(c.id)) errors.push(`${where} id 重复或缺失`); else ids.add(c.id);
    if (!c?.title) errors.push(`${where} 标题缺失`);
    const meta = c?.component ? COMPONENT_META[c.component as keyof typeof COMPONENT_META] : undefined;
    if (!meta) { errors.push(`${where} 组件未知：${c?.component}`); continue; }
    if (t && !t.components.includes(c.component)) errors.push(`${where} 组件 ${c.component} 不在 ${t.label} 白名单`);

    for (const key of REQUIRED_PROPS[c.component] ?? []) {
      const v = (c.props as Record<string, unknown> | undefined)?.[key];
      if (v == null || (Array.isArray(v) && v.length === 0)) errors.push(`${where} 缺少 props.${key}（无法可视化演示）`);
    }
    if (!meta.text) textOk = false;
    if (!meta.visual) visualOk = false;
    if (!meta.animated) animatedOk = false;
    if (meta.interactions.length < 2) interactionsOk = false;
    meta.interactions.forEach(k => kinds.add(k));
    if (meta.analogy || c.props?.analogy) analogyCount++;
    if (!c.script || c.script.length < 8) { scriptOk = false; errors.push(`${where} 缺少讲稿锚点 script`); }
    if (t && c.script && c.script.length > t.max_script_chars) errors.push(`${where} 讲稿 ${c.script.length} 字 > ${t.max_script_chars}（${t.label}）`);
    if (meta.needsSources && (!Array.isArray(c.sources) || c.sources.length === 0)) { sourcesOk = false; errors.push(`${where} 缺少 sources（信息准确要求）`); }
    if (t?.must_have_question && !c.props?.question && !c.title.includes("？") && !c.title.includes("?")) errors.push(`${where} 缺少问句（知乎模式）`);
  }

  const matrix: Record<string, boolean> = {
    "图文并茂": visualOk && textOk,
    "信息准确丰富": sourcesOk && chapters.length >= (t?.min_chapters ?? 4) && !!topic.summary,
    "操作多样化": interactionsOk && kinds.size >= 3,
    "知识可视化及动态化": visualOk && animatedOk,
    "易于形象化理解": chapters.length > 0 && analogyCount >= Math.ceil(chapters.length / 2),
    "易于操作演示": scriptOk && kinds.size >= 3
  };
  for (const [k, ok] of Object.entries(matrix)) if (!ok) errors.push(`质量维度未达标：${k}`);

  const passed = Object.values(matrix).filter(Boolean).length;
  return { ok: errors.length === 0, errors, score: Math.round((passed / 6) * 100), matrix, interactionKinds: [...kinds] };
}
