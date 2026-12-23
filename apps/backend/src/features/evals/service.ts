import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AiJsonAdvisor } from "../../infra/ai-advisor.js";
import { NotFoundError, ValidationError } from "../../infra/domain-errors.js";
import { GOLDEN_INTENT_CASES } from "../product-tools/golden-intent.cases.js";
import type { EraSpanStore } from "../runtime-ops/index.js";
import type { EvalSqliteStore } from "./adapter-sqlite.js";
import { diagnoseEvalRun, type EvalDiagnosis, type EvalKnobRecipe } from "./diagnose.js";
import {
  diffEvalRuns,
  type EvalCase,
  type EvalCaseResultRow,
  type EvalDatasetKind,
  type EvalRunDiff,
  type EvalRunRow,
  type EvalRunStatus,
  type EvalSkillMode,
  type EvalSuite,
  type EvalTarget,
  type GraderSpec,
  graderSpecSchema,
  type RunFeedbackRow,
  resolveEvalTarget,
  summarizeEvalResults,
} from "./domain.js";
import type { FeedbackRequirementAction } from "./feedback-closure.js";
import { type GraderRuntimeDeps, gradeEvalTrial, type TrialObservation } from "./graders.js";
import {
  type GeneratedSkillCasesResponse,
  generateSkillCasesWithAdvisor,
  type ResolvedSkillSource,
} from "./skill-eval.js";
import type { EvalSuiteCommitInfo, EvalSuiteStore } from "./suite-store.js";
import { type SynthesizedEvalCase, synthesizeEvalCase } from "./synthesize.js";
import {
  type BatchSynthesisItemInput,
  type BatchSynthesisResponse,
  type ExtractedSource,
  extractAgentTriageSource,
  extractConversationTriageSource,
  extractWorkflowTriageSource,
  synthesizeBatchWithAdvisor,
  type TriageImportResponse,
  type TriageProgressEvent,
  triageImportWithAdvisor,
} from "./triage-import.js";
export type AutoTuneGoal = "pass_rate" | "cost" | "latency" | "balanced";

export interface AutoTuneCandidateOutcome {
  readonly recipe: EvalKnobRecipe;
  readonly evalRunId: string;
  readonly status: EvalRunStatus;
  readonly passRate: number;
  readonly p95DurationMs: number;
  readonly totalCostUsd: number;
  readonly deltaPassRate: number;
  readonly deltaP95DurationMs: number | null;
  readonly deltaCostUsd: number;
  readonly regressions: number;
  readonly improvements: number;
  readonly qualified: boolean;
  readonly rejectReason?: string;
}

export interface ForkComparisonRunFact {
  readonly runId: string;
  readonly status: string;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly durationMs: number | null;
  readonly costUsd: number;
  readonly outputPreview: string;
}

export interface ForkComparisonSummary {
  readonly conversationId: string;
  readonly forkSourceId: string;
  readonly forkFromSeq: number;
  readonly agentId: string;
  readonly knobs: {
    readonly modelOverride?: string;
    readonly reasoningEffort?: "none" | "low" | "high" | "max";
    readonly promptPatch?: string;
    readonly toolOverrideCount: number;
  };
  readonly hasKnobChanges: boolean;
  readonly original: ForkComparisonRunFact | null;
  readonly forked: ForkComparisonRunFact | null;
  readonly deltaDurationMs: number | null;
  readonly deltaCostUsd: number | null;
}

export interface AutoTuneResult {
  readonly baselineRunId: string;
  readonly suiteId: string;
  readonly goal: AutoTuneGoal;
  readonly status: "proposed" | "winner_found" | "no_improvement" | "no_candidates";
  readonly diagnosisSummary: string;
  readonly totalSpentUsd: number;
  readonly trials: AutoTuneCandidateOutcome[];
  readonly winner: AutoTuneCandidateOutcome | null;
  readonly proposalId: string | null;
  readonly targetAgentId: string | null;
}

export interface EvalCaseExecutionResult {
  readonly runId?: string | null;
  readonly workflowExecutionId?: string | null;
  readonly observation: TrialObservation;
}

export interface EvalExecutionHooks {
  /** Execute a `skill` or `agent` eval case trial through the real Agent Run
   *  pipeline with `authorization = "eval:<evalRunId>"`. */
  readonly runAgentCase: (input: {
    evalRunId: string;
    suite: EvalSuite;
    evalCase: EvalCase;
    trialIndex: number;
    modelOverride?: string;
    promptOverride?: string;
    reasoningEffort?: "none" | "low" | "high" | "max";
    skillMode?: EvalSkillMode;
    workDir?: string;
  }) => Promise<EvalCaseExecutionResult>;
  /** Execute a `workflow` eval case trial through the real Workflow engine
   *  with `triggeredBy = "eval:<evalRunId>"`. When `proposalId` is set, runs the
   *  pending `workflow_definition` proposal payload instead of the saved file. */
  readonly runWorkflowCase: (input: {
    evalRunId: string;
    suite: EvalSuite;
    evalCase: EvalCase;
    trialIndex: number;
    modelOverride?: string;
    proposalId?: string;
    workDir?: string;
  }) => Promise<EvalCaseExecutionResult>;
  /** Optional isolated worktree preparation for cases declaring `fixture.projectId`. */
  readonly prepareProjectWorktree?: (input: {
    projectId: string;
    ref?: string;
    evalRunId: string;
    caseId: string;
  }) => Promise<{ path: string; cleanup: () => Promise<void> }>;
  /** Optional command runner & LLM judge passed to `gradeEvalTrial`. */
  readonly graders?: GraderRuntimeDeps;
}

export interface EvalServiceDeps {
  readonly db: Database;
  readonly suiteStore: EvalSuiteStore;
  readonly sqliteStore: EvalSqliteStore;
  readonly ulid: () => string;
  readonly execution: EvalExecutionHooks;
  readonly eraSpanStore?: EraSpanStore;
  readonly diagnoseHooks?: {
    readonly getLiveSoul?: (agentId: string) => Promise<string | null>;
    readonly listAvailableModels?: () => Promise<readonly string[]>;
    readonly advisor?: AiJsonAdvisor | null;
  };
  readonly skillSourceHooks?: {
    readonly getSkillSource?: (skillName: string) => Promise<ResolvedSkillSource | null>;
    readonly onSkillAdopted?: (
      resolved: ResolvedSkillSource,
      content: string,
    ) => void | Promise<void>;
  };
  readonly autoTuneHooks?: {
    /** File a durable `agent_config` proposal for a verified winning Auto-Tune candidate. */
    readonly proposeWinningAgentConfig?: (input: {
      agentId: string;
      conversationId?: string;
      modelOverride?: string;
      reasoningEffort?: "none" | "low" | "high" | "max";
      promptOverride?: string;
      summary: string;
      comparison: {
        baselineRunId: string;
        candidateRunId: string;
        suiteId: string;
        goal: AutoTuneGoal;
        passRateBefore: number;
        passRateAfter: number;
        p95DeltaMs: number;
        costDeltaUsd: number;
      };
    }) => Promise<{ proposalId: string } | null>;
  };
  readonly feedbackHooks?: {
    /** Assess whether human feedback on a Run should auto-close or reopen an active Requirement. */
    readonly onFeedbackSaved?: (input: {
      runId: string;
      rating: "up" | "down";
      tags: readonly string[];
      note: string | null;
    }) => Promise<FeedbackRequirementAction>;
  };
}

/** Built-in showcase suite derived from ADR 0057's `GOLDEN_INTENT_CASES` so
 *  `/system/evals` is immediately useful out of the box. */
export function buildDefaultRoutingSuite(frontAgentId: string): EvalSuite {
  return {
    id: "front-desk-routing",
    name: "Front Desk Routing (ADR 0057)",
    description:
      "Regression suite checking front-desk answer / ask / dispatch routing discipline across representative requests.",
    target: { kind: "agent", ref: frontAgentId },
    defaultTrials: 1,
    budget: { concurrency: 2, maxTotalCostUsd: 0.5 },
    cases: GOLDEN_INTENT_CASES.slice(0, 8).map((c, idx) => {
      const graders: GraderSpec[] = [];
      if (c.expected.action === "dispatch") {
        graders.push({ type: "tool_called", toolName: "dispatch", minCalls: 1 });
      } else if (c.expected.action === "ask") {
        graders.push({ type: "tool_called", toolName: "ask_question", minCalls: 1 });
      } else {
        graders.push({ type: "tool_forbidden", toolName: "dispatch" });
        graders.push({ type: "tool_forbidden", toolName: "ask_question" });
      }
      const verbTag = "verb" in c.expected ? [c.expected.verb] : [];
      return {
        id: `golden-${String(idx + 1).padStart(2, "0")}`,
        name: c.message.slice(0, 48),
        tags: ["routing", c.expected.action, ...verbTag],
        input: c.message,
        graders,
        budget: { maxDurationMs: 60_000, maxToolCalls: 8, maxCostUsd: 0.08 },
      };
    }),
  };
}

export function createEvalService(deps: EvalServiceDeps) {
  const { db, suiteStore, sqliteStore, ulid, execution } = deps;
  const cancelledRuns = new Set<string>();
  const inflightRuns = new Map<string, Promise<EvalRunRow>>();

  /** Extract real user prompt, assistant reply, and tool facts from a persisted
   *  production Agent Run (`branch_input_queue` + `conversation_ledger` + `terminal_result`). */
  function extractRunContext(runId: string): {
    runId: string;
    agentId: string;
    conversationId: string;
    userInput: string;
    assistantOutput: string;
    toolNames: string[];
    toolErrors: string[];
    error: string | null;
  } {
    const runRow = db
      .query(
        `SELECT run_id AS runId, agent_id AS agentId, conversation_id AS conversationId,
                created_at AS createdAt, terminal_result AS terminalResult
           FROM agent_run
          WHERE run_id = ?`,
      )
      .get(runId) as {
      runId: string;
      agentId: string;
      conversationId: string;
      createdAt: number;
      terminalResult: string | null;
    } | null;
    if (!runRow) throw new NotFoundError("AgentRun", runId);

    let userInput = "";
    // 1. Exact triggering input queued for this run.
    const queued = db
      .query(
        `SELECT message FROM branch_input_queue
          WHERE run_id = ?
          ORDER BY created_at ASC LIMIT 1`,
      )
      .get(runId) as { message: string } | null;
    if (queued?.message) {
      try {
        const parsed = JSON.parse(queued.message) as { text?: string };
        userInput = parsed.text?.trim() ?? "";
      } catch {
        userInput = queued.message.trim();
      }
    }
    // 2. Fallback: latest user message in conversation_ledger (production stores kind='message'
    //    with role='user'; legacy fixtures may store kind='user').
    if (!userInput) {
      const msgRow = db
        .query(
          `SELECT content FROM conversation_ledger
            WHERE conversation_id = ?
              AND ((kind = 'message' AND json_extract(content, '$.role') = 'user') OR kind = 'user')
              AND ts <= ?
            ORDER BY seq DESC LIMIT 1`,
        )
        .get(runRow.conversationId, runRow.createdAt + 2000) as { content: string } | null;
      if (msgRow?.content) {
        try {
          const parsed = JSON.parse(msgRow.content) as { text?: string };
          userInput = parsed.text?.trim() || "";
        } catch {
          userInput = msgRow.content.trim();
        }
      }
    }

    let assistantOutput = "";
    let runError: string | null = null;
    const toolNames: string[] = [];
    const toolErrors: string[] = [];
    if (runRow.terminalResult) {
      try {
        const outcome = JSON.parse(runRow.terminalResult) as {
          error?: string;
          messages?: Array<{
            role?: string;
            text?: string;
            blocks?: Array<{
              type?: string;
              name?: string;
              is_error?: boolean;
              content?: string;
            }>;
          }>;
        };
        if (typeof outcome.error === "string" && outcome.error.trim()) {
          runError = outcome.error.trim();
        }
        const msgs = outcome.messages ?? [];
        for (const m of msgs) {
          if (m.role === "assistant" && typeof m.text === "string" && m.text.trim()) {
            assistantOutput = m.text.trim();
          }
          for (const b of m.blocks ?? []) {
            if (b.type === "tool_use" && typeof b.name === "string") {
              toolNames.push(b.name);
            } else if (b.type === "tool_result" && b.is_error && typeof b.content === "string") {
              toolErrors.push(b.content.slice(0, 140));
            }
          }
        }
      } catch {
        /* malformed terminalResult is non-fatal */
      }
    }

    return {
      runId: runRow.runId,
      agentId: runRow.agentId,
      conversationId: runRow.conversationId,
      userInput: userInput || `Replay run ${runId}`,
      assistantOutput,
      toolNames,
      toolErrors,
      error: runError,
    };
  }

  function qualifiesForGoal(
    goal: AutoTuneGoal,
    diff: EvalRunDiff,
  ): {
    qualified: boolean;
    score: number;
    rejectReason?: string;
  } {
    const p95Delta = diff.deltaP95DurationMs ?? 0;
    // Hard safety guardrail: never regress pass rate or break previously passing cases.
    if (diff.deltaPassRate < -0.001 || diff.regressions > 0) {
      return {
        qualified: false,
        score: -1,
        rejectReason: `通过率退化或引入 ${diff.regressions} 条回归失败`,
      };
    }
    if (goal === "pass_rate") {
      if (diff.deltaPassRate <= 0.001) {
        return { qualified: false, score: 0, rejectReason: "通过率未提升" };
      }
      return {
        qualified: true,
        score: diff.deltaPassRate * 100 - diff.deltaCostUsd * 10,
      };
    }
    if (goal === "cost") {
      if (diff.deltaCostUsd >= -0.0001) {
        return { qualified: false, score: 0, rejectReason: "成本未下降" };
      }
      return {
        qualified: true,
        score: -diff.deltaCostUsd * 1000 + diff.deltaPassRate * 50,
      };
    }
    if (goal === "latency") {
      if (p95Delta >= -200) {
        return { qualified: false, score: 0, rejectReason: "P95 延迟未显著下降" };
      }
      return {
        qualified: true,
        score: -p95Delta / 1000 + diff.deltaPassRate * 50,
      };
    }
    // balanced
    const improved = diff.deltaPassRate > 0.001 || p95Delta <= -500 || diff.deltaCostUsd <= -0.0005;
    if (!improved) {
      return { qualified: false, score: 0, rejectReason: "相对基线无显著改善" };
    }
    return {
      qualified: true,
      score:
        diff.deltaPassRate * 100 +
        Math.max(0, -p95Delta) / 2000 +
        Math.max(0, -diff.deltaCostUsd) * 200,
    };
  }

  async function prepareWorkDir(
    evalRunId: string,
    evalCase: EvalCase,
  ): Promise<{ workDir?: string; cleanup: () => Promise<void> }> {
    const fixture = evalCase.fixture;
    if (!fixture) return { cleanup: async () => {} };

    let dir: string;
    let baseCleanup: () => Promise<void>;
    if (fixture.projectId && execution.prepareProjectWorktree) {
      const wt = await execution.prepareProjectWorktree({
        projectId: fixture.projectId,
        ref: fixture.ref,
        evalRunId,
        caseId: evalCase.id,
      });
      dir = wt.path;
      baseCleanup = wt.cleanup;
    } else {
      dir = mkdtempSync(join(tmpdir(), `oma-hq-eval-${evalCase.id}-`));
      baseCleanup = async () => {
        rmSync(dir, { recursive: true, force: true });
      };
    }

    if (fixture.files) {
      for (const [relPath, content] of Object.entries(fixture.files)) {
        const clean = relPath.replace(/^[/\\]+/, "");
        if (clean.includes("..")) continue;
        const abs = join(dir, clean);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, "utf8");
      }
    }

    return { workDir: dir, cleanup: baseCleanup };
  }

  function extractObservedTargetVersion(
    target: EvalTarget,
    trialResults: readonly EvalCaseResultRow[],
  ): string | null {
    if (!deps.eraSpanStore) return null;
    for (const tr of trialResults) {
      if (target.kind === "workflow" && tr.workflowExecutionId) {
        const spans =
          deps.eraSpanStore.getWorkflowExecutionSpans(tr.workflowExecutionId)?.spans ?? [];
        const wfSpan = spans.find((s) => s.tags.span_type === "workflow");
        const v = wfSpan?.tags["workflow.version"];
        if (typeof v === "string" && v) return v;
      }
      if (tr.runId) {
        const spans = deps.eraSpanStore.getRunSpans(tr.runId)?.spans ?? [];
        if (target.kind === "agent") {
          const agentSpan = spans.find((s) => s.tags.span_type === "agent");
          const v = agentSpan?.tags["agent.version"];
          if (typeof v === "string" && v) return v;
        }
        if (target.kind === "skill") {
          const skillSpan = spans.find(
            (s) =>
              s.tags.span_type === "skill" &&
              (s.tags.span_name === target.ref || s.tags["skill.id"] === target.ref),
          );
          const v = skillSpan?.tags["skill.version"];
          if (typeof v === "string" && v) return v;
        }
      }
    }
    return null;
  }

  async function executeEvalRun(
    evalRunId: string,
    suite: EvalSuite,
    resolvedTarget: EvalTarget,
    casesToRun: readonly EvalCase[],
    opts: {
      trials: number;
      concurrency: number;
      maxTotalCostUsd: number | null;
      modelOverride?: string;
      promptOverride?: string;
      reasoningEffort?: "none" | "low" | "high" | "max";
      skillMode?: EvalSkillMode;
      proposalId?: string;
    },
  ): Promise<EvalRunRow> {
    const effectiveSuite: EvalSuite = { ...suite, target: resolvedTarget };
    const workItems: Array<{ evalCase: EvalCase; trialIndex: number }> = [];
    for (const evalCase of casesToRun) {
      const k = evalCase.trials ?? opts.trials;
      for (let t = 0; t < k; t++) {
        workItems.push({ evalCase, trialIndex: t });
      }
    }

    let cursor = 0;
    let spentUsd = 0;
    let budgetStopped = false;
    const results: EvalCaseResultRow[] = [];

    const worker = async () => {
      while (true) {
        if (cancelledRuns.has(evalRunId)) return;
        if (opts.maxTotalCostUsd !== null && spentUsd >= opts.maxTotalCostUsd) {
          budgetStopped = true;
          return;
        }
        const idx = cursor++;
        const item = workItems[idx];
        if (!item) return;

        const startedAt = Date.now();
        const { workDir, cleanup } = await prepareWorkDir(evalRunId, item.evalCase);
        try {
          const execRes =
            resolvedTarget.kind === "workflow"
              ? await execution.runWorkflowCase({
                  evalRunId,
                  suite: effectiveSuite,
                  evalCase: item.evalCase,
                  trialIndex: item.trialIndex,
                  modelOverride: opts.modelOverride ?? suite.defaultModel,
                  proposalId: opts.proposalId,
                  workDir,
                })
              : await execution.runAgentCase({
                  evalRunId,
                  suite: effectiveSuite,
                  evalCase: item.evalCase,
                  trialIndex: item.trialIndex,
                  modelOverride: opts.modelOverride ?? suite.defaultModel,
                  promptOverride: opts.promptOverride,
                  reasoningEffort: opts.reasoningEffort,
                  skillMode: opts.skillMode,
                  workDir,
                });
          const obs: TrialObservation = {
            ...execRes.observation,
            ...(workDir ? { workDir } : {}),
          };
          const graded = await gradeEvalTrial(item.evalCase, obs, execution.graders);
          spentUsd += obs.costUsd;
          const row = sqliteStore.recordCaseResult({
            resultId: ulid(),
            evalRunId,
            caseId: item.evalCase.id,
            trialIndex: item.trialIndex,
            runId: execRes.runId ?? null,
            workflowExecutionId: execRes.workflowExecutionId ?? null,
            passed: graded.passed,
            score: graded.score,
            graderResults: graded.graderResults,
            outputText: obs.outputText,
            artifacts: obs.artifacts,
            activeDurationMs: obs.activeDurationMs,
            toolCalls: obs.toolCalls,
            inputTokens: obs.inputTokens,
            outputTokens: obs.outputTokens,
            cacheReadTokens: obs.cacheReadTokens,
            costUsd: obs.costUsd,
            error: obs.error,
            createdAt: startedAt,
            terminalAt: Date.now(),
          });
          results.push(row);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const row = sqliteStore.recordCaseResult({
            resultId: ulid(),
            evalRunId,
            caseId: item.evalCase.id,
            trialIndex: item.trialIndex,
            passed: false,
            score: 0,
            graderResults: [
              { type: "execution", label: "execution", passed: false, score: 0, reason: msg },
            ],
            activeDurationMs: Date.now() - startedAt,
            error: msg,
            createdAt: startedAt,
            terminalAt: Date.now(),
          });
          results.push(row);
        } finally {
          await cleanup().catch(() => {});
        }
      }
    };

    const poolSize = Math.min(Math.max(1, opts.concurrency), Math.max(1, workItems.length), 8);
    await Promise.all(Array.from({ length: poolSize }, () => worker()));

    const finalStatus: EvalRunStatus = cancelledRuns.has(evalRunId)
      ? "cancelled"
      : budgetStopped
        ? "budget_stopped"
        : "completed";
    cancelledRuns.delete(evalRunId);

    const targetVersion = extractObservedTargetVersion(resolvedTarget, results);
    const summary = {
      ...summarizeEvalResults(results),
      ...(targetVersion ? { targetVersion } : {}),
    };
    return (
      sqliteStore.finishEvalRun({
        evalRunId,
        status: finalStatus,
        summary,
        error: budgetStopped
          ? `Stopped after spending $${spentUsd.toFixed(4)} (cap $${opts.maxTotalCostUsd})`
          : null,
      }) ?? sqliteStore.getEvalRun(evalRunId)!
    );
  }

  return {
    // ─── Suite CRUD + Git history ───

    listSuites() {
      return suiteStore.listSuites().map((suite) => {
        const latest = sqliteStore.listEvalRuns({ suiteId: suite.id, limit: 1 })[0] ?? null;
        return {
          ...suite,
          commit: suiteStore.headCommit(suite.id),
          latestRun: latest,
        };
      });
    },

    getSuite(suiteId: string) {
      const suite = suiteStore.readParsed(suiteId);
      if (!suite) throw new NotFoundError("EvalSuite", suiteId);
      return {
        suite,
        commit: suiteStore.headCommit(suiteId),
        history: suiteStore.history(suiteId, 20),
        recentRuns: sqliteStore.listEvalRuns({ suiteId, limit: 20 }),
      };
    },

    saveSuite(suiteId: string, body: unknown, commit?: Partial<EvalSuiteCommitInfo>) {
      try {
        return suiteStore.write(suiteId, body, {
          author: commit?.author ?? "user",
          summary: commit?.summary ?? `Update eval suite ${suiteId}`,
        });
      } catch (err) {
        throw new ValidationError(err instanceof Error ? err.message : String(err));
      }
    },

    deleteSuite(suiteId: string, author = "user") {
      const removed = suiteStore.remove(suiteId, {
        author,
        summary: `Delete eval suite ${suiteId}`,
      });
      if (!removed) throw new NotFoundError("EvalSuite", suiteId);
      return { ok: true, suiteId };
    },

    suiteHistory(suiteId: string, limit = 20) {
      if (!suiteStore.exists(suiteId)) throw new NotFoundError("EvalSuite", suiteId);
      return { suiteId, history: suiteStore.history(suiteId, limit) };
    },

    revertSuite(suiteId: string, commitHash: string, author = "user") {
      try {
        return suiteStore.revert(suiteId, commitHash, {
          author,
          summary: `Revert eval suite ${suiteId} to ${commitHash.slice(0, 8)}`,
        });
      } catch (err) {
        throw new ValidationError(err instanceof Error ? err.message : String(err));
      }
    },

    seedDefaultRoutingSuite(frontAgentId: string) {
      if (suiteStore.exists("front-desk-routing")) return null;
      return suiteStore.write("front-desk-routing", buildDefaultRoutingSuite(frontAgentId), {
        author: "system",
        summary: "Seed built-in front-desk-routing eval suite (ADR 0085)",
      });
    },

    // ─── EvalRun lifecycle & A/B Diff ───

    startEvalRun(
      suiteId: string,
      opts?: {
        label?: string;
        targetOverride?: EvalTarget;
        intentGroups?: readonly string[];
        modelOverride?: string;
        promptOverride?: string;
        reasoningEffort?: "none" | "low" | "high" | "max";
        skillMode?: EvalSkillMode;
        proposalId?: string;
        trials?: number;
        concurrency?: number;
        maxTotalCostUsd?: number | null;
        caseIds?: readonly string[];
        rerunFailedFrom?: string;
        /** For tests: await completion inline instead of backgrounding. */
        wait?: boolean;
      },
    ): Promise<EvalRunRow> {
      const suite = suiteStore.readParsed(suiteId);
      if (!suite) throw new NotFoundError("EvalSuite", suiteId);

      let resolvedTarget: EvalTarget;
      try {
        resolvedTarget = resolveEvalTarget(suite, opts?.targetOverride);
      } catch (err) {
        throw new ValidationError(err instanceof Error ? err.message : String(err));
      }

      let selectedCaseIds: Set<string> | null = opts?.caseIds?.length
        ? new Set(opts.caseIds)
        : null;
      if (opts?.rerunFailedFrom) {
        const prior = sqliteStore.listCaseResults(opts.rerunFailedFrom);
        const failedIds = new Set(prior.filter((r) => !r.passed).map((r) => r.caseId));
        if (failedIds.size === 0) {
          throw new ValidationError("No failed cases to rerun from the referenced eval run");
        }
        selectedCaseIds = failedIds;
      }

      const intentFilter = opts?.intentGroups?.length ? new Set(opts.intentGroups) : null;
      let casesToRun = selectedCaseIds
        ? suite.cases.filter((c) => selectedCaseIds!.has(c.id))
        : suite.cases.filter((c) => c.label !== "redesign");
      if (intentFilter) {
        casesToRun = casesToRun.filter((c) =>
          Boolean(c.intentGroup && intentFilter.has(c.intentGroup)),
        );
      }
      if (casesToRun.length === 0) {
        throw new ValidationError("No matching cases found in suite");
      }

      const trials = Math.min(Math.max(1, opts?.trials ?? suite.defaultTrials ?? 1), 10);
      const concurrency = Math.min(
        Math.max(1, opts?.concurrency ?? suite.budget?.concurrency ?? 2),
        8,
      );
      const maxTotalCostUsd =
        opts?.maxTotalCostUsd !== undefined
          ? opts.maxTotalCostUsd
          : (suite.budget?.maxTotalCostUsd ?? null);

      const cleanPromptOverride =
        typeof opts?.promptOverride === "string" && opts.promptOverride.trim().length > 0
          ? opts.promptOverride
          : undefined;
      const evalRunId = ulid();
      const row = sqliteStore.createEvalRun({
        evalRunId,
        suiteId: suite.id,
        suiteCommit: suiteStore.headCommit(suite.id),
        label: opts?.label ?? null,
        targetKind: resolvedTarget.kind,
        targetRef: resolvedTarget.ref,
        modelRef: opts?.modelOverride ?? suite.defaultModel ?? null,
        promptOverride: cleanPromptOverride ?? null,
        reasoningEffort: opts?.reasoningEffort ?? null,
        skillMode: resolvedTarget.kind === "skill" ? (opts?.skillMode ?? "with_skill") : null,
        trials,
        concurrency,
        maxTotalCostUsd,
      });

      const task = executeEvalRun(evalRunId, suite, resolvedTarget, casesToRun, {
        trials,
        concurrency,
        maxTotalCostUsd,
        modelOverride: opts?.modelOverride,
        promptOverride: cleanPromptOverride,
        reasoningEffort: opts?.reasoningEffort,
        skillMode: resolvedTarget.kind === "skill" ? (opts?.skillMode ?? "with_skill") : undefined,
        proposalId: opts?.proposalId,
      }).finally(() => {
        inflightRuns.delete(evalRunId);
      });
      inflightRuns.set(evalRunId, task);

      return opts?.wait ? task : Promise.resolve(row);
    },

    cancelEvalRun(evalRunId: string) {
      const existing = sqliteStore.getEvalRun(evalRunId);
      if (!existing) throw new NotFoundError("EvalRun", evalRunId);
      if (existing.status !== "running") return existing;
      if (!inflightRuns.has(evalRunId)) {
        // Orphaned run left behind by a previous process: settle it directly in SQLite
        // using whatever case results already completed so Cancel never hangs forever.
        const persisted = sqliteStore.listCaseResults(evalRunId);
        const summary = summarizeEvalResults(persisted);
        return (
          sqliteStore.finishEvalRun({
            evalRunId,
            status: "cancelled",
            summary,
            error: "Cancelled (orphaned run)",
          }) ?? existing
        );
      }
      cancelledRuns.add(evalRunId);
      return existing;
    },

    /** Startup crash-recovery: settle any `running` eval runs left behind by a
     *  previous backend process, preserving the summary of completed case trials. */
    reconcileOrphanedRuns(reason = "Interrupted by backend restart"): EvalRunRow[] {
      const running = sqliteStore.listRunningEvalRuns();
      const settled: EvalRunRow[] = [];
      for (const row of running) {
        if (inflightRuns.has(row.evalRunId)) continue;
        const persisted = sqliteStore.listCaseResults(row.evalRunId);
        const summary = summarizeEvalResults(persisted);
        const updated = sqliteStore.finishEvalRun({
          evalRunId: row.evalRunId,
          status: "failed",
          summary,
          error: reason,
        });
        if (updated) settled.push(updated);
      }
      return settled;
    },

    listEvalRuns(filter?: {
      suiteId?: string;
      targetKind?: "skill" | "workflow" | "agent";
      targetRef?: string;
      limit?: number;
    }) {
      return sqliteStore.listEvalRuns(filter);
    },

    getEvalRun(evalRunId: string) {
      const run = sqliteStore.getEvalRun(evalRunId);
      if (!run) throw new NotFoundError("EvalRun", evalRunId);
      const results = sqliteStore.listCaseResults(evalRunId);
      return { run, results };
    },

    async diagnoseEvalRun(evalRunId: string, opts?: { useAi?: boolean }): Promise<EvalDiagnosis> {
      const run = sqliteStore.getEvalRun(evalRunId);
      if (!run) throw new NotFoundError("EvalRun", evalRunId);
      const results = sqliteStore.listCaseResults(evalRunId);
      const suite = suiteStore.readParsed(run.suiteId) ?? null;
      const agentId =
        run.targetKind === "agent"
          ? run.targetRef
          : run.targetKind === "skill"
            ? (suite?.target?.agentId ?? null)
            : null;
      const [liveSoul, availableModels] = await Promise.all([
        agentId && deps.diagnoseHooks?.getLiveSoul
          ? deps.diagnoseHooks.getLiveSoul(agentId).catch(() => null)
          : Promise.resolve(null),
        deps.diagnoseHooks?.listAvailableModels
          ? deps.diagnoseHooks.listAvailableModels().catch(() => [] as readonly string[])
          : Promise.resolve([] as readonly string[]),
      ]);
      return diagnoseEvalRun({
        run,
        results,
        suite,
        liveSoul,
        availableModels,
        advisor: deps.diagnoseHooks?.advisor ?? null,
        useAi: opts?.useAi,
      });
    },

    diffRuns(baselineId: string, candidateId: string): EvalRunDiff {
      const baseline = sqliteStore.getEvalRun(baselineId);
      if (!baseline) throw new NotFoundError("EvalRun", baselineId);
      const candidate = sqliteStore.getEvalRun(candidateId);
      if (!candidate) throw new NotFoundError("EvalRun", candidateId);
      return diffEvalRuns(
        baseline,
        sqliteStore.listCaseResults(baselineId),
        candidate,
        sqliteStore.listCaseResults(candidateId),
      );
    },

    /** P1 AI-native Auto-Tune: given a baseline eval run, goal, and budget cap,
     *  generate candidate knob recipes, execute them in isolated sandboxes, diff
     *  every candidate against the baseline, and (when a strictly winning variant
     *  exists) file a durable `agent_config` Proposal surfaced in `/today`. */
    async autoTuneEvalRun(
      evalRunId: string,
      opts?: {
        goal?: AutoTuneGoal;
        maxCandidates?: number;
        maxTotalCostUsd?: number;
        autoPropose?: boolean;
        useAi?: boolean;
      },
    ): Promise<AutoTuneResult> {
      const goal: AutoTuneGoal = opts?.goal ?? "balanced";
      const maxCandidates = Math.max(1, Math.min(3, Math.floor(opts?.maxCandidates ?? 2)));
      const budgetCap =
        typeof opts?.maxTotalCostUsd === "number" &&
        Number.isFinite(opts.maxTotalCostUsd) &&
        opts.maxTotalCostUsd > 0
          ? opts.maxTotalCostUsd
          : 0.3;

      const baseline = sqliteStore.getEvalRun(evalRunId);
      if (!baseline) throw new NotFoundError("EvalRun", evalRunId);
      const suite = suiteStore.readParsed(baseline.suiteId);
      if (!suite) throw new NotFoundError("EvalSuite", baseline.suiteId);

      const diagnosis = await this.diagnoseEvalRun(evalRunId, { useAi: opts?.useAi });
      const candidates: EvalKnobRecipe[] = [...diagnosis.recipes];

      // Even on a healthy baseline, cost/latency goals can still test a faster model or lower effort.
      if (
        candidates.length === 0 &&
        (goal === "cost" || goal === "latency" || goal === "balanced")
      ) {
        const availableModels = deps.diagnoseHooks?.listAvailableModels
          ? await deps.diagnoseHooks.listAvailableModels().catch(() => [] as readonly string[])
          : [];
        const currentModel = baseline.modelRef ?? null;
        const fastModel = availableModels.find(
          (m) => m !== currentModel && /flash|haiku|mini|fast|lite/i.test(m),
        );
        if (fastModel) {
          candidates.push({
            id: "auto-fast-model",
            title: `切换更轻快模型 ${fastModel}`,
            rationale: "基线已通过，尝试更低延迟与成本的候选模型并验证零回归。",
            expectedImpact: "降低 P95 延迟与单轮成本",
            scope: "all",
            label: `auto-tune: ${fastModel.split("/").pop() ?? fastModel}`,
            modelOverride: fastModel,
            reasoningEffort: "low",
          });
        } else if (baseline.reasoningEffort === "high" || baseline.reasoningEffort === "max") {
          candidates.push({
            id: "auto-lower-effort",
            title: "将思考强度降为 low",
            rationale: "基线已通过，尝试降低推理档位以缩短首字与总耗时。",
            expectedImpact: "降低延迟与推理 token 消耗",
            scope: "all",
            label: "auto-tune: reasoning=low",
            reasoningEffort: "low",
          });
        }
      }

      const selected = candidates.slice(0, maxCandidates);
      if (selected.length === 0) {
        return {
          baselineRunId: evalRunId,
          suiteId: baseline.suiteId,
          goal,
          status: "no_candidates",
          diagnosisSummary: diagnosis.summary,
          totalSpentUsd: 0,
          trials: [],
          winner: null,
          proposalId: null,
          targetAgentId:
            baseline.targetKind === "agent" ? baseline.targetRef : (suite.target?.agentId ?? null),
        };
      }

      let spentUsd = 0;
      const trials: AutoTuneCandidateOutcome[] = [];
      let best: { outcome: AutoTuneCandidateOutcome; score: number } | null = null;

      for (const recipe of selected) {
        const remaining = Math.max(0.01, budgetCap - spentUsd);
        if (spentUsd >= budgetCap) break;

        const candidateRun = await this.startEvalRun(baseline.suiteId, {
          label: `[auto-tune] ${recipe.label}`,
          targetOverride: { kind: baseline.targetKind, ref: baseline.targetRef },
          modelOverride: recipe.modelOverride,
          reasoningEffort: recipe.reasoningEffort,
          promptOverride: recipe.promptOverride,
          maxTotalCostUsd: remaining,
          wait: true,
        });
        const runCost = candidateRun.summary?.totalCostUsd ?? 0;
        spentUsd += runCost;

        const diff = this.diffRuns(evalRunId, candidateRun.evalRunId);
        const evalScore = qualifiesForGoal(goal, diff);
        const outcome: AutoTuneCandidateOutcome = {
          recipe,
          evalRunId: candidateRun.evalRunId,
          status: candidateRun.status,
          passRate: candidateRun.summary?.passRate ?? 0,
          p95DurationMs: candidateRun.summary?.p95DurationMs ?? 0,
          totalCostUsd: runCost,
          deltaPassRate: diff.deltaPassRate,
          deltaP95DurationMs: diff.deltaP95DurationMs,
          deltaCostUsd: diff.deltaCostUsd,
          regressions: diff.regressions,
          improvements: diff.improvements,
          qualified: evalScore.qualified,
          ...(evalScore.rejectReason ? { rejectReason: evalScore.rejectReason } : {}),
        };
        trials.push(outcome);
        if (evalScore.qualified && (!best || evalScore.score > best.score)) {
          best = { outcome, score: evalScore.score };
        }
      }

      const targetAgentId =
        baseline.targetKind === "agent" ? baseline.targetRef : (suite.target?.agentId ?? null);

      if (!best) {
        return {
          baselineRunId: evalRunId,
          suiteId: baseline.suiteId,
          goal,
          status: "no_improvement",
          diagnosisSummary: diagnosis.summary,
          totalSpentUsd: spentUsd,
          trials,
          winner: null,
          proposalId: null,
          targetAgentId,
        };
      }

      let proposalId: string | null = null;
      if (
        opts?.autoPropose !== false &&
        targetAgentId &&
        deps.autoTuneHooks?.proposeWinningAgentConfig
      ) {
        const passBefore = baseline.summary?.passRate ?? 0;
        const passAfter = best.outcome.passRate;
        const p95Delta = best.outcome.deltaP95DurationMs ?? 0;
        const summary = [
          `Auto-Tune（${goal}）在 ${baseline.suiteId} 验证胜出：`,
          `通过率 ${Math.round(passBefore * 100)}% → ${Math.round(passAfter * 100)}%`,
          `P95 ${p95Delta >= 0 ? "+" : ""}${Math.round(p95Delta)}ms`,
          `成本 ${best.outcome.deltaCostUsd >= 0 ? "+" : ""}$${best.outcome.deltaCostUsd.toFixed(4)}`,
          `（方案：${best.outcome.recipe.title}）`,
        ].join("，");
        const created = await deps.autoTuneHooks
          .proposeWinningAgentConfig({
            agentId: targetAgentId,
            modelOverride: best.outcome.recipe.modelOverride,
            reasoningEffort: best.outcome.recipe.reasoningEffort,
            promptOverride: best.outcome.recipe.promptOverride,
            summary,
            comparison: {
              baselineRunId: evalRunId,
              candidateRunId: best.outcome.evalRunId,
              suiteId: baseline.suiteId,
              goal,
              passRateBefore: passBefore,
              passRateAfter: passAfter,
              p95DeltaMs: p95Delta,
              costDeltaUsd: best.outcome.deltaCostUsd,
            },
          })
          .catch(() => null);
        proposalId = created?.proposalId ?? null;
      }

      return {
        baselineRunId: evalRunId,
        suiteId: baseline.suiteId,
        goal,
        status: proposalId ? "proposed" : "winner_found",
        diagnosisSummary: diagnosis.summary,
        totalSpentUsd: spentUsd,
        trials,
        winner: best.outcome,
        proposalId,
        targetAgentId,
      };
    },

    /** Wait for any in-flight eval runs (useful for graceful shutdown & tests). */
    async drainInflight() {
      await Promise.allSettled([...inflightRuns.values()]);
    },

    // ─── Feedback & Production-to-Eval Flywheel (ADR 0085 D7) ───

    saveFeedback(input: {
      feedbackId?: string;
      runId?: string | null;
      workflowExecutionId?: string | null;
      rating: "up" | "down";
      tags?: readonly string[];
      note?: string | null;
      promotedSuiteId?: string | null;
      promotedCaseId?: string | null;
    }): RunFeedbackRow {
      if (!input.runId && !input.workflowExecutionId) {
        throw new ValidationError("Either runId or workflowExecutionId is required");
      }
      return sqliteStore.saveFeedback({
        ...input,
        feedbackId: input.feedbackId ?? ulid(),
      });
    },

    /** Persist human feedback and run the post-feedback Requirement closure/reopen check
     *  (never fails the feedback write if closure assessment throws). */
    async submitFeedback(input: {
      feedbackId?: string;
      runId?: string | null;
      workflowExecutionId?: string | null;
      rating: "up" | "down";
      tags?: readonly string[];
      note?: string | null;
      promotedSuiteId?: string | null;
      promotedCaseId?: string | null;
    }): Promise<{
      feedback: RunFeedbackRow;
      requirementAction: FeedbackRequirementAction;
    }> {
      const feedback = this.saveFeedback(input);
      let requirementAction: FeedbackRequirementAction = { action: "none" };
      if (input.runId && deps.feedbackHooks?.onFeedbackSaved) {
        try {
          requirementAction = await deps.feedbackHooks.onFeedbackSaved({
            runId: input.runId,
            rating: input.rating,
            tags: input.tags ?? [],
            note: input.note ?? null,
          });
        } catch (err) {
          console.warn(
            `[evals] feedback closure check failed for run ${input.runId}:`,
            err instanceof Error ? err.message : err,
          );
        }
      }
      return { feedback, requirementAction };
    },

    listFeedback(filter?: {
      runId?: string;
      workflowExecutionId?: string;
      rating?: "up" | "down";
      limit?: number;
    }) {
      return sqliteStore.listFeedback(filter);
    },

    /** P0 AI-native synthesis: turn any production Agent Run + 1-sentence human
     *  correction (and optional positive contrast run from a Rewind & Replay fork)
     *  into a ready-to-save EvalCase draft without filling JSON forms. */
    async synthesizeCaseFromRun(input: {
      runId: string;
      goodRunId?: string;
      feedback?: string;
      suiteId?: string;
      useAi?: boolean;
    }): Promise<SynthesizedEvalCase> {
      const ctx = extractRunContext(input.runId);
      const goodCtx = input.goodRunId ? extractRunContext(input.goodRunId) : null;
      const existingSuites = suiteStore.listSuites().map((s) => ({
        id: s.id,
        name: s.name,
        targetKind: s.target?.kind ?? "agent",
        targetRef: s.target?.ref ?? "",
      }));
      return synthesizeEvalCase(
        {
          ...ctx,
          ...(goodCtx
            ? {
                goodAssistantOutput: goodCtx.assistantOutput,
                goodToolNames: goodCtx.toolNames,
              }
            : {}),
          feedback: input.feedback,
          preferredSuiteId: input.suiteId,
          existingSuites,
        },
        {
          advisor: deps.diagnoseHooks?.advisor ?? null,
          useAi: input.useAi,
        },
      );
    },

    /** Import a time-windowed conversation or workflow execution history with its
     *  Skill/Tool ERA spans and traces, then run LLM Judge intent grouping +
     *  health triage + Good/Bad/Redesign/Drop recommendations. */
    async triageImport(input: {
      source: "agent" | "conversation" | "workflow";
      agentId?: string;
      recentConversations?: number;
      conversationIds?: readonly string[];
      conversationId?: string;
      workflowId?: string;
      sinceMs?: number;
      untilMs?: number;
      useAi?: boolean;
      onProgress?: (ev: TriageProgressEvent) => void;
    }): Promise<TriageImportResponse> {
      let extracted: ExtractedSource;
      try {
        if (input.source === "agent") {
          if (!input.agentId?.trim()) {
            throw new ValidationError("agentId is required for agent import");
          }
          extracted = extractAgentTriageSource(db, deps.eraSpanStore, {
            agentId: input.agentId.trim(),
            recentConversations: input.recentConversations,
            conversationIds: input.conversationIds,
            sinceMs: input.sinceMs,
            untilMs: input.untilMs,
          });
        } else if (input.source === "conversation") {
          if (!input.conversationId?.trim()) {
            throw new ValidationError("conversationId is required for conversation import");
          }
          extracted = extractConversationTriageSource(db, deps.eraSpanStore, {
            conversationId: input.conversationId.trim(),
            sinceMs: input.sinceMs,
            untilMs: input.untilMs,
          });
        } else {
          if (!input.workflowId?.trim()) {
            throw new ValidationError("workflowId is required for workflow import");
          }
          extracted = extractWorkflowTriageSource(db, deps.eraSpanStore, {
            workflowId: input.workflowId.trim(),
            sinceMs: input.sinceMs,
            untilMs: input.untilMs,
          });
        }
      } catch (err) {
        if (err instanceof ValidationError || err instanceof NotFoundError) throw err;
        throw new NotFoundError(
          input.source === "conversation"
            ? "Conversation"
            : input.source === "agent"
              ? "Agent"
              : "Workflow",
          input.conversationId ?? input.agentId ?? input.workflowId ?? "",
        );
      }
      return triageImportWithAdvisor(extracted, deps.diagnoseHooks?.advisor ?? null, {
        useAi: input.useAi,
        onProgress: input.onProgress,
      });
    },

    /** Batch-synthesize Golden Set EvalCases from human-labeled triage items
     *  (Good / Bad / Redesign) using AI Judge + deterministic span graders. */
    async synthesizeBatch(input: {
      datasetKind: EvalDatasetKind;
      sourceConversationId?: string;
      items: readonly BatchSynthesisItemInput[];
      useAi?: boolean;
    }): Promise<BatchSynthesisResponse> {
      if (!input.items.length) {
        throw new ValidationError("Select at least one labeled item to synthesize");
      }
      return synthesizeBatchWithAdvisor(input, deps.diagnoseHooks?.advisor ?? null);
    },

    /** Compare a Rewind & Replay forked conversation against its original branch
     *  at `forkFromSeq` so the user can turn a winning replay into a contrastive
     *  EvalCase or a durable `agent_config` Proposal in 1 click. */
    getForkComparison(conversationId: string): ForkComparisonSummary | null {
      const conv = db
        .query(
          `SELECT conversation_id AS conversationId, agent_id AS agentId,
                  fork_source AS forkSource, fork_from_seq AS forkFromSeq
             FROM conversation
            WHERE conversation_id = ?`,
        )
        .get(conversationId) as {
        conversationId: string;
        agentId: string | null;
        forkSource: string | null;
        forkFromSeq: number | null;
      } | null;
      if (!conv?.forkSource || conv.forkFromSeq === null || !conv.agentId) return null;

      // Read optional `replay_knobs` record stored on the forked conversation ledger.
      const knobsRow = db
        .query(
          `SELECT content FROM conversation_ledger
            WHERE conversation_id = ? AND kind = 'replay_knobs'
            ORDER BY seq ASC LIMIT 1`,
        )
        .get(conversationId) as { content: string } | null;
      let knobs: ForkComparisonSummary["knobs"] = { toolOverrideCount: 0 };
      if (knobsRow?.content) {
        try {
          const parsed = JSON.parse(knobsRow.content) as {
            modelOverride?: unknown;
            reasoningEffort?: unknown;
            promptPatch?: unknown;
            toolOverrideCount?: unknown;
          };
          const effort = parsed.reasoningEffort;
          knobs = {
            ...(typeof parsed.modelOverride === "string" && parsed.modelOverride.trim()
              ? { modelOverride: parsed.modelOverride.trim() }
              : {}),
            ...(effort === "none" || effort === "low" || effort === "high" || effort === "max"
              ? { reasoningEffort: effort }
              : {}),
            ...(typeof parsed.promptPatch === "string" && parsed.promptPatch.trim()
              ? { promptPatch: parsed.promptPatch.trim() }
              : {}),
            toolOverrideCount:
              typeof parsed.toolOverrideCount === "number" ? parsed.toolOverrideCount : 0,
          };
        } catch {
          /* ignore malformed knobs row */
        }
      }

      const toRunFact = (row: {
        runId: string;
        status: string;
        modelRef: string;
        createdAt: number;
        terminalAt: number | null;
        terminalResult: string | null;
      }): ForkComparisonRunFact => {
        let model: string | null = null;
        let reasoningEffort: string | null = null;
        try {
          const mr = JSON.parse(row.modelRef) as {
            harnessModel?: string;
            modelId?: string;
            reasoningEffort?: string;
          };
          model = mr.harnessModel || mr.modelId || null;
          reasoningEffort = mr.reasoningEffort ?? null;
        } catch {
          /* ignore */
        }
        let costUsd = 0;
        let outputPreview = "";
        if (row.terminalResult) {
          try {
            const out = JSON.parse(row.terminalResult) as {
              usage?: { costUsd?: number };
              messages?: Array<{ role?: string; text?: string }>;
            };
            costUsd = typeof out.usage?.costUsd === "number" ? out.usage.costUsd : 0;
            const lastAssistant = [...(out.messages ?? [])]
              .reverse()
              .find((m) => m.role === "assistant" && typeof m.text === "string" && m.text.trim());
            outputPreview = lastAssistant?.text?.trim().slice(0, 220) ?? "";
          } catch {
            /* ignore */
          }
        }
        return {
          runId: row.runId,
          status: row.status,
          model,
          reasoningEffort,
          durationMs: row.terminalAt !== null ? Math.max(0, row.terminalAt - row.createdAt) : null,
          costUsd,
          outputPreview,
        };
      };

      // Original branch's first run at/after the fork point (derived from source ledger ts).
      const cutEntry = db
        .query(
          `SELECT ts FROM conversation_ledger
            WHERE conversation_id = ? AND seq >= ?
            ORDER BY seq ASC LIMIT 1`,
        )
        .get(conv.forkSource, conv.forkFromSeq) as { ts: number } | null;

      const origRow = (
        cutEntry
          ? db
              .query(
                `SELECT run_id AS runId, status, model_ref AS modelRef,
                        created_at AS createdAt, terminal_at AS terminalAt,
                        terminal_result AS terminalResult
                   FROM agent_run
                  WHERE conversation_id = ? AND created_at >= ?
                  ORDER BY created_at ASC LIMIT 1`,
              )
              .get(conv.forkSource, cutEntry.ts - 1000)
          : null
      ) as {
        runId: string;
        status: string;
        modelRef: string;
        createdAt: number;
        terminalAt: number | null;
        terminalResult: string | null;
      } | null;

      const fallbackOrigRow =
        origRow ??
        (db
          .query(
            `SELECT run_id AS runId, status, model_ref AS modelRef,
                    created_at AS createdAt, terminal_at AS terminalAt,
                    terminal_result AS terminalResult
               FROM agent_run
              WHERE conversation_id = ?
              ORDER BY created_at DESC LIMIT 1`,
          )
          .get(conv.forkSource) as {
          runId: string;
          status: string;
          modelRef: string;
          createdAt: number;
          terminalAt: number | null;
          terminalResult: string | null;
        } | null);

      const forkRow = db
        .query(
          `SELECT run_id AS runId, status, model_ref AS modelRef,
                  created_at AS createdAt, terminal_at AS terminalAt,
                  terminal_result AS terminalResult
             FROM agent_run
            WHERE conversation_id = ?
            ORDER BY created_at ASC LIMIT 1`,
        )
        .get(conversationId) as {
        runId: string;
        status: string;
        modelRef: string;
        createdAt: number;
        terminalAt: number | null;
        terminalResult: string | null;
      } | null;

      const original = fallbackOrigRow ? toRunFact(fallbackOrigRow) : null;
      const forked = forkRow ? toRunFact(forkRow) : null;
      const hasKnobChanges = Boolean(
        knobs.modelOverride ||
          knobs.reasoningEffort ||
          knobs.promptPatch ||
          knobs.toolOverrideCount > 0,
      );

      return {
        conversationId,
        forkSourceId: conv.forkSource,
        forkFromSeq: conv.forkFromSeq,
        agentId: conv.agentId,
        knobs,
        hasKnobChanges,
        original,
        forked,
        deltaDurationMs:
          original?.durationMs !== null &&
          original?.durationMs !== undefined &&
          forked?.durationMs !== null &&
          forked?.durationMs !== undefined
            ? forked.durationMs - original.durationMs
            : null,
        deltaCostUsd:
          original && forked ? Number((forked.costUsd - original.costUsd).toFixed(6)) : null,
      };
    },

    /** Turn a satisfactory Rewind & Replay knob experiment into a durable
     *  `agent_config` Proposal surfaced in `/today` and `/team/:id/edit`. */
    async proposeForkKnobs(conversationId: string): Promise<{
      proposalId: string;
      agentId: string;
      summary: string;
    }> {
      const cmp = this.getForkComparison(conversationId);
      if (!cmp) throw new NotFoundError("ForkComparison", conversationId);
      if (!cmp.knobs.modelOverride && !cmp.knobs.reasoningEffort && !cmp.knobs.promptPatch) {
        throw new ValidationError(
          "This replay fork did not override model, reasoningEffort, or promptPatch",
        );
      }
      if (!deps.autoTuneHooks?.proposeWinningAgentConfig) {
        throw new ValidationError("Proposal filing is not wired in this deployment");
      }

      let mergedSoul: string | undefined;
      if (cmp.knobs.promptPatch) {
        const liveSoul = deps.diagnoseHooks?.getLiveSoul
          ? await deps.diagnoseHooks.getLiveSoul(cmp.agentId).catch(() => null)
          : null;
        const base = (liveSoul ?? "").trim();
        mergedSoul = base ? `${base}\n\n${cmp.knobs.promptPatch}` : cmp.knobs.promptPatch;
      }

      const changes: string[] = [];
      if (cmp.knobs.modelOverride) changes.push(`模型 → ${cmp.knobs.modelOverride}`);
      if (cmp.knobs.reasoningEffort) changes.push(`思考强度 → ${cmp.knobs.reasoningEffort}`);
      if (cmp.knobs.promptPatch) changes.push("SOUL.md 补丁");

      const metrics: string[] = [];
      if (cmp.deltaDurationMs !== null) {
        metrics.push(
          `耗时 ${cmp.deltaDurationMs >= 0 ? "+" : ""}${Math.round(cmp.deltaDurationMs / 100) / 10}s`,
        );
      }
      if (cmp.deltaCostUsd !== null && cmp.deltaCostUsd !== 0) {
        metrics.push(`成本 ${cmp.deltaCostUsd >= 0 ? "+" : ""}$${cmp.deltaCostUsd.toFixed(4)}`);
      }
      const summary = `Rewind 对话实验胜出（${changes.join("，")}${metrics.length > 0 ? `；${metrics.join("，")}` : ""}，来源 chat://${conversationId}）`;

      const created = await deps.autoTuneHooks.proposeWinningAgentConfig({
        agentId: cmp.agentId,
        conversationId,
        modelOverride: cmp.knobs.modelOverride,
        reasoningEffort: cmp.knobs.reasoningEffort,
        promptOverride: mergedSoul,
        summary,
        comparison: {
          baselineRunId: cmp.original?.runId ?? "",
          candidateRunId: cmp.forked?.runId ?? "",
          suiteId: `rewind:${conversationId}`,
          goal: "balanced",
          passRateBefore: 0,
          passRateAfter: 1,
          p95DeltaMs: cmp.deltaDurationMs ?? 0,
          costDeltaUsd: cmp.deltaCostUsd ?? 0,
        },
      });
      if (!created) throw new NotFoundError("Agent", cmp.agentId);
      return { proposalId: created.proposalId, agentId: cmp.agentId, summary };
    },

    /** ADR 0085 D7: Promote a production Agent Run or Workflow Execution into a
     *  versioned `<dataDir>/evals/<suiteId>.eval.json` regression case. */
    promoteToEvalCase(input: {
      runId?: string;
      workflowExecutionId?: string;
      suiteId: string;
      suiteName?: string;
      caseId?: string;
      caseName?: string;
      tags?: readonly string[];
      note?: string;
      expectedContains?: string;
      input?: string | Record<string, unknown>;
      rubric?: string;
      graders?: readonly GraderSpec[];
      targetAgentId?: string;
    }) {
      if (!input.runId && !input.workflowExecutionId && !input.input) {
        throw new ValidationError("Either runId, workflowExecutionId, or input is required");
      }

      let targetKind: "skill" | "workflow" | "agent" = "agent";
      let targetRef = input.targetAgentId?.trim() || "default";
      let caseInput: string | Record<string, unknown> = input.input ?? "";
      const graders: GraderSpec[] = [];

      if (input.graders && input.graders.length > 0) {
        for (const raw of input.graders) {
          const parsed = graderSpecSchema.safeParse(raw);
          if (parsed.success) graders.push(parsed.data);
        }
      }

      if (input.workflowExecutionId) {
        const wfRow = db
          .query(
            `SELECT workflow_id AS workflowId, input, status, exit
               FROM workflow_execution
              WHERE execution_id = ?`,
          )
          .get(input.workflowExecutionId) as {
          workflowId: string;
          input: string;
          status: string;
          exit: string | null;
        } | null;
        if (!wfRow) throw new NotFoundError("WorkflowExecution", input.workflowExecutionId);
        targetKind = "workflow";
        targetRef = wfRow.workflowId;
        if (!caseInput) {
          try {
            caseInput = JSON.parse(wfRow.input) as Record<string, unknown>;
          } catch {
            caseInput = {};
          }
        }
        if (graders.length === 0) {
          graders.push({
            type: "workflow_outcome",
            expectedStatus: "success",
            ...(wfRow.exit ? { expectedExit: wfRow.exit } : {}),
            forbidBudgetExhausted: true,
          });
        }
      } else if (input.runId) {
        const runCtx = extractRunContext(input.runId);
        targetRef = input.targetAgentId?.trim() || runCtx.agentId;
        if (!caseInput) caseInput = runCtx.userInput;

        if (graders.length === 0) {
          // Check if any skill was activated in this run (prefer ERA skill_span, fallback to legacy skill_activated).
          const skillRow = db
            .query(
              `SELECT COALESCE(json_extract(data, '$.name'), json_extract(data, '$.skillName')) AS skillName
                 FROM agent_run_event
                WHERE run_id = ? AND type IN ('skill_span', 'skill_activated')
                ORDER BY CASE type WHEN 'skill_span' THEN 0 ELSE 1 END, seq ASC
                LIMIT 1`,
            )
            .get(input.runId) as { skillName: string | null } | null;
          if (skillRow?.skillName) {
            targetKind = "skill";
            targetRef = skillRow.skillName;
            graders.push({
              type: "skill_activated",
              skillName: skillRow.skillName,
              expected: true,
            });
          }
        }
      }

      if (input.expectedContains?.trim()) {
        graders.push({
          type: "output_match",
          contains: [input.expectedContains.trim()],
        });
      }
      if (input.rubric?.trim() && !graders.some((g) => g.type === "llm_judge")) {
        graders.push({
          type: "llm_judge",
          rubric: input.rubric.trim(),
          minScore: 4,
        });
      }
      if (graders.length === 0) {
        graders.push({
          type: "output_match",
          notContains: ["Internal server error"],
        });
      }

      const existing = suiteStore.readParsed(input.suiteId);
      const caseId =
        input.caseId?.trim() ||
        `case-${(input.runId ?? input.workflowExecutionId ?? ulid()).slice(0, 8)}`;
      const newCase: EvalCase = {
        id: caseId,
        name:
          input.caseName?.trim() ||
          (typeof caseInput === "string" && caseInput.trim()
            ? caseInput.trim().slice(0, 56)
            : `Promoted from ${(input.runId ?? input.workflowExecutionId ?? caseId).slice(0, 10)}`),
        tags: [...new Set([...(input.tags ?? []), "promoted"])],
        input: caseInput,
        graders,
        budget: { maxDurationMs: 120_000, maxToolCalls: 20 },
      };

      const nextSuite: EvalSuite = existing
        ? {
            ...existing,
            cases: [...existing.cases.filter((c) => c.id !== caseId), newCase],
          }
        : {
            id: input.suiteId,
            name: input.suiteName?.trim() || input.suiteId,
            description: `Regression suite created from production telemetry`,
            target: { kind: targetKind, ref: targetRef },
            defaultTrials: 1,
            budget: { concurrency: 2 },
            cases: [newCase],
          };

      const saved = suiteStore.write(input.suiteId, nextSuite, {
        author: "user",
        summary: `Promote ${input.runId ?? input.workflowExecutionId ?? caseId} to ${input.suiteId}/${caseId}`,
      });

      const feedback =
        input.runId || input.workflowExecutionId
          ? sqliteStore.saveFeedback({
              feedbackId: ulid(),
              runId: input.runId ?? null,
              workflowExecutionId: input.workflowExecutionId ?? null,
              rating: "down",
              tags: input.tags ?? ["regression"],
              note: input.note ?? null,
              promotedSuiteId: input.suiteId,
              promotedCaseId: caseId,
            })
          : null;

      return { suite: saved.suite, commit: saved.commit, case: newCase, feedback };
    },

    async getSkillSource(skillName: string): Promise<ResolvedSkillSource | null> {
      if (!deps.skillSourceHooks?.getSkillSource) return null;
      return deps.skillSourceHooks.getSkillSource(skillName);
    },

    async generateSkillCases(input: {
      skillName: string;
      count?: number;
      hint?: string;
      useAi?: boolean;
    }): Promise<GeneratedSkillCasesResponse> {
      const name = input.skillName.trim();
      if (!name) throw new ValidationError("skillName is required");
      const skillSource = deps.skillSourceHooks?.getSkillSource
        ? await deps.skillSourceHooks.getSkillSource(name)
        : null;
      return generateSkillCasesWithAdvisor(
        {
          skillName: name,
          skillSource,
          count: input.count,
          hint: input.hint,
          useAi: input.useAi,
        },
        deps.diagnoseHooks?.advisor ?? null,
      );
    },

    async adoptSkillSource(input: { skillName: string; content: string }) {
      const name = input.skillName.trim();
      if (!name) throw new ValidationError("skillName is required");
      if (!input.content.trim()) throw new ValidationError("content is required");
      const resolved = deps.skillSourceHooks?.getSkillSource
        ? await deps.skillSourceHooks.getSkillSource(name)
        : null;
      if (!resolved) {
        throw new NotFoundError("Skill", name);
      }
      writeFileSync(resolved.absPath, input.content, "utf8");
      await deps.skillSourceHooks?.onSkillAdopted?.(resolved, input.content);
      return {
        ok: true as const,
        skillName: resolved.skillName,
        packId: resolved.packId,
        skillPath: resolved.relPath,
      };
    },

    listFailureInbox(input?: { days?: number; limit?: number }) {
      const windowDays = Math.min(Math.max(input?.days ?? 7, 1), 30);
      const limit = Math.min(Math.max(input?.limit ?? 30, 1), 100);
      const sinceMs = Date.now() - windowDays * 24 * 3_600_000;
      const db = deps.db;

      type FailureInboxItem = {
        id: string;
        kind: "feedback_down" | "run_failed" | "workflow_failed";
        targetKind: "agent" | "workflow";
        targetRef: string;
        runId: string | null;
        workflowExecutionId: string | null;
        inputPreview: string;
        errorPreview: string | null;
        note: string | null;
        tags: string[];
        createdAt: number;
      };

      const promotedRuns = new Set(
        (
          db
            .query(
              "SELECT run_id FROM run_feedback WHERE run_id IS NOT NULL AND promoted_suite_id IS NOT NULL",
            )
            .all() as Array<{ run_id: string }>
        ).map((r) => r.run_id),
      );
      const promotedExecs = new Set(
        (
          db
            .query(
              "SELECT workflow_execution_id FROM run_feedback WHERE workflow_execution_id IS NOT NULL AND promoted_suite_id IS NOT NULL",
            )
            .all() as Array<{ workflow_execution_id: string }>
        ).map((r) => r.workflow_execution_id),
      );

      const items: FailureInboxItem[] = [];
      const seenRuns = new Set<string>();
      const seenExecs = new Set<string>();

      // 1) Unpromoted thumbs-down feedback
      const downRows = db
        .query(
          `SELECT feedback_id, run_id, workflow_execution_id, tags_json, note, created_at
           FROM run_feedback
           WHERE rating = 'down' AND promoted_suite_id IS NULL AND created_at >= ?
           ORDER BY created_at DESC LIMIT ?`,
        )
        .all(sinceMs, limit) as Array<{
        feedback_id: string;
        run_id: string | null;
        workflow_execution_id: string | null;
        tags_json: string;
        note: string | null;
        created_at: number;
      }>;

      for (const fb of downRows) {
        let tags: string[] = [];
        try {
          tags = JSON.parse(fb.tags_json) as string[];
        } catch {
          tags = [];
        }
        if (fb.run_id) {
          if (promotedRuns.has(fb.run_id) || seenRuns.has(fb.run_id)) continue;
          seenRuns.add(fb.run_id);
          const runRow = db
            .query("SELECT agent_id, terminal_result FROM agent_run WHERE run_id = ?")
            .get(fb.run_id) as {
            agent_id: string;
            terminal_result: string | null;
          } | null;
          let errorPreview: string | null = null;
          if (runRow?.terminal_result) {
            try {
              const parsed = JSON.parse(runRow.terminal_result) as { error?: string };
              if (typeof parsed.error === "string") errorPreview = parsed.error.slice(0, 220);
            } catch {
              /* ignore */
            }
          }
          items.push({
            id: `fb:${fb.feedback_id}`,
            kind: "feedback_down",
            targetKind: "agent",
            targetRef: runRow?.agent_id ?? "default",
            runId: fb.run_id,
            workflowExecutionId: null,
            inputPreview: "",
            errorPreview,
            note: fb.note,
            tags,
            createdAt: fb.created_at,
          });
        } else if (fb.workflow_execution_id) {
          if (
            promotedExecs.has(fb.workflow_execution_id) ||
            seenExecs.has(fb.workflow_execution_id)
          )
            continue;
          seenExecs.add(fb.workflow_execution_id);
          const exRow = db
            .query("SELECT workflow_id, input, exit FROM workflow_execution WHERE execution_id = ?")
            .get(fb.workflow_execution_id) as {
            workflow_id: string;
            input: string | null;
            exit: string | null;
          } | null;
          items.push({
            id: `fb:${fb.feedback_id}`,
            kind: "feedback_down",
            targetKind: "workflow",
            targetRef: exRow?.workflow_id ?? "workflow",
            runId: null,
            workflowExecutionId: fb.workflow_execution_id,
            inputPreview: (exRow?.input ?? "{}").trim().slice(0, 220),
            errorPreview: exRow?.exit ? exRow.exit.slice(0, 220) : null,
            note: fb.note,
            tags,
            createdAt: fb.created_at,
          });
        }
      }

      // 2) Failed agent runs (excluding eval runs & already-seen)
      const failedRuns = db
        .query(
          `SELECT run_id, agent_id, terminal_result, created_at
           FROM agent_run
           WHERE status = 'failed' AND created_at >= ?
             AND run_id NOT IN (SELECT run_id FROM eval_case_result WHERE run_id IS NOT NULL)
           ORDER BY created_at DESC LIMIT ?`,
        )
        .all(sinceMs, limit) as Array<{
        run_id: string;
        agent_id: string;
        terminal_result: string | null;
        created_at: number;
      }>;
      for (const r of failedRuns) {
        if (promotedRuns.has(r.run_id) || seenRuns.has(r.run_id)) continue;
        seenRuns.add(r.run_id);
        let errorPreview: string | null = null;
        if (r.terminal_result) {
          try {
            const parsed = JSON.parse(r.terminal_result) as { error?: string };
            if (typeof parsed.error === "string") errorPreview = parsed.error.slice(0, 220);
          } catch {
            /* ignore */
          }
        }
        items.push({
          id: `run:${r.run_id}`,
          kind: "run_failed",
          targetKind: "agent",
          targetRef: r.agent_id,
          runId: r.run_id,
          workflowExecutionId: null,
          inputPreview: "",
          errorPreview,
          note: null,
          tags: ["failed"],
          createdAt: r.created_at,
        });
      }

      // 3) Failed workflow executions (excluding eval runs & already-seen)
      const failedExecs = db
        .query(
          `SELECT execution_id, workflow_id, input, exit, created_at
           FROM workflow_execution
           WHERE status = 'failure' AND created_at >= ?
             AND execution_id NOT IN (SELECT workflow_execution_id FROM eval_case_result WHERE workflow_execution_id IS NOT NULL)
           ORDER BY created_at DESC LIMIT ?`,
        )
        .all(sinceMs, limit) as Array<{
        execution_id: string;
        workflow_id: string;
        input: string | null;
        exit: string | null;
        created_at: number;
      }>;
      for (const ex of failedExecs) {
        if (promotedExecs.has(ex.execution_id) || seenExecs.has(ex.execution_id)) continue;
        seenExecs.add(ex.execution_id);
        items.push({
          id: `wf:${ex.execution_id}`,
          kind: "workflow_failed",
          targetKind: "workflow",
          targetRef: ex.workflow_id,
          runId: null,
          workflowExecutionId: ex.execution_id,
          inputPreview: (ex.input ?? "{}").trim().slice(0, 220),
          errorPreview: ex.exit ? ex.exit.slice(0, 220) : null,
          note: null,
          tags: ["failed"],
          createdAt: ex.created_at,
        });
      }

      items.sort((a, b) => b.createdAt - a.createdAt);
      return { items: items.slice(0, limit), windowDays };
    },
  };
}

export type EvalService = ReturnType<typeof createEvalService>;
