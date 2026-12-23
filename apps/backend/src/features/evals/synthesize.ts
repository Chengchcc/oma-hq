import type { AiJsonAdvisor } from "../../infra/ai-advisor.js";
import { type EvalCase, type GraderSpec, graderSpecSchema } from "./domain.js";

export interface RunSynthesisContext {
  readonly runId: string;
  readonly agentId: string;
  readonly userInput: string;
  readonly assistantOutput: string;
  readonly toolNames: readonly string[];
  readonly toolErrors: readonly string[];
  readonly error?: string | null;
  /** Optional positive reference output from a satisfactory Rewind & Replay branch. */
  readonly goodAssistantOutput?: string;
  readonly goodToolNames?: readonly string[];
  readonly feedback?: string;
  readonly preferredSuiteId?: string;
  readonly existingSuites: ReadonlyArray<{
    id: string;
    name: string;
    targetKind: string;
    targetRef: string;
  }>;
}

export interface SynthesizedEvalCase {
  readonly suiteId: string;
  readonly suiteName: string;
  readonly createSuiteIfMissing: boolean;
  readonly targetKind: "agent";
  readonly targetRef: string;
  readonly case: EvalCase;
  readonly rationale: string;
  readonly source: "ai" | "heuristic";
  readonly advisorModel?: string;
}

function sanitizeIdPart(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || "agent";
}

function pickSuiteForAgent(ctx: RunSynthesisContext): {
  suiteId: string;
  suiteName: string;
  createSuiteIfMissing: boolean;
} {
  if (ctx.preferredSuiteId?.trim()) {
    const id = ctx.preferredSuiteId.trim();
    const hit = ctx.existingSuites.find((s) => s.id === id);
    return {
      suiteId: id,
      suiteName: hit?.name ?? id,
      createSuiteIfMissing: !hit,
    };
  }
  const matched = ctx.existingSuites.find(
    (s) => s.targetKind === "agent" && s.targetRef === ctx.agentId,
  );
  if (matched) {
    return {
      suiteId: matched.id,
      suiteName: matched.name,
      createSuiteIfMissing: false,
    };
  }
  const id = `${sanitizeIdPart(ctx.agentId)}-regression`;
  return {
    suiteId: id,
    suiteName: `${ctx.agentId} Regression Suite`,
    createSuiteIfMissing: true,
  };
}

/** Deterministic synthesis of a regression EvalCase from a production run and
 *  optional 1-sentence human correction. Instant and zero-cost. */
export function synthesizeCaseHeuristically(ctx: RunSynthesisContext): SynthesizedEvalCase {
  const suite = pickSuiteForAgent(ctx);
  const feedback = (ctx.feedback ?? "").trim();
  const graders: GraderSpec[] = [];

  // Infer concrete routing/tool assertions from explicit human correction text.
  if (feedback) {
    if (/(?:不要派|别派|不需要派|直接回答|不用dispatch|no dispatch)/i.test(feedback)) {
      graders.push({ type: "tool_forbidden", toolName: "dispatch" });
    } else if (/(?:应该派|要派给|派发给|dispatch)/i.test(feedback)) {
      graders.push({ type: "tool_called", toolName: "dispatch", minCalls: 1 });
    }
    if (/(?:先问|应该问|追问|澄清|ask_question)/i.test(feedback)) {
      graders.push({ type: "tool_called", toolName: "ask_question", minCalls: 1 });
    }
  }

  const goodOutput = (ctx.goodAssistantOutput ?? "").trim();
  const rubric = goodOutput
    ? `回答应达到重跑正样本的质量标准（参考要点：「${goodOutput.slice(0, 220)}」），避免原分支的缺陷${feedback ? `（用户补充：${feedback}）` : ""}，直接准确解决用户诉求。`
    : feedback
      ? `回答必须满足用户的纠偏要求：「${feedback}」。同时准确、简洁地回应原问题，不编造未验证的事实。`
      : ctx.error
        ? `执行必须稳定完成且不出现错误（历史报错：${ctx.error.slice(0, 120)}），给出准确、可执行的回答。`
        : `回答必须直接、准确、简洁地解决用户诉求，避免冗长废话与无效工具重试。`;

  graders.push({
    type: "llm_judge",
    rubric,
    minScore: 4,
  });

  const cleanInput = ctx.userInput.trim() || `Replay run ${ctx.runId}`;
  const caseName = feedback
    ? `${feedback.slice(0, 36)} · ${cleanInput.slice(0, 24)}`
    : goodOutput
      ? `对比回归 · ${cleanInput.slice(0, 42)}`
      : cleanInput.slice(0, 56);

  return {
    suiteId: suite.suiteId,
    suiteName: suite.suiteName,
    createSuiteIfMissing: suite.createSuiteIfMissing,
    targetKind: "agent",
    targetRef: ctx.agentId,
    case: {
      id: `reg-${ctx.runId.slice(0, 8)}`,
      name: caseName,
      tags: goodOutput ? ["rewind-contrast", "regression"] : ["chat-feedback", "regression"],
      input: cleanInput,
      graders,
      budget: { maxDurationMs: 90_000, maxToolCalls: 12 },
    },
    rationale: goodOutput
      ? `基于 Rewind 原分支（负样本）与重跑分支（正样本）的真实对比生成语义 Rubric，后续调优会自动守住该质量线。`
      : feedback
        ? `根据你的纠偏「${feedback.slice(0, 60)}」生成了语义 Rubric${graders.length > 1 ? "与工具路由断言" : ""}，后续调优会自动回归验证。`
        : `基于该轮真实对话生成回归用例（含 LLM 质量评判 Rubric），防止同类问题复发。`,
    source: "heuristic",
  };
}

interface AiSynthesizedPayload {
  name?: string;
  rationale?: string;
  rubric?: string;
  expectedTools?: string[];
  forbiddenTools?: string[];
  tags?: string[];
}

/** Synthesize a regression EvalCase from a production run using `aiAdvisor`
 *  when available, falling back cleanly to deterministic heuristics. */
export async function synthesizeEvalCase(
  ctx: RunSynthesisContext,
  opts?: { advisor?: AiJsonAdvisor | null; useAi?: boolean },
): Promise<SynthesizedEvalCase> {
  const baseline = synthesizeCaseHeuristically(ctx);
  if (opts?.useAi === false || !opts?.advisor) return baseline;

  const systemPrompt = [
    "你是 OmaHQ 的 AI 自评估用例设计师。根据一次真实生产对话与主人的纠偏意见（如提供了重跑后的正样本回复 goodAssistantOutput，请重点对比原回复与正样本的差异），提炼出 1 条最小可复现的回归测试用例。",
    "严格只输出 JSON 对象，包含字段：",
    '- "name": string（不超过 48 字的简短用例标题）',
    '- "rationale": string（一句话说明这条用例防什么退化）',
    '- "rubric": string（具体可判定的评分标准，4/5 分以上为通过，避免空泛套话）',
    '- "expectedTools": string[]（可选，明确必须调用的工具名，如 ["dispatch"] 或 ["ask_question"]；不确定就留空数组）',
    '- "forbiddenTools": string[]（可选，明确禁止调用的工具名；不确定就留空数组）',
    '- "tags": string[]（1-3 个英文短标签）',
  ].join("\n");

  const userPrompt = JSON.stringify(
    {
      agentId: ctx.agentId,
      userInput: ctx.userInput.slice(0, 800),
      badAssistantOutputExcerpt: ctx.assistantOutput.slice(0, 800),
      badToolNames: ctx.toolNames.slice(0, 12),
      toolErrors: ctx.toolErrors.slice(0, 4),
      runError: ctx.error ?? null,
      ...(ctx.goodAssistantOutput
        ? {
            goodAssistantOutputExcerpt: ctx.goodAssistantOutput.slice(0, 800),
            goodToolNames: (ctx.goodToolNames ?? []).slice(0, 12),
          }
        : {}),
      humanFeedback: ctx.feedback ?? "",
    },
    null,
    2,
  );

  const aiRes = await opts.advisor.askJson<AiSynthesizedPayload>({
    systemPrompt,
    userPrompt,
    timeoutMs: 18_000,
  });
  if (!aiRes) return baseline;

  const { data, modelId } = aiRes;
  const graders: GraderSpec[] = [];

  for (const toolName of (data.expectedTools ?? []).slice(0, 3)) {
    if (typeof toolName !== "string" || !toolName.trim()) continue;
    const parsed = graderSpecSchema.safeParse({
      type: "tool_called",
      toolName: toolName.trim(),
      minCalls: 1,
    });
    if (parsed.success) graders.push(parsed.data);
  }
  for (const toolName of (data.forbiddenTools ?? []).slice(0, 3)) {
    if (typeof toolName !== "string" || !toolName.trim()) continue;
    const parsed = graderSpecSchema.safeParse({
      type: "tool_forbidden",
      toolName: toolName.trim(),
    });
    if (parsed.success) graders.push(parsed.data);
  }

  const rubric =
    typeof data.rubric === "string" && data.rubric.trim().length >= 8
      ? data.rubric.trim()
      : (
          baseline.case.graders.find((g) => g.type === "llm_judge") as
            | { rubric: string }
            | undefined
        )?.rubric;

  if (rubric) {
    graders.push({ type: "llm_judge", rubric, minScore: 4 });
  }

  const finalGraders = graders.length > 0 ? graders : baseline.case.graders;
  const tags = Array.isArray(data.tags)
    ? [
        ...new Set([
          ...data.tags
            .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
            .map((t) => t.trim().slice(0, 24)),
          "chat-feedback",
          "regression",
        ]),
      ].slice(0, 5)
    : baseline.case.tags;

  return {
    ...baseline,
    case: {
      ...baseline.case,
      name:
        typeof data.name === "string" && data.name.trim()
          ? data.name.trim().slice(0, 64)
          : baseline.case.name,
      tags,
      graders: finalGraders,
    },
    rationale:
      typeof data.rationale === "string" && data.rationale.trim()
        ? data.rationale.trim().slice(0, 200)
        : baseline.rationale,
    source: "ai",
    advisorModel: modelId,
  };
}

/** Execute an `llm_judge` grader using OmaHQ's `AiJsonAdvisor`. */
export async function judgeWithAdvisor(
  advisor: AiJsonAdvisor,
  input: {
    rubric: string;
    input: string | Record<string, unknown>;
    outputText: string;
    artifacts?: readonly {
      url: string;
      filename: string;
      mimeType: string;
      size: number;
      textPreview?: string;
    }[];
    modelId?: string;
  },
): Promise<{ pass: boolean; score: number; reason: string }> {
  const systemPrompt = [
    "You are an impartial, strict evaluation judge for an AI assistant or Skill.",
    "Evaluate both the assistant's text reply AND any produced artifacts (files, documents, HTML, JSON, images) against the rubric.",
    "Score on a 1 to 5 integer scale (5=fully satisfies every requirement, 4=satisfies with minor polish possible, 3=partially satisfies, 2=misses key requirement, 1=fails or fabricates).",
    'Return ONLY a JSON object: {"pass": boolean, "score": number, "reason": string}.',
    "Keep reason concise (one sentence citing concrete evidence from the output or artifacts).",
  ].join("\n");

  const artifactSummaries =
    input.artifacts && input.artifacts.length > 0
      ? input.artifacts.slice(0, 6).map((a) => ({
          filename: a.filename,
          mimeType: a.mimeType,
          sizeBytes: a.size,
          url: a.url,
          ...(a.textPreview ? { contentPreview: a.textPreview.slice(0, 2000) } : {}),
        }))
      : undefined;

  const userPrompt = JSON.stringify(
    {
      rubric: input.rubric,
      userInput:
        typeof input.input === "string"
          ? input.input.slice(0, 1500)
          : JSON.stringify(input.input).slice(0, 1500),
      assistantOutput: input.outputText.slice(0, 3000),
      ...(artifactSummaries ? { producedArtifacts: artifactSummaries } : {}),
    },
    null,
    2,
  );

  const res = await advisor.askJson<{ pass?: unknown; score?: unknown; reason?: unknown }>({
    systemPrompt,
    userPrompt,
    modelOverride: input.modelId,
    timeoutMs: 25_000,
  });
  if (!res) {
    return {
      pass: false,
      score: 0,
      reason: "LLM judge call failed or returned invalid JSON",
    };
  }
  const rawScore = Number(res.data.score);
  const score = Number.isFinite(rawScore) ? Math.max(0, Math.min(5, Math.round(rawScore))) : 0;
  const pass = typeof res.data.pass === "boolean" ? res.data.pass : score >= 4;
  const reason =
    typeof res.data.reason === "string" && res.data.reason.trim()
      ? res.data.reason.trim().slice(0, 260)
      : `Judge scored ${score}/5`;
  return { pass, score, reason };
}
