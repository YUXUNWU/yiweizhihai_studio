import type { Env } from "./env";
import type { ModelCatalog, TemplateCatalog, TopicDSL, SubmitPayload } from "../shared/types";
import type { ResearchResult } from "./research";
import { validateTopic } from "../shared/schema";
import { buildMockTopic } from "./mock";
import { isMockAI } from "./env";

export class AiCallError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

/** 从 Workers AI 多种返回形态里抽取文本（跳过空字符串，避免掩盖其他字段） */
export function extractText(resp: unknown): string {
  if (typeof resp === "string") return resp.trim() ? resp : "";
  const r = resp as Record<string, any>;
  const content = r?.choices?.[0]?.message?.content ?? r?.result?.choices?.[0]?.message?.content;
  if (Array.isArray(content)) {
    const joined = content.map((p: any) => typeof p === "string" ? p : String(p?.text ?? "")).join("");
    if (joined.trim()) return joined;
  }
  for (const c of [r?.response, r?.output_text, r?.result?.response, r?.text, content, r?.result?.text, r?.choices?.[0]?.text]) {
    if (typeof c === "string" && c.trim()) return c;
  }
  return "";
}

/** 清理 AI 常见 JSON 小毛病：字符串内裸换行/控制符、尾逗号 */
function repairJsonLite(s: string): string {
  let out = "", inStr = false, esc = false;
  for (const ch of s) {
    const code = ch.charCodeAt(0);
    if (inStr) {
      if (esc) { out += ch; esc = false; }
      else if (ch === "\\") { out += ch; esc = true; }
      else if (ch === '"') { out += ch; inStr = false; }
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, "0")}`;
      else out += ch;
    } else {
      if (ch === '"') { inStr = true; out += ch; }
      else out += ch;
    }
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

function parseJsonLoose(s: string): unknown | undefined {
  try { return JSON.parse(s); } catch { /* fallback repair */ }
  try { return JSON.parse(repairJsonLite(s)); } catch { return undefined; }
}

export function extractJson(text: string): unknown {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const whole = parseJsonLoose(cleaned);
  if (whole !== undefined) return whole;
  // 从每个 `{` 起按括号配对提取完整对象，忽略前后的解释文字与其它花括号
  for (let start = cleaned.indexOf("{"); start >= 0; start = cleaned.indexOf("{", start + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const parsed = parseJsonLoose(cleaned.slice(start, i + 1));
          if (parsed !== undefined) return parsed;
          break;
        }
      }
    }
  }
  throw new AiCallError("BAD_JSON", "AI 未返回 JSON");
}

/** 按模型神经元单价 + 字符数近似 token 估算实际用量（官方无运行时余额查询 API） */
export function measureNeurons(catalog: ModelCatalog, modelId: string, prompt: string, output: string): number {
  const m = catalog.models.find(x => x.id === modelId) ?? catalog.models[0];
  const inTok = Math.ceil(prompt.length / 3.5), outTok = Math.ceil(output.length / 3.5);
  return Math.ceil((inTok / 1e6) * m.neurons_in_per_m + (outTok / 1e6) * m.neurons_out_per_m);
}

function extractFinishReason(resp: unknown): string | undefined {
  const r = resp as any;
  const v = r?.choices?.[0]?.finish_reason ?? r?.result?.choices?.[0]?.finish_reason ?? r?.finish_reason;
  return typeof v === "string" ? v : undefined;
}

export async function callAI(env: Env, modelId: string, prompt: string, maxTokens = 3000, timeoutMs = 90000): Promise<{ text: string; finishReason?: string }> {
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AiCallError("AI_TIMEOUT", `Workers AI 调用超时（${Math.round(timeoutMs / 1000)} 秒）`)), timeoutMs);
    });
    const resp = await Promise.race([
      env.AI.run(modelId, { prompt, max_tokens: maxTokens, temperature: 0.35 }, { gateway: { id: "default" } }),
      timeout
    ]);
    if (timer) clearTimeout(timer);
    const text = extractText(resp);
    const finishReason = extractFinishReason(resp);
    if (!text) {
      throw new AiCallError("EMPTY", finishReason ? `AI 返回空文本（finish_reason=${finishReason}）` : "AI 返回空文本");
    }
    return { text, finishReason };
  } catch (e) {
    if (e instanceof AiCallError) throw e;
    const err = e as { status?: number; code?: string | number; message?: string };
    const msg = String(err?.message ?? e);
    if (/daily free allocation|used up your daily|4006|3036/i.test(msg)
      || err?.code === 4006 || err?.code === "4006" || err?.status === 4006) {
      throw new AiCallError("QUOTA_EXHAUSTED", msg);
    }
    if (/410|5028|retired|no longer/i.test(msg)) throw new AiCallError("MODEL_RETIRED", msg);
    if (/rate limit|too many requests|\b429\b/i.test(msg) || err?.status === 429 || err?.code === 429) {
      throw new AiCallError("RATE_LIMITED", msg);
    }
    throw new AiCallError("AI_FAILED", msg);
  }
}

function tplRules(tpl: TemplateCatalog, mode: string): string {
  const t = tpl.modes.find(m => m.id === mode)!;
  return `模板=${t.label}；章节数 ${t.min_chapters}~${t.max_chapters}；首章组件 ${t.required_first}；末章组件 ${t.required_last}；
可用组件=${t.components.join(",")}；每章 script 不超过 ${t.max_script_chars} 字${t.must_have_question ? "；每章必须有问句" : ""}${t.required_sections ? `；必带章节 ${t.required_sections.join("、")}` : ""}`;
}

function componentRules(): string {
  return `组件必填 props 与精确字段名：
concept-graph→nodes[{id,label,desc}],edges[{from,to,label}]；topology→nodes[{id,label,desc}],edges[{from,to,label}]；
parameter-panel→params[{key,label,min,max,value,unit}]；state-machine→states[{id,label,desc}],transitions[{from,to,event,desc}]；
timeline→events[{at,label,desc}]；compare-matrix→rows[{label,cells[]}],columns[]；
step-demo→steps[{label,text,code}]；qa-card→question,answer；cover-card→kicker,takeaway,bullets；
narrative-block→paragraphs[]；readme-block→bullets[],code。
必须严格使用以上字段名（例如时间线用 at/label/desc，不要写 time/description）。
每章必须含 id/title/component/props/script/sources(非空URL数组)；尽量给 props.analogy 提供形象化类比。`;
}

export interface Generated {
  topic: TopicDSL;
  neurons: number;
  source: "ai" | "mock" | "ai-then-revised";
  errors: string[];
}

export interface GenerateProgress {
  stage: string;
  detail: string;
  neurons: number;
}

export interface ResourcePlan {
  count: number;
  groups: ResearchResult["items"][];
}

export function resourcePlan(res: ResearchResult, tpl: TemplateCatalog, mode: string): ResourcePlan {
  const t: any = tpl.modes.find(m => m.id === mode);
  const pageItems = res.items;
  const count = Math.max(t.min_chapters, Math.min(t.max_chapters, pageItems.length || t.min_chapters));
  const groups = Array.from({ length: count }, (_, i) => {
    const start = Math.floor(i * pageItems.length / count);
    const end = Math.floor((i + 1) * pageItems.length / count);
    return pageItems.slice(start, Math.max(start + 1, end));
  });
  return { count, groups };
}

/** 单章 AI 调用：每页按预算截断，保证本组所有页都进入提示词 */
export async function generateResourceChapter(
  env: Env, payload: SubmitPayload & { slug: string }, catalog: ModelCatalog,
  tpl: TemplateCatalog, plan: ResourcePlan, i: number
): Promise<{ chapter: any; neurons: number; detail: string }> {
  const t: any = tpl.modes.find(m => m.id === payload.mode);
  const group = plan.groups[i];
  const sections: string[] = t.required_sections ?? [];
  const component = i === 0 ? t.required_first : i === plan.count - 1 ? t.required_last : t.components[i % t.components.length];
  const isFaq = i === plan.count - 2 && sections.includes("FAQ");
  const isRefs = i === plan.count - 1 && sections.includes("参考");
  const id = isFaq ? "faq" : isRefs ? "refs" : `ch-pdf-${i + 1}`;
  const title = isFaq ? "FAQ" : isRefs ? "参考" : `第 ${i + 1} 章 · PDF 第 ${group[0]?.page ?? i + 1}${group.length > 1 ? `-${group[group.length - 1].page}` : ""} 页`;
  // 控制单次调用长度：总预算约 12000 字符，按页均分且每页至少保留 300 字符
  const perPage = Math.max(300, Math.floor(12000 / Math.max(group.length, 1)));
  const sourceText = group.map(it => `【${it.title}】${it.text.slice(0, Math.min(4000, perPage))}`).join("\n");
  const prompt = `你是知识可视化编辑。只基于用户上传 PDF 的这些页面内容，输出一个章节 JSON 对象（不要解释、不要 markdown 代码块）。
模板=${t.label}；章节 ${i + 1}/${plan.count}；组件固定为 ${component}；id="${id}"；title="${title}"；script 不超过 ${t.max_script_chars} 字。
${componentRules()}
必须覆盖本组每一页的要点，不能编造页面之外的事实；props 要用这些要点做可视化；sources 必须逐页列出下面的 pdf:// 地址。
页面原文（页码即来源）：
${sourceText}`;
  // gpt-oss 等推理模型会先消耗推理 token；预算过低时正文可能为空或被截断成非法 JSON
  const r = await callAI(env, payload.model_id, prompt, 8000, 180000);
  const neurons = measureNeurons(catalog, payload.model_id, prompt, r.text);
  let chapter: any;
  try {
    chapter = extractJson(r.text);
  } catch {
    const tail = r.finishReason ? `，finish_reason=${r.finishReason}` : "";
    throw new AiCallError("BAD_JSON", `PDF 第 ${i + 1} 章返回非 JSON（长度 ${r.text.length}${tail}）`);
  }
  chapter.id = id; chapter.title = title; chapter.component = component;
  chapter.sources = group.map(it => it.url);
  return {
    chapter, neurons,
    detail: `第 ${i + 1}/${plan.count} 章完成 · PDF ${group[0]?.page ?? "?"}${group.length > 1 ? `-${group[group.length - 1].page}` : ""} 页 · ${neurons} Neurons`
  };
}

/** 合并全部章节、质检并在必要时请求一轮修订 */
export async function finalizeResourceTopic(
  env: Env, payload: SubmitPayload & { slug: string }, catalog: ModelCatalog,
  tpl: TemplateCatalog, res: ResearchResult, chapters: any[], neurons: number
): Promise<Generated> {
  const mode = payload.mode, modelId = payload.model_id;
  const fallback = () => {
    const topic = buildMockTopic({ slug: payload.slug, title: payload.title, mode, model_id: modelId, depth: payload.depth ?? "deep" }, catalog, tpl);
    topic.chapters.forEach(c => { c.sources = [...new Set([...c.sources, ...res.sources.slice(0, 2)])]; });
    topic.summary = `${topic.summary} 资料来源：用户上传 PDF《${res.resourceTitle ?? payload.title}》共 ${res.pageCount ?? res.items.length} 页。`;
    return topic;
  };
  const topic: TopicDSL = {
    slug: payload.slug, title: payload.title, mode, model_id: modelId,
    depth: payload.depth ?? "deep",
    summary: `本主题完整可视化用户上传的《${res.resourceTitle ?? payload.title}》（${res.pageCount ?? res.items.length} 页），按页顺序拆为 ${chapters.length} 章，覆盖全部页面。`,
    tags: ["PDF资源", "知识可视化", ...(payload.title.slice(0, 12).split(/\s+/).filter(Boolean) as string[])],
    chapters
  } as TopicDSL;
  let v = validateTopic(topic, catalog, tpl);
  if (v.ok) return { topic, neurons, source: "ai", errors: [] };

  const repairPrompt = `下面是根据 PDF 生成的章节 JSON，但未通过质检。请只输出修正后的完整 JSON 对象，保持每章 sources 的 pdf:// 地址不变，覆盖全部页面：
${JSON.stringify(topic)}
质检错误：${v.errors.slice(0, 20).join("；")}`;
  const fixedResp = await callAI(env, modelId, repairPrompt, 8000, 180000);
  const fixedText = fixedResp.text;
  neurons += measureNeurons(catalog, modelId, repairPrompt, fixedText);
  let fixed: TopicDSL;
  try { fixed = extractJson(fixedText) as TopicDSL; } catch { throw new AiCallError("BAD_JSON", `PDF 修订返回非 JSON（长度 ${fixedText.length}${fixedResp.finishReason ? `，finish_reason=${fixedResp.finishReason}` : ""}）`); }
  fixed.slug = payload.slug; fixed.title = payload.title; fixed.mode = mode; fixed.model_id = modelId; fixed.depth = payload.depth ?? "deep";
  v = validateTopic(fixed, catalog, tpl);
  if (v.ok) return { topic: fixed, neurons, source: "ai-then-revised", errors: [] };
  return { topic: fallback(), neurons, source: "mock", errors: v.errors };
}

/** PDF 资源模式：按页分片，每页至少进入一次 AI 调用，确保整书内容都被可视化 */
async function generateFromResource(
  env: Env, payload: SubmitPayload & { slug: string }, catalog: ModelCatalog,
  tpl: TemplateCatalog, res: ResearchResult, onProgress?: (p: GenerateProgress) => void
): Promise<Generated> {
  const mode = payload.mode, modelId = payload.model_id;
  const t: any = tpl.modes.find(m => m.id === mode);
  const fallback = () => {
    const topic = buildMockTopic({ slug: payload.slug, title: payload.title, mode, model_id: modelId, depth: payload.depth ?? "deep" }, catalog, tpl);
    topic.chapters.forEach(c => { c.sources = [...new Set([...c.sources, ...res.sources.slice(0, 2)])]; });
    topic.summary = `${topic.summary} 资料来源：用户上传 PDF《${res.resourceTitle ?? payload.title}》共 ${res.pageCount ?? res.items.length} 页。`;
    return topic;
  };
  if (isMockAI(env)) return { topic: fallback(), neurons: 0, source: "mock", errors: [] };

  const plan = resourcePlan(res, tpl, mode);
  const chapters: any[] = [];
  let neurons = 0;
  for (let i = 0; i < plan.count; i++) {
    const group = plan.groups[i];
    onProgress?.({ stage: "generate", detail: `PDF 第 ${group[0]?.page ?? "?"} 页起 → 第 ${i + 1}/${plan.count} 章生成中…`, neurons });
    const out = await generateResourceChapter(env, payload, catalog, tpl, plan, i);
    neurons += out.neurons;
    chapters.push(out.chapter);
    onProgress?.({ stage: "generate", detail: out.detail, neurons });
  }
  return await finalizeResourceTopic(env, payload, catalog, tpl, res, chapters, neurons);
}

/** 生成 → 质检 → 最多两轮修订 → 仍不达标则降级离线模板（但保留研究来源） */
export async function generateTopic(
  env: Env, payload: SubmitPayload & { slug: string }, catalog: ModelCatalog,
  tpl: TemplateCatalog, res: ResearchResult,
  onProgress?: (p: GenerateProgress) => void
): Promise<Generated> {
  const mode = payload.mode, modelId = payload.model_id;
  const fallback = () => {
    const t = buildMockTopic({ slug: payload.slug, title: payload.title, mode, model_id: modelId, depth: payload.depth ?? "deep" }, catalog, tpl);
    if (res.sources.length) t.chapters.forEach(c => { c.sources = [...new Set([...c.sources, ...res.sources.slice(0, 2)])]; });
    t.summary = `${t.summary} 研究通道：${res.channel}。`;
    return t;
  };
  if (isMockAI(env)) return { topic: fallback(), neurons: 0, source: "mock", errors: [] };
  if (payload.source_type === "resource" && res.items.length) {
    return generateFromResource(env, payload, catalog, tpl, res, onProgress);
  }

  const base = `你是知识可视化编辑。请为主题「${payload.title}」生成一份结构化知识页 DSL（只输出一个 JSON 对象，不要解释、不要 markdown 代码块）。
${tplRules(tpl, mode)}
${componentRules()}
JSON 顶层字段：slug("${payload.slug}"),title, mode("${mode}"),model_id("${modelId}"),depth("${payload.depth ?? "deep"}"),summary(>=20字),tags(>=2个),chapters[]。
要求图文并茂、信息准确丰富、操作多样化、知识可视化及动态化、易于形象化理解、易于操作演示。
公开研究资料（可引用其中事实，sources 用真实 URL）：\n${res.summary.slice(0, 4000)}\n可用来源URL：${res.sources.slice(0, 6).join(" , ")}`;

  let neurons = 0, lastErrors: string[] = [], prompt = base;
  for (let round = 0; round < 3; round++) {
    let text = "";
    onProgress?.({ stage: "generate", detail: `第 ${round + 1} 轮生成中：${modelId} 正在产出知识页 DSL…`, neurons });
    try {
      const r = await callAI(env, modelId, prompt);
      text = r.text;
      neurons += measureNeurons(catalog, modelId, prompt, text);
      onProgress?.({ stage: "generate", detail: `第 ${round + 1} 轮生成完成（累计 ${neurons} Neurons），正在质检…`, neurons });
    } catch (e) {
      const err = e as AiCallError;
      if (err.code === "QUOTA_EXHAUSTED" || err.code === "MODEL_RETIRED" || err.code === "RATE_LIMITED") throw err;
      return { topic: fallback(), neurons, source: "mock", errors: [err.message] };
    }
    let candidate: TopicDSL;
    try {
      candidate = extractJson(text) as TopicDSL;
      candidate.slug = payload.slug; candidate.mode = mode; candidate.model_id = modelId;
      candidate.depth = payload.depth ?? "deep"; candidate.title = payload.title;
      if (!candidate.generated_by) candidate.generated_by = modelId;
    } catch {
      return { topic: fallback(), neurons, source: "mock", errors: ["AI 返回非 JSON，已降级离线模板"] };
    }
    const v = validateTopic(candidate, catalog, tpl);
    if (v.ok) return { topic: candidate, neurons, source: round === 0 ? "ai" : "ai-then-revised", errors: [] };
    lastErrors = v.errors;
    onProgress?.({ stage: "generate", detail: `第 ${round + 1} 轮质检未通过（${v.errors.length} 条问题），正在修订…`, neurons });
    prompt = `${base}\n\n上一轮 JSON 未通过质检，请修正后重新输出完整 JSON：\n${v.errors.slice(0, 20).join("；")}`;
  }
  return { topic: fallback(), neurons, source: "mock", errors: lastErrors };
}
