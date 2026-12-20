import type { Env } from "./env";
import { getResource } from "./db";

export interface ResearchResult {
  summary: string;
  sources: string[];
  items: { title: string; url: string; text: string; page?: number }[];
  channel: string;
  resourceTitle?: string;
  pageCount?: number;
}

const strip = (html: string) => html.replace(/<script[\s\S]*?<\/script>/gi, " ")
  .replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ")
  .replace(/&[a-z]+;/gi, " ").replace(/\s+/g, " ").trim();

/** 搜索原语：Wikipedia OpenSearch 公开 API，无需 Key */
async function search(title: string, limit = 4): Promise<{ title: string; url: string }[]> {
  const u = `https://en.wikipedia.org/w/api.php?action=opensearch&format=json&limit=${limit}&search=${encodeURIComponent(title)}`;
  const r = await fetch(u, { headers: { "User-Agent": "knowledge-studio/1.0 (educational research)" } });
  if (!r.ok) return [];
  const data = await r.json() as unknown[];
  const names = (data[1] as string[]) ?? [], links = (data[3] as string[]) ?? [];
  return names.map((n, i) => ({ title: n, url: links[i] ?? "" })).filter(x => x.url);
}

/** 静态抓取优先；只取公开页面正文并截断，不把重复调用当反爬绕过 */
async function fetchText(url: string, max = 3000): Promise<string> {
  const r = await fetch(url, { headers: { "User-Agent": "knowledge-studio/1.0 (educational research)" }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) return "";
  const ct = r.headers.get("content-type") ?? "";
  const raw = await r.text();
  return (ct.includes("json") ? raw : strip(raw)).slice(0, max);
}

export async function research(env: Env, title: string): Promise<ResearchResult> {
  const items: ResearchResult["items"] = [];
  const channels: string[] = [];
  try {
    const found = await search(title);
    if (found.length) channels.push("search");
    for (const f of found.slice(0, 3)) {
      try {
        const text = await fetchText(f.url);
        if (text.length > 120) items.push({ title: f.title, url: f.url, text });
      } catch { /* 单源失败隔离，不终止整期任务 */ }
    }
    if (items.length) channels.push("fetch");
  } catch { /* 搜索不可用则走回退 */ }

  const extra = (env.RESEARCH_SOURCES ?? "").split(",").map(s => s.trim()).filter(Boolean);
  for (const url of extra.slice(0, 3)) {
    try {
      const text = await fetchText(url);
      if (text.length > 120) items.push({ title: url, url, text });
    } catch { /* ignore */ }
  }

  // Browser Run 为可选回退：仅在静态抓取完全拿不到正文且 binding 已配置时使用（Free 档 10 分钟/天）
  if (!items.length && env.BROWSER && channels.length) {
    try {
      const r = await env.BROWSER.fetch(`https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, "_"))}`);
      const html = await r.text();
      const text = strip(html);
      if (text.length > 120) { items.push({ title, url: r.url, text }); channels.push("browser-run"); }
    } catch { /* ignore */ }
  }

  if (!items.length) {
    return {
      summary: `${title}：本主题由离线模板生成，研究阶段未取到公开资料，讲稿与结论仅作结构演示，请以官方资料核实。`,
      sources: ["https://en.wikipedia.org/"], items: [], channel: "offline-fallback"
    };
  }
  const summary = items.map(i => `【${i.title}】${i.text.slice(0, 700)}`).join("\n").slice(0, 5000);
  return { summary, sources: items.map(i => i.url), items, channel: channels.join("+") };
}

/** PDF 资源模式：研究材料完全来自用户上传的书，不再搜索/爬取网页 */
export async function researchResource(env: Env, resourceId: string): Promise<ResearchResult> {
  const row = await getResource(env, resourceId);
  if (!row) throw new Error("PDF 资源不存在或已被清理");
  let pages: { page: number; text: string }[] = [];
  try { pages = JSON.parse(row.pages_json) as typeof pages; } catch { throw new Error("PDF 资源文本已损坏"); }
  if (!pages.length) throw new Error("PDF 资源没有可生成的页面文本");
  const items = pages.map(p => ({
    title: `${row.title} · 第 ${p.page} 页`,
    url: `pdf://${row.id}#page=${p.page}`,
    text: String(p.text ?? "").slice(0, 20000),
    page: p.page
  })).filter(i => i.text.trim().length > 0);
  if (!items.length) throw new Error("PDF 未提取到任何文字（扫描版需先 OCR）");
  return {
    summary: items.map(i => `【${i.title}】${i.text}`).join("\n"),
    sources: items.map(i => i.url),
    items,
    channel: `pdf-resource:${row.file_name ?? row.title} · ${pages.length} 页`,
    resourceTitle: row.title,
    pageCount: pages.length
  };
}
