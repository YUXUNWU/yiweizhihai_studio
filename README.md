# 知识即网站 · 夜间 Agent 知识产线

> 网站 + 我进网站操作演示 + 录制 = 知识视频；知识视频发自媒体 = 流量 = 商业盈利。

**一个部署在 Cloudflare 上的 PC 端知识工厂**：你白天投喂主题，夜里 AI 在免费额度内自动搜索、研究、写成可视化知识页、commit 到 GitHub 并触发重新部署；第二天打开就有一批新知识页，可点进去边操作边讲解，录下整个标签页与右下角摄像头，成片与章节时间戳直接存到你自己电脑的目录。

- 全 Cloudflare 免费层：Workers / Static Assets / D1 / Durable Objects / Workflows / Queues / Workers AI / Cron Triggers / Workers Builds
- 唯一用户，无需注册登录；`/agent` 由 `STUDIO_KEY` 保护，主题页公开可读可录制
- 视频成片**不上传云端**，纯浏览器录制 + File System Access 边录边落盘
- 双入口：`knowledge-studio.<子域>.workers.dev`（备份/海外）+ `studio.yiweizhihai.fun`（国内主入口）
- 首个落地主题：**Kafka 技术学习**（`@cf/openai/gpt-oss-120b` + GitHub 模式，11 章节 / 8 种可视化组件）

## 三步跑起来

```bash
npm install
cp .dev.vars.example .dev.vars      # 默认 MOCK_AI=1 MOCK_GITHUB=1，完全离线、零 Neurons
npm run dev                          # http://127.0.0.1:8787/
```

```bash
npm test        # 共享层单元测试 + Worker 端到端模拟（含夜间链式生成）
npm run check   # tsc --noEmit
```

详细步骤见 [部署操作文档.md](./部署操作文档.md)，架构取舍见 [架构设计与选型.md](./架构设计与选型.md)。

## 提交任务的契约

三项必填，缺一不可：

| 字段 | 说明 |
|---|---|
| `title` | 知识主题（至少 2 字，去重幂等） |
| `model_id` | CF 免费范畴内的 AI 大模型，从 `/api/models` 白名单选 |
| `mode` | `xhs` / `zhihu` / `wechat` / `github` 四选一 |

可选：`depth`（fast/deep）、`priority`（night/now，立即生成）、`cover_ai_image`（默认关）。

## 关键的免费层边界

- Workers AI **1 万 Neurons/天，00:00 UTC 重置**（北京时间 08:00），用尽返回 429，不会自动转按量
- 额度预算按 `f(model_id, depth, mode)` 联动估算；真实 429 由 Workflow 捕获后转成「暂停当日批次」，任务原地留队
- Cron `0 18 * * *`（UTC 18:00 = 北京 02:00）只当闹钟，CPU 10ms 内唤醒调度器
- Workers Builds 免费 **3000 分钟/月、并发 1**：一次只部署一个主题，与「夜里一个个生成」天然一致
- Queues Free 只留存 24h，因此**长期待办队列放在 D1**，Queues 仅做当日批次分发

## 目录速览

```
src/shared/          主题 DSL、模型白名单、4 套模板、预算、六维质检、静态 HTML/SVG 渲染器
  topics/kafka.json  首个落地主题（AI 自动 commit 也写进这个目录）
src/worker/          API / D1 / 调度器 DO / Workflow / 研究 / 生成 / GitHub commit / Cron / Queue
src/frontend/        壳站、投喂台、4 套模板交互增强、录制工作站
scripts/build.mjs    前端打包 + 主题 DSL 质检 + 构建期生成静态知识页
migrations/          D1 建表
```

## 中国大陆访问说明

`*.workers.dev` 在大陆常被 DNS 污染，国内用户请统一走 `studio.yiweizhihai.fun`（自定义域名，网站在境外、不需要 ICP 备案）。Speed/可用性仍受免费层无中国内地节点影响，上线后建议在电信/联通/移动与微信内置浏览器各实测一轮。

## 免责声明

本工程为技术学习与个人创作工具。AI 生成的知识内容可能不准确，主题页每章都附来源链接，请以官方资料核实；健康、金融、法律等专业领域内容不构成专业建议。
