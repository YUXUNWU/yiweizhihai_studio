import { initRecorder } from "./recorder";

type Mode = "xhs" | "zhihu" | "wechat" | "github";
const KEY = "studio-key";
const app = document.getElementById("app")!;

function key(): string { return localStorage.getItem(KEY) ?? ""; }
function api(path: string, opts: RequestInit = {}): Promise<Response> {
  return fetch(path, {
    ...opts,
    headers: { "Content-Type": "application/json", "X-Studio-Key": key(), ...(opts.headers ?? {}) }
  });
}
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const MODE_LABEL: Record<string, string> = { xhs: "小红书模式", zhihu: "知乎模式", wechat: "微信公众号模式", github: "GitHub 模式" };

async function getJson<T>(u: string): Promise<T | null> {
  try {
    const r = await fetch(u, { headers: { "X-Studio-Key": key() } });
    return r.ok ? await r.json() as T : null;
  } catch { return null; }
}

/* ---------------- 首页 ---------------- */
async function renderHome() {
  const [index, dbTopics, status] = await Promise.all([
    getJson<{ topics: { slug: string; title: string; mode: Mode; model_id: string; chapters: number }[] }>("/topics.json"),
    getJson<{ topics: { slug: string; title: string; mode: Mode; model_id: string; chapters: number }[] }>("/api/topics"),
    key() ? getJson<any>("/api/agent/status") : Promise.resolve(null)
  ]);
  const map = new Map<string, { slug: string; title: string; mode: Mode; model_id: string; chapters: number }>();
  for (const t of index?.topics ?? []) map.set(t.slug, t);
  for (const t of dbTopics?.topics ?? []) map.set(t.slug, { ...map.get(t.slug), ...t });
  const topics = [...map.values()];
  const aiRemaining = typeof status?.ai_remaining === "number" ? status.ai_remaining : null;
  const remaining = aiRemaining != null ? aiRemaining.toLocaleString() : "—";
  const remainingLabel = aiRemaining != null
    ? `今日剩余 Neurons（CF 实测${status?.quota_paused ? " · 队列已暂停" : ""}）`
    : "今日剩余 Neurons（未配置 CF 用量查询）";

  app.innerHTML = `
  <div class="hero"><div class="kicker">KNOWLEDGE AS A WEBSITE</div>
    <h1>知识即网站，网站即视频脚本</h1>
    <p>输入一个主题 → 夜里 AI 自动搜索、研究、写成可视化知识页并 commit 部署 → 白天打开网站，边点边讲、录下整个屏幕与右下角摄像头 → 成片直接存到你自己的电脑。</p>
  </div>
  <div class="stat-row">
    <div class="stat"><b>${topics.length}</b><span>已上线知识主题</span></div>
    <div class="stat"><b>${remaining}</b><span>${remainingLabel}</span></div>
    <div class="stat"><b>${status?.queue?.filter((q: any) => q.status === "queued" || q.status === "quota_paused").length ?? "—"}</b><span>队列待办</span></div>
    <div class="stat"><b>4</b><span>知识模板范式</span></div>
  </div>
  <div class="section-title"><h2>主题库</h2><span>构建期静态生成 · 点开即可操作演示与录制</span></div>
  <div class="grid">${topics.length ? topics.map(t => `
    <a class="card" href="/t/${esc(t.slug)}/">
      <span class="pill">${esc(MODE_LABEL[t.mode] ?? t.mode)}</span>
      <h3>${esc(t.title)}</h3>
      <p>${t.chapters} 个可交互章节 · SVG 可视化 · 讲稿锚点</p>
      <div class="meta">${esc(t.model_id)} · /t/${esc(t.slug)}/</div>
    </a>`).join("") : `<div class="empty">还没有主题。去「投喂主题」提交第一个，夜间产线会自动生成部署。</div>`}</div>
  <div class="section-title"><h2>产线怎么跑</h2><span>全 Cloudflare 免费层</span></div>
  <div class="grid">
    <div class="card"><h3>① 投喂</h3><p>必填主题 + Free 白名单模型 + 4 选 1 模板，可一次投一批进 D1 持久队列。</p></div>
    <div class="card"><h3>② 夜里自动造</h3><p>Cron 唤醒调度器，按额度账本一个个跑 Workflow：搜索 → 研究 → 生成 → 质检 → commit。</p></div>
    <div class="card"><h3>③ 自动部署</h3><p>GitHub commit 触发 Workers Builds 重新构建静态页；额度用完暂停，次日夜里继续。</p></div>
    <div class="card"><h3>④ 录制变现</h3><p>打开主题页边操作边讲解，录整个标签页 + 摄像头，MP4 与章节时间戳直接落本地目录。</p></div>
  </div>`;
}

/* ---------------- 投喂台 ---------------- */
import * as pdfjsLib from "pdfjs-dist/build/pdf.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";

let selectedMode: Mode = "github";
let agentPoll: number | null = null;
let justSubmitted: any = null;
let refreshingQueue = false;
const retryChoice: Record<string, string> = {};
const STAGE_LABEL: Record<string, string> = {
  queued: "排队中", research: "研究资料", generate: "AI 生成 / 修订", validate: "质检",
  commit: "GitHub 提交", deploy: "Workers Builds 部署", error: "失败", failed: "失败（可重试）", published: "已上线"
};

async function renderAgent() {
  if (agentPoll !== null) { clearInterval(agentPoll); agentPoll = null; }
  const models = await getJson<any>("/api/models");
  const tpl = await getJson<any>("/api/templates");
  const modelsList = (models?.models ?? []).filter((m: any) => !m.retired && !models?.excluded?.includes(m.id));
  const modes = tpl?.modes ?? [];

  app.innerHTML = `
  <div class="hero" style="padding:26px 30px"><div class="kicker">AGENT CONSOLE</div><h1 style="font-size:26px">投喂一个知识主题</h1>
    <p>三项必填：主题、AI 大模型（CF 免费范畴）、模板（4 选 1）。夜间按额度顺序自动生成部署；也可指定立即生成。</p></div>
  ${key() ? "" : `<div class="notice" style="margin-top:18px">还没设置管理密钥：点右上角「⚙ 设置」填入，否则提交会被拒绝（唯一用户保护）。</div>`}
  <div class="form-wrap">
    <div class="panel">
      <h2>新建生成任务</h2><p class="hint">一次可提交多个主题，队列按提交顺序串行生成</p>
      <div class="field"><label>知识主题 <span class="sub">必填</span></label>
        <input type="text" id="f-title" placeholder="例如：Raft 共识算法 / Redis 持久化 / 从零理解 Transformer"></div>
      <div class="field"><label>资料来源 <span class="sub">搜索爬取或整本 PDF</span></label>
        <select id="f-source"><option value="search">搜索 + 公开抓取（默认）</option><option value="resource">上传 PDF 书（整本可视化）</option></select>
        <div id="pdf-field" hidden style="margin-top:8px">
          <input type="file" id="f-pdf" accept="application/pdf,.pdf">
          <div class="hint" id="pdf-hint" style="margin-top:6px">PDF 在浏览器本地逐页提取文字；服务端只接收每页文本，不上传原始文件。扫描版需先 OCR。</div>
        </div></div>
      <div class="field"><label>AI 大模型 <span class="sub">必填 · CF 免费范畴内均可选</span></label>
        <select id="f-model">${modelsList.map((m: any) => `<option value="${esc(m.id)}" ${m.id === models?.first_topic_model ? "selected" : ""}>${esc(m.label)} · ${esc(m.tier)} · ${esc(m.recommended)}</option>`).join("")}</select>
        <div class="hint" id="model-hint" style="margin-top:6px">选择后显示预计 Neurons 消耗</div></div>
      <div class="field"><label>知识模板 <span class="sub">必填 · 4 选 1</span></label>
        <div class="mode-cards">${modes.map((m: any) => `<button type="button" class="mode-card ${m.id === selectedMode ? "active" : ""}" data-mode="${esc(m.id)}"><b>${esc(m.label)}</b><span>${esc(m.tagline)}</span><span>${esc(m.platforms.join(" / "))}</span></button>`).join("")}</div></div>
      <div class="field"><label>生成档位与时机</label>
        <div class="checks">
          <label><select id="f-depth"><option value="deep">深档（章节更多）</option><option value="fast">快档</option></select></label>
          <label><select id="f-priority"><option value="night">夜间队列</option><option value="now">立即生成</option></select></label>
          <label><input type="checkbox" id="f-cover"> 小红书封面卡用 AI 生图（默认关，省额度）</label>
        </div>
        <div class="hint" id="priority-hint" style="margin-top:8px"></div></div>
      <div class="err" id="f-err"></div>
      <button type="button" class="btn primary" id="f-submit">提交到队列</button>
      <button type="button" class="btn" id="f-night" style="margin-left:8px">手动触发夜间批次</button>
    </div>
    <div>
      <div class="panel"><h2>今日额度</h2><p class="hint">1 万 Neurons/天，00:00 UTC 重置（北京 08:00）</p>
        <div class="quota-bar"><i id="q-bar" style="width:0%"></i></div>
        <div id="q-text" style="font-size:12px;color:var(--muted)">读取中…</div></div>
      <div class="panel" style="margin-top:16px"><h2>队列</h2><p class="hint">额度用完暂停，次日夜里自动继续</p>
        <div class="queue-list" id="q-list"></div></div>
      <div class="panel" style="margin-top:16px"><h2>实时执行过程</h2>
        <div id="live-progress" class="live-progress">当前无执行中的任务</div>
        <div id="live-log" class="live-log"></div></div>
    </div></div>`;

  const titleEl = document.getElementById("f-title") as HTMLInputElement;
  const sourceEl = document.getElementById("f-source") as unknown as HTMLSelectElement;
  const pdfField = document.getElementById("pdf-field")!;
  const pdfEl = document.getElementById("f-pdf") as HTMLInputElement;
  const pdfHint = document.getElementById("pdf-hint")!;
  const modelEl = document.getElementById("f-model") as unknown as HTMLSelectElement;
  const depthEl = document.getElementById("f-depth") as unknown as HTMLSelectElement;
  const priorityEl = document.getElementById("f-priority") as unknown as HTMLSelectElement;
  const errEl = document.getElementById("f-err")!;
  let lastRunning = false;

  sourceEl.onchange = () => { pdfField.hidden = sourceEl.value !== "resource"; };
  const extractPdf = async (file: File) => {
    const data = new Uint8Array(await file.arrayBuffer());
    const pdf = await pdfjsLib.getDocument({ data }).promise;
    const pages: { page: number; text: string }[] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      const text = content.items.map((it: any) => String(it.str ?? "")).join(" ").replace(/\s+/g, " ").trim();
      if (text) pages.push({ page: i, text: text.slice(0, 20000) });
    }
    await pdf.destroy();
    return { pages, numPages: pdf.numPages };
  };

  (app.querySelectorAll("[data-mode]") as unknown as HTMLButtonElement[]).forEach(b => b.onclick = () => {
    selectedMode = b.dataset.mode as Mode;
    app.querySelectorAll("[data-mode]").forEach(x => x.classList.toggle("active", (x as HTMLElement).dataset.mode === selectedMode));
    updateBudget();
  });
  const updateBudget = async () => {
    const m = modelsList.find((x: any) => x.id === modelEl.value);
    const est = await getJson<{ est: number }>(`/api/agent/estimate?model=${encodeURIComponent(modelEl.value)}&depth=${depthEl.value}&mode=${selectedMode}`);
    document.getElementById("model-hint")!.textContent =
      `${m?.label ?? ""} · ${m?.strength ?? ""}${est?.est ? ` · 预计 ${est.est} Neurons` : " · 预算由调度器按模型/档位/模板联动计算"}`;
  };
  modelEl.onchange = updateBudget; depthEl.onchange = updateBudget;
  await updateBudget();

  const updatePriorityHint = () => {
    const hint = document.getElementById("priority-hint");
    if (!hint) return;
    hint.textContent = priorityEl.value !== "now"
      ? "夜间队列：任务按提交顺序排队，由夜间 Cron 自动启动。"
      : lastRunning
        ? "当前有任务生成中：该主题会先入队并置顶，当前任务完成后会立即优先生成。"
        : "当前空闲：提交后会立即启动（仍先入队，排在最优先位置）。";
  };
  priorityEl.onchange = updatePriorityHint;
  updatePriorityHint();

  const qListEl = document.getElementById("q-list")!;
  qListEl.addEventListener("change", (e) => {
    const sel = (e.target as HTMLElement).closest("select[data-retry-model]") as HTMLSelectElement | null;
    if (sel?.dataset.retryModel) retryChoice[sel.dataset.retryModel] = sel.value;
  });
  qListEl.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;
    const moveBtn = target.closest("[data-move]") as HTMLElement | null;
    if (moveBtn) {
      const id = moveBtn.dataset.moveId!;
      const direction = moveBtn.dataset.move as "up" | "down";
      moveBtn.setAttribute("disabled", "true");
      try {
        const r = await api(`/api/agent/topics/${encodeURIComponent(id)}/move`, {
          method: "POST", body: JSON.stringify({ direction })
        });
        const d = await r.json() as any;
        if (!r.ok) { errEl.style.color = "var(--bad)"; errEl.textContent = d.error ?? "调整顺序失败"; return; }
        errEl.style.color = "var(--good)";
        errEl.textContent = `已${direction === "up" ? "上移" : "下移"}一位`;
        setTimeout(() => { errEl.textContent = ""; errEl.style.color = "var(--bad)"; }, 5000);
        await refreshQueue(true);
      } finally { moveBtn.removeAttribute("disabled"); }
      return;
    }
    const btn = target.closest("[data-retry]") as HTMLElement | null;
    if (!btn) return;
    const id = btn.dataset.retry!;
    const sel = qListEl.querySelector(`select[data-retry-model="${CSS.escape(id)}"]`) as HTMLSelectElement | null;
    const modelId = retryChoice[id] || sel?.value;
    if (!modelId) { errEl.style.color = "var(--bad)"; errEl.textContent = "请先选择一个可用模型"; return; }
    btn.setAttribute("disabled", "true");
    try {
      const r = await api(`/api/agent/topics/${encodeURIComponent(id)}/retry`, {
        method: "POST", body: JSON.stringify({ model_id: modelId })
      });
      const d = await r.json() as any;
      if (!r.ok) { errEl.style.color = "var(--bad)"; errEl.textContent = d.error ?? "重试失败"; return; }
      delete retryChoice[id];
      errEl.style.color = "var(--good)";
      errEl.textContent = `已改为 ${modelId} 并重新入队${d.busy ? "（当前任务完成后优先生成）" : ""}`;
      setTimeout(() => { errEl.textContent = ""; errEl.style.color = "var(--bad)"; }, 5000);
      await refreshQueue(true);
    } finally { btn.removeAttribute("disabled"); }
  });

  document.getElementById("f-submit")!.onclick = async () => {
    errEl.style.color = "var(--bad)";
    errEl.textContent = "";
    const title = titleEl.value.trim();
    if (title.length < 2) { errEl.textContent = "必须输入知识主题"; return; }
    const sourceType = sourceEl.value;
    let resourceId: string | undefined;
    if (sourceType === "resource") {
      const file = pdfEl.files?.[0];
      if (!file) { errEl.textContent = "请选择一个 PDF 文件"; return; }
      try {
        pdfHint.textContent = `正在本地提取《${file.name}》文字…`;
        const { pages, numPages } = await extractPdf(file);
        if (!pages.length) { errEl.textContent = "PDF 未提取到文字：扫描版请先 OCR"; return; }
        const ur = await api("/api/agent/resources", { method: "POST", body: JSON.stringify({
          title, file_name: file.name, pages
        }) });
        const ud = await ur.json() as any;
        if (!ur.ok) { errEl.textContent = ud.error ?? "资源上传失败"; return; }
        resourceId = ud.id;
        pdfHint.textContent = `已提取 ${ud.page_count}/${numPages} 页文字（${ud.chars} 字符），生成时逐页覆盖`;
      } catch (e) {
        errEl.textContent = `PDF 解析失败：${String(e)}`;
        pdfHint.textContent = "请选择可复制文字的 PDF；扫描版需先 OCR";
        return;
      }
    }
    const r = await api("/api/agent/topics", { method: "POST", body: JSON.stringify({
      title, model_id: modelEl.value, mode: selectedMode, depth: depthEl.value,
      priority: priorityEl.value,
      cover_ai_image: (document.getElementById("f-cover") as HTMLInputElement).checked,
      source_type: sourceType, resource_id: resourceId
    }) });
    const d = await r.json() as any;
    if (!r.ok) { errEl.textContent = d.error ?? "提交失败"; return; }
    titleEl.value = "";
    errEl.style.color = "var(--good)";
    errEl.textContent = `已入队：${d.title}（${d.slug}，预计 ${d.est_neurons} Neurons）${d.busy ? " · 当前有任务执行中，完成后优先生成" : ""}`;
    setTimeout(() => { errEl.textContent = ""; errEl.style.color = "var(--bad)"; }, 5000);
    justSubmitted = { ...d, status: d.status ?? "queued", used_neurons: d.used_neurons ?? 0,
      run_id: d.run_id ?? null, attempts: d.attempts ?? 0, error: null,
      created_at: d.created_at ?? Date.now(), updated_at: d.updated_at ?? Date.now() };
    setTimeout(() => { if (justSubmitted?.id === d.id) justSubmitted = null; }, 30000);
    await refreshQueue();
  };
  document.getElementById("f-night")!.onclick = async () => {
    const r = await api("/api/agent/night", { method: "POST" });
    errEl.textContent = `夜间批次：${JSON.stringify(await r.json())}`;
    await refreshQueue();
  };
  const refreshQueue = async (force = false) => {
    const qText = document.getElementById("q-text")!;
    const qList = document.getElementById("q-list")!;
    const qBar = document.getElementById("q-bar") as HTMLElement;
    if (!key()) { qText.textContent = "设置密钥后可见额度与队列"; return; }
    if (!force && qList.contains(document.activeElement)) return; // 用户正在选模型时不重绘，避免下拉被重置
    if (refreshingQueue) return;
    refreshingQueue = true;
    try {
      const s = await getJson<any>("/api/agent/queue");
      if (!s) { qText.textContent = "读取失败（密钥是否有效？）"; return; }
      lastRunning = !!s.running;
      updatePriorityHint();
      const progress: any[] = s.progress ?? [];
      const active = lastRunning ? (progress.find((p: any) => p.stage !== "published") ?? progress[0]) : null;
      const live = active ? Number(active.neurons ?? 0) : 0;
      const hasAi = typeof s.ai_used === "number";
      const apiUsed = hasAi ? Number(s.ai_used) : 0;
      const used = hasAi ? apiUsed : Number(s.actual ?? 0) + live;
      const barUsed = Math.max(hasAi ? apiUsed : Number(s.estimated ?? 0), hasAi ? 0 : used);
      qBar.style.width = `${Math.min(100, Math.round((barUsed / Math.max(Number(s.free ?? 1), 1)) * 100))}%`;
      qText.textContent = hasAi
        ? `${s.day} · CF 实测已用 ${Math.round(apiUsed)} / 免费 ${s.free} Neurons · 剩余约 ${Math.max(0, Math.round(Number(s.free ?? 0) - apiUsed))}（可能有延迟）${live ? ` · 进行中约 ${live}` : ""}${s.quota_paused ? " · 队列已暂停" : ""}`
        : `${s.day} · 未配置 CF 用量查询（内部排产预算 ${s.estimated}）${live ? ` · 进行中约 ${live}` : ""}${s.quota_paused ? " · 队列已暂停" : ""}`;

      const rows: any[] = [...(s.queue ?? [])];
      if (justSubmitted && !rows.some((x: any) => x.id === justSubmitted.id)) rows.unshift(justSubmitted);
      qList.innerHTML = rows.length ? rows.map((q: any, idx: number) => {
        const pr = q.run_id ? progress.find((p: any) => p.run_id === q.run_id) : null;
        const canRetry = ["failed", "queued", "quota_paused"].includes(q.status);
        const known = modelsList.some((m: any) => m.id === q.model_id);
        const chosen = retryChoice[q.id] ?? (known ? q.model_id : "");
        const options = (known || chosen ? "" : `<option value="" disabled selected>${esc(q.model_id)}（已退役/不可用）</option>`)
          + modelsList.map((m: any) => `<option value="${esc(m.id)}" ${m.id === chosen ? "selected" : ""}>${esc(m.label)} · ${esc(m.tier)}</option>`).join("");
        const retry = canRetry ? `<div class="retry-row"><select data-retry-model="${esc(q.id)}">${options}</select>
          <button type="button" class="mini" data-retry="${esc(q.id)}">改模型重试</button></div>` : "";
        const canMove = ["queued", "failed", "quota_paused"].includes(q.status);
        const move = canMove ? `<div class="queue-actions">
          <button type="button" class="mini" data-move="up" data-move-id="${esc(q.id)}" ${idx === 0 ? "disabled" : ""}>↑ 上移</button>
          <button type="button" class="mini" data-move="down" data-move-id="${esc(q.id)}" ${idx === rows.length - 1 ? "disabled" : ""}>↓ 下移</button></div>` : "";
        return `<div class="queue-item"><div class="row"><b>${esc(q.title)}</b><span class="st ${esc(q.status)}">${esc(STAGE_LABEL[q.status] ?? q.status)}</span></div>
        <div style="color:var(--muted);font-size:11px">${esc(MODE_LABEL[q.mode] ?? q.mode)} · ${esc(q.model_id)} · 预算 ${q.est_neurons} · ${q.priority === "now" ? "立即生成（置顶）" : "夜间队列"}${q.source_type === "resource" ? " · [PDF资源]" : ""} · 第 ${idx + 1} 位</div>
        ${pr ? `<div class="progress-line">${esc(STAGE_LABEL[pr.stage] ?? pr.stage)}：${esc(pr.detail ?? "")}${pr.neurons ? ` · 已用 ${pr.neurons} Neurons` : ""}</div>` : ""}
        ${q.error ? `<div style="color:var(--bad);font-size:11px">${esc(q.error)}</div>` : ""}${retry}${move}</div>`;
      }).join("") : `<div class="empty" style="padding:16px">队列为空</div>`;

      const lp = document.getElementById("live-progress")!;
      const ll = document.getElementById("live-log")!;
      if (!active) {
        lp.textContent = "当前无执行中的任务";
        ll.innerHTML = "";
      } else {
        lp.innerHTML = `<b>${esc(STAGE_LABEL[active.stage] ?? active.stage)}</b> · ${esc(active.detail ?? "")}${active.neurons ? ` · 已用 ${active.neurons} Neurons` : ""}`;
        let log: any[] = [];
        try { log = JSON.parse(active.log ?? "[]"); } catch { /* 忽略坏数据 */ }
        ll.innerHTML = log.map((e: any) => `<div class="log-line"><span>${esc(new Date(e.at ?? Date.now()).toLocaleTimeString("zh-CN", { hour12: false }))}</span> <b>${esc(STAGE_LABEL[e.stage] ?? e.stage)}</b> ${esc(e.detail ?? "")}</div>`).join("");
      }
    } finally { refreshingQueue = false; }
  };
  await refreshQueue();
  agentPoll = window.setInterval(() => { void refreshQueue(); }, 2000);
}

/* ---------------- 组件交互增强 ---------------- */
function hydrateComponents() {
  const find = (sel: string, root: any = document) => root.querySelector(sel) as HTMLElement | null;
  const all = (sel: string, root: any = document) => [...root.querySelectorAll(sel)] as HTMLElement[];

  document.addEventListener("click", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-node-id],[data-view-toggle],[data-col-switch],[data-fire],[data-state-back],[data-timeline-play],[data-event],[data-step],[data-step-prev],[data-step-next],[data-step-play],[data-cover-flip],[data-points-toggle],[data-args-toggle],[data-counter-toggle],[data-footnote-toggle],[data-code-toggle],[data-mark],[data-reset-params]");
    if (!el) return;
    const sec = el.closest(".chapter") ?? document;

    if (el.dataset.nodeId) {
      all(".node-detail", sec).forEach(d => d.hidden = true);
      const d = find(`[data-detail-for="${CSS.escape(el.dataset.nodeId)}"]`, sec);
      if (d) d.hidden = false;
      all("[data-node-id]", sec).forEach(n => n.classList.remove("active"));
      el.classList.add("active");
    }
    if (el.dataset.viewToggle != null) {
      const svg = find(".viz", sec), list = find("[data-view-list]", sec);
      if (svg && list) {
        const toList = list.hidden;
        list.hidden = !toList;
        svg.hidden = toList;
        el.textContent = toList ? "返回拓扑图" : "切换视图";
      }
    }
    if (el.dataset.colSwitch != null) {
      const k = el.dataset.colSwitch;
      all(`[data-col="${CSS.escape(k)}"]`, sec).forEach(c => c.classList.add("active"));
      all(`[data-col]:not([data-col="${CSS.escape(k)}"])`, sec).forEach(c => c.classList.remove("active"));
      all("[data-col-switch]", sec).forEach(b => b.classList.toggle("primary", b.dataset.colSwitch === k));
    }
    if (el.dataset.fire != null) {
      const to = el.dataset.to ?? "";
      all(".viz-state", sec).forEach(s => s.classList.toggle("active", s.dataset.state === to));
      const n = find("[data-state-now]", sec);
      const state = find(`.viz-state[data-state="${CSS.escape(to)}"] text`, sec);
      if (n) n.textContent = `当前状态：${state?.textContent ?? to}`;
    }
    if (el.dataset.stateBack != null) {
      all(".viz-state", sec).forEach(s => s.classList.remove("active"));
      const n = find("[data-state-now]", sec); if (n) n.textContent = "当前状态：回退到初始";
    }
    if (el.dataset.timelinePlay != null) {
      const dots = all(".viz-event", sec);
      let i = 0;
      const tick = () => {
        dots.forEach((d, j) => d.classList.toggle("active", j === i));
        all(".event-detail", sec).forEach((p, j) => p.hidden = j !== i);
        i++; if (i < dots.length) window.setTimeout(tick, 900);
      };
      tick();
    }
    if (el.dataset.event != null) {
      const i = el.dataset.event;
      all(".viz-event", sec).forEach(d => d.classList.toggle("active", d.dataset.event === i));
      all(".event-detail", sec).forEach((p, j) => p.hidden = String(j) !== i);
    }
    const gotoStep = (i: number) => {
      const dots = all(".step-dot", sec);
      i = Math.max(0, Math.min(dots.length - 1, i));
      dots.forEach((d, j) => d.classList.toggle("active", j === i));
      all(".step-panel", sec).forEach((p, j) => p.hidden = j !== i);
      all(".code-line", sec).forEach((l, j) => l.classList.toggle("active", j === i));
      (sec as HTMLElement & { dataset: DOMStringMap }).dataset.step = String(i);
    };
    if (el.dataset.step != null) gotoStep(Number(el.dataset.step));
    if (el.dataset.stepPrev != null) gotoStep(Number((sec as HTMLElement).dataset.step ?? 0) - 1);
    if (el.dataset.stepNext != null) gotoStep(Number((sec as HTMLElement).dataset.step ?? 0) + 1);
    if (el.dataset.stepPlay != null) {
      const dots = all(".step-dot", sec); let i = 0;
      const tick = () => { gotoStep(i); i++; if (i < dots.length) window.setTimeout(tick, 1200); };
      tick();
    }
    if (el.dataset.coverFlip != null) find(".cover", sec)?.classList.toggle("flipped");
    if (el.dataset.pointsToggle != null) { const u = find(".cover-body ul", sec); if (u) u.hidden = !u.hidden; }
    if (el.dataset.argsToggle != null) { const a = find("[data-args]", sec); if (a) a.hidden = !a.hidden; }
    if (el.dataset.counterToggle != null) { const c = find("[data-counter]", sec); if (c) c.hidden = !c.hidden; }
    if (el.dataset.footnoteToggle != null) { const f = find("[data-footnote]", sec); if (f) f.hidden = !f.hidden; }
    if (el.dataset.codeToggle != null) { const c = find("[data-code-box]", sec); if (c) c.hidden = !c.hidden; }
    if (el.dataset.resetParams != null) all("[data-param]", sec).forEach(i => { (i as HTMLInputElement).value = (i as HTMLInputElement).defaultValue; i.dispatchEvent(new Event("input", { bubbles: true })); });
    if (el.dataset.mark) {
      const ch = el.closest(".chapter") as HTMLElement | null;
      const title = ch?.querySelector("h2")?.textContent ?? el.dataset.mark;
      document.dispatchEvent(new CustomEvent("studio:mark", { detail: { at: 0, chapterId: el.dataset.mark, title } }));
      el.textContent = "✓ 已打点"; window.setTimeout(() => el.textContent = "打点", 1200);
    }
  });

  document.addEventListener("input", (e) => {
    const el = e.target as HTMLInputElement;
    if (el.dataset.param == null) return;
    const sec = el.closest(".chapter") ?? document;
    const out = sec.querySelector(`[data-param-out="${el.dataset.param}"]`);
    if (out) out.textContent = el.value + (el.dataset.unit ?? "");
    const bar = sec.querySelector(`[data-param-bar="${el.dataset.param}"]`) as HTMLElement | null;
    if (bar) bar.style.height = `${Math.max(8, (Number(el.value) / Math.max(Number(el.max), 1)) * 100)}%`;
    // topology 的拖参数实时重绘：按值调整节点数量呈现
    const boxes = [...sec.querySelectorAll<SVGGElement>(".viz-box")];
    if (boxes.length) boxes.forEach((b, i) => b.style.opacity = i < Number(el.value) ? "1" : ".2");
  });

  // TOC 高亮
  const links = [...document.querySelectorAll<HTMLAnchorElement>(".toc a")];
  if (links.length && "IntersectionObserver" in window) {
    const ob = new IntersectionObserver(es => {
      for (const en of es) if (en.isIntersecting) {
        links.forEach(a => a.classList.toggle("active", a.getAttribute("href") === `#${(en.target as HTMLElement).id}`));
      }
    }, { rootMargin: "-80px 0px -70% 0px" });
    document.querySelectorAll(".chapter").forEach(c => ob.observe(c));
  }
}

/* ---------------- 路由与设置 ---------------- */
async function route() {
  if (agentPoll !== null) { clearInterval(agentPoll); agentPoll = null; }
  if (document.body.dataset.page === "topic") {
    hydrateComponents();
    initRecorder(document.body.dataset.slug ?? "topic");
    return;
  }
  document.body.dataset.page = "shell";
  if (location.pathname === "/agent" || location.pathname === "/agent/") await renderAgent();
  else await renderHome();
}

document.getElementById("settings-btn")?.addEventListener("click", () => {
  const v = window.prompt("管理密钥（Worker secret STUDIO_KEY，仅保存在本浏览器）", key());
  if (v !== null) { localStorage.setItem(KEY, v.trim()); void route(); }
});

// 主题页是构建期生成的独立静态 HTML，站内导航走浏览器默认整页加载，
// 才能拿到正确的 body[data-page] 与最新静态产物；TOC 的 # 锚点仍是页内跳转。
void route();
