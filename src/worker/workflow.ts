import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent, waitUntil } from "cloudflare:workers";
import type { Env } from "./env";
import type { SubmitPayload, TopicDSL } from "../shared/types";
import modelsCatalog from "../shared/models.json";
import templatesCatalog from "../shared/templates.json";
import type { ModelCatalog, TemplateCatalog } from "../shared/types";
import type { ResearchResult } from "./research";
import { research, researchResource } from "./research";
import { generateTopic, AiCallError } from "./generate";
import type { Generated, GenerateProgress } from "./generate";
import { validateTopic } from "../shared/schema";
import { buildMockTopic } from "./mock";
import { commitTopic } from "./github";
import { isMockGithub } from "./env";
import { upsertRun, upsertProgress } from "./db";
import { schedulerStub } from "./scheduler";

const CATALOG = modelsCatalog as ModelCatalog;
const TPL = templatesCatalog as TemplateCatalog;

export interface TopicParams extends SubmitPayload {
  topic_id: string;
  run_id: string;
  slug: string;
  trigger?: string;
}

/**
 * 单一长时多步流程：研究 → 生成+质检 → commit → 等部署 → 回写调度器。
 * 每步独立重试、状态由 Workflows 持久化；等待网络 I/O 不计 CPU（Free 每步 10ms CPU 约束下尤其重要）。
 * 额度耗尽必须变成结构化暂停，不能靠重试烧额度，也不能让任务丢队。
 */
export class TopicWorkflow extends WorkflowEntrypoint<Env, TopicParams> {
  async run(event: WorkflowEvent<TopicParams>, step: WorkflowStep) {
    const p = event.payload;
    const mark = async (stage: string, detail?: string, neurons = 0, line?: string) => {
      await upsertRun(this.env, {
        run_id: p.run_id, topic_id: p.topic_id, status: "running", stage, detail: detail ?? null
      });
      await upsertProgress(this.env, { run_id: p.run_id, stage, detail, neurons, line: line ?? detail });
    };

    const isResource = p.source_type === "resource" && !!p.resource_id;
    const study = await step.do("research", { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" } }, async () => {
      if (isResource) {
        await mark("research", "读取用户上传的 PDF 资源（替代搜索爬取）");
        return await researchResource(this.env, p.resource_id!);
      }
      await mark("research", "搜索 + 公开抓取 + 可选 Browser Run 回退");
      return await research(this.env, p.title);
    }) as ResearchResult;
    await mark("research", `研究完成：${study.sources.length} 个来源 · ${study.channel}`);

    const generated = await step.do("generate", { retries: { limit: 1, delay: "20 seconds" } }, async () => {
      await mark("generate", `模型 ${p.model_id} · 模板 ${p.mode} · 正在生成/修订/质检`);
      try {
        return await generateTopic(this.env, {
          title: p.title, model_id: p.model_id, mode: p.mode,
          depth: p.depth ?? "deep", priority: p.priority, slug: p.slug, cover_ai_image: p.cover_ai_image,
          source_type: p.source_type, resource_id: p.resource_id
        }, CATALOG, TPL, study, (g: GenerateProgress) => {
          waitUntil(mark("generate", g.detail, g.neurons, g.detail));
        });
      } catch (e) {
        if (e instanceof AiCallError && (e.code === "QUOTA_EXHAUSTED" || e.code === "MODEL_RETIRED")) {
          // 不重试、不吞掉：交给 finalize 让调度器暂停当日批次
          const t = buildMockTopic({ slug: p.slug, title: p.title, mode: p.mode, model_id: p.model_id, depth: p.depth ?? "deep" }, CATALOG, TPL);
          return { topic: t, neurons: 0, source: "mock", errors: [e.code], halted: e.code } as Generated & { halted: string };
        }
        throw e;
      }
    }) as Generated & { halted?: string };

    const checked = await step.do("validate", async () => {
      await mark("validate", "schema + 六维能力矩阵复核中…");
      if (generated.halted) return { ok: false, halted: generated.halted, score: 0, errors: [generated.halted], source: generated.source, neurons: 0 };
      const v = validateTopic(generated.topic, CATALOG, TPL);
      await mark("validate", `质检完成：${v.score} 分 · ${v.ok ? "通过" : `未通过（${v.errors.length} 条问题）`}`, generated.neurons);
      return { ok: v.ok, halted: "", score: v.score, errors: v.errors.slice(0, 20), source: generated.source, neurons: generated.neurons };
    });

    let committed: { sha: string; path: string } | null = null;
    let quota = false, error: string | null = null;

    if (checked.halted === "QUOTA_EXHAUSTED") {
      quota = true;
      error = "Workers AI 每日免费额度已耗尽，任务原地留队，等下一个 UTC 日切继续";
      await mark("error", error, checked.neurons);
    } else if (checked.halted === "MODEL_RETIRED") {
      error = "所选模型 ID 已退役（410/5028），请改选白名单内模型后重试";
      await mark("error", error, checked.neurons);
    } else if (!checked.ok) {
      error = `质检未通过(${checked.score}分)：${checked.errors.slice(0, 5).join("；")}`;
      await mark("error", error, checked.neurons);
    } else {
      try {
        const c = await step.do("commit", { retries: { limit: 3, delay: "20 seconds", backoff: "exponential" } }, async () => {
          await mark("commit", "正在写入 GitHub 并推送到 main…", checked.neurons);
          const r = await commitTopic(this.env, generated.topic as TopicDSL);
          await mark("commit", `GitHub 已提交：${r.sha.slice(0, 8)} · ${r.path}${r.html_url ? ` · ${r.html_url}` : ""}`,
            checked.neurons, `GitHub commit/push 成功：${r.sha.slice(0, 8)}${r.html_url ? ` · ${r.html_url}` : ""}`);
          return r;
        });
        committed = { sha: c.sha, path: c.path };
        if (!isMockGithub(this.env)) {
          // 等构建完成：Workflows 的 sleep 不耗 CPU，等待中实例也不占并发
          await mark("deploy", `commit ${c.sha.slice(0, 8)} 已触发 Workers Builds，等待构建…`, checked.neurons);
          await step.sleep("wait-deploy", "2 minutes");
          await mark("deploy", `Workers Builds 等待窗口已结束（commit ${c.sha.slice(0, 8)}）；构建结果请在 Cloudflare Builds 查看`,
            checked.neurons, `Workers Builds 等待完成：commit ${c.sha.slice(0, 8)}（构建详情见 Cloudflare Builds）`);
        }
      } catch (e) {
        error = `commit/deploy 失败：${String(e)}`;
        await mark("error", error, checked.neurons);
      }
    }

    await step.do("finalize", async () => {
      const stub = schedulerStub(this.env);
      await stub.finish({
        run_id: p.run_id, topic_id: p.topic_id,
        ok: !!committed && !error,
        neurons: checked.neurons, error, quota,
        topic: committed ? generated.topic : undefined
      });
      return { finalized: true };
    });

    return { run_id: p.run_id, ok: !!committed && !error, score: checked.score, source: checked.source, path: committed?.path ?? null, error, quota };
  }
}
