/** Chinese translations for Evaluation, Golden Sets, and AI Triage Import pages. */
export const evalsZh: Record<string, string> = {
  Evaluation: "评测",
  "Golden Sets": "黄金用例集",
  "Golden Set": "黄金用例集",
  "Skill Evals": "Skill 评测",
  "Workflow Evals": "Workflow 评测",
  "Persona Evals": "Persona 评测",
  Eval: "评测",
  "Evaluation · Golden Sets": "评测 · 黄金用例集",
  "Evaluation · Skill": "评测 · Skill",
  "Evaluation · Workflow": "评测 · Workflow",
  "Evaluation · Persona": "评测 · Persona",
  "Skill Evaluations": "Skill 评测",
  "Workflow Evaluations": "Workflow 评测",
  "Persona Evaluations": "Persona 评测",
  "Curated regression test cases for your Skills, Workflows, and Personas. Build a Golden Set once, then reuse it to verify every update.":
    "面向 Skill、Workflow 与 Persona 的回归题库。一次沉淀，后续每次改版都能复用验证。",
  "Check that each skill activates on the right requests, stays silent on unrelated ones, and holds quality across SKILL.md changes.":
    "验证每个 Skill 该触发时准确激活、无关请求不误触，且修改 SKILL.md 后输出质量不退化。",
  "Verify node traversal, terminal exit status, and outputs before adopting changes to workflow definitions.":
    "在采纳工作流改版前，验证节点流转、终止状态与最终产出是否符合预期。",
  "Verify each member's SOUL.md persona, model choice, and tool discipline before rolling out prompt or model updates.":
    "在切换模型或修改 SOUL.md 人设前，用回归题库验证回复质量与工具调用纪律。",
  "Runtime statistics, execution traces, processes and usage from the backend's own telemetry.":
    "来自后端遥测的运行统计、执行 Trace、进程状态与用量明细。",
  "Import & AI Triage": "导入并 AI 分组体检",
  "New Golden Set": "新建 Golden Set",
  "Create Golden Set": "创建 Golden Set",
  "Delete Golden Set": "删除 Golden Set",
  "Golden Set saved": "Golden Set 已保存",
  "Golden Set deleted": "Golden Set 已删除",
  "Golden Set reverted": "Golden Set 已回滚",
  "No Golden Sets yet": "还没有 Golden Set",
  "Start with a ready-made template or collect a real run above so future prompt, skill, or model edits are regression-checked.":
    "点击上方「导入并 AI 分组体检」或选择模板，先沉淀第一批回归用例。",
  "Step 1 · Build from template": "第一步 · 用模板快速起手",
  "Pick an evaluation type to open a pre-filled starter Golden Set with example cases and graders.":
    "选择评测维度，直接打开预填好正/负示例与判定条件的起手题库。",
  "Skill template": "Skill 模板",
  "Workflow template": "Workflow 模板",
  "Persona template": "Persona 模板",
  "Step 2 · Collect from real runs": "第二步 · 从会话/工作流导入并 AI 体检",
  "Turn a real failure or good conversation reply into a permanent regression case with AI-synthesized graders.":
    "选一段时间的真实会话或工作流（含 Skill/Tool Span 与 Trace），由 AI 分组体检，人工标 Good/Bad 后合成题库。",
  "Collect from recent runs": "从会话/工作流导入",
  "Step 3 · Run & compare by dimension": "第三步 · 按维度运行评测与 A/B 对比",
  "Jump into Skill, Workflow, or Persona Evals to see live ERA health, run baselines, and compare A/B Diff.":
    "进入 Skill / Workflow / Persona 评测页，结合线上 ERA 版本统计发起基线或调参实验，对比 A/B Diff。",
  "Create a Golden Set with positive trigger + negative non-trigger cases":
    "准备 Golden Set：包含正向触发与负向防误触用例",
  "Run a baseline eval to record pass rate and activation behavior":
    "运行基线评测，记录当前通过率与激活表现",
  "Edit SKILL.md or model, run a candidate, and compare A/B Diff":
    "改完 SKILL.md 或切换模型后跑候选实验，对比 A/B Diff",
  "Create a Golden Set with sample JSON inputs and expected workflow outcomes":
    "从历史执行导入或用模板建 Golden Set（含输入 JSON 与期望终态）",
  "Run baseline or test a pending workflow draft against the Golden Set":
    "拿当前线上版或待采纳草稿跑回归评测",
  "Inspect case traces and A/B Diff, then adopt the winning draft in one click":
    "查看用例 Trace 与 A/B Diff，确认无回归后一键采纳草稿",
  "Collect real chat turns or use the Persona template to build a Golden Set":
    "从真实会话导入 Good/Bad 样本，或用 Persona 模板建立 Golden Set",
  "Run baseline, then Tune & rerun with a new model or SOUL.md prompt override":
    "先跑基线，再点「调参重跑」试新模型或临时 SOUL.md 提示词",
  "Compare A/B Diff and apply the winning model or SOUL.md in one click":
    "对比 A/B Diff，确认无回归后一键应用模型或 SOUL.md",
  "Assets & live ERA coverage (7d)": "资产清单与近 7 天线上 ERA 覆盖",
  "{covered} of {total} assets have a Golden Set ready for regression checks.":
    "共 {total} 项资产，其中 {covered} 项已绑定专属 Golden Set（也可直接选用通用 Golden Set 评测）。",
  "Asset coverage": "资产评测覆盖",
  Asset: "资产",
  "Live ERA (7d)": "线上 ERA（7天）",
  "Latest eval": "最近评测",
  "Next action": "下一步操作",
  "No live runs in 7d": "近 7 天无线上运行",
  "Not covered": "未绑定专属题库",
  "Run baseline": "运行基线",
  "Run eval": "运行评测",
  "Run with Golden Set": "用通用题库评测",
  "Pick target & run": "选目标运行",
  "Filter runs": "筛选实验",
  "All Golden Sets": "全部 Golden Sets",
  "Cases & checks": "用例与判定",
  "{n} case(s)": "{n} 条用例",
  "{n} Golden Set(s)": "{n} 份 Golden Set",
  "Reusable · Workflow": "通用题库 · Workflow",
  "Reusable · Skill / Persona": "通用题库 · Skill / Persona",
  "Skill activation": "Skill 激活",
  "Tool called": "必调工具",
  "Tool forbidden": "禁止工具",
  "Workflow outcome": "Workflow 终态",
  "Output match": "输出匹配",
  "Command check": "命令校验",
  "LLM judge": "LLM 裁判",
  "Baseline recorded. Next: click Tune & rerun to try a new model or prompt and compare A/B Diff.":
    "基线已记录。下一步：点击「调参重跑」试新模型或提示词，即可查看 A/B Diff。",
  "Click Run baseline on any covered asset above to record your first experiment.":
    "在上方资产表点击「运行基线」或「用通用题库评测」发起第一次实验。",
  Compare: "对比 Diff",
  Focused: "当前聚焦",
  "solo {ok}": "独跑 {ok}",
  "{n} load err": "{n} 次加载失败",
  "Import & Curate Golden Set (AI Triage)": "导入并构建 Golden Set（AI 意图分组与健康体检）",
  "Step 1/3: Pick a conversation or workflow and time range. AI Judge will group intents, diagnose health from Skill & Tool spans, and suggest Good / Bad / Redesign.":
    "第 1/3 步：选择会话或工作流及时间范围。AI Judge 将结合 Skill 与 Tool Span 自动做意图分组、健康度体检，并给出 Good / Bad / Redesign 建议。",
  "Step 2/3: Review AI intent groups, inspect Skill/Tool spans & traces, and confirm which turns are Good, Bad, Redesign, or Drop.":
    "第 2/3 步：按意图分组审阅样本，展开核对 Skill/Tool Span 与 Trace，确认每条标为 Good、Bad、Redesign 或丢弃。",
  "Step 3/3: Preview AI-synthesized Golden Set cases & graders, then save into a reusable Golden Set.":
    "第 3/3 步：预览 AI 合成的 Golden Set 用例与判定条件，确认后保存到可复用的 Golden Set。",
  "From Conversation (Persona / Skill)": "从会话导入（用于 Persona / Skill）",
  "From Workflow Executions": "从 Workflow 执行记录导入",
  "Select conversation": "选择会话",
  "Choose a conversation": "请选择一条会话",
  "Select workflow": "选择工作流",
  "Choose a workflow": "请选择一个工作流",
  "Time window": "时间范围",
  "All time": "全部时间",
  Custom: "自定义",
  "Start time": "开始时间",
  "End time": "结束时间",
  "What happens next": "接下来会发生什么",
  "Pulls turns/executions in the window together with Skill Spans, Tool Spans (including errors & args), and child runs.":
    "拉取该时间段内的轮次/执行记录，连同 Skill Span、Tool Span（含入参/报错摘要）及派单子 Run。",
  "AI Judge groups turns by user intent, flags unhealthy/degraded runs, and proposes Good / Bad / Redesign / Drop.":
    "AI Judge 按用户意图自动分组，识别不健康/退化会话，给出 Good / Bad / Redesign / Drop 建议。",
  "You review and confirm verdicts, then AI synthesizes reusable Golden Set cases.":
    "你逐条确认或改标后，由 AI 合成带断言和 Rubric 的可复用 Golden Set 用例。",
  "Analyze with AI Judge": "用 AI Judge 分组体检",
  "AI Judge · {model}": "AI 体检 · {model}",
  "Rule triage": "规则体检",
  "{groups} intent group(s) · {items} item(s)": "{groups} 个意图组 · {items} 条样本",
  "No turns or executions found in this time window. Try expanding to All time.":
    "该时间段内没有找到对话轮次或执行记录，可切换到「全部时间」重试。",
  Healthy: "健康",
  Degraded: "有瑕疵",
  Unhealthy: "不健康",
  Bad: "Bad 反例",
  Redesign: "需重设计",
  Drop: "丢弃",
  "{n} tool(s)": "{n} 次工具",
  "Tool Spans": "Tool Spans 明细",
  "Optional: what went wrong or what should happen instead?":
    "可选：写一句错在哪，或正确做法应该是什么",
  "Optional: how should this flow / skill be redesigned?":
    "可选：写一句这个流程或 Skill 需要怎么重新设计",
  "Optional: note what makes this example Good": "可选：备注这条正例最值得守住的要点",
  "Synthesize {n} case(s) with AI": "AI 生成 {n} 条用例",
  "Save into Golden Set": "写入目标 Golden Set",
  "Create new reusable Golden Set": "新建通用 Golden Set",
  "Golden Set name": "Golden Set 名称",
  "AI-synthesized cases ({n})": "AI 合成用例预览（{n} 条）",
  "AI · {model}": "AI 合成 · {model}",
  Rubric: "评分标准",
  "Saved {n} curated case(s) to Golden Set {id}": "已保存 {n} 条用例到 Golden Set {id}",
  "Failed to analyze history": "导入分析失败",
  "Failed to synthesize cases": "合成用例失败",
  "Agent Lab · Golden Sets": "Agent Lab · 黄金用例集",
  "Agent Lab · Skill": "Agent Lab · Skill",
  "Agent Lab · Workflow": "Agent Lab · Workflow",
  "Agent Lab · Persona": "Agent Lab · Persona",
  "Import from Agent Sessions": "按 Agent 导入最近会话",
  "Import from Workflow": "按 Workflow 导入执行",
  "Import Golden Set": "导入构建 Golden Set",
  "Import real sessions by Agent or Workflow, let AI group intents and check health, label Good / Bad, and reuse across evaluations.":
    "直接按 Agent 最近会话或 Workflow 执行记录导入，由 AI 分组体检、人工标 Good / Bad，沉淀为可复用的回归题库。",
  "Step 1 · Import by Agent": "入口一 · 按 Agent 导入最近会话",
  "Load an agent's recent 3-20 sessions together with Skill & Tool spans. AI Judge groups intents and checks session health.":
    "一次拉取某个 Agent 最近 3–20 个会话（含 Skill & Tool Span），由 AI 自动按意图分组并诊断健康度。",
  "Step 2 · Import by Workflow": "入口二 · 按 Workflow 导入执行记录",
  "Pull recent workflow executions with node spans, routing exits, and errors to build a workflow Golden Set.":
    "拉取一段时间内的 Workflow 执行记录、节点 Span 与路由结果，沉淀为工作流回归题库。",
  "Step 3 · Run & compare in Agent Lab": "下一步 · 在 Agent Lab 跑评测与对比",
  "Import an agent's recent sessions to build a Golden Set with AI triage":
    "按 Agent 导入最近几个会话，由 AI 分组体检并标出 Good / Bad",
  "Import recent workflow executions with node spans to build a Golden Set":
    "导入一段时间的 Workflow 执行记录与节点 Span，标出 Good / Bad",
  "Step 1/3: Pick an agent's recent sessions (or a workflow) and time range. AI Judge will group intents, diagnose health from Skill & Tool spans, and suggest Good / Bad / Redesign.":
    "第 1/3 步：选择 Agent 的最近几个会话（或 Workflow）与时间范围，AI Judge 将结合 Skill 与 Tool Span 自动做意图分组、健康度体检，并给出 Good / Bad / Redesign 建议。",
  "From Agent Recent Sessions": "按 Agent 导入最近会话",
  "Select agent": "选择 Agent / 成员",
  "Choose an agent": "请选择一个 Agent",
  "Recent sessions to load": "拉取最近会话数",
  "Last {n}": "最近 {n} 个",
  "Sessions included ({selected} of {total})": "已选会话（{selected} / 共 {total} 个）",
  "Select all": "全选",
  "No conversations found for this agent yet.": "该 Agent 还没有历史会话。",
  "Analyze {n} session(s) with AI Judge": "用 AI Judge 体检这 {n} 个会话",
  "New experiment": "发起实验",
  "Run experiment": "运行实验",
  "ERA Coverage": "ERA 覆盖",
  "No compatible Golden Set yet. Import recent sessions or workflow runs to start your first experiment.":
    "还没有可用的 Golden Set，先导入最近会话或工作流执行记录即可发起第一次实验。",
  "Quick select count": "快速勾选会话数",
  "No conversations found in this time window.": "该时间范围内没有活跃会话。",
  "AI Judge fell back to rule triage (model unavailable or timed out).":
    "AI Judge 未响应或超时，当前为规则体检结果，可点击重试。",
  "Retry AI Judge": "重试 AI 体检",
  "Needs attention": "需关注",
  "Kept only": "仅保留项",
  "All Good": "整组标 Good",
  "Drop group": "整组丢弃",
  "Add note": "补充说明",
  "Executed model": "实际执行模型",
  "Use the launch bar above to pick a Golden Set and click Run experiment.":
    "在上方发起实验条选择 Golden Set 后点击「运行实验」。",
  Swap: "互换",
  "{n} Good": "{n} 条 Good 正例",
  "{n} Bad": "{n} 条 Bad 反例",
  "{n} Redesign": "{n} 条需重设计",
  "LLM Judge rubric (optional)": "LLM 裁判评分标准（可选）",
  "Describe what a passing response must do or avoid (scored 1-5, pass >= 4)…":
    "描述通过标准或禁止行为（1–5 分制，≥4 分为通过）…",
  "Missed Skill": "未触发 Skill",
  "Tool error": "工具调用出错",
  "Off-topic / hallucinated": "回答跑偏/幻觉",
  "Lost context": "上下文断裂",
  "Extracting turns & ERA spans…": "正在提取历史对话与 ERA Span…",
  "AI Judge triaging chunk {done}/{total}…": "AI Judge 分片体检中（{done}/{total}）…",
  "Finalizing triage…": "正在汇总体检结果…",
  "Extracted {items} turn(s) across {convs} session(s)": "已提取 {convs} 个会话共 {items} 条对话",
  "Sample healthy (1/group)": "健康组每组抽 1 条",
  "Sampled 1 representative turn per healthy group ({n} dropped)":
    "已为每个全绿健康组保留 1 条代表样本（丢弃 {n} 条常规项）",
  "Healthy groups already sampled": "各健康组已是精简抽样状态",
  "Jump straight into an eval dimension with this Golden Set pre-selected in the Launch Bar.":
    "可直接跳转至对应评测维度，顶部发起条会自动预选该 Golden Set。",
  "Run Workflow Eval now": "立即跑工作流评测",
  "Run Skill Eval now": "立即跑 Skill 评测",
  "Run Persona Eval": "跑角色评测",
  "ERA: {n} uncovered or degraded asset(s)": "ERA 发现 {n} 个未覆盖或线上退化资产",
  "Curate from ERA": "从 ERA 抽样建用例",
  "Run baseline with {name}": "用「{name}」跑第一次基线实验",
  "Re-run & Diff": "复跑并对比",
  "Edit target": "编辑目标",
  Quality: "质量",
  "tool err {pct}": "工具错 {pct}",
  "Stale eval": "评测已过期",
  "Latest eval ran on v:{evalVer}, but live ERA is on v:{liveVer}":
    "最近评测跑在 v:{evalVer}，当前线上版本已是 v:{liveVer}",
  "Re-eval new version": "重评新版本",
  "ERA Spans": "ERA 链路",
  "Workflow ERA Spans": "工作流 ERA 链路树",
  "No ERA spans projected for this execution.": "该次工作流执行暂无可投影的 ERA Span。",
  Evaluations: "评估实验",
  Personas: "角色",
  "Agent Lab · Evaluations": "Agent Lab · 评估实验",
  "Evaluation dimension": "评估维度",
  "Experiment template": "实验模板",
  "Baseline (1x)": "基线摸底（1x）",
  "Measure the current live setup once to establish a reference score.":
    "按当前线上配置跑 1 遍，快速拿到基准分。",
  "Stability (3x)": "稳定性压测（3x）",
  "Run each case 3 times to check pass^3 consistency and catch flaky replies.":
    "每题连跑 3 遍，检测 pass^3 稳定性、排查偶发抽风。",
  "Speed & Cost": "降本提速",
  "Lower reasoning effort (low) and try a faster model to test latency & cost savings.":
    "切低推理深度并优先尝试快模型，验证省钱提速后是否掉分。",
  "Prompt / Draft A/B": "提示词 / 草案对比",
  "Isolate a prompt tweak or pending workflow draft to compare against baseline.":
    "隔离试改提示词或待审工作流草案，与基线做 A/B 对比。",
  "Configure A/B": "配置 A/B",
  Knobs: "调旋钮",
  "Workflow check": "工作流验收",
  "Optional JSON input, e.g. {}": "可选 JSON 输入，默认 {}",
  "Workflow input JSON": "工作流输入 JSON",
  "Testing pending draft": "正在测待审草案",
  "Test live version": "测试线上版本",
  "Run workflow check": "一键验收工作流",
  "Workflow contract check": "工作流契约验收",
  "Auto-generated workflow contract check (exit=success & budget guard).":
    "自动生成的工作流验收契约（校验正常退出与预算护栏）。",
  "Workflow test input must be a JSON object, e.g. {}": "工作流测试输入必须是 JSON 对象，例如 {}",
  "Workflow test input must be valid JSON": "工作流测试输入必须是合法 JSON",
  "Go to Golden Sets": "前往黄金集",
  "No compatible Golden Set yet. Import recent agent sessions in Golden Sets to start your first experiment.":
    "还没有可用的黄金集，请先到「黄金集」导入 Agent 历史会话。",
  "Import real agent sessions, let AI group intents and diagnose health, label Good / Bad, and reuse across Skill & Persona evaluations.":
    "从 Agent 真实历史会话导入，由 AI 分组意图并体检健康度，标注 Good / Bad 后复用到 Skill 与角色评估。",
  "Step 1/3: Pick an agent's recent sessions and time range. AI Judge will group intents, diagnose health from Skill & Tool spans, and suggest Good / Bad / Redesign.":
    "第 1/3 步：选择 Agent 的近期会话与时间范围。AI Judge 会自动归类意图、结合 Skill 与 Tool 链路诊断健康度并给出 Good / Bad / Redesign 建议。",
  "View trace": "查看 Trace",
  "Hide trace": "收起 Trace",
  "Open full trace": "独立页打开",
  "No ERA spans recorded for this trial yet.": "该次试验暂无记录到的 ERA Span。",
  "Hold · Regressions": "暂缓上线 · 存在回退",
  "Recommended to adopt": "建议上线",
  "No pass-rate change": "通过率持平",
  "Changed only ({n})": "仅看变化（{n}）",
  "All cases ({n})": "全部用例（{n}）",
  "All cases had identical pass/fail results.": "全部用例的通过/失败结果均未发生变化。",
  "Artifact produced": "产出物校验",
  "With Skill": "带 Skill",
  "Without Skill (Bare)": "无 Skill（裸模型）",
  "Natural Trigger": "自然触发",
  "With Skill (Input -> Output)": "带 Skill 直接测产出",
  "Without Skill (Bare baseline)": "无 Skill 裸模型基线",
  "Natural Trigger (via agent)": "通过 Agent 自然触发",
  "Skill execution mode": "Skill 执行方式",
  "Directly executes tasks with this SKILL.md (or your sandbox edits below) so output quality is measured cleanly.":
    "直接带着该 SKILL.md（或下方沙盒修改版）执行任务，纯粹衡量产出与产物质量，不受派活路由干扰。",
  "Runs the exact same tasks without this Skill so you can measure true Skill lift in A/B Diff.":
    "用同一套输入、同模型不带该 Skill 跑一遍基线，在 A/B 对比中直接量化 Skill 带来的真实提升。",
  "Runs through the agent's normal conversation router to test whether the Skill triggers naturally.":
    "走成员正常对话路由，测试模型是否会自动唤起该 Skill。",
  "Experimental SKILL.md (sandbox)": "实验版 SKILL.md（隔离沙盒）",
  "Reset to live SKILL.md": "还原线上 SKILL.md",
  "Loading live SKILL.md…": "正在读取线上 SKILL.md…",
  "Edit SKILL.md instructions to test in this isolated experiment…":
    "修改 SKILL.md 指令并在本次隔离实验中试跑验证…",
  "View experimental SKILL.md override": "查看本次实验的 SKILL.md 覆盖内容",
  "Output & Artifacts": "实际产出与产物",
  "Baseline output": "基线产出",
  "Candidate output": "实验组产出",
  "{n} artifact(s)": "{n} 个产物",
  "Preview {name}": "预览 {name}",
  "Generate from SKILL.md": "从 SKILL.md 出题",
  "Generate cases": "AI 出题",
  "Generate Skill Cases from SKILL.md": "读 SKILL.md 生成 Skill 测试题",
  "Reads the Skill's SKILL.md and synthesizes self-contained Input -> Expected Output / Artifact cases. Save as a new Golden Set or append to an existing one alongside real-session cases.":
    "自动读取目标 Skill 的 SKILL.md，生成自包含的「输入 → 期望产出 / 产物」任务题；可新建黄金集，也可直接追加到现有黄金集中与真实对话用例合并。",
  "Select skill": "选择 Skill",
  "Case count": "出题数量",
  "Optional focus hint": "可选出题侧重点",
  "e.g. Focus on HTML chart artifacts, edge cases with missing metrics, or Chinese business reports…":
    "例如：侧重 HTML 图表产物、指标缺失边界场景、或中文业务周报…",
  "Regenerate cases": "重新生成",
  "Generated {n} Input -> Output case(s)": "已生成 {n} 道「输入 → 产出」测试题",
  "Heuristic fallback": "规则兜底生成",
  "AI generated": "AI 出题",
  "Expects artifact": "需产出产物",
  "Append to": "追加到",
  "Save {n} case(s) to Golden Set": "保存 {n} 道题到黄金集",
  "Saved {n} case(s) to Golden Set {id}": "已保存 {n} 道题到黄金集 {id}",
  "Keep at least one case": "请至少保留一道用例",
  "Golden Set ID is required": "请填写黄金集 ID",
  "Failed to generate Skill cases": "生成 Skill 测试题失败",
  "Failed to save": "保存失败",
  "Input -> Output / Artifact Golden Set generated from {skill} SKILL.md":
    "由 {skill} 的 SKILL.md 自动生成的输入→产出/产物黄金集",
  "With vs Bare A/B": "带/无 Skill 对比",
  "Started With-Skill vs Bare baseline A/B comparison":
    "已同时发起「无 Skill 裸模型」与「带 Skill」A/B 对比实验",
  "{n} AI": "{n} AI出题",
  "{n} Chat": "{n} 真实对话",
  "Combine AI-generated Skill task cases (from SKILL.md) with real-session cases (from Agent chats) in unified, Git-versioned Golden Sets.":
    "把「从 SKILL.md 自动出题」与「从 Agent 真实会话发掘」统一沉淀到 Git 版本化的黄金集中，自由组合复用。",
  "Build Golden Sets by generating Input -> Output cases from SKILL.md or importing real agent sessions with AI triage.":
    "可通过「从 SKILL.md 出题」冷启动，或「导入 Agent 真实会话」经 AI 体检沉淀黄金集。",
  "No Skill Golden Set yet. Generate Input -> Output & Artifact cases directly from SKILL.md to start.":
    "还没有可用的 Skill 黄金集，点击右侧直接读 SKILL.md 生成「输入 → 产出/产物」测试题即可开测。",
  "Evaluate Input -> Output & Artifact quality with SKILL.md directly, compare With-Skill vs Bare model baseline, and iterate safely in sandbox.":
    "直接带着 SKILL.md 测「输入 → 产出/产物」质量，一键对比裸模型基线，并在沙盒里安全迭代技能指令。",
  "Run 1-click contract checks against live workflows or pending drafts, track 7d ERA health, and inspect cross-layer traces inline.":
    "一键对线上工作流或待审草案跑契约验收，盯住 7 天 ERA 健康度，并原地展开跨层调用链路。",
  "Verify each member's SOUL.md persona, model choice, and routing discipline against curated real-session Golden Sets before rolling out changes.":
    "用真实历史会话沉淀的黄金集检验成员的 SOUL.md 人设、模型选型与派活路由纪律，验证通过再上线。",
  "Choose a baseline and a candidate eval run above to inspect regressions, output & artifact diffs, latency deltas, and cost changes.":
    "在上方选择基线与实验组，并排对比通过率回退、实际产出与产物差异、耗时及成本变化。",
  "Type & Target": "类型与目标",
  "New Workflow Golden Set": "新建 Workflow 题库",
  "Workflow Golden Set": "Workflow 黄金集",
  "Workflow test cases with explicit JSON inputs, isolated fixtures, and expected node/exit assertions.":
    "带显式 JSON 输入、隔离测试目录/仓库夹具与节点/退出校验的 Workflow 测试题库。",
  "Organize reusable Skill, Persona, and Workflow test suites — combine AI-generated cases, real-session discoveries, and isolated workflow fixtures.":
    "按 Skill、Persona、Workflow 三类管理黄金集——支持从 SKILL.md 出题、从真实会话发掘、以及为工作流配置隔离测试夹具。",
  "Build Skill, Persona, or Workflow Golden Sets to run repeatable evaluations.":
    "可分别创建 Skill、Persona 或 Workflow 黄金集，用于可重复的离线评估实验。",
  "Create an experiment, pick a Golden Set and template, inspect outputs & traces, and compare A/B results before adopting changes.":
    "创建实验、选择题库与实验模板，查看每次实验的产出与执行链路，并通过 A/B 对比确认后再上线。",
  "Click New experiment to choose a target, Golden Set, and experiment template.":
    "点击「新建实验」，选择要测试的对象、题库和实验模板即可开始。",
  "Choose what to evaluate, pick a Golden Set, and select an experiment template to run.":
    "依次选择要评估的对象、对应题库和实验模板，即可一键开始实验。",
  "1. What are you evaluating?": "1. 选择要评估的对象",
  "2. Select Golden Set (test cases)": "2. 选择题库（黄金集）",
  "3. Choose experiment template": "3. 选择实验模板",
  "No Skill Golden Set yet. Generate cases from SKILL.md in one click.":
    "还没有 Skill 题库，可一键读 SKILL.md 自动生成测试题。",
  "No Persona Golden Set yet. Import recent agent sessions first.":
    "还没有 Persona 题库，请先从 Agent 近期真实会话导入。",
  "No Workflow Golden Set yet. Create a test suite with isolated inputs & fixtures, or run a quick check.":
    "还没有 Workflow 题库，可新建带隔离测试目录/参数的题库，或直接跑一次快速验收。",
  "Run both Without-Skill (bare baseline) and With-Skill back-to-back and open A/B Diff to measure true Skill lift.":
    "同时跑一遍「无 Skill 裸模型基线」和「带 Skill 实验组」，自动打开 A/B 对比量化真实提升。",
  "Customize knobs…": "高级旋钮配置…",
  "Run With vs Bare A/B": "运行带/无 Skill 对比",
  "Isolated project ID (optional)": "隔离测试项目 ID（可选）",
  "e.g. demo-repo (runs in isolated worktree)": "例如 demo-repo（在独立工作目录中运行）",
  "Auto-approve human gates": "自动通过人工审批节点",
  "Pause at human approval gates": "遇到人工审批时暂停",
  "Selected {n}/2": "已选 {n}/2 条",
  "Compare selected": "对比已选实验",
  "Select for A/B comparison": "勾选用于 A/B 对比",
  "Comparing two selected experiments": "正在对比已勾选的两次实验",
};
