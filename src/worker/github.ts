import type { Env } from "./env";
import type { TopicDSL } from "../shared/types";
import { isMockGithub } from "./env";

export interface CommitResult { sha: string; html_url: string; path: string; mocked: boolean; }

/**
 * 一次主题 = 一次 commit = 一个可回滚的 Worker 版本。
 * 写 src/shared/topics/<slug>.json 后，Workers Builds 的 Git 集成会自动 build + deploy。
 * Token 用 fine-grained PAT（单仓库 Contents: read & write），只存 Worker secret，绝不下发前端。
 */
export async function commitTopic(env: Env, topic: TopicDSL): Promise<CommitResult> {
  const path = `src/shared/topics/${topic.slug}.json`;
  if (isMockGithub(env)) {
    return { sha: `mock-${Date.now().toString(36)}`, html_url: "", path, mocked: true };
  }
  if (!env.GITHUB_TOKEN || !env.GITHUB_OWNER || !env.GITHUB_REPO) {
    throw new Error("GitHub 未配置：需要 GITHUB_TOKEN / GITHUB_OWNER / GITHUB_REPO");
  }
  const base = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${path}`;
  const headers = {
    "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
    "Accept": "application/vnd.github+json",
    "User-Agent": "knowledge-studio-worker",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json"
  };
  const branch = env.GITHUB_BRANCH || "main";

  // 若文件已存在需带 sha 才能更新（重跑同一主题时幂等）
  let sha: string | undefined;
  const head = await fetch(`${base}?ref=${encodeURIComponent(branch)}`, { headers });
  if (head.ok) sha = ((await head.json()) as { sha?: string }).sha;

  const body = {
    message: `feat(topic): 自动生成知识主题「${topic.title}」[${topic.mode}/${topic.model_id}]`,
    content: btoa(unescape(encodeURIComponent(JSON.stringify(topic, null, 2) + "\n"))),
    branch,
    ...(sha ? { sha } : {})
  };
  const r = await fetch(base, { method: "PUT", headers, body: JSON.stringify(body) });
  if (!r.ok) {
    const detail = (await r.text()).slice(0, 300);
    throw new Error(`GitHub commit 失败 ${r.status}: ${detail}`);
  }
  const data = await r.json() as { content?: { sha?: string }; commit?: { html_url?: string } };
  return {
    sha: data.content?.sha ?? data.commit?.html_url ?? "",
    html_url: data.commit?.html_url ?? "",
    path, mocked: false
  };
}
