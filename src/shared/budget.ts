import type { ModelCatalog, Mode, Depth, TemplateCatalog } from "./types";

/** 额度按 UTC 00:00 重置（北京时间 08:00），绝不能用本地日历日分桶 */
export function utcDay(now: number | Date = Date.now()): string {
  const d = typeof now === "number" ? new Date(now) : now;
  return d.toISOString().slice(0, 10);
}

/** 分层生成的 token 假设：研究摘要 → 大纲 → 逐章生成 → 质检 → 修订余量 */
const PROFILE: Record<Depth, { researchIn: number; researchOut: number; outlineIn: number; outlineOut: number; perChapterIn: number; perChapterOut: number; reviewIn: number; reviewOut: number; reviseFactor: number }> = {
  fast: { researchIn: 3000, researchOut: 400, outlineIn: 900, outlineOut: 300, perChapterIn: 550, perChapterOut: 240, reviewIn: 1600, reviewOut: 200, reviseFactor: 1.2 },
  deep: { researchIn: 6000, researchOut: 900, outlineIn: 1800, outlineOut: 600, perChapterIn: 900, perChapterOut: 420, reviewIn: 3000, reviewOut: 400, reviseFactor: 1.35 }
};

export function plannedChapters(tpl: TemplateCatalog, mode: Mode, depth: Depth): number {
  const t = tpl.modes.find(m => m.id === mode);
  if (!t) return 6;
  return depth === "fast"
    ? Math.max(t.min_chapters, t.min_chapters + 1)
    : Math.min(t.max_chapters, t.min_chapters + 3);
}

/** est_neurons = f(model_id, depth, mode)：决定今晚能排几个主题 */
export function estimateNeurons(catalog: ModelCatalog, modelId: string, depth: Depth, mode: Mode, tpl: TemplateCatalog): number {
  const model = catalog.models.find(m => m.id === modelId) ?? catalog.models.find(m => m.id === catalog.default)!;
  const p = PROFILE[depth];
  const chapters = plannedChapters(tpl, mode, depth);
  const inTokens = p.researchIn + p.outlineIn + chapters * p.perChapterIn + p.reviewIn;
  const outTokens = p.researchOut + p.outlineOut + chapters * p.perChapterOut + p.reviewOut;
  const raw = (inTokens / 1e6) * model.neurons_in_per_m + (outTokens / 1e6) * model.neurons_out_per_m;
  return Math.ceil(raw * p.reviseFactor);
}

export function isFreeModel(catalog: ModelCatalog, id: string): boolean {
  const m = catalog.models.find(x => x.id === id);
  return !!m && !m.retired && !catalog.excluded.includes(id);
}

/** 主题名 → 推荐模板（可被用户覆盖） */
export function recommendMode(title: string, tpl: TemplateCatalog): Mode {
  const t = title.toLowerCase();
  let best: { mode: Mode; hits: number } = { mode: "github", hits: 0 };
  for (const m of tpl.modes) {
    const hits = m.auto_keywords.filter(k => t.includes(k.toLowerCase())).length;
    if (hits > best.hits) best = { mode: m.id, hits };
  }
  return best.mode;
}

/** 中文主题也能生成稳定 slug：优先 ASCII，退化为主题哈希 */
export function toSlug(title: string): string {
  const ascii = title.toLowerCase().replace(/[^a-z0-9\s-]/g, "").trim().replace(/[\s-]+/g, "-").slice(0, 40);
  if (ascii.length >= 3) return ascii;
  let h = 2166136261;
  for (let i = 0; i < title.length; i++) { h ^= title.charCodeAt(i); h = Math.imul(h, 16777619); }
  return "topic-" + (h >>> 0).toString(36).padStart(7, "0").slice(0, 8);
}
