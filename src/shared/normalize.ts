import type { TopicDSL } from "./types";

type Rec = Record<string, any>;

const obj = (v: unknown): Rec => (v && typeof v === "object" ? v as Rec : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown, fallback = ""): string =>
  typeof v === "string" || typeof v === "number" ? String(v) : fallback;
const pick = (o: Rec, keys: string[], fallback = ""): string => {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) return v;
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return fallback;
};
const num = (v: unknown, fallback: number): number => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const n = Number(text(v).replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) ? n : fallback;
};

/** Workers AI 会输出同义字段名；统一成渲染器/前端脚本使用的 canonical props */
export function normalizeTopic(topic: TopicDSL): TopicDSL {
  return {
    ...topic,
    chapters: (topic.chapters ?? []).map(c => {
      const p = obj(c.props);
      const props: Rec = { ...p };

      const normNodes = arr(p.nodes ?? p.items).map((raw, i) => {
        const n = obj(raw);
        return {
          id: pick(n, ["id", "key", "name", "label"], `n${i + 1}`),
          label: pick(n, ["label", "name", "title", "text"], `节点 ${i + 1}`),
          desc: pick(n, ["desc", "description", "detail", "summary"]),
          group: pick(n, ["group", "category"])
        };
      });
      const normEdges = arr(p.edges ?? p.links ?? p.relations).map(raw => {
        const e = obj(raw);
        return {
          from: pick(e, ["from", "source", "start", "a"]),
          to: pick(e, ["to", "target", "end", "b"]),
          label: pick(e, ["label", "relation", "name", "desc"])
        };
      });
      const normStates = arr(p.states).map((raw, i) => {
        const s = obj(raw);
        return {
          id: pick(s, ["id", "key", "name", "label"], `s${i + 1}`),
          label: pick(s, ["label", "name", "title"], `状态 ${i + 1}`),
          desc: pick(s, ["desc", "description", "detail"])
        };
      });
      const normTransitions = arr(p.transitions).map(raw => {
        const t = obj(raw);
        return {
          from: pick(t, ["from", "source", "start"]),
          to: pick(t, ["to", "target", "end"]),
          event: pick(t, ["event", "action", "label", "name"], "切换"),
          desc: pick(t, ["desc", "description", "detail"])
        };
      });
      const normEvents = arr(p.events ?? p.timeline).map((raw, i) => {
        const e = obj(raw);
        return {
          at: pick(e, ["at", "time", "date", "when"], `第 ${i + 1} 步`),
          label: pick(e, ["label", "title", "name", "event", "description", "time"], `事件 ${i + 1}`),
          desc: pick(e, ["desc", "description", "detail", "body", "summary"])
        };
      });
      const normColumns = arr(p.columns).map((raw, i) => {
        const col = obj(raw);
        return pick(col, ["label", "name", "title", "key"], text(raw, `列 ${i + 1}`));
      });
      const normRows = arr(p.rows).map((raw, i) => {
        const r = obj(raw);
        const cells = Array.isArray(r.cells)
          ? r.cells.map((x: unknown) => text(x))
          : normColumns.map(col => pick(r, [col, `${col}值`, "value"], ""));
        return {
          label: pick(r, ["label", "name", "character", "row", "title"], `行 ${i + 1}`),
          cells
        };
      });
      const normSteps = arr(p.steps).map((raw, i) => {
        if (typeof raw === "string") return { label: raw.slice(0, 10), text: raw };
        const st = obj(raw);
        return {
          label: pick(st, ["label", "title", "name"], `步骤 ${i + 1}`),
          text: pick(st, ["text", "description", "detail", "content", "body"], text(raw)),
          code: pick(st, ["code"])
        };
      });
      const paramMin = num(p.min ?? 0, 0), paramMax = num(p.max ?? 100, 100);
      const normParams = arr(p.params ?? p.fields).map((raw, i) => {
        const q = obj(raw);
        const lo = num(q.min ?? q.low ?? paramMin, paramMin);
        const hi = num(q.max ?? q.high ?? paramMax, paramMax);
        return {
          key: pick(q, ["key", "name", "id"], `p${i + 1}`),
          label: pick(q, ["label", "name", "title"], `参数 ${i + 1}`),
          min: lo,
          max: hi > lo ? hi : lo + 100,
          value: Math.min(hi > lo ? hi : lo + 100, Math.max(lo, num(q.value ?? q.default, lo))),
          unit: pick(q, ["unit", "单位"])
        };
      });

      if (normNodes.length) props.nodes = normNodes;
      if (normEdges.length) props.edges = normEdges;
      if (normStates.length) props.states = normStates;
      if (normTransitions.length) props.transitions = normTransitions;
      if (normEvents.length) props.events = normEvents;
      if (normColumns.length) props.columns = normColumns;
      if (normRows.length) props.rows = normRows;
      if (normSteps.length) props.steps = normSteps;
      if (normParams.length) props.params = normParams;
      if (Array.isArray(p.paragraphs)) props.paragraphs = p.paragraphs.map((x: unknown) => text(x));
      if (Array.isArray(p.bullets)) props.bullets = p.bullets.map((x: unknown) => text(x));
      if (p.analogy != null) props.analogy = text(p.analogy);
      if (p.question != null) props.question = text(p.question);
      if (p.answer != null) props.answer = text(p.answer);
      if (p.kicker != null) props.kicker = text(p.kicker);
      if (p.takeaway != null) props.takeaway = text(p.takeaway);
      if (p.code != null) props.code = text(p.code);
      return { ...c, props };
    })
  };
}
