import { build } from "esbuild";
import { readFile, writeFile, readdir, mkdir, copyFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
const P = (...p) => join(ROOT, ...p);
const OUT = P("public"), TMP = P(".cf-tmp");
const readJson = async (f) => JSON.parse(await readFile(f, "utf8"));

await mkdir(OUT, { recursive: true });
await mkdir(TMP, { recursive: true });

// 1) 前端 bundle
await build({
  entryPoints: [P("src/frontend/main.ts")],
  outfile: P("public/app.js"),
  bundle: true, format: "iife", target: ["es2022"], platform: "browser",
  minify: true, sourcemap: false, logLevel: "warning"
});
for (const f of ["index.html", "style.css", "favicon.svg"]) {
  await copyFile(P("src/frontend", f), P("public", f));
}
await copyFile(P("src/shared/models.json"), P("public/models.json"));
await copyFile(P("src/shared/templates.json"), P("public/templates.json"));
await copyFile(P("node_modules/pdfjs-dist/build/pdf.worker.min.mjs"), P("public/pdf.worker.min.mjs"));

// 2) 共享纯逻辑打成 Node 可用 ESM：构建期质检 + 测试复用
await build({
  entryPoints: [P("src/shared/index.ts")],
  outfile: P(".cf-tmp/shared.mjs"),
  bundle: true, format: "esm", platform: "node", target: ["es2022"], logLevel: "silent"
});
await build({
  entryPoints: [P("src/worker/mock.ts")],
  outfile: P(".cf-tmp/mock.mjs"),
  bundle: true, format: "esm", platform: "node", target: ["es2022"], logLevel: "silent"
});
const S = await import(pathToFileURL(P(".cf-tmp/shared.mjs")).href + `?v=${Date.now()}`);

// 3) 主题 DSL → 构建期静态 HTML（知识即网站：页面本身可抓取、可演示、可离线读）
const catalog = await readJson(P("src/shared/models.json"));
const tpl = await readJson(P("src/shared/templates.json"));
const topicDir = P("src/shared/topics");
const files = (await readdir(topicDir)).filter(f => f.endsWith(".json")).sort();
const index = [];
let chapterCount = 0; const componentCount = new Set();

for (const f of files) {
  const topic = await readJson(join(topicDir, f));
  const v = S.validateTopic(topic, catalog, tpl);
  if (!v.ok) {
    console.error(`✗ 主题 ${f} 质检未通过（${v.score}分）：\n  ${v.errors.slice(0, 12).join("\n  ")}`);
    process.exitCode = 1;
  } else {
    console.log(`✓ 主题 ${f}: ${topic.chapters.length} 章节, ${v.interactionKinds.length} 类交互, 六维 ${v.score}分`);
  }
  const dir = P("public/t", topic.slug);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "index.html"), S.renderTopicHTML(topic), "utf8");
  index.push({ slug: topic.slug, title: topic.title, mode: topic.mode, model_id: topic.model_id, depth: topic.depth, chapters: topic.chapters.length });
  chapterCount += topic.chapters.length;
  topic.chapters.forEach(c => componentCount.add(c.component));
}
await writeFile(P("public/topics.json"), JSON.stringify({ topics: index }, null, 2), "utf8");
console.log(`构建完成：${files.length} 个主题 / ${chapterCount} 章节 / ${componentCount.size} 种组件 / public/app.js ${(await readFile(P("public/app.js"))).length} B`);
