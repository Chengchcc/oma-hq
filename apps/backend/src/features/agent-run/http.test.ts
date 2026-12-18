import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openDb } from "../../infra/sqlite/db.js";
import { api, setupTestApp, type TestApp } from "../../testing/app-harness.js";
import { createAgentContextService, sqliteAgentContextAdapter } from "../agent-context/index.js";
import { sqliteConversationAdapter } from "../conversation/adapter-sqlite.js";
import { sqliteAgentRunAdapter } from "./adapter-sqlite.js";
import { agentRunRoutes } from "./http.js";
import type { BackendRunOutcome } from "./protocol/index.js";
import { createAgentRunService } from "./service.js";

let harness: TestApp;

/** Real adapter/service stack over the SAME sqlite file the app serves, so
 *  seeded runs flow through the true enqueue → finalize code paths. */
let backend: ReturnType<typeof createAgentRunService>;
let contextPort: ReturnType<typeof sqliteAgentContextAdapter>;
let runPort: ReturnType<typeof sqliteAgentRunAdapter>;

const usage = {
  inputTokens: 100,
  outputTokens: 10,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0.5,
};

/** Tool-result verdict gate fixture: is_error drives pass/fail, not text. */
function outcome(status: "completed" | "failed", isError: boolean): BackendRunOutcome {
  return {
    status,
    messages: [
      {
        id: `m-${Math.random().toString(36).slice(2, 8)}`,
        role: "assistant",
        blocks: [
          {
            type: "tool_result",
            tool_use_id: "tu_1",
            content: "tool output",
            is_error: isError,
          },
        ],
      },
    ],
    usage: status === "completed" ? { ...usage, costUsd: isError ? 0.25 : 0.5 } : undefined,
  };
}

let seq = 0;

interface SeededRun {
  runId: string;
  conversationId: string;
  agentId: string;
  branchId: string;
}

type UsageSummaryBody = {
  conversation: {
    runs: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    cacheHitRate: number | null;
    steadyRuns: number;
    steadyInputTokens: number;
    steadyOutputTokens: number;
    steadyCacheReadTokens: number;
    steadyCacheWriteTokens: number;
    steadyCacheHitRate: number | null;
  } | null;
};

async function seedRun(
  status: "completed" | "failed",
  isError: boolean,
  live = false,
  chain?: { authorization: string; parentRunId: string },
): Promise<SeededRun> {
  const conversationId = `conv-runs-${++seq}`;
  const agentId = `ag-runs-${seq}`;
  const conv = sqliteConversationAdapter(db);
  conv.createConversation({ conversationId, agentId, createdAt: Date.now() });
  const tree = await contextPort.getOrCreateTree(conversationId);
  const branch = await contextPort.getOrCreateDefaultBranch(tree.treeId, "oma");

  const acquired = await backend.enqueueAndAcquire({
    conversationId,
    agentId,
    backendKind: "oma",
    mode: "normal",
    message: { role: "user", text: `seed-${seq}` },
    defaultModel: { backendKind: "oma", modelId: "fake/echo" },
    configRevision: 1,
    idempotencyKey: `ikey-${seq}`,
    ...(chain ?? {}),
  });
  expect(acquired.acquired).toBe(true);
  const runId = acquired.run!.runId;
  if (!live) await runPort.finalizeRun(runId, outcome(status, isError));
  return { runId, conversationId, agentId, branchId: branch.branchId };
}

async function seedFollowupRun(
  base: SeededRun,
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  },
  createdAt?: number,
): Promise<SeededRun> {
  const acquired = await backend.enqueueAndAcquire({
    conversationId: base.conversationId,
    agentId: base.agentId,
    backendKind: "oma",
    mode: "normal",
    message: { role: "user", text: `followup-${++seq}` },
    defaultModel: { backendKind: "oma", modelId: "fake/echo" },
    configRevision: 1,
    idempotencyKey: `ikey-${seq}`,
  });
  expect(acquired.acquired).toBe(true);
  const runId = acquired.run!.runId;
  await runPort.finalizeRun(runId, {
    status: "completed",
    usage: { ...usage, costUsd: 0 },
  });
  if (createdAt !== undefined) {
    db.query("UPDATE agent_run SET created_at = ? WHERE run_id = ?").run(createdAt, runId);
  }
  return { ...base, runId };
}

let db: ReturnType<typeof openDb>;
let runPass: SeededRun;
let runFail: SeededRun;
let runFailed: SeededRun;
let runLive: SeededRun;

beforeAll(async () => {
  harness = await setupTestApp();
  db = openDb(join(harness.dataDir, "backend.db"));
  const conv = sqliteConversationAdapter(db);
  contextPort = sqliteAgentContextAdapter(db, {
    ulid: () => `ctx-${Math.random().toString(36).slice(2, 10)}`,
  });
  const ledgerResolver = {
    async resolveMessage(cid: string, s: number) {
      const hit = conv.getLedgerEntry(cid, s);
      return hit ? (hit.content as never) : null;
    },
  };
  runPort = sqliteAgentRunAdapter(db, {
    contextPort,
    ledgerResolver,
    idGen: { ulid: () => `run-${Math.random().toString(36).slice(2, 10)}` },
  });
  backend = createAgentRunService({
    port: runPort,
    contextService: createAgentContextService({
      port: contextPort,
      idGen: { ulid: () => `x-${Math.random().toString(36).slice(2, 10)}` },
      ledgerResolver,
    }),
    idGen: { ulid: () => `x-${Math.random().toString(36).slice(2, 10)}` },
    ledgerResolver,
  });

  runPass = await seedRun("completed", false);
  // ADR 0051: a dispatched run — carries authorization + the parent it came
  // from. Reuses an existing seed so the usage aggregates below stay put.
  runFail = await seedRun("completed", true, false, {
    authorization: "dispatch:front-1",
    parentRunId: "run-front-0",
  });
  runFailed = await seedRun("failed", false);
  runLive = await seedRun("completed", false, true);
});

afterAll(() => {
  db.close();
  return harness.dispose();
});

describe("agent-run routes over seeded runs", () => {
  test("list maps runs with tool-result verdicts and honours filters", async () => {
    const res = await api(harness, "GET", "/api/agent-runs");
    const { runs } = (await res.json()) as {
      runs: Array<{
        runId: string;
        status: string;
        verdict: string;
        usage: { inputTokens: number } | null;
        authorization: string | null;
        parentRunId: string | null;
      }>;
    };
    expect(runs).toHaveLength(4);
    const byId = new Map(runs.map((r) => [r.runId, r]));
    expect(byId.get(runPass.runId)!.verdict).toBe("pass");
    expect(byId.get(runFail.runId)!.verdict).toBe("fail");
    expect(byId.get(runFailed.runId)!.verdict).toBe("unknown");
    expect(byId.get(runPass.runId)!.usage!.inputTokens).toBe(100);
    expect(byId.get(runLive.runId)!.status).toBe("running");
    // ADR 0051: the authority ledger reads both fields off the list DTO.
    expect(byId.get(runFail.runId)!.authorization).toBe("dispatch:front-1");
    expect(byId.get(runFail.runId)!.parentRunId).toBe("run-front-0");
    expect(byId.get(runPass.runId)!.parentRunId).toBeNull();

    const byConv = await api(
      harness,
      "GET",
      `/api/agent-runs?conversationId=${runFail.conversationId}`,
    );
    const onlyFail = (await byConv.json()) as { runs: Array<{ runId: string }> };
    expect(onlyFail.runs.map((r) => r.runId)).toEqual([runFail.runId]);

    const byStatus = await api(harness, "GET", "/api/agent-runs?status=failed");
    const failed = (await byStatus.json()) as { runs: Array<{ runId: string }> };
    expect(failed.runs.map((r) => r.runId)).toEqual([runFailed.runId]);
  });

  test("get returns run detail with its queued input", async () => {
    const res = await api(harness, "GET", `/api/agent-runs/${runPass.runId}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      run: { runId: string; status: string; verdict: string; usage: { inputTokens: number } };
      inputs: Array<{ mode: string; status: string }>;
    };
    expect(body.run.runId).toBe(runPass.runId);
    expect(body.run.status).toBe("completed");
    expect(body.run.verdict).toBe("pass");
    expect(body.run.usage!.inputTokens).toBe(100);
    expect(body.inputs.length).toBe(1);
    expect(body.inputs[0]!.mode).toBe("normal");
  });

  test("cancel on a terminal run reports already_terminal", async () => {
    const res = await api(harness, "POST", `/api/agent-runs/${runPass.runId}/cancel`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      state: "already_terminal",
      runId: runPass.runId,
      status: "completed",
    });
  });

  test("approval validates decision shape and rejects terminal runs", async () => {
    const badBody = await api(harness, "POST", `/api/agent-runs/${runLive.runId}/approval`, {
      callId: "c1",
      decision: "maybe",
    });
    expect(badBody.status).toBe(400);
    expect(((await badBody.json()) as { error: string }).error).toContain("callId");

    const terminal = await api(harness, "POST", `/api/agent-runs/${runPass.runId}/approval`, {
      callId: "c1",
      decision: "allow",
    });
    expect(terminal.status).toBe(409);
  });

  test("a stale approval click cannot kill a waiting run", async () => {
    // Forwarding an unknown callId reached the child as an RPC response for
    // an unknown command id; the child treats that as protocol corruption and
    // dies, so a button left over from a previous process killed the run that
    // was sitting there waiting for a human.
    const stale = await api(harness, "POST", `/api/agent-runs/${runLive.runId}/approval`, {
      callId: "call_that_never_existed",
      decision: "allow",
    });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: string }).error).toContain("no longer waiting");
  });

  test("usage summary prices via reported cost when no catalog entry exists", async () => {
    const res = await api(
      harness,
      "GET",
      `/api/usage/summary?conversationId=${runPass.conversationId}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      conversation: { runs: number; inputTokens: number; costUsd: number } | null;
      conversationWithChildren: {
        runs: number;
        inputTokens: number;
        cacheReadTokens: number;
        costUsd: number;
      } | null;
      today: { runs: number; inputTokens: number; costUsd: number };
    };
    expect(body.conversation!.runs).toBe(1);
    expect(body.conversation!.inputTokens).toBe(100);
    expect(body.conversation!.costUsd).toBeCloseTo(0.5);
    expect(body.conversationWithChildren).toBeNull();
    // pass + fail are terminal with usage; failed has a terminal_result with no usage.
    expect(body.today.runs).toBe(3);
    expect(body.today.inputTokens).toBe(200);
    expect(body.today.costUsd).toBeCloseTo(0.75);

    // Link a child conversation under runPass.conversationId and verify
    // conversationWithChildren aggregates parent + child rooms together.
    db.query("UPDATE conversation SET parent_conversation_id = ? WHERE conversation_id = ?").run(
      runPass.conversationId,
      runFail.conversationId,
    );
    const resWithChildren = await api(
      harness,
      "GET",
      `/api/usage/summary?conversationId=${runPass.conversationId}`,
    );
    expect(resWithChildren.status).toBe(200);
    const bodyWithChildren = (await resWithChildren.json()) as typeof body;
    expect(bodyWithChildren.conversation!.runs).toBe(1);
    expect(bodyWithChildren.conversationWithChildren!.runs).toBe(2);
    expect(bodyWithChildren.conversationWithChildren!.inputTokens).toBe(200);
    expect(bodyWithChildren.conversationWithChildren!.costUsd).toBeCloseTo(0.75);
    // Clean up parent link so subsequent tests see original fixture state.
    db.query("UPDATE conversation SET parent_conversation_id = NULL WHERE conversation_id = ?").run(
      runFail.conversationId,
    );

    // Verify outputTokensPerSec and latestRunTokPerSec from run duration (10 out / 0.2s = 50 tok/s).
    db.query("UPDATE agent_run SET terminal_at = created_at + 200 WHERE run_id = ?").run(
      runPass.runId,
    );
    const resSpeed = await api(
      harness,
      "GET",
      `/api/usage/summary?conversationId=${runPass.conversationId}`,
    );
    expect(resSpeed.status).toBe(200);
    const bodySpeed = (await resSpeed.json()) as {
      conversation: { durationMs: number; outputTokensPerSec: number | null } | null;
      latestRunTokPerSec: number | null;
    };
    expect(bodySpeed.conversation!.durationMs).toBe(200);
    expect(bodySpeed.conversation!.outputTokensPerSec).toBeCloseTo(50, 1);
    expect(bodySpeed.latestRunTokPerSec).toBeCloseTo(50, 1);

    // Historical run with a resolved pending_action subtracts approval wait time
    // instead of wiping tok/s to null: 200ms wall - 100ms approval = 100ms active -> 100 tok/s.
    const paRow = db
      .query("SELECT created_at FROM agent_run WHERE run_id = ?")
      .get(runPass.runId) as { created_at: number };
    db.query(
      `INSERT INTO pending_action (action_id, run_id, kind, payload, status, created_at, resolved_at)
       VALUES (?, ?, 'approval', '{}', 'resolved', ?, ?)`,
    ).run(`${runPass.runId}:hist-pa`, runPass.runId, paRow.created_at + 20, paRow.created_at + 120);
    const resAfterPa = await api(
      harness,
      "GET",
      `/api/usage/summary?conversationId=${runPass.conversationId}`,
    );
    const bodyAfterPa = (await resAfterPa.json()) as typeof bodySpeed;
    expect(bodyAfterPa.conversation!.durationMs).toBe(100);
    expect(bodyAfterPa.conversation!.outputTokensPerSec).toBeCloseTo(100, 1);
    expect(bodyAfterPa.latestRunTokPerSec).toBeCloseTo(100, 1);

    // Explicit llmDurationMs takes precedence over wall-clock + pending_action math.
    const updatedOutcome = {
      status: "completed",
      usage: {
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 0,
        costUsd: 0.5,
        llmDurationMs: 50,
      },
    };
    db.query("UPDATE agent_run SET terminal_result = ? WHERE run_id = ?").run(
      JSON.stringify(updatedOutcome),
      runPass.runId,
    );
    const resLlmDur = await api(
      harness,
      "GET",
      `/api/usage/summary?conversationId=${runPass.conversationId}`,
    );
    const bodyLlmDur = (await resLlmDur.json()) as typeof bodySpeed;
    expect(bodyLlmDur.conversation!.durationMs).toBe(50);
    expect(bodyLlmDur.conversation!.outputTokensPerSec).toBeCloseTo(200, 1);
    expect(bodyLlmDur.latestRunTokPerSec).toBeCloseTo(200, 1);
    // Clean up temporary pending_action fixture row.
    db.query("DELETE FROM pending_action WHERE action_id = ?").run(`${runPass.runId}:hist-pa`);
  });

  test("ADR 0061 attention: the three debts, and seen only advances read marks", async () => {
    const seeded = await seedRun("completed", false, true); // stays active
    const actionId = `${seeded.runId}:a1`;
    await runPort.createPendingAction(seeded.runId, {
      actionId,
      kind: "approval",
      payload: { callId: "a1", toolName: "bash" },
    });

    type Attention = {
      awaitingYou: Array<{ actionId: string; seen: boolean; runId: string }>;
      waitingAgent: Array<{ actionId: string; runId: string }>;
      unread: Array<{ runId: string }>;
    };
    const first = (await (await api(harness, "GET", "/api/attention")).json()) as Attention;
    const mine = first.awaitingYou.find((a) => a.actionId === actionId);
    expect(mine?.seen).toBe(false); // a question nobody has looked at

    // Looking is not answering: it only clears the read mark.
    await api(harness, "POST", "/api/attention/seen", { actionId });
    const second = (await (await api(harness, "GET", "/api/attention")).json()) as Attention;
    expect(second.awaitingYou.find((a) => a.actionId === actionId)?.seen).toBe(true);

    // The human answered; the run has not settled: the other side owes them.
    await runPort.consumePendingAction(
      actionId,
      { actionId, response: { decision: "allow" } },
      `${actionId}:allow:seen`,
    );
    const third = (await (await api(harness, "GET", "/api/attention")).json()) as Attention;
    expect(third.awaitingYou.find((a) => a.actionId === actionId)).toBeUndefined();
    expect(third.waitingAgent.find((a) => a.actionId === actionId)?.runId).toBe(seeded.runId);
  });

  test("ADR 0061 attention: awaitingYou carries conversation origin and parentConversationId", async () => {
    const parent = await seedRun("completed", false);
    const child = await seedRun("completed", false, true);
    db.query(
      "UPDATE conversation SET origin = 'workflow', parent_conversation_id = ? WHERE conversation_id = ?",
    ).run(parent.conversationId, child.conversationId);
    const actionId = `${child.runId}:origin-check`;
    await runPort.createPendingAction(child.runId, {
      actionId,
      kind: "approval",
      payload: { callId: "o1", toolName: "bash" },
    });

    type AwaitingItem = {
      actionId: string;
      conversationId: string;
      origin: string | null;
      parentConversationId: string | null;
    };
    const body = (await (await api(harness, "GET", "/api/attention")).json()) as {
      awaitingYou: AwaitingItem[];
    };
    const item = body.awaitingYou.find((a) => a.actionId === actionId);
    expect(item).toMatchObject({
      conversationId: child.conversationId,
      origin: "workflow",
      parentConversationId: parent.conversationId,
    });

    db.query("DELETE FROM pending_action WHERE action_id = ?").run(actionId);
    await runPort.finalizeRun(child.runId, outcome("completed", false));
  });

  test("ADR 0061 attention: an unseen terminal notice clears when the conversation is opened", async () => {
    const seeded = await seedRun("completed", false); // terminal
    await runPort.markResultNotified(seeded.runId);
    type Attention = { unread: Array<{ runId: string }> };
    const before = (await (await api(harness, "GET", "/api/attention")).json()) as Attention;
    expect(before.unread.some((r) => r.runId === seeded.runId)).toBe(true);

    await api(harness, "POST", "/api/attention/seen", {
      conversationId: seeded.conversationId,
    });
    const after = (await (await api(harness, "GET", "/api/attention")).json()) as Attention;
    expect(after.unread.some((r) => r.runId === seeded.runId)).toBe(false);
  });

  test("ADR 0061 drafts survive a read and self-clean once the question is gone", async () => {
    const seeded = await seedRun("completed", false, true);
    const actionId = `${seeded.runId}:d1`;
    await runPort.createPendingAction(seeded.runId, {
      actionId,
      kind: "ask",
      payload: { callId: "d1", questions: [] },
    });
    const path = `/api/attention/draft?runId=${seeded.runId}&callId=d1`;
    await api(harness, "PUT", "/api/attention/draft", {
      runId: seeded.runId,
      callId: "d1",
      body: JSON.stringify({ q1: "half typed" }),
    });
    const read = (await (await api(harness, "GET", path)).json()) as { body: string | null };
    expect(read.body).toContain("half typed");

    // Answering makes the draft meaningless: reading it after the fact
    // returns null and deletes the row.
    await runPort.consumePendingAction(
      actionId,
      { actionId, response: { answers: [] } },
      `${actionId}:answer`,
    );
    const stale = (await (await api(harness, "GET", path)).json()) as { body: string | null };
    expect(stale.body).toBeNull();
  });

  test("unified /api/attention exposes pendingProposals (with conversation agentId) and recentProposalDecisions", async () => {
    const seeded = await seedRun("completed", false);
    const p1 = harness.proposalSvc.propose(
      "agent_config",
      "writer",
      { name: "Writer" },
      { conversationId: seeded.conversationId },
    );
    const p2 = harness.proposalSvc.propose(
      "project_update",
      "proj-1",
      { name: "Novel" },
      { conversationId: seeded.conversationId },
    );
    harness.proposalSvc.resolve(p2.id, "adopted", { name: "Novel" }, "updated project Novel");

    type AttentionProposals = {
      pendingProposals: Array<{
        id: string;
        kind: string;
        targetId: string;
        status: string;
        conversationId: string | null;
        agentId: string | null;
      }>;
      recentProposalDecisions: Array<{
        id: string;
        status: string;
        resolutionSummary: string | null;
      }>;
    };
    const body = (await (await api(harness, "GET", "/api/attention")).json()) as AttentionProposals;
    const pending = body.pendingProposals.find((p) => p.id === p1.id);
    expect(pending).toMatchObject({
      id: p1.id,
      kind: "agent_config",
      targetId: "writer",
      status: "pending",
      conversationId: seeded.conversationId,
      agentId: seeded.agentId,
    });
    const resolved = body.recentProposalDecisions.find((p) => p.id === p2.id);
    expect(resolved).toMatchObject({
      id: p2.id,
      status: "adopted",
      resolutionSummary: "updated project Novel",
    });
  });

  test("ADR 0066: runs can be listed by the run that dispatched them", async () => {
    const parent = await seedRun("completed", false, false, {
      authorization: "user",
      parentRunId: "root-0",
    });
    const child = await seedRun("completed", false, false, {
      authorization: `dispatch:${parent.agentId}`,
      parentRunId: parent.runId,
    });
    const body = (await (
      await api(harness, "GET", `/api/agent-runs?parentRunId=${parent.runId}`)
    ).json()) as { runs: Array<{ runId: string; parentRunId: string | null }> };
    expect(body.runs.map((r) => r.runId)).toEqual([child.runId]);
    expect(body.runs[0]?.parentRunId).toBe(parent.runId);
  });

  test("a duplicate approval click replays the stored decision; an opposite one conflicts", async () => {
    const seeded = await seedRun("completed", false, true); // stays running
    const actionId = `${seeded.runId}:c9`;
    await runPort.createPendingAction(seeded.runId, {
      actionId,
      kind: "approval",
      payload: { callId: "c9" },
    });
    await runPort.consumePendingAction(
      actionId,
      { actionId, response: { decision: "allow" } },
      `${actionId}:allow`,
    );

    const replay = await api(harness, "POST", `/api/agent-runs/${seeded.runId}/approval`, {
      callId: "c9",
      decision: "allow",
    });
    expect(replay.status).toBe(200);

    const conflict = await api(harness, "POST", `/api/agent-runs/${seeded.runId}/approval`, {
      callId: "c9",
      decision: "deny",
    });
    expect(conflict.status).toBe(409);
  });

  test("retry-commit handles 404, already_terminal, 409 on running, and commits a commit_failed run", async () => {
    const missing = await api(harness, "POST", "/api/agent-runs/no-such-run/retry-commit");
    expect(missing.status).toBe(404);

    const terminal = await api(harness, "POST", `/api/agent-runs/${runPass.runId}/retry-commit`);
    expect(terminal.status).toBe(200);
    expect(await terminal.json()).toEqual({
      ok: true,
      state: "already_terminal",
      runId: runPass.runId,
      status: "completed",
    });

    const active = await api(harness, "POST", `/api/agent-runs/${runLive.runId}/retry-commit`);
    expect(active.status).toBe(409);

    const stuck = await seedRun("completed", false, true);
    const savedOutcome: BackendRunOutcome = {
      status: "completed",
      messages: [
        {
          id: "m-retry-1",
          role: "assistant",
          blocks: [{ type: "text", text: "recovered answer" }],
        },
      ],
    };
    await runPort.failCommit(stuck.runId, savedOutcome);

    const retried = await api(harness, "POST", `/api/agent-runs/${stuck.runId}/retry-commit`);
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual({
      ok: true,
      state: "committed",
      runId: stuck.runId,
      status: "completed",
    });

    const after = await runPort.getRun(stuck.runId);
    expect(after?.status).toBe("completed");
  });

  test("usage summary merges in-flight live usage without double-counting once committed", async () => {
    const runningChild = await seedRun("completed", false, true);
    const liveEntry = {
      runId: runningChild.runId,
      conversationId: runningChild.conversationId,
      agentId: runningChild.agentId,
      modelRef: { backendKind: "oma", modelId: "fake/echo" },
      createdAt: Date.now(),
      inputTokens: 500,
      outputTokens: 200,
      cacheReadTokens: 4500,
      cacheWriteTokens: 0,
      llmDurationMs: 2000,
    };
    const router = agentRunRoutes({
      db,
      agentRunService: backend,
      agentRunExecution: {
        getLiveUsage: () => [liveEntry],
      } as never,
      modelCosts: Promise.resolve(
        new Map([["fake/echo", { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 }]]),
      ),
    });

    // While runningChild has no terminal_result, live usage shows immediately.
    const liveRes = await router.handle(
      new Request(`http://test/api/usage/summary?conversationId=${runningChild.conversationId}`),
    );
    expect(liveRes.status).toBe(200);
    const liveBody = (await liveRes.json()) as {
      conversation: {
        runs: number;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        outputTokensPerSec: number | null;
      } | null;
      latestRunTokPerSec: number | null;
    };
    expect(liveBody.conversation!.runs).toBe(1);
    expect(liveBody.conversation!.inputTokens).toBe(500);
    expect(liveBody.conversation!.outputTokens).toBe(200);
    expect(liveBody.conversation!.cacheReadTokens).toBe(4500);
    expect(liveBody.conversation!.outputTokensPerSec).toBeCloseTo(100, 1);
    expect(liveBody.latestRunTokPerSec).toBeCloseTo(100, 1);

    // Once committed to terminal_result (even before liveRuns clears), no double-count occurs.
    await runPort.finalizeRun(runningChild.runId, {
      status: "completed",
      usage: {
        inputTokens: 500,
        outputTokens: 200,
        cacheReadTokens: 4500,
        cacheWriteTokens: 0,
        llmDurationMs: 2000,
      },
    });
    const settledRes = await router.handle(
      new Request(`http://test/api/usage/summary?conversationId=${runningChild.conversationId}`),
    );
    const settledBody = (await settledRes.json()) as typeof liveBody;
    expect(settledBody.conversation!.runs).toBe(1);
    expect(settledBody.conversation!.inputTokens).toBe(500);
    expect(settledBody.conversation!.cacheReadTokens).toBe(4500);
  });

  test("usage summary splits total and steady cache hit rates across a conversation", async () => {
    const base = await seedRun("completed", false);
    db.query("UPDATE agent_run SET created_at = ?, terminal_result = ? WHERE run_id = ?").run(
      Date.now() - 30_000,
      JSON.stringify({
        status: "completed",
        usage: {
          inputTokens: 950,
          outputTokens: 10,
          cacheReadTokens: 50,
          cacheWriteTokens: 0,
          costUsd: 0,
        },
      }),
      base.runId,
    );
    const second = await seedFollowupRun(
      base,
      { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900, cacheWriteTokens: 0 },
      Date.now() - 20_000,
    );
    const third = await seedFollowupRun(
      base,
      { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900, cacheWriteTokens: 0 },
      Date.now() - 10_000,
    );
    expect(second.runId).not.toBe(third.runId);

    const res = await api(
      harness,
      "GET",
      `/api/usage/summary?conversationId=${base.conversationId}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as UsageSummaryBody;
    const conv = body.conversation!;
    expect(conv.runs).toBe(3);
    expect(conv.inputTokens).toBe(1150);
    expect(conv.cacheReadTokens).toBe(1850);
    // Total rate keeps the existing formula over every run.
    expect(conv.cacheHitRate).toBeCloseTo(1850 / 3000, 5);
    // Steady subset drops the cold-start first run (50 / 1000 = 5%).
    expect(conv.steadyRuns).toBe(2);
    expect(conv.steadyInputTokens).toBe(200);
    expect(conv.steadyOutputTokens).toBe(20);
    expect(conv.steadyCacheReadTokens).toBe(1800);
    expect(conv.steadyCacheWriteTokens).toBe(0);
    expect(conv.steadyCacheHitRate).toBeCloseTo(0.9, 5);
  });

  test("usage summary steady cache hit rate is null for a single-run conversation", async () => {
    const base = await seedRun("completed", false);
    const res = await api(
      harness,
      "GET",
      `/api/usage/summary?conversationId=${base.conversationId}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as UsageSummaryBody;
    const conv = body.conversation!;
    expect(conv.runs).toBe(1);
    expect(conv.steadyRuns).toBe(0);
    expect(conv.steadyInputTokens).toBe(0);
    expect(conv.steadyCacheReadTokens).toBe(0);
    expect(conv.steadyCacheHitRate).toBeNull();
    // Total hit rate is untouched by the split (100 uncached input, 0 cache read).
    expect(conv.cacheHitRate).toBe(0);
  });

  test("usage summary treats a first run without usage as the cold start consistently", async () => {
    const base = await seedRun("failed", false);
    db.query("UPDATE agent_run SET created_at = ? WHERE run_id = ?").run(
      Date.now() - 20_000,
      base.runId,
    );
    await seedFollowupRun(
      base,
      { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900, cacheWriteTokens: 0 },
      Date.now() - 10_000,
    );
    const res = await api(
      harness,
      "GET",
      `/api/usage/summary?conversationId=${base.conversationId}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as UsageSummaryBody;
    const conv = body.conversation!;
    // The failed first run counts as a run but contributes no tokens.
    expect(conv.runs).toBe(2);
    expect(conv.inputTokens).toBe(100);
    expect(conv.cacheReadTokens).toBe(900);
    expect(conv.cacheHitRate).toBeCloseTo(0.9, 5);
    // Positional cold start: excluding it leaves the warm second run tokens.
    expect(conv.steadyRuns).toBe(1);
    expect(conv.steadyInputTokens).toBe(100);
    expect(conv.steadyCacheReadTokens).toBe(900);
    expect(conv.steadyCacheHitRate).toBeCloseTo(0.9, 5);
  });

  test("usage summary steady cache hit rate is null when the steady denominator is zero", async () => {
    const base = await seedRun("completed", false);
    db.query("UPDATE agent_run SET created_at = ?, terminal_result = ? WHERE run_id = ?").run(
      Date.now() - 20_000,
      JSON.stringify({
        status: "completed",
        usage: {
          inputTokens: 50,
          outputTokens: 10,
          cacheReadTokens: 50,
          cacheWriteTokens: 0,
          costUsd: 0,
        },
      }),
      base.runId,
    );
    await seedFollowupRun(
      base,
      { inputTokens: 0, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      Date.now() - 10_000,
    );
    const res = await api(
      harness,
      "GET",
      `/api/usage/summary?conversationId=${base.conversationId}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as UsageSummaryBody;
    const conv = body.conversation!;
    expect(conv.runs).toBe(2);
    expect(conv.cacheHitRate).toBeCloseTo(0.5, 5);
    expect(conv.steadyRuns).toBe(1);
    expect(conv.steadyInputTokens).toBe(0);
    expect(conv.steadyCacheReadTokens).toBe(0);
    expect(conv.steadyCacheWriteTokens).toBe(0);
    expect(conv.steadyCacheHitRate).toBeNull();
  });
});
