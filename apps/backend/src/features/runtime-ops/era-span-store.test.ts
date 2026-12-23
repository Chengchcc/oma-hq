import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openDb } from "../../infra/sqlite/db.js";
import { createEraSpanStore } from "./era-span-store.js";
import { RuntimeOpsStore } from "./store.js";

describe("createEraSpanStore", () => {
  let db: Database;
  let ops: RuntimeOpsStore;

  beforeEach(() => {
    db = openDb(":memory:");
    db.exec("PRAGMA foreign_keys = OFF");
    ops = new RuntimeOpsStore(db);
  });

  afterEach(() => {
    db.close();
  });

  function insertRun(opts: {
    runId: string;
    agentId?: string;
    parentRunId?: string | null;
    status?: string;
    authorization?: string | null;
    createdAt: number;
    terminalAt?: number | null;
  }) {
    db.query(
      `INSERT INTO agent_run (run_id, branch_id, conversation_id, agent_id, parent_run_id, model_ref, status, idempotency_key, config_revision, authorization, created_at, terminal_at)
       VALUES (?, 'b1', 'c1', ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    ).run(
      opts.runId,
      opts.agentId ?? "default",
      opts.parentRunId ?? null,
      JSON.stringify({ backendKind: "acp", modelId: "acp/oma", harnessModel: "deepseek/v4" }),
      opts.status ?? "completed",
      `k-${opts.runId}`,
      opts.authorization ?? "user",
      opts.createdAt,
      opts.terminalAt ?? opts.createdAt + 1000,
    );
  }

  test("eraStats deduplicates resumed span_meta and ACP double native_tool_started", () => {
    const now = Date.now();
    insertRun({ runId: "r1", createdAt: now - 5000, terminalAt: now - 3000 });
    // Simulate a crash-resumed run writing two span_meta rows: latest wins, run counted once.
    ops.appendRunEvent("r1", "span_meta", {
      "agent.name": "PA",
      "agent.version": "oldversion111",
      "agent.source": "builtin",
    });
    ops.appendRunEvent("r1", "span_meta", {
      "agent.name": "PA",
      "agent.version": "newversion222",
      "agent.source": "builtin",
    });
    // ACP emits native_tool_started twice (pending + in_progress) for the same callId.
    ops.appendRunEvent("r1", "native_tool_started", { toolName: "skill_load", callId: "c1" });
    ops.appendRunEvent("r1", "native_tool_started", { toolName: "skill_load", callId: "c1" });
    ops.appendRunEvent("r1", "skill_span", {
      callId: "c1",
      name: "wiki_manage",
      id: "builtin:wiki_manage",
      version: "v1",
      source: "builtin",
      trigger: "model",
      ok: true,
      filesRead: ["references/lint.md"],
    });

    const store = createEraSpanStore(db);
    const stats = store.eraStats({ sinceMs: now - 60_000, scope: "production" });

    expect(stats.personas).toHaveLength(1);
    expect(stats.personas[0]).toMatchObject({
      agentId: "default",
      version: "newversion222",
      runs: 1,
      successRate: 1,
    });
    expect(stats.coverage).toEqual({
      runs: 1,
      runsWithPersonaVersion: 1,
      skillLoads: 1,
      skillSpans: 1,
    });
    expect(stats.skills[0]).toMatchObject({
      id: "builtin:wiki_manage",
      invocations: 1,
      loadErrors: 0,
      runs: 1,
      soloRuns: 1,
      soloSuccessRate: 1,
      subfileReads: 1,
    });
  });

  test("eraStats separates loadErrors and soloRuns vs co-loaded multi-skill runs", () => {
    const now = Date.now();
    // r-solo: only skill A loaded, succeeded.
    insertRun({ runId: "r-solo", status: "completed", createdAt: now - 4000 });
    ops.appendRunEvent("r-solo", "skill_span", {
      callId: "c1",
      name: "alpha",
      id: "builtin:alpha",
      version: "v1",
      source: "builtin",
      trigger: "model",
      ok: true,
    });
    // r-multi: both skill A and skill B loaded, failed.
    insertRun({ runId: "r-multi", status: "failed", createdAt: now - 3000 });
    ops.appendRunEvent("r-multi", "skill_span", {
      callId: "c2",
      name: "alpha",
      id: "builtin:alpha",
      version: "v1",
      source: "builtin",
      trigger: "user",
      ok: true,
    });
    ops.appendRunEvent("r-multi", "skill_span", {
      callId: "c3",
      name: "beta",
      id: "plugin:beta",
      version: "v2",
      source: "plugin",
      trigger: "model",
      ok: true,
    });
    // r-err: skill A load failed — must count as loadErrors, not invocations/runs.
    insertRun({ runId: "r-err", status: "failed", createdAt: now - 2000 });
    ops.appendRunEvent("r-err", "skill_span", {
      callId: "c4",
      name: "alpha",
      id: "builtin:alpha",
      version: "v1",
      source: "builtin",
      trigger: "model",
      ok: false,
    });

    const stats = createEraSpanStore(db).eraStats({ sinceMs: now - 60_000, scope: "production" });
    const alpha = stats.skills.find((s) => s.id === "builtin:alpha");
    const beta = stats.skills.find((s) => s.id === "plugin:beta");

    expect(alpha).toMatchObject({
      invocations: 2,
      loadErrors: 1,
      runs: 2,
      runSuccessRate: 0.5,
      soloRuns: 1,
      soloSuccessRate: 1,
      triggers: { model: 1, user: 1 },
    });
    expect(beta).toMatchObject({
      invocations: 1,
      loadErrors: 0,
      runs: 1,
      runSuccessRate: 0,
      soloRuns: 0,
      soloSuccessRate: null,
    });
  });

  test("eraStats aggregates toolErrorRate, human run_feedback ratings, and workflow latency percentiles", () => {
    const now = Date.now();
    insertRun({
      runId: "r-clean",
      status: "completed",
      createdAt: now - 5000,
      terminalAt: now - 4000,
    });
    insertRun({
      runId: "r-degraded",
      status: "completed",
      createdAt: now - 4000,
      terminalAt: now - 2000,
    });
    ops.appendRunEvent("r-clean", "span_meta", {
      "agent.version": "v1",
      "agent.source": "builtin",
    });
    ops.appendRunEvent("r-degraded", "span_meta", {
      "agent.version": "v1",
      "agent.source": "builtin",
    });
    ops.appendRunEvent("r-degraded", "native_tool_completed", {
      callId: "t-err",
      toolName: "bash",
      result: { isError: true },
    });
    ops.appendRunEvent("r-degraded", "skill_span", {
      callId: "s-1",
      name: "wiki_manage",
      id: "builtin:wiki_manage",
      version: "sv1",
      source: "builtin",
      trigger: "model",
      ok: true,
    });
    db.query(
      `INSERT INTO run_feedback (feedback_id, run_id, rating, created_at, updated_at) VALUES
        ('fb-1', 'r-clean', 'up', ?, ?),
        ('fb-2', 'r-degraded', 'down', ?, ?)`,
    ).run(now - 3500, now - 3500, now - 1500, now - 1500);
    db.query(
      `INSERT INTO workflow_execution (execution_id, workflow_id, definition, triggered_by, input, store, status, created_at, terminal_at) VALUES
        ('ex-a', 'wiki-lint', '{"id":"wiki-lint"}', 'manual', '{}', '{}', 'success', ?, ?),
        ('ex-b', 'wiki-lint', '{"id":"wiki-lint"}', 'manual', '{}', '{}', 'success', ?, ?)`,
    ).run(now - 6000, now - 5000, now - 4000, now - 1000);
    db.query(
      `INSERT INTO run_feedback (feedback_id, workflow_execution_id, rating, created_at, updated_at) VALUES
        ('fb-wf', 'ex-b', 'down', ?, ?)`,
    ).run(now - 900, now - 900);

    const stats = createEraSpanStore(db).eraStats({ sinceMs: now - 60_000, scope: "production" });
    const persona = stats.personas.find((p) => p.agentId === "default" && p.version === "v1");
    expect(persona).toMatchObject({
      runs: 2,
      successRate: 1,
      toolErrorRuns: 1,
      toolErrorRate: 0.5,
      feedbackUp: 1,
      feedbackDown: 1,
      feedbackDownRate: 0.5,
    });
    const skill = stats.skills.find((s) => s.id === "builtin:wiki_manage");
    expect(skill).toMatchObject({
      toolErrorRuns: 1,
      toolErrorRate: 1,
      feedbackDown: 1,
      feedbackDownRate: 1,
    });
    const wf = stats.workflows.find((w) => w.workflowId === "wiki-lint");
    expect(wf).toMatchObject({
      executions: 2,
      successRate: 1,
      p50DurationMs: 1000,
      p95DurationMs: 3000,
      feedbackUp: 0,
      feedbackDown: 1,
      feedbackDownRate: 1,
    });
  });

  test("getRunSpans walks up to root and includes child runs; getWorkflowExecutionSpans joins node runs", () => {
    const now = Date.now();
    insertRun({ runId: "r-parent", createdAt: now - 5000, terminalAt: now - 1000 });
    insertRun({
      runId: "r-child",
      agentId: "coder",
      parentRunId: "r-parent",
      authorization: "dispatch:default",
      createdAt: now - 4000,
      terminalAt: now - 2000,
    });

    const store = createEraSpanStore(db);
    // Asking for child run resolves the whole dispatch tree from root.
    const bundle = store.getRunSpans("r-child");
    expect(bundle).not.toBeNull();
    const ids = bundle!.spans.map((s) => s.span_id);
    expect(ids).toContain("agent:r-parent");
    expect(ids).toContain("agent:r-child");
    const childSpan = bundle!.spans.find((s) => s.span_id === "agent:r-child");
    expect(childSpan!.parent_span_id).toBe("agent:r-parent");
    expect(childSpan!.tags["agent.trigger"]).toBe("model");
    expect(bundle!.conformance.requiredMissing).toEqual([]);

    // Workflow execution + node + agent run linkage.
    db.query(
      `INSERT INTO workflow_execution (execution_id, workflow_id, triggered_by, definition, input, store, status, created_at, terminal_at)
       VALUES ('ex-1', 'wiki-lint', 'manual', ?, '{}', '{}', 'success', ?, ?)`,
    ).run(
      JSON.stringify({ version: 1, id: "wiki-lint", nodes: [{ id: "lint", type: "agent" }] }),
      now - 6000,
      now - 500,
    );
    db.query(
      `INSERT INTO workflow_node_run (execution_id, node_id, run_id, status, "order", created_at, terminal_at)
       VALUES ('ex-1', 'lint', 'r-parent', 'completed', 0, ?, ?)`,
    ).run(now - 5500, now - 1000);
    const wfBundle = store.getWorkflowExecutionSpans("ex-1");
    expect(wfBundle).not.toBeNull();
    expect(wfBundle!.spans.some((s) => s.span_id === "workflow:ex-1")).toBeTrue();
    expect(wfBundle!.spans.some((s) => s.span_id === "agent:r-parent")).toBeTrue();
    expect(wfBundle!.conformance.requiredMissing).toEqual([]);
  });
});
