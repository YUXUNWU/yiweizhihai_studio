import type { Env } from "./env";
import type { ModelCatalog, TemplateCatalog, TopicDSL, SubmitPayload } from "../shared/types";
import type { ResearchResult } from "./research";
import { validateTopic } from "../shared/schema";
import { buildMockTopic } from "./mock";
import { isMockAI } from "./env";

export class AiCallError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

/** 从 Workers AI 多种返回形态里抽取文本 */
export function extractText(resp: unknown): string {
  if (typeof resp === "string") return resp;
  const r = resp as Record<string, any>;
  return String(r?.response ?? r?.output_text ?? r?.result?.response ?? r?.text ?? r?.choices?.[0]?.message?.content ?? "");
}

export function extractJson(text: string): unknown {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{"), end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) throw new AiCallError("BAD_JSON", "AI 未返回 JSON");
  return JSON.parse(cleaned.slice(start, end + 1));
}

/** 按模型神经元单价 + 字符数近似 token 估算实际用量（官方无运行时余额查询 API） */
export function measureNeurons(catalog: ModelCatalog, modelId: string, prompt: string, output: string): number {
  const m = catalog.models.find(x => x.id === modelId) ?? catalog.models[0];
  const inTok = Math.ceil(prompt.length / 3.5), outTok = Math.ceil(output.length / 3.5);
  return Math.ceil((inTok / 1e6) * m.neurons_in_per_m + (outTok / 1e6) * m.neurons_out_per_m);
}

export async function callAI(env: Env, modelId: string, prompt: string, maxTokens = 3000): Promise<{ text: string }> {
  try {
    const resp = await env.AI.run(modelId, { prompt, max_tokens: maxTokens, temperature: 0.35 }, { gateway: { id: "default" } });
    const text = extractText(resp);
    if (!text) throw new AiCallError("EMPTY", "AI 返回空文本");
    return { text };
  } catch (e) {
    const err = e as { status?: number; code?: string | number; message?: string };
    const msg = String(err?.message ?? e);
    if (/daily free allocation|used up|quota|3036|4006|429/i.test(msg) || err?.status === 429) {
      throw new AiCallError("QUOTA_EXHAUSTED", msg);
    }
    if (/410|5028|retired|no longer/i.test(msg)) throw new AiCallError("MODEL_RETIRED", msg);
    throw new AiCallError("AI_FAILED", msg);
  }
}

function tplRules(tpl: TemplateCatalog, mode: string): string {
  const t = tpl.modes.find(m => m.id === mode)!;
  return `模板=${t.label}；章节数 ${t.min_chapters}~${t.max_chapters}；首章组件 ${t.required_first}；末章组件 ${t.required_last}；
可用组件=${t.components.join(",")}；每章 script 不超过 ${t.max_script_chars} 字${t.must_have_question ? "；每章必须有问句" : ""}${t.required_sections ? `；必带章节 ${t.required_sections.join("、")}` : ""}`;
}

function componentRules(): string {
  return `组件必填 props：concept-graph→nodes;topology→nodes;parameter-panel→params;state-machine→states+transitions;
timeline→events;compare-matrix→rows+columns;step-demo→steps;qa-card→question;cover-card→kicker;narrative-block→paragraphs;readme-block→bullets。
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
      if (err.code === "QUOTA_EXHAUSTED" || err.code === "MODEL_RETIRED") throw err;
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
