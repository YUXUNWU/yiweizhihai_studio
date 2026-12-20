/** 从主题 DSL 生成可重复执行的 D1 seed SQL（INSERT OR REPLACE，幂等） */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
const ROOT = resolve(import.meta.dirname, "..");
const dir = resolve(ROOT, "src/shared/topics");
const q = (s) => `'${String(s ?? "").replace(/'/g, "''")}'`;
const lines = ["-- 由 npm run seed:gen 生成；可重复执行", "-- wrangler d1 execute studio-db --local --file=migrations/0002_seed.sql"];
for (const f of (await readdir(dir)).filter(x => x.endsWith(".json")).sort()) {
  const t = JSON.parse(await readFile(join(dir, f), "utf8"));
  lines.push(`INSERT OR REPLACE INTO topics(slug,title,mode,model_id,chapters,published_at) VALUES (${q(t.slug)},${q(t.title)},${q(t.mode)},${q(t.model_id)},${t.chapters.length},${Date.now()})`);
}
await writeFile(resolve(ROOT, "migrations/0002_seed.sql"), lines.join(";\n") + ";\n", "utf8");
console.log(`生成 migrations/0002_seed.sql（${lines.length - 2} 个主题）`);
