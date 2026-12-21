import type { TopicDSL, Chapter, ChapterProps, Mode } from "./types";
import { COMPONENT_META } from "./component-meta";
import { normalizeTopic } from "./normalize";

export function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
}

const svgOpen = (w = 720, h = 260) => `<svg class="viz" viewBox="0 0 ${w} ${h}" role="img" aria-label="知识可视化图">`;

function circleLayout(nodes: { id: string; label: string }[], w = 720, h = 260) {
  const cx = w / 2, cy = h / 2, r = Math.min(w, h) * 0.34;
  return nodes.map((n, i) => {
    const a = (i / Math.max(nodes.length, 1)) * Math.PI * 2 - Math.PI / 2;
    return { ...n, x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
  });
}

function renderConceptGraph(c: Chapter): string {
  const p = c.props;
  const nodes = circleLayout(p.nodes ?? []);
  const pos = new Map(nodes.map(n => [n.id, n]));
  const edges = (p.edges ?? []).map(e => {
    const a = pos.get(e.from), b = pos.get(e.to);
    if (!a || !b) return "";
    return `<line class="viz-edge" x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}"/>` +
      (e.label ? `<text class="viz-edge-label" x="${(a.x + b.x) / 2}" y="${(a.y + b.y) / 2 - 6}">${esc(e.label)}</text>` : "");
  }).join("");
  const dots = nodes.map(n => `
    <g class="viz-node" data-node-id="${esc(n.id)}" tabindex="0" role="button" aria-label="${esc(n.label)}">
      <circle cx="${n.x}" cy="${n.y}" r="30"/>
      <text x="${n.x}" y="${n.y + 4}">${esc(n.label.slice(0, 6))}</text>
    </g>`).join("");
  const details = (p.nodes ?? []).map(n => `<div class="node-detail" data-detail-for="${esc(n.id)}" hidden><b>${esc(n.label)}</b><p>${esc(n.desc ?? "")}</p></div>`).join("");
  return `<div class="comp" data-component="concept-graph">${svgOpen()}${edges}${dots}</svg>
    <div class="comp-legend">点击节点展开释义 · 按组高亮</div>${details}${analogy(p)}</div>`;
}

function renderTopology(c: Chapter): string {
  const p = c.props;
  const nodes = p.nodes ?? [];
  const cols = Math.min(6, Math.max(2, Math.ceil(Math.sqrt(nodes.length))));
  const cw = 720 / cols, rows = Math.ceil(nodes.length / cols), ch = 260 / Math.max(rows, 1);
  const boxes = nodes.map((n, i) => {
    const x = (i % cols) * cw + 10, y = Math.floor(i / cols) * ch + 12;
    return `<g class="viz-box" data-node-id="${esc(n.id)}" tabindex="0" role="button" aria-label="${esc(n.label)}">
      <rect x="${x}" y="${y}" width="${cw - 20}" height="${ch - 24}" rx="8"/>
      <text x="${x + (cw - 20) / 2}" y="${y + (ch - 24) / 2 + 4}">${esc(n.label.slice(0, 10))}</text>
    </g>`;
  }).join("");
  const edges = (p.edges ?? []).slice(0, 24).map((e, i) => `<line class="viz-edge flow" style="--i:${i}" x1="0" y1="${30 + i * 9}" x2="720" y2="${30 + i * 9}"/>`).join("");
  const details = nodes.map(n => `<div class="node-detail" data-detail-for="${esc(n.id)}" hidden><b>${esc(n.label)}</b><p>${esc(n.desc ?? "")}</p></div>`).join("");
  const list = nodes.map(n => `<div class="viz-list-item" data-node-id="${esc(n.id)}" tabindex="0" role="button"><b>${esc(n.label)}</b><span>${esc(n.desc ?? "")}</span></div>`).join("");
  const params = p.params?.length ? renderParams(c.props) : "";
  return `<div class="comp" data-component="topology">${svgOpen()}${edges}${boxes}</svg>
    <div class="viz-list" data-view-list hidden>${list}</div>
    <div class="comp-actions"><button type="button" class="mini" data-view-toggle>切换视图</button></div>
    <div class="comp-legend">点节点看状态 · 拖参数实时重绘 · 切换视图</div>${details}${params}${analogy(p)}</div>`;
}

function renderParams(p: ChapterProps): string {
  const bars = (p.params ?? []).map((q, i) => `<div class="param-bar" data-param-bar="${i}" style="height:${Math.max(8, (q.value / Math.max(q.max, 1)) * 100)}%"></div>`).join("");
  const inputs = (p.params ?? []).map((q, i) => `<label class="param"><span>${esc(q.label)}</span>
      <input type="range" data-param="${i}" min="${q.min}" max="${q.max}" value="${q.value}" data-unit="${esc(q.unit ?? "")}">
      <output data-param-out="${i}">${q.value}${esc(q.unit ?? "")}</output></label>`).join("");
  return `<div class="param-panel" data-panel><div class="param-bars">${bars}</div><div class="param-inputs">${inputs}</div>
    <button type="button" class="mini" data-reset-params>重置对比</button></div>`;
}

function renderParameterPanel(c: Chapter): string {
  return `<div class="comp" data-component="parameter-panel">${renderParams(c.props)}
    <div class="comp-legend">拖动滑块观察联动图形实时重绘</div>${analogy(c.props)}</div>`;
}

function renderStateMachine(c: Chapter): string {
  const p = c.props, states = p.states ?? [];
  const pos = circleLayout(states);
  const map = new Map(pos.map(s => [s.id, s]));
  const arcs = (p.transitions ?? []).map((tr, i) => {
    const a = map.get(tr.from), b = map.get(tr.to);
    if (!a || !b) return "";
    return `<path class="viz-arc" d="M${a.x},${a.y} Q${(a.x + b.x) / 2},${(a.y + b.y) / 2 - 46 - i * 6} ${b.x},${b.y}"/>
      <text class="viz-edge-label" x="${(a.x + b.x) / 2}" y="${(a.y + b.y) / 2 - 24 - i * 3}">${esc(tr.event.slice(0, 8))}</text>`;
  }).join("");
  const dots = pos.map(s => `<g class="viz-state" data-state="${esc(s.id)}"><circle cx="${s.x}" cy="${s.y}" r="34"/><text x="${s.x}" y="${s.y + 4}">${esc(s.label.slice(0, 6))}</text></g>`).join("");
  const buttons = (p.transitions ?? []).map((tr, i) => `<button type="button" class="mini" data-fire="${i}" data-from="${esc(tr.from)}" data-to="${esc(tr.to)}">${esc(tr.event)}</button>`).join("");
  return `<div class="comp" data-component="state-machine">${svgOpen()}${arcs}${dots}</svg>
    <div class="comp-actions">${buttons}<button type="button" class="mini ghost" data-state-back>回退上一步</button></div>
    <div class="state-now" data-state-now>当前状态：${esc(states[0]?.label ?? "—")}</div>${analogy(p)}</div>`;
}

function renderTimeline(c: Chapter): string {
  const p = c.props, events = p.events ?? [];
  const step = events.length > 1 ? 660 / (events.length - 1) : 660;
  const dots = events.map((e, i) => `<g class="viz-event" data-event="${i}" tabindex="0" role="button">
      <circle cx="${30 + i * step}" cy="130" r="12"/>
      <text x="${30 + i * step}" y="165">${esc(e.label.slice(0, 8))}</text>
      <text class="viz-time" x="${30 + i * step}" y="105">${esc(e.at)}</text></g>`).join("");
  const panels = events.map((e, i) => `<div class="event-detail" data-event-detail="${i}" ${i === 0 ? "" : "hidden"}><b>${esc(e.label)}</b><p>${esc(e.desc ?? "")}</p></div>`).join("");
  return `<div class="comp" data-component="timeline">${svgOpen()}<line class="viz-axis" x1="20" y1="130" x2="700" y2="130"/>${dots}</svg>
    <div class="comp-actions"><button type="button" class="mini" data-timeline-play>逐帧播放</button></div>${panels}${analogy(p)}</div>`;
}

function renderCompareMatrix(c: Chapter): string {
  const p = c.props, cols = p.columns ?? [], rows = p.rows ?? [];
  const head = cols.map((x, i) => `<th data-col="${i}" class="${i === 0 ? "active" : ""}">${esc(x)}</th>`).join("");
  const body = rows.map(r => `<tr><th>${esc(r.label)}</th>${r.cells.map((cell, i) => `<td data-col="${i}" class="${i === 0 ? "active" : ""}" tabindex="0">${esc(cell)}</td>`).join("")}</tr>`).join("");
  const toggles = cols.map((x, i) => `<button type="button" class="mini ${i === 0 ? "primary" : ""}" data-col-switch="${i}">${esc(x)}</button>`).join("");
  return `<div class="comp" data-component="compare-matrix"><div class="comp-actions">${toggles}</div>
    <table class="matrix"><thead><tr><th></th>${head}</tr></thead><tbody>${body}</tbody></table>
    <div class="comp-legend">切换方案列 · 点单元格展开释义</div>${analogy(p)}</div>`;
}

function renderStepDemo(c: Chapter): string {
  const p = c.props, steps = p.steps ?? [];
  const bar = steps.map((s, i) => `<button type="button" class="step-dot ${i === 0 ? "active" : ""}" data-step="${i}">${i + 1}. ${esc(s.label.slice(0, 10))}</button>`).join("");
  const panels = steps.map((s, i) => `<div class="step-panel" data-step-panel="${i}" ${i === 0 ? "" : "hidden"}><p>${esc(s.text)}</p></div>`).join("");
  const code = (p.code ?? steps.find(s => s.code)?.code ?? "").split("\n").map((l, i) => `<span class="code-line" data-code-line="${i}">${esc(l)}</span>`).join("\n");
  return `<div class="comp" data-component="step-demo"><div class="step-bar">${bar}</div>
    <pre class="code"><code>${code}</code></pre>
    <div class="comp-actions"><button type="button" class="mini" data-step-prev>上一步</button><button type="button" class="mini" data-step-next>下一步</button><button type="button" class="mini primary" data-step-play>自动播放</button></div>
    ${panels}${analogy(p)}</div>`;
}

function renderCoverCard(c: Chapter): string {
  const p = c.props;
  return `<div class="comp cover" data-component="cover-card">
    ${svgOpen(720, 260)}<defs><linearGradient id="cg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff5b6e"/><stop offset="1" stop-color="#ffb35c"/></linearGradient></defs>
      <rect x="0" y="0" width="720" height="260" fill="url(#cg)" rx="18"/><circle cx="580" cy="70" r="90" fill="#fff" opacity=".14"/><circle cx="120" cy="220" r="120" fill="#fff" opacity=".1"/></svg>
    <div class="cover-body"><span class="kicker">${esc(p.kicker ?? "知识卡片")}</span><h3>${esc(c.title)}</h3>
      <p>${esc(p.takeaway ?? c.script)}</p>
      <ul>${(p.bullets ?? []).map(b => `<li>${esc(b)}</li>`).join("")}</ul></div>
    <div class="comp-actions"><button type="button" class="mini" data-cover-flip>翻面</button><button type="button" class="mini" data-points-toggle>要点展开</button></div></div>`;
}

function renderQaCard(c: Chapter): string {
  const p = c.props;
  return `<div class="comp qa" data-component="qa-card"><div class="q">${esc(p.question ?? c.title)}</div>
    <div class="a"><b>答：</b>${esc(p.answer ?? c.script)}</div>
    <div class="comp-actions"><button type="button" class="mini" data-args-toggle>展开论据</button><button type="button" class="mini" data-counter-toggle>切换反例</button></div>
    <div class="args" data-args hidden>${(p.bullets ?? []).map(b => `<div class="arg">${esc(b)}</div>`).join("")}</div>
    <div class="counter" data-counter hidden>${esc(p.analogy ?? "反例/边界条件：换一个角度看，结论未必成立。")}</div></div>`;
}

function renderNarrative(c: Chapter): string {
  const p = c.props;
  return `<div class="comp narrative" data-component="narrative-block">
    <div class="narr-text">${(p.paragraphs ?? [c.script]).map((x, i) => `<p data-para="${i}">${esc(x)}</p>`).join("")}</div>
    <div class="narr-rail">${(p.events ?? []).map((e, i) => `<div class="rail-item" data-rail="${i}"><b>${esc(e.at)}</b> ${esc(e.label)}</div>`).join("")}</div>
    <button type="button" class="mini" data-footnote-toggle>展开注脚</button>
    <div class="footnote" data-footnote hidden>${esc(p.analogy ?? "注脚：本段结论的适用边界与常见误解。")}</div></div>`;
}

function renderReadme(c: Chapter): string {
  const p = c.props;
  return `<div class="comp readme" data-component="readme-block">
    <div class="badges"><span class="badge">DOC</span><span class="badge">${esc(p.kicker ?? "NOTE")}</span><span class="badge">v1.0</span></div>
    <ul class="readme-list">${(p.bullets ?? []).map(b => `<li>${esc(b)}</li>`).join("")}</ul>
    <button type="button" class="mini" data-code-toggle>代码折叠/展开</button>
    <pre class="code" data-code-box><code>${esc(p.code ?? "// 示例：见下方分步演示器")}</code></pre></div>`;
}

function analogy(p: ChapterProps): string {
  return p.analogy ? `<div class="analogy">💡 形象化：${esc(p.analogy)}</div>` : "";
}

/** 构建期把组件渲染为静态 HTML + 内联 SVG：图文并茂、可抓取、断网可读 */
export function renderComponent(c: Chapter): string {
  switch (c.component) {
    case "concept-graph": return renderConceptGraph(c);
    case "topology": return renderTopology(c);
    case "parameter-panel": return renderParameterPanel(c);
    case "state-machine": return renderStateMachine(c);
    case "timeline": return renderTimeline(c);
    case "compare-matrix": return renderCompareMatrix(c);
    case "step-demo": return renderStepDemo(c);
    case "cover-card": return renderCoverCard(c);
    case "qa-card": return renderQaCard(c);
    case "narrative-block": return renderNarrative(c);
    case "readme-block": return renderReadme(c);
    default: return `<div class="comp">${esc(c.script)}</div>`;
  }
}

function chapterHTML(c: Chapter, i: number): string {
  const meta = COMPONENT_META[c.component];
  const sources = (c.sources ?? []).map(s => `<a href="${esc(s)}" target="_blank" rel="noopener noreferrer">${esc(URLSafe(s))}</a>`).join("");
  return `<section class="chapter" id="ch-${esc(c.id)}" data-chapter-id="${esc(c.id)}" data-component="${esc(c.component)}"
      data-interactions="${esc((meta?.interactions ?? []).join("|"))}" data-script="${esc(c.script)}">
    <div class="ch-head"><span class="ch-no">${String(i + 1).padStart(2, "0")}</span>
      <div><h2>${esc(c.title)}</h2><span class="ch-tag">${esc(meta?.label ?? c.component)} · ${esc((meta?.interactions ?? []).join(" / "))}</span></div>
      <button type="button" class="mini ghost" data-mark="${esc(c.id)}" title="录制时打章节标记">打点</button></div>
    ${renderComponent(c)}
    <details class="script"><summary>讲稿锚点（录制时展开对照）</summary><p>${esc(c.script)}</p></details>
    ${sources ? `<div class="sources">来源：${sources}</div>` : ""}
  </section>`;
}

function URLSafe(s: string): string {
  try { return new URL(s).hostname + new URL(s).pathname.slice(0, 30); } catch { return s.slice(0, 40); }
}

const LAYOUT_LABEL: Record<Mode, string> = {
  xhs: "卡片流", zhihu: "问答流", wechat: "长文叙事", github: "README"
};

export function renderTopicHTML(topic: TopicDSL): string {
  topic = normalizeTopic(topic);
  const toc = topic.chapters.map((c, i) => `<a href="#ch-${esc(c.id)}" data-toc="${esc(c.id)}"><span>${String(i + 1).padStart(2, "0")}</span>${esc(c.title)}</a>`).join("");
  const chapters = topic.chapters.map(chapterHTML).join("\n");
  const sources = [...new Set(topic.chapters.flatMap(c => c.sources ?? []))];
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(topic.title)} · 知识即网站</title>
<meta name="description" content="${esc(topic.summary.slice(0, 150))}">
<link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/style.css">
<script defer src="/app.js"></script></head>
<body data-page="topic" data-mode="${esc(topic.mode)}" data-slug="${esc(topic.slug)}">
<header class="topbar"><a class="brand" href="/">◈ 知识即网站</a>
  <span class="mode-badge">${esc(LAYOUT_LABEL[topic.mode])}模式</span>
  <nav><a href="/">主题库</a><a href="/agent">投喂主题</a></nav>
  <button type="button" class="btn primary" id="rec-toggle">🎥 开始录制</button></header>
<div class="topic-hero"><div class="hero-inner">
  <div class="hero-kicker">KNOWLEDGE AS A WEBSITE · ${esc(topic.mode.toUpperCase())}</div>
  <h1>${esc(topic.title)}</h1><p class="summary">${esc(topic.summary)}</p>
  <div class="tags">${topic.tags.map(t => `<span>${esc(t)}</span>`).join("")}</div>
  <div class="meta">${topic.chapters.length} 章节 · ${esc(topic.model_id)} · ${esc(LAYOUT_LABEL[topic.mode])} · 构建期静态生成</div>
</div></div>
<div class="layout layout-${esc(topic.mode)}">
  <aside class="toc"><div class="toc-title">目录 / 章节打点</div>${toc}
    <div class="toc-hint">点击章节或录制时按「打点」，成片自动带章节时间戳</div></aside>
  <main class="chapters">${chapters}
    <section class="refs"><h2>参考与来源</h2><ol>${sources.map(s => `<li><a href="${esc(s)}" target="_blank" rel="noopener noreferrer">${esc(s)}</a></li>`).join("")}</ol>
      <p class="gen">本页由夜间 Agent 产线生成并自动 commit 部署；生成模型 ${esc(topic.model_id)}；模板 ${esc(topic.mode)}。</p></section>
  </main></div>
<div id="rec-root"></div>
</body></html>`;
}
