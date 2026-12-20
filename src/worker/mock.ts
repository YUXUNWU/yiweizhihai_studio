import type { Mode, Depth, TopicDSL, Chapter, ComponentName, ChapterProps, TemplateCatalog, ModelCatalog } from "../shared/types";
import { plannedChapters } from "../shared/budget";

/** 完全离线时可跑通整条产线：零 Neurons、不联网，产出仍受 schema 约束 */
export function propsFor(component: ComponentName, title: string, i: number): ChapterProps {
  const t = title;
  switch (component) {
    case "readme-block": return { kicker: `SECTION ${i + 1}`, bullets: [`${t} 的核心结论 ${i + 1}`, `${t} 的常见误解与边界`, `${t} 的实践建议清单`], code: `# ${t}\n# 构建期静态页 · 前端增强交互`, analogy: `${t} 可以类比成一本按章节装订的手册，目录即导航。` };
    case "concept-graph": return { nodes: [{ id: "a", label: "核心概念", desc: `${t} 的基础抽象` }, { id: "b", label: "运行机制", desc: "数据与控制如何流动" }, { id: "c", label: "关键参数", desc: "影响行为与性能" }, { id: "d", label: "实践要点", desc: "落地时的注意事项" }], edges: [{ from: "a", to: "b", label: "构成" }, { from: "b", to: "c", label: "调节" }, { from: "c", to: "d", label: "影响" }], analogy: `把 ${t} 想成一张地图：节点是地名，连线是道路。` };
    case "topology": return { nodes: [{ id: "n1", label: "节点 A" }, { id: "n2", label: "节点 B" }, { id: "n3", label: "节点 C" }, { id: "n4", label: "节点 D" }, { id: "n5", label: "节点 E" }, { id: "n6", label: "节点 F" }], edges: [{ from: "n1", to: "n2" }, { from: "n2", to: "n3" }], params: [{ key: "scale", label: "规模", min: 1, max: 12, value: 6 }], analogy: `拓扑图展示 ${t} 各部件如何分工与冗余。` };
    case "parameter-panel": return { params: [{ key: "p1", label: "规模", min: 1, max: 12, value: 4 }, { key: "p2", label: "并发", min: 1, max: 12, value: 4 }, { key: "p3", label: "相对开销", min: 1, max: 12, value: 3, unit: "x" }], analogy: `滑块像调音台，推动一个参数，其余指标会跟着变。` };
    case "state-machine": return { states: [{ id: "s0", label: "就绪" }, { id: "s1", label: "处理中" }, { id: "s2", label: "异常" }, { id: "s3", label: "恢复" }], transitions: [{ from: "s0", to: "s1", event: "开始" }, { from: "s1", to: "s2", event: "出错" }, { from: "s2", to: "s3", event: "重试" }, { from: "s3", to: "s0", event: "完成" }], analogy: `状态迁移像交通灯：一次只处在一个灯色，事件触发切换。` };
    case "timeline": return { events: [{ at: "t0", label: "起点", desc: `${t} 的起点` }, { at: "t1", label: "展开", desc: "关键过程展开" }, { at: "t2", label: "结果", desc: "得到结果" }, { at: "t3", label: "复盘", desc: "回顾与延伸" }] };
    case "compare-matrix": return { columns: ["方案 A", "方案 B", "方案 C"], rows: [{ label: "适用场景", cells: ["简单场景", "通用场景", "复杂场景"] }, { label: "代价", cells: ["低", "中", "高"] }, { label: "结论", cells: ["够用", "推荐", "按需" ] }], analogy: `对比矩阵像选菜单，横着切一刀就能看清差异。` };
    case "step-demo": return { steps: [{ label: "准备", text: `为 ${t} 准备环境` }, { label: "执行", text: "执行关键操作" }, { label: "验证", text: "检查结果" }, { label: "收尾", text: "清理与总结" }], code: `// ${t} 分步演示\nstep(1);\nstep(2);\nstep(3);` };
    case "qa-card": return { question: `关于 ${t}，第一个要问的问题是什么？`, answer: `${t} 的核心在于理解它解决了什么矛盾。`, bullets: ["论据一：先看问题本身", "论据二：再看约束条件", "论据三：最后看取舍"], analogy: `换个角度：如果去掉 ${t}，系统会缺哪一块？` };
    case "cover-card": return { kicker: "知识卡片", takeaway: `${t} 一句话结论`, bullets: ["要点一", "要点二", "要点三"] };
    case "narrative-block": return { paragraphs: [`${t} 的故事从一个具体的痛点开始。`, "顺着时间线看，方案一步步演进。", "最后回到我们该如何使用它。"], events: [{ at: "01", label: "起因" }, { at: "02", label: "演进" }, { at: "03", label: "现状" }], analogy: `把它读成一条有起承转合的线，比背定义容易。` };
  }
}

function sourceFor(title: string, i: number): string[] {
  return [
    `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(title)}`,
    `https://kafka.apache.org/documentation/#design`
  ].slice(0, i === 0 ? 2 : 1);
}

export function buildMockTopic(input: {
  slug: string; title: string; mode: Mode; model_id: string; depth: Depth;
}, catalog: ModelCatalog, tpl: TemplateCatalog): TopicDSL {
  const t = tpl.modes.find(m => m.id === input.mode)!;
  const n = plannedChapters(tpl, input.mode, input.depth);
  const pool = t.components.filter(c => c !== t.required_first && c !== t.required_last);
  const comps: ComponentName[] = [t.required_first];
  for (let i = 0; i < n - 2; i++) comps.push(pool[i % pool.length] ?? t.required_first);
  comps.push(t.required_last);

  const chapters: Chapter[] = comps.map((component, i) => {
    const props = propsFor(component, input.title, i);
    if (t.must_have_question) props.question = `关于${input.title}的第 ${i + 1} 个问题是什么？`;
    let chTitle = `${input.title} · ${["导读", "概念", "结构", "机制", "参数", "流程", "对比", "演示", "进阶", "总结"][i % 10]}`;
    if (t.must_have_question) chTitle += "？";
    if (t.required_sections?.includes("FAQ") && i === n - 2) chTitle = "FAQ · 常见问题";
    if (t.required_sections?.includes("参考") && i === n - 1) chTitle = "参考 · 延伸阅读";
    const script = `第 ${i + 1} 章讲${chTitle}。点开图形里的节点与按钮，边操作边说明${input.title}在这一步的关键结论；这一章的讲稿锚点用于录制时按章打点，成片会自动带上章节时间戳。`;
    return {
      id: `ch-${String(i + 1).padStart(2, "0")}`,
      title: chTitle,
      component, props,
      script: script.slice(0, t.max_script_chars),
      sources: sourceFor(input.title, i)
    };
  });

  return {
    slug: input.slug, title: input.title, mode: input.mode, model_id: input.model_id, depth: input.depth,
    summary: `${input.title} 的可视化学习页：以${t.label}组织 ${chapters.length} 个章节，使用点按、拖动、状态迁移、逐帧播放与分步演示等交互，把抽象概念变成可操作、可讲解、可录制的知识画面；每章附来源与讲稿锚点。`,
    tags: [input.title, t.label.replace("模式", ""), "可视化学习", "知识视频"],
    chapters,
    generated_at: Date.now(),
    generated_by: `mock:${catalog.default}`
  };
}
