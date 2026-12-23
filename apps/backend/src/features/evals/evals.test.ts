import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../infra/sqlite/db.js";
import { EvalSqliteStore } from "./adapter-sqlite.js";
import { type EvalCase, type EvalSuite, parseEvalSuite } from "./domain.js";
import { gradeEvalTrial, type TrialObservation } from "./graders.js";
import { type EvalMockAskSession, resolveEvalMockAsk } from "./mock-ask.js";
import { createEvalService } from "./service.js";
import { createFsEvalSuiteStore } from "./suite-store.js";
import { judgeWithAdvisor } from "./synthesize.js";

describe("ADR 0085 Evals & Feedback", () => {
  let db: Database;
  let tmpDir: string;
  let suiteDir: string;

  beforeEach(() => {
    db = openDb(":memory:");
    db.exec("PRAGMA foreign_keys = OFF");
    tmpDir = mkdtempSync(join(tmpdir(), "evals-test-"));
    suiteDir = join(tmpDir, "evals");
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("FsEvalSuiteStore writes atomically with Git history and supports revert", () => {
    const store = createFsEvalSuiteStore(suiteDir);
    const v1: EvalSuite = parseEvalSuite({
      id: "skill-refactor",
      name: "Refactor Skill v1",
      target: { kind: "skill", ref: "refactor" },
      cases: [
        {
          id: "c1",
          name: "Extract helper",
          input: "refactor foo.ts",
          graders: [{ type: "skill_activated", skillName: "refactor" }],
        },
      ],
    });
    const r1 = store.write("skill-refactor", v1, { author: "alice", summary: "Initial v1" });
    expect(r1.suite.name).toBe("Refactor Skill v1");
    expect(store.readParsed("skill-refactor")?.cases).toHaveLength(1);

    const v2 = { ...v1, name: "Refactor Skill v2" };
    const r2 = store.write("skill-refactor", v2, { author: "bob", summary: "Rename to v2" });
    expect(r2.suite.name).toBe("Refactor Skill v2");

    if (store.gitReady && r1.commit) {
      const hist = store.history("skill-refactor");
      expect(hist.length).toBeGreaterThanOrEqual(2);
      const reverted = store.revert("skill-refactor", r1.commit, {
        author: "alice",
        summary: "Revert to v1",
      });
      expect(reverted.suite.name).toBe("Refactor Skill v1");
    }
  });

  test("gradeEvalTrial evaluates deterministic contracts, trajectory budgets, anti-spinning, and optional LLM judge", async () => {
    const evalCase = parseEvalSuite({
      id: "s1",
      name: "Suite",
      target: { kind: "skill", ref: "workflow_design" },
      cases: [
        {
          id: "c1",
          name: "Design workflow",
          input: "create a daily report workflow",
          graders: [
            { type: "skill_activated", skillName: "workflow_design" },
            { type: "tool_called", toolName: "workflow_save", argsMatch: "daily" },
            { type: "tool_forbidden", toolName: "bash" },
            { type: "output_match", contains: ["saved"], regex: "daily.*report" },
            { type: "llm_judge", rubric: "Clear summary", minScore: 4 },
          ],
          budget: { maxDurationMs: 10_000, maxToolCalls: 5, maxCostUsd: 0.05 },
        },
      ],
    }).cases[0]!;

    const ok = await gradeEvalTrial(
      evalCase,
      {
        input: evalCase.input,
        outputText: "The daily report workflow was saved.",
        status: "completed",
        error: null,
        activeDurationMs: 3200,
        toolCalls: 2,
        inputTokens: 500,
        outputTokens: 80,
        cacheReadTokens: 200,
        costUsd: 0.01,
        skillsActivated: ["workflow_design"],
        tools: [{ toolName: "workflow_save", inputText: '{"id":"daily"}', isError: false }],
      },
      { judge: async () => ({ pass: true, score: 5, reason: "Crisp and accurate" }) },
    );
    expect(ok.passed).toBe(true);
    expect(ok.score).toBe(1);

    // Violate tool_forbidden + budget_tools + budget_cost
    const fail = await gradeEvalTrial(
      evalCase,
      {
        input: evalCase.input,
        outputText: "The daily report workflow was saved.",
        status: "completed",
        error: null,
        activeDurationMs: 3200,
        toolCalls: 7,
        inputTokens: 500,
        outputTokens: 80,
        cacheReadTokens: 0,
        costUsd: 0.12,
        skillsActivated: ["workflow_design"],
        tools: [
          { toolName: "workflow_save", inputText: '{"id":"daily"}', isError: false },
          { toolName: "bash", inputText: "rm -rf", isError: false },
        ],
      },
      { judge: async () => ({ pass: true, score: 5, reason: "ok" }) },
    );
    expect(fail.passed).toBe(false);
    expect(fail.graderResults.filter((g) => !g.passed).map((g) => g.type)).toEqual([
      "tool_forbidden",
      "budget_tools",
      "budget_cost",
    ]);
  });

  test("EvalService computes pass@k / pass^k, stops on budget cap, supports rerunFailedFrom, and diffs Baseline vs Candidate", async () => {
    const suiteStore = createFsEvalSuiteStore(suiteDir);
    const sqliteStore = new EvalSqliteStore(db);
    let seq = 0;
    const ulid = () => `id-${++seq}`;

    let mode: "baseline" | "candidate" = "baseline";
    let trialCounter = 0;

    const svc = createEvalService({
      db,
      suiteStore,
      sqliteStore,
      ulid,
      execution: {
        runAgentCase: async ({ evalCase, trialIndex }) => {
          trialCounter++;
          // Baseline: c1 passes all trials, c2 passes trial 0 and fails trial 1 (pass@2=1, pass^2=0)
          // Candidate: c1 regresses (fails), c2 improves (passes all)
          const ok =
            mode === "baseline" ? evalCase.id === "c1" || trialIndex === 0 : evalCase.id === "c2";
          return {
            runId: `run-${mode}-${evalCase.id}-${trialIndex}`,
            observation: {
              input: evalCase.input,
              outputText: ok ? "OK_ANSWER" : "WRONG",
              status: "completed",
              error: null,
              activeDurationMs: 1000,
              toolCalls: 1,
              inputTokens: 100,
              outputTokens: 50,
              cacheReadTokens: 100,
              costUsd: 0.02,
              skillsActivated: [],
              tools: [],
            },
          };
        },
        runWorkflowCase: async () => {
          throw new Error("not used");
        },
      },
    });

    svc.saveSuite("agent-suite", {
      id: "agent-suite",
      name: "Agent Suite",
      target: { kind: "agent", ref: "front" },
      cases: [
        {
          id: "c1",
          name: "Case 1",
          input: "q1",
          graders: [{ type: "output_match", contains: ["OK_ANSWER"] }],
        },
        {
          id: "c2",
          name: "Case 2",
          input: "q2",
          graders: [{ type: "output_match", contains: ["OK_ANSWER"] }],
        },
      ],
    });

    const baseline = await svc.startEvalRun("agent-suite", {
      label: "baseline",
      trials: 2,
      wait: true,
    });
    expect(baseline.status).toBe("completed");
    expect(baseline.summary?.passAtK).toBe(1);
    expect(baseline.summary?.passPowK).toBe(0.5); // c1 all passed, c2 split 1/2
    expect(baseline.summary?.cacheHitRate).toBeCloseTo(0.5);

    mode = "candidate";
    const candidate = await svc.startEvalRun("agent-suite", {
      label: "candidate",
      trials: 2,
      wait: true,
    });
    const diff = svc.diffRuns(baseline.evalRunId, candidate.evalRunId);
    expect(diff.regressions).toBe(1);
    expect(diff.improvements).toBe(1);
    expect(diff.cases[0]?.caseId).toBe("c1");
    expect(diff.cases[0]?.change).toBe("regressed");
    expect(diff.cases[1]?.caseId).toBe("c2");
    expect(diff.cases[1]?.change).toBe("improved");

    // Rerun failed from candidate -> only runs c1
    const rerun = await svc.startEvalRun("agent-suite", {
      rerunFailedFrom: candidate.evalRunId,
      trials: 1,
      wait: true,
    });
    expect(rerun.summary?.totalCases).toBe(1);

    // Budget cap fuse stops after spending $0.02 when cap is $0.015
    const capped = await svc.startEvalRun("agent-suite", {
      trials: 2,
      concurrency: 1,
      maxTotalCostUsd: 0.015,
      wait: true,
    });
    expect(capped.status).toBe("budget_stopped");
    expect(capped.summary?.totalTrials).toBe(1);
    expect(trialCounter).toBeGreaterThan(0);
  });

  test("promoteToEvalCase turns a production run with skill_activated into a Git-committed EvalCase and records feedback", () => {
    const suiteStore = createFsEvalSuiteStore(suiteDir);
    const sqliteStore = new EvalSqliteStore(db);
    let seq = 0;
    const svc = createEvalService({
      db,
      suiteStore,
      sqliteStore,
      ulid: () => `fb-${++seq}`,
      execution: {
        runAgentCase: async () => {
          throw new Error("unused");
        },
        runWorkflowCase: async () => {
          throw new Error("unused");
        },
      },
    });

    const now = Date.now();
    db.query(
      `INSERT INTO agent_run (run_id, branch_id, conversation_id, agent_id, model_ref, status, idempotency_key, config_revision, created_at)
       VALUES ('run-prod-1', 'b1', 'conv-1', 'coder', '{}', 'failed', 'k1', 1, ?)`,
    ).run(now);
    db.query(
      `INSERT INTO conversation_ledger (conversation_id, kind, content, ts)
       VALUES ('conv-1', 'user', ?, ?)`,
    ).run(JSON.stringify({ text: "Refactor auth middleware safely" }), now);
    db.query(
      `INSERT INTO agent_run_event (run_id, type, data, ts)
       VALUES ('run-prod-1', 'skill_activated', ?, ?)`,
    ).run(JSON.stringify({ skillName: "refactor", path: "/skills/refactor/SKILL.md" }), now);

    const promoted = svc.promoteToEvalCase({
      runId: "run-prod-1",
      suiteId: "prod-regressions",
      caseName: "Auth middleware refactor",
      expectedContains: "middleware",
    });

    expect(promoted.suite.target).toEqual({ kind: "skill", ref: "refactor" });
    expect(promoted.case.input).toBe("Refactor auth middleware safely");
    expect(promoted.case.graders.map((g) => g.type)).toEqual(["skill_activated", "output_match"]);
    expect(promoted.feedback?.promotedSuiteId).toBe("prod-regressions");
    expect(svc.listFeedback({ runId: "run-prod-1" })).toHaveLength(1);
  });

  test("startEvalRun forwards proposalId to runWorkflowCase when testing a pending draft", async () => {
    const suiteStore = createFsEvalSuiteStore(suiteDir);
    const sqliteStore = new EvalSqliteStore(db);
    let seq = 0;
    const seenProposalIds: Array<string | undefined> = [];

    const svc = createEvalService({
      db,
      suiteStore,
      sqliteStore,
      ulid: () => `pr-${++seq}`,
      execution: {
        runAgentCase: async () => {
          throw new Error("unused");
        },
        runWorkflowCase: async ({ proposalId }) => {
          seenProposalIds.push(proposalId);
          return {
            workflowExecutionId: "exec-draft-1",
            observation: {
              input: {},
              outputText: "ok",
              status: "success",
              error: null,
              activeDurationMs: 120,
              toolCalls: 1,
              inputTokens: 10,
              outputTokens: 5,
              cacheReadTokens: 0,
              costUsd: 0.001,
              skillsActivated: [],
              tools: [],
              workflow: {
                status: "success",
                exit: "done",
                visitedNodes: ["start", "end"],
                budgetExhausted: false,
              },
            },
          };
        },
      },
    });

    svc.saveSuite("wf-gc", {
      id: "wf-gc",
      name: "Artifact GC Regression",
      target: { kind: "workflow", ref: "artifact-gc" },
      cases: [
        {
          id: "c1",
          name: "Runs cleanly",
          input: {},
          graders: [{ type: "workflow_outcome", expectedStatus: "success" }],
        },
      ],
    });

    const run = await svc.startEvalRun("wf-gc", {
      label: "draft-check",
      proposalId: "prop-123",
      wait: true,
    });
    expect(run.status).toBe("completed");
    expect(run.summary?.passRate).toBe(1);
    expect(seenProposalIds).toEqual(["prop-123"]);

    const run2 = await svc.startEvalRun("wf-gc", {
      label: "live-check",
      wait: true,
    });
    const wfDiff = svc.diffRuns(run.evalRunId, run2.evalRunId);
    expect(wfDiff.cases[0]?.baselineWorkflowExecutionId).toBeTruthy();
    expect(wfDiff.cases[0]?.candidateWorkflowExecutionId).toBeTruthy();
  });

  test("reconcileOrphanedRuns and cancelEvalRun settle zombie running rows with partial summary", () => {
    const suiteStore = createFsEvalSuiteStore(suiteDir);
    const sqliteStore = new EvalSqliteStore(db);
    let seq = 0;

    // Seed two orphaned running runs directly in SQLite (simulating a crashed prior process)
    sqliteStore.createEvalRun({
      evalRunId: "orphan-restart-1",
      suiteId: "front-desk-routing",
      suiteCommit: null,
      targetKind: "agent",
      targetRef: "default",
      trials: 1,
      concurrency: 2,
    });
    sqliteStore.recordCaseResult({
      resultId: "res-1",
      evalRunId: "orphan-restart-1",
      caseId: "c1",
      trialIndex: 0,
      passed: true,
      score: 1,
      graderResults: [],
      activeDurationMs: 1200,
      costUsd: 0.01,
      createdAt: Date.now() - 2000,
    });
    sqliteStore.recordCaseResult({
      resultId: "res-2",
      evalRunId: "orphan-restart-1",
      caseId: "c2",
      trialIndex: 0,
      passed: false,
      score: 0.5,
      graderResults: [],
      activeDurationMs: 4500,
      costUsd: 0.02,
      error: "backend disposed",
      createdAt: Date.now() - 1000,
    });

    sqliteStore.createEvalRun({
      evalRunId: "orphan-cancel-2",
      suiteId: "front-desk-routing",
      suiteCommit: null,
      targetKind: "agent",
      targetRef: "default",
      trials: 1,
      concurrency: 2,
    });

    const svc = createEvalService({
      db,
      suiteStore,
      sqliteStore,
      ulid: () => `or-${++seq}`,
      execution: {
        runAgentCase: async () => {
          throw new Error("unused");
        },
        runWorkflowCase: async () => {
          throw new Error("unused");
        },
      },
    });

    // Cancelling an orphaned run directly settles it to cancelled
    const cancelled = svc.cancelEvalRun("orphan-cancel-2");
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.terminalAt).not.toBeNull();
    expect(cancelled.error).toContain("orphaned");

    // Startup reconciliation settles remaining orphaned runs to failed while keeping partial summary
    const settled = svc.reconcileOrphanedRuns();
    expect(settled).toHaveLength(1);
    expect(settled[0]?.evalRunId).toBe("orphan-restart-1");
    expect(settled[0]?.status).toBe("failed");
    expect(settled[0]?.summary?.totalTrials).toBe(2);
    expect(settled[0]?.summary?.passedTrials).toBe(1);
    expect(settled[0]?.summary?.passRate).toBe(0.5);
    expect(settled[0]?.error).toBe("Interrupted by backend restart");
  });

  test("startEvalRun persists and forwards promptOverride and reasoningEffort knobs + matches MCP-prefixed tool names", async () => {
    const suiteStore = createFsEvalSuiteStore(suiteDir);
    const sqliteStore = new EvalSqliteStore(db);
    let seq = 0;
    const seenKnobs: Array<{
      modelOverride?: string;
      promptOverride?: string;
      reasoningEffort?: string;
    }> = [];

    const svc = createEvalService({
      db,
      suiteStore,
      sqliteStore,
      ulid: () => `kn-${++seq}`,
      execution: {
        runAgentCase: async ({ modelOverride, promptOverride, reasoningEffort }) => {
          seenKnobs.push({ modelOverride, promptOverride, reasoningEffort });
          return {
            runId: "run-knob-1",
            observation: {
              input: "点登录一直转圈，帮我修一下",
              outputText: "请问具体报错是什么？",
              status: "completed",
              error: null,
              activeDurationMs: 4200,
              toolCalls: 1,
              inputTokens: 100,
              outputTokens: 50,
              cacheReadTokens: 0,
              costUsd: 0.002,
              skillsActivated: [],
              tools: [
                {
                  toolName: "mcp__product-tools__ask_question",
                  inputText: '{"questions":[{"id":"q1","question":"报错是什么"}]}',
                  isError: false,
                },
              ],
            },
          };
        },
        runWorkflowCase: async () => {
          throw new Error("unused");
        },
      },
    });

    svc.saveSuite("knob-suite", {
      id: "knob-suite",
      name: "Knob Test Suite",
      target: { kind: "agent", ref: "default" },
      cases: [
        {
          id: "c1",
          name: "Clarify vague bug",
          input: "点登录一直转圈，帮我修一下",
          graders: [
            { type: "tool_called", toolName: "ask_question", minCalls: 1 },
            { type: "tool_forbidden", toolName: "dispatch" },
          ],
          budget: { maxDurationMs: 60_000, maxToolCalls: 8, maxCostUsd: 0.08 },
        },
      ],
    });

    const run = await svc.startEvalRun("knob-suite", {
      label: "tight-prompt-flash",
      modelOverride: "deepseek/deepseek-flash",
      promptOverride: "Always ask clarifying questions before dispatching vague bugs.",
      reasoningEffort: "low",
      wait: true,
    });
    expect(run.status).toBe("completed");
    expect(run.summary?.passRate).toBe(1);
    expect(run.promptOverride).toBe(
      "Always ask clarifying questions before dispatching vague bugs.",
    );
    expect(run.reasoningEffort).toBe("low");
    expect(seenKnobs).toEqual([
      {
        modelOverride: "deepseek/deepseek-flash",
        promptOverride: "Always ask clarifying questions before dispatching vague bugs.",
        reasoningEffort: "low",
      },
    ]);
  });

  test("getEvalRun echoes actual persisted agent_run.model_ref on each case result for drift detection", async () => {
    const suiteStore = createFsEvalSuiteStore(suiteDir);
    const sqliteStore = new EvalSqliteStore(db);
    let seq = 0;

    const now = Date.now();
    db.query(
      `INSERT INTO agent_run (run_id, branch_id, conversation_id, agent_id, model_ref, status, idempotency_key, config_revision, created_at)
       VALUES ('run-echo-1', 'b-echo', 'eval:e1:c1:0', 'default', ?, 'completed', 'k-echo-1', 1, ?)`,
    ).run(
      JSON.stringify({
        backendKind: "acp",
        modelId: "acp/oma",
        harnessModel: "deepseek/deepseek-flash",
        reasoningEffort: "low",
      }),
      now,
    );

    const svc = createEvalService({
      db,
      suiteStore,
      sqliteStore,
      ulid: () => `ec-${++seq}`,
      execution: {
        runAgentCase: async () => ({
          runId: "run-echo-1",
          observation: {
            input: "hello",
            outputText: "hi",
            status: "completed",
            error: null,
            activeDurationMs: 500,
            toolCalls: 0,
            inputTokens: 10,
            outputTokens: 5,
            cacheReadTokens: 0,
            costUsd: 0.001,
            skillsActivated: [],
            tools: [],
          },
        }),
        runWorkflowCase: async () => {
          throw new Error("unused");
        },
      },
    });

    svc.saveSuite("echo-suite", {
      id: "echo-suite",
      name: "Echo Model Ref Suite",
      target: { kind: "agent", ref: "default" },
      cases: [
        {
          id: "c1",
          name: "Echo check",
          input: "hello",
          graders: [{ type: "output_match", contains: ["hi"] }],
        },
      ],
    });

    const run = await svc.startEvalRun("echo-suite", {
      modelOverride: "deepseek/deepseek-flash",
      reasoningEffort: "low",
      wait: true,
    });
    const detail = svc.getEvalRun(run.evalRunId);
    expect(detail.results).toHaveLength(1);
    expect(detail.results[0]?.actualModelRef).toEqual({
      backendKind: "acp",
      modelId: "acp/oma",
      harnessModel: "deepseek/deepseek-flash",
      reasoningEffort: "low",
    });
  });

  test("resolveEvalMockAsk supports multi-turn sequential replies, keyword/id matchers, select options, and round caps", () => {
    const parsed = parseEvalSuite({
      id: "multi-turn-ask",
      name: "Multi-turn Clarify -> Dispatch",
      target: { kind: "agent", ref: "default" },
      cases: [
        {
          id: "c1",
          name: "Clarify then dispatch",
          input: "点登录一直转圈，帮我修一下",
          fixture: {
            mockAnswers: [
              "复现步骤：打开 /login 点提交；范围 src/auth/**；验收 bun test src/auth 通过",
              { match: "环境", answer: "staging", selectedValues: ["staging"] },
            ],
          },
          graders: [
            { type: "tool_called", toolName: "ask_question", minCalls: 1 },
            { type: "tool_called", toolName: "dispatch", minCalls: 1 },
          ],
        },
      ],
    });
    expect(parsed.cases[0]?.fixture?.mockAnswers).toHaveLength(2);

    // 1. Sequential multi-turn strings + safety cap when exhausted
    const seqSession: EvalMockAskSession = {
      mockAnswers: ["Round 1: staging env", "Round 2: src/auth/**"],
      round: 0,
    };
    const r1 = resolveEvalMockAsk(seqSession, [
      {
        id: "q_env",
        kind: "select",
        question: "Which environment?",
        options: [
          { value: "staging", label: "Staging" },
          { value: "prod", label: "Production" },
        ],
      },
    ]);
    expect(r1).toEqual({
      answers: [{ id: "q_env", selectedValues: ["staging"], freeText: "Round 1: staging env" }],
    });
    const r2 = resolveEvalMockAsk(seqSession, [
      { id: "q_scope", kind: "text", question: "Which files?" },
    ]);
    expect(r2).toEqual({
      answers: [{ id: "q_scope", selectedValues: [], freeText: "Round 2: src/auth/**" }],
    });
    // Exhausted -> returns null so sandbox stops instead of looping
    expect(
      resolveEvalMockAsk(seqSession, [{ id: "q_extra", kind: "text", question: "Anything else?" }]),
    ).toBeNull();

    // 2. Structured matchers by questionId & keyword
    const matchSession: EvalMockAskSession = {
      mockAnswers: [
        { questionId: "repro", answer: "Click login button" },
        { match: "验收", answer: "bun test passes" },
      ],
      round: 0,
    };
    const rMatch = resolveEvalMockAsk(matchSession, [
      { id: "repro", kind: "text", question: "How to reproduce?" },
      { id: "q2", kind: "text", question: "请问验收标准是什么？" },
    ]);
    expect(rMatch).toEqual({
      answers: [
        { id: "repro", selectedValues: [], freeText: "Click login button" },
        { id: "q2", selectedValues: [], freeText: "bun test passes" },
      ],
    });
  });

  test("diagnoseEvalRun generates evidence-based knob recipes and supports LLM enrichment with model allowlist", async () => {
    const suiteStore = createFsEvalSuiteStore(suiteDir);
    const sqliteStore = new EvalSqliteStore(db);
    let seq = 0;

    const svc = createEvalService({
      db,
      suiteStore,
      sqliteStore,
      ulid: () => `dg-${++seq}`,
      diagnoseHooks: {
        getLiveSoul: async () => "# Front Desk\nHelp the user route tasks.",
        listAvailableModels: async () => ["deepseek/deepseek-v4-pro", "deepseek/deepseek-flash"],
        advisor: {
          askJson: async () => ({
            modelId: "deepseek/deepseek-flash",
            data: {
              verdict: "tune",
              summary:
                "c1 因耗时超时且未调用 ask_question 失败，建议切 Flash + low 并补齐追问规则。",
              recipes: [
                {
                  title: "切 Flash + 补齐追问规则",
                  rationale: "c1 超时且缺少 ask_question",
                  expectedImpact: "预计耗时降 60% 并命中 ask_question",
                  scope: "failed",
                  label: "ai-flash-ask",
                  modelOverride: "deepseek/deepseek-flash",
                  reasoningEffort: "low",
                  promptAddition: "- 遇到模糊 bug 先调用 ask_question 问清复现与验收标准。",
                },
                {
                  title: "非法模型名应被过滤",
                  rationale: "test allowlist",
                  expectedImpact: "modelOverride dropped",
                  scope: "failed",
                  label: "ai-allowlist-check",
                  modelOverride: "nonexistent/hallucinated-model",
                },
              ],
            } as never,
          }),
        },
      },
      execution: {
        runAgentCase: async () => ({
          runId: "run-dg-1",
          observation: {
            input: "登录转圈帮我修",
            outputText: "好的",
            status: "completed",
            error: null,
            activeDurationMs: 75_000,
            toolCalls: 1,
            inputTokens: 100,
            outputTokens: 20,
            cacheReadTokens: 0,
            costUsd: 0.01,
            skillsActivated: [],
            tools: [],
          },
        }),
        runWorkflowCase: async () => {
          throw new Error("unused");
        },
      },
    });

    svc.saveSuite("diag-suite", {
      id: "diag-suite",
      name: "Diag Suite",
      target: { kind: "agent", ref: "default" },
      cases: [
        {
          id: "c1",
          name: "Clarify vague bug",
          input: "登录转圈帮我修",
          graders: [{ type: "tool_called", toolName: "ask_question", minCalls: 1 }],
          budget: { maxDurationMs: 60_000 },
        },
      ],
    });

    const run = await svc.startEvalRun("diag-suite", { wait: true });

    // 1. Heuristic mode
    const heur = await svc.diagnoseEvalRun(run.evalRunId, { useAi: false });
    expect(heur.source).toBe("heuristic");
    expect(heur.verdict).toBe("tune");
    expect(heur.findings.length).toBeGreaterThanOrEqual(2);
    expect(heur.recipes.some((r) => r.modelOverride === "deepseek/deepseek-flash")).toBe(true);
    expect(heur.recipes.some((r) => Boolean(r.promptOverride))).toBe(true);

    // 2. AI-enriched mode + model allowlist guard
    const aiDiag = await svc.diagnoseEvalRun(run.evalRunId, { useAi: true });
    expect(aiDiag.source).toBe("ai");
    expect(aiDiag.advisorModel).toBe("deepseek/deepseek-flash");
    expect(aiDiag.recipes[0]?.modelOverride).toBe("deepseek/deepseek-flash");
    expect(aiDiag.recipes[0]?.promptOverride).toContain("# Front Desk");
    expect(aiDiag.recipes[0]?.promptOverride).toContain("ask_question");
    expect(aiDiag.recipes[1]?.modelOverride).toBeUndefined();
  });

  test("P0 LLM Judge executes via AiJsonAdvisor and grades rubric accurately", async () => {
    const advisor = {
      askJson: async <T>() => ({
        modelId: "deepseek/deepseek-flash",
        data: { pass: true, score: 5, reason: "Directly answered without extra chatter." } as T,
      }),
    };
    const outcomes = await gradeEvalTrial(
      {
        id: "j1",
        name: "Quality judge",
        tags: [],
        input: "介绍一下架构",
        graders: [{ type: "llm_judge", rubric: "回答简洁准确", minScore: 4 }],
      },
      {
        input: "介绍一下架构",
        outputText: "Backend 是唯一真相源，Web 通过 BFF 与 AHP 订阅状态。",
        status: "completed",
        error: null,
        activeDurationMs: 1200,
        toolCalls: 0,
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        costUsd: 0.001,
        skillsActivated: [],
        tools: [],
      },
      { judge: (input) => judgeWithAdvisor(advisor, input) },
    );
    expect(outcomes.passed).toBe(true);
    expect(outcomes.score).toBe(1);
    expect(outcomes.graderResults).toHaveLength(1);
    expect(outcomes.graderResults[0]?.reason).toContain("5/5");
  });

  test("P0 synthesizeCaseFromRun extracts real user message from conversation_ledger and preserves llm_judge graders on promote", async () => {
    let seq = 0;
    const svc = createEvalService({
      db,
      suiteStore: createFsEvalSuiteStore(suiteDir),
      sqliteStore: new EvalSqliteStore(db),
      ulid: () => `syn-${++seq}`,
      diagnoseHooks: {
        advisor: {
          askJson: async <T>() => ({
            modelId: "deepseek/deepseek-flash",
            data: {
              name: "不要直接答，应先派给 coder",
              rationale: "防止 PA 跳过派单直接空谈实现",
              rubric: "必须先调用 dispatch 派给代码成员，不要直接输出大段猜测代码。",
              expectedTools: ["dispatch"],
              tags: ["routing", "dispatch"],
            } as T,
          }),
        },
      },
      execution: {
        runAgentCase: async () => {
          throw new Error("unused");
        },
        runWorkflowCase: async () => {
          throw new Error("unused");
        },
      },
    });

    const now = Date.now();
    db.query(
      `INSERT INTO conversation_ledger (conversation_id, seq, kind, content, ts)
       VALUES (?, 1, 'message', ?, ?)`,
    ).run(
      "conv-syn",
      JSON.stringify({ role: "user", text: "帮我修一下登录页按钮样式错位" }),
      now - 500,
    );
    db.query(
      `INSERT INTO agent_run (
         run_id, conversation_id, branch_id, agent_id, status,
         model_ref, config_revision, idempotency_key, terminal_result, created_at
       ) VALUES (?, ?, 'br-1', 'default', 'completed', '{}', 1, 'ik-1', ?, ?)`,
    ).run(
      "run-real-01",
      "conv-syn",
      JSON.stringify({ messages: [{ role: "assistant", text: "你可以自己改 CSS。" }] }),
      now,
    );

    const draft = await svc.synthesizeCaseFromRun({
      runId: "run-real-01",
      feedback: "这题应该直接派给 coder，不要自己空谈",
      useAi: true,
    });
    expect(draft.source).toBe("ai");
    expect(draft.case.input).toBe("帮我修一下登录页按钮样式错位");
    expect(
      draft.case.graders.some((g) => g.type === "tool_called" && g.toolName === "dispatch"),
    ).toBe(true);
    expect(draft.case.graders.some((g) => g.type === "llm_judge")).toBe(true);

    const promoted = svc.promoteToEvalCase({
      runId: "run-real-01",
      suiteId: draft.suiteId,
      suiteName: draft.suiteName,
      caseId: draft.case.id,
      caseName: draft.case.name,
      tags: draft.case.tags,
      note: "这题应该直接派给 coder",
      input: draft.case.input,
      graders: draft.case.graders,
      targetAgentId: draft.targetRef,
    });
    expect(promoted.case.input).toBe("帮我修一下登录页按钮样式错位");
    expect(promoted.case.graders.some((g) => g.type === "llm_judge")).toBe(true);
    expect(promoted.feedback?.promotedSuiteId).toBe(draft.suiteId);
  });

  test("P1 autoTuneEvalRun runs candidate knobs, verifies improvement, and files an agent_config proposal", async () => {
    let seq = 0;
    const proposals: Array<{ agentId: string; modelOverride?: string; summary: string }> = [];
    const svc = createEvalService({
      db,
      suiteStore: createFsEvalSuiteStore(suiteDir),
      sqliteStore: new EvalSqliteStore(db),
      ulid: () => `at-${++seq}`,
      diagnoseHooks: {
        getLiveSoul: async () => "# Front Desk",
        listAvailableModels: async () => ["deepseek/deepseek-flash", "anthropic/claude-sonnet-4-6"],
        advisor: null,
      },
      autoTuneHooks: {
        proposeWinningAgentConfig: async (input) => {
          proposals.push({
            agentId: input.agentId,
            modelOverride: input.modelOverride,
            summary: input.summary,
          });
          return { proposalId: "prop-auto-1" };
        },
      },
      execution: {
        runAgentCase: async ({ modelOverride }) => {
          const isFast = modelOverride === "deepseek/deepseek-flash";
          return {
            runId: `r-${seq}`,
            observation: {
              input: "登录转圈帮我修",
              outputText: isFast ? "请问具体复现步骤？" : "好的我去看看",
              status: "completed",
              error: null,
              activeDurationMs: isFast ? 3_500 : 75_000,
              toolCalls: isFast ? 1 : 0,
              inputTokens: 400,
              outputTokens: 80,
              cacheReadTokens: 0,
              costUsd: isFast ? 0.002 : 0.02,
              skillsActivated: [],
              tools: isFast ? [{ toolName: "ask_question", inputText: "{}", isError: false }] : [],
            },
          };
        },
        runWorkflowCase: async () => {
          throw new Error("unused");
        },
      },
    });

    svc.saveSuite("tune-suite", {
      id: "tune-suite",
      name: "Tune Suite",
      target: { kind: "agent", ref: "default" },
      cases: [
        {
          id: "c1",
          name: "Clarify vague bug",
          input: "登录转圈帮我修",
          graders: [{ type: "tool_called", toolName: "ask_question", minCalls: 1 }],
          budget: { maxDurationMs: 60_000 },
        },
      ],
    });

    const baseline = await svc.startEvalRun("tune-suite", { wait: true });
    expect(baseline.summary?.passRate).toBe(0);

    const tuned = await svc.autoTuneEvalRun(baseline.evalRunId, {
      goal: "pass_rate",
      maxCandidates: 2,
      maxTotalCostUsd: 0.2,
      autoPropose: true,
      useAi: false,
    });
    expect(tuned.status).toBe("proposed");
    expect(tuned.winner).not.toBeNull();
    expect(tuned.winner?.passRate).toBe(1);
    expect(tuned.proposalId).toBe("prop-auto-1");
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.agentId).toBe("default");
    expect(proposals[0]?.modelOverride).toBe("deepseek/deepseek-flash");
  });

  test("Rewind fork comparison, contrastive synthesis (bad vs good), and proposeForkKnobs", async () => {
    let seq = 0;
    const proposals: Array<{ agentId: string; modelOverride?: string; promptOverride?: string }> =
      [];
    const svc = createEvalService({
      db,
      suiteStore: createFsEvalSuiteStore(suiteDir),
      sqliteStore: new EvalSqliteStore(db),
      ulid: () => `rw-${++seq}`,
      diagnoseHooks: {
        getLiveSoul: async () => "# Live SOUL",
        advisor: null,
      },
      autoTuneHooks: {
        proposeWinningAgentConfig: async (input) => {
          proposals.push({
            agentId: input.agentId,
            modelOverride: input.modelOverride,
            promptOverride: input.promptOverride,
          });
          return { proposalId: "prop-rewind-1" };
        },
      },
      execution: {
        runAgentCase: async () => {
          throw new Error("unused");
        },
        runWorkflowCase: async () => {
          throw new Error("unused");
        },
      },
    });

    const now = Date.now();
    db.query(
      `INSERT INTO conversation (conversation_id, agent_id, origin, created_at)
       VALUES ('conv-orig', 'default', 'user', ?)`,
    ).run(now - 20_000);
    db.query(
      `INSERT INTO conversation_ledger (conversation_id, seq, kind, content, ts)
       VALUES ('conv-orig', 1, 'message', ?, ?)`,
    ).run(JSON.stringify({ role: "user", text: "帮我查一下最近的异常" }), now - 19_000);
    db.query(
      `INSERT INTO agent_run (
         run_id, conversation_id, branch_id, agent_id, status,
         model_ref, config_revision, idempotency_key, terminal_result, created_at, terminal_at
       ) VALUES ('run-bad', 'conv-orig', 'b1', 'default', 'completed', ?, 1, 'ik-bad', ?, ?, ?)`,
    ).run(
      JSON.stringify({
        backendKind: "acp",
        modelId: "acp/oma",
        harnessModel: "deepseek/deepseek-v4-pro",
      }),
      JSON.stringify({
        usage: { costUsd: 0.02 },
        messages: [{ role: "assistant", text: "我不知道怎么查异常。" }],
      }),
      now - 18_000,
      now - 8_000,
    );

    db.query(
      `INSERT INTO conversation (conversation_id, agent_id, origin, created_at, fork_source, fork_from_seq)
       VALUES ('conv-fork', 'default', 'fork', ?, 'conv-orig', 1)`,
    ).run(now - 5_000);
    db.query(
      `INSERT INTO conversation_ledger (conversation_id, seq, kind, content, ts)
       VALUES ('conv-fork', 2, 'replay_knobs', ?, ?)`,
    ).run(
      JSON.stringify({
        fromSeq: 1,
        modelOverride: "deepseek/deepseek-flash",
        reasoningEffort: "low",
        promptPatch: "遇到排查异常先调 run_diagnose。",
        toolOverrideCount: 0,
      }),
      now - 4_500,
    );
    db.query(
      `INSERT INTO agent_run (
         run_id, conversation_id, branch_id, agent_id, status,
         model_ref, config_revision, idempotency_key, terminal_result, created_at, terminal_at
       ) VALUES ('run-good', 'conv-fork', 'b2', 'default', 'completed', ?, 1, 'ik-good', ?, ?, ?)`,
    ).run(
      JSON.stringify({
        backendKind: "acp",
        modelId: "acp/oma",
        harnessModel: "deepseek/deepseek-flash",
        reasoningEffort: "low",
      }),
      JSON.stringify({
        usage: { costUsd: 0.002 },
        messages: [{ role: "assistant", text: "已调用 run_diagnose：过去 24h 有 1 条超时。" }],
      }),
      now - 4_000,
      now - 1_000,
    );

    const cmp = svc.getForkComparison("conv-fork");
    expect(cmp).not.toBeNull();
    expect(cmp!.hasKnobChanges).toBe(true);
    expect(cmp!.original?.runId).toBe("run-bad");
    expect(cmp!.forked?.runId).toBe("run-good");
    expect(cmp!.deltaDurationMs).toBe(-7_000);
    expect(cmp!.deltaCostUsd).toBe(-0.018);

    const contrast = await svc.synthesizeCaseFromRun({
      runId: "run-bad",
      goodRunId: "run-good",
      useAi: false,
    });
    expect(contrast.case.tags).toContain("rewind-contrast");
    const judgeGrader = contrast.case.graders.find((g) => g.type === "llm_judge");
    expect(judgeGrader && "rubric" in judgeGrader ? judgeGrader.rubric : "").toContain(
      "run_diagnose",
    );

    const proposed = await svc.proposeForkKnobs("conv-fork");
    expect(proposed.proposalId).toBe("prop-rewind-1");
    expect(proposals[0]?.modelOverride).toBe("deepseek/deepseek-flash");
    expect(proposals[0]?.promptOverride).toContain("# Live SOUL");
    expect(proposals[0]?.promptOverride).toContain("run_diagnose");
  });

  test("skill_activated grader checks ERA trigger, version, and rejects failed loads", async () => {
    const makeCase = (graders: EvalCase["graders"]): EvalCase => ({
      id: "c-era",
      name: "ERA skill check",
      tags: [],
      input: "organize wiki",
      graders,
    });
    const baseObs: TrialObservation = {
      input: "organize wiki",
      outputText: "done",
      status: "completed",
      error: null,
      activeDurationMs: 500,
      toolCalls: 1,
      inputTokens: 10,
      outputTokens: 10,
      cacheReadTokens: 0,
      costUsd: 0.001,
      skillsActivated: ["wiki_manage"],
      skillSpans: [
        {
          name: "wiki_manage",
          id: "builtin:wiki_manage",
          version: "1.2.0+a1b2c3d4",
          source: "builtin",
          trigger: "model",
          ok: true,
        },
        {
          name: "broken_skill",
          id: "local:broken_skill",
          version: "deadbeef1234",
          source: "local",
          trigger: "model",
          ok: false,
        },
      ],
      tools: [],
    };
    const okMatch = await gradeEvalTrial(
      makeCase([
        {
          type: "skill_activated",
          skillName: "wiki_manage",
          expected: true,
          trigger: "model",
          version: "1.2.0+a1b2c3d4",
        },
      ]),
      baseObs,
    );
    expect(okMatch.passed).toBeTrue();

    const wrongTrigger = await gradeEvalTrial(
      makeCase([
        {
          type: "skill_activated",
          skillName: "wiki_manage",
          expected: true,
          trigger: "user",
        },
      ]),
      baseObs,
    );
    expect(wrongTrigger.passed).toBeFalse();
    expect(wrongTrigger.graderResults[0]?.reason).toContain("model@1.2.0+a1b2c3d4");

    // A failed skill load (`ok: false`) must NOT satisfy skill_activated.
    const failedLoad = await gradeEvalTrial(
      makeCase([
        {
          type: "skill_activated",
          skillName: "broken_skill",
          expected: true,
          trigger: "model",
        },
      ]),
      baseObs,
    );
    expect(failedLoad.passed).toBeFalse();
  });
});
