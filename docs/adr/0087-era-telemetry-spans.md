# ADR 0087: ERA（Evaluation Reasoning Analysis）规范遥测 Span

- **状态**：Implemented（2026-12-22）
- **日期**：2026-12-22
- **相关**：[ADR 0060](./0060-rework-verification-attribution.md)（`authorization` 触发依据）、[ADR 0085](./0085-observability-telemetry-and-evals.md)（D1 不建新表原则与功能评测体系）

## 背景与问题

评测平台（`/system/evals`）与运维可观测页（`/system`）需要按版本、触发来源统一聚合与对比三类评测对象：**Agent 人设（`SOUL.md`）**、**Workflow 定义** 和 **Skill**。此前存在两类缺口：

1. `oma` 的 `skill_load { name }` 与 Claude Code 的 `Skill { skill }` 在早期正则扫路径方案下被漏检，且缺乏版本、来源与触发原因；
2. Agent Run 与 Workflow Execution 虽冻结了上下文与定义快照，但缺少可跨版本分组对比的统一 Span 视图，且人设变更无法在生产流量中与旧版本分离。

## 核心决策

### 决策 1：Span 是读时投影视图，不建新表（延续 ADR 0085 D1）

仅把「只有运行期才能确定的两类事实」写入已有的 `agent_run_event` 表，不新增 SQLite 表、不做迁移：

- **`span_meta`**（`deliverInput` 派发子进程前写入）：记录 `agent.name`、`agent.version`（`SOUL.md` 身份文本 `sha256` 前 12 位；Eval 试跑带 `prompt_override` 时改取覆盖文本的哈希，保证 A/B 实验按版本分离；故意排除 `USER.md` 与前台纪律，防止平台规则调整污染人设版本）与 `agent.source`（`builtin` / `local`）。
- **`skill_span`**（`settleOutcome` 结算时写入）：每次 Skill 加载记录 `callId`、`name`、`id`（`<source>:<name>`）、`version`（覆盖整个 Skill 目录的确定性内容哈希；若 frontmatter 声明了 `version`，记为 `<fmVersion>+<dirHash8>`，防止改 `references/` 或 `scripts/` 未手动改版本号导致 A/B 混池）、`source`、`trigger`、`ok`（加载调用是否成功）及 `filesRead`（同 Run 内访问该 Skill 目录下的附属相对路径）。

`workflow`、`workflow_node`、`agent`、`skill`、`tool`、`llm` 六类 Span 及其父子嵌套、耗时与合规度检查（`eraConformance`）全部在读路径由 `apps/backend/src/features/runtime-ops/era-spans.ts` 与 `era-span-store.ts` 实时投影。

### 决策 2：`trigger` 复用 `authorization` / `triggered_by`，Eval 区分外层与内层原因

- `agent` Span 的 `agent.trigger` 直接由服务端冻结的 `authorization` 推导：`user` → `user`、`dispatch:*` → `model`、`workflow_node` / `cron:*` / `ambient:*` / `result:*` / `eval:*` → `rule`、其余 → `system`；`eval:*` 同步带 `eval.run_id` 标签。
- `skill` Span 的 `skill.trigger` 判断该轮输入文本是否显式点名了技能（`/name`、`/skill:name` 或独立词元）：未点名记 `model`（模型自主选择）；已点名则归因给输入作者（`eval:*` 重放模拟用户提示词时归为 `user`，使评测集可同时断言 `trigger: "user"` 与 `trigger: "model"`）。

### 决策 3：诚实暴露 Skill 观测边界，不造假归因

Skill 是注入上下文的文本而非带栈帧的函数调用，没有天然退出事件：

- `skill` Span 的 `end_ts` 为「下一个 Skill 开始或 Run 结束」，显式标 `attribution: "heuristic"`；
- `GET /api/ops/era-stats` 将加载失败单独计为 `loadErrors`（不混入成功调用与成功率），并把单 Skill 运行（`soloRuns` / `soloSuccessRate`）与多 Skill 混跑拆开展示，显式暴露混淆度；
- 真正的 Skill 净增益归因与去 Skill 基线对照归属 Eval 实验层，而非单条 Span 启发式切分。

### 决策 4：读取端点、评测断言与 Web 呈现

- 后端暴露 `GET /api/agent-runs/:runId/spans`、`GET /api/workflow-executions/:executionId/spans`、`GET /api/ops/era-stats`。
- Eval `skill_activated` grader 支持可选的 `trigger` 与 `version` 断言，并拒绝加载失败（`ok: false`）的记录。
- Web 在 `/system/runs/[runId]` 展示完整 ERA Span 树与合规率，在 `/system`「Tools & Skills」面板展示人设 / Skill / Workflow 版本对比与 ERA 覆盖率。
