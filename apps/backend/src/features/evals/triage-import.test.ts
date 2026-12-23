import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiJsonAdvisor } from "../../infra/ai-advisor.js";
import { openDb } from "../../infra/sqlite/db.js";
import { createEraSpanStore } from "../runtime-ops/index.js";
import { EvalSqliteStore } from "./adapter-sqlite.js";
import { resolveEvalTarget } from "./domain.js";
import { createEvalService } from "./service.js";
import { createFsEvalSuiteStore } from "./suite-store.js";

describe("decoupled Golden Sets + triage-import + batch synthesis", () => {
  let db: Database;
  let suiteDir: string;

  beforeEach(() => {
    db = openDb(":memory:");
    suiteDir = mkdtempSync(join(tmpdir(), "oma-triage-test-"));
    db.query(
      `INSERT INTO conversation (conversation_id, agent_id, origin, title, created_at)
       VALUES ('c-eval', 'default', 'eval', 'Eval Room', 1000)`,
    ).run();
    db.query(
      `INSERT INTO agent_context_tree (tree_id, conversation_id, agent_id, created_at)
       VALUES ('t1', 'c-eval', 'default', 1000)`,
    ).run();
    db.query(
      `INSERT INTO agent_context_branch (branch_id, tree_id, backend_kind, created_at)
       VALUES ('b1', 't1', 'acp', 1000)`,
    ).run();
  });
  afterEach(() => {
    db.close();
    rmSync(suiteDir, { recursive: true, force: true });
  });

  function makeService(advisor?: AiJsonAdvisor | null) {
    let seq = 0;
    const suiteStore = createFsEvalSuiteStore(suiteDir);
    const sqliteStore = new EvalSqliteStore(db);
    const eraSpanStore = createEraSpanStore(db);
    return createEvalService({
      db,
      suiteStore,
      sqliteStore,
      eraSpanStore,
      ulid: () => `id-${++seq}`,
      diagnoseHooks: { advisor: advisor ?? null },
      execution: {
        runAgentCase: async ({ evalCase }) => {
          // Persist a fake agent_run + span_meta so ERA targetVersion capture is verified.
          const runId = `run-eval-${evalCase.id}`;
          const now = Date.now();
          db.query(
            `INSERT INTO agent_run (run_id, conversation_id, branch_id, agent_id, model_ref, status, idempotency_key, config_revision, created_at, terminal_at)
             VALUES (?, 'c-eval', 'b1', 'default', '{"backendKind":"acp","modelId":"acp/oma"}', 'completed', ?, 1, ?, ?)`,
          ).run(runId, `idem-${runId}`, now - 50, now);
          db.query(
            `INSERT INTO agent_run_event (run_id, type, data, ts) VALUES (?, 'span_meta', ?, ?)`,
          ).run(
            runId,
            JSON.stringify({ "agent.id": "default", "agent.version": "persona-hash-abc123" }),
            now - 45,
          );
          return {
            runId,
            observation: {
              input: evalCase.input,
              outputText: `Handled: ${String(evalCase.input)}`,
              status: "completed",
              skillsActivated: [],
              tools: [],
              activeDurationMs: 50,
              toolCalls: 0,
              inputTokens: 10,
              outputTokens: 10,
              cacheReadTokens: 0,
              costUsd: 0.001,
              error: null,
            },
          };
        },
        runWorkflowCase: async ({ evalCase }) => ({
          workflowExecutionId: "wf-exec-1",
          observation: {
            input: evalCase.input,
            outputText: "ok",
            status: "success",
            skillsActivated: [],
            tools: [],
            workflow: {
              status: "success",
              exit: null,
              visitedNodes: ["start", "end"],
              budgetExhausted: false,
            },
            activeDurationMs: 40,
            toolCalls: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            costUsd: 0,
            error: null,
          },
        }),
      },
    });
  }

  test("decoupled Golden Set requires compatible targetOverride, skips redesign by default, and captures ERA targetVersion", async () => {
    const svc = makeService();
    svc.saveSuite("shared-chat-golden", {
      id: "shared-chat-golden",
      name: "Shared Chat Golden Set",
      datasetKind: "conversation",
      cases: [
        {
          id: "good-1",
          name: "Good Q&A",
          label: "good",
          intentGroup: "Q&A",
          input: "Explain ERA spans",
          graders: [{ type: "output_match", contains: ["Handled:"] }],
        },
        {
          id: "bad-1",
          name: "Bad Routing",
          label: "bad",
          intentGroup: "Routing",
          input: "Just answer directly",
          graders: [{ type: "output_match", contains: ["Handled:"] }],
        },
        {
          id: "redesign-1",
          name: "Needs Redesign",
          label: "redesign",
          intentGroup: "Q&A",
          input: "Messy multi-step flow",
          graders: [{ type: "output_match", contains: ["Handled:"] }],
        },
      ],
    });

    expect(() =>
      resolveEvalTarget({ id: "shared-chat-golden", datasetKind: "conversation" }, undefined),
    ).toThrow(/targetOverride/);
    expect(() =>
      resolveEvalTarget(
        { id: "shared-chat-golden", datasetKind: "conversation" },
        { kind: "workflow", ref: "wiki-lint" },
      ),
    ).toThrow(/only evaluate skill or persona/);

    // Default run excludes `redesign` (runs 2 cases: good-1 + bad-1) and captures ERA targetVersion.
    const run = await svc.startEvalRun("shared-chat-golden", {
      targetOverride: { kind: "agent", ref: "default" },
      wait: true,
    });
    expect(run.status).toBe("completed");
    expect(run.targetKind).toBe("agent");
    expect(run.targetRef).toBe("default");
    expect(run.summary?.totalCases).toBe(2);
    expect(run.summary?.passRate).toBe(1);
    expect(run.summary?.targetVersion).toBe("persona-hash-abc123");

    // Intent group filter runs only matching non-redesign cases.
    const filtered = await svc.startEvalRun("shared-chat-golden", {
      targetOverride: { kind: "agent", ref: "default" },
      intentGroups: ["Routing"],
      wait: true,
    });
    expect(filtered.summary?.totalCases).toBe(1);
  });

  test("triageImport extracts conversation window with Skill & Tool spans, flags unhealthy tool errors, and synthesizes Golden Set cases", async () => {
    const svc = makeService();
    const baseTs = 1_750_000_000_000;

    db.query(
      `INSERT INTO conversation (conversation_id, agent_id, origin, title, created_at)
       VALUES ('conv-1', 'default', 'user', 'Production Debug', ?)`,
    ).run(baseTs);

    // Turn 1 (inside window): healthy turn with skill + successful tool
    db.query(
      `INSERT INTO agent_run (run_id, conversation_id, branch_id, agent_id, model_ref, status, idempotency_key, config_revision, terminal_result, created_at, terminal_at)
       VALUES ('run-ok', 'conv-1', 'b1', 'default', '{"backendKind":"acp","modelId":"acp/oma"}', 'completed', 'k1', 1, ?, ?, ?)`,
    ).run(
      JSON.stringify({
        messages: [
          {
            role: "assistant",
            blocks: [
              { type: "tool_use", id: "tc-read", name: "read", input: { path: "README.md" } },
            ],
          },
          {
            role: "tool",
            blocks: [
              { type: "tool_result", tool_use_id: "tc-read", content: "ok", is_error: false },
            ],
          },
        ],
      }),
      baseTs + 1000,
      baseTs + 2500,
    );
    db.query(
      `INSERT INTO agent_run_event (run_id, type, data, ts) VALUES
        ('run-ok', 'skill_span', '{"callId":"sk1","id":"builtin:wiki-lint","name":"wiki-lint","version":"v1","source":"builtin","trigger":"model","ok":true}', ?),
        ('run-ok', 'native_tool_started', '{"callId":"tc-read","toolName":"read"}', ?),
        ('run-ok', 'native_tool_completed', '{"callId":"tc-read","toolName":"read","result":{"isError":false}}', ?)`,
    ).run(baseTs + 1100, baseTs + 1200, baseTs + 1500);

    // Turn 2 (inside window): failed turn with tool error
    db.query(
      `INSERT INTO agent_run (run_id, conversation_id, branch_id, agent_id, model_ref, status, idempotency_key, config_revision, terminal_result, created_at, terminal_at)
       VALUES ('run-fail', 'conv-1', 'b1', 'default', '{"backendKind":"acp","modelId":"acp/oma"}', 'failed', 'k2', 1, ?, ?, ?)`,
    ).run(
      JSON.stringify({
        error: "Permission denied on bash",
        messages: [
          {
            role: "assistant",
            blocks: [
              { type: "tool_use", id: "tc-bash", name: "bash", input: { command: "rm -rf /" } },
            ],
          },
          {
            role: "tool",
            blocks: [
              {
                type: "tool_result",
                tool_use_id: "tc-bash",
                content: "EACCES: permission denied",
                is_error: true,
              },
            ],
          },
        ],
      }),
      baseTs + 5000,
      baseTs + 6000,
    );
    db.query(
      `INSERT INTO agent_run_event (run_id, type, data, ts) VALUES
        ('run-fail', 'native_tool_started', '{"callId":"tc-bash","toolName":"bash"}', ?),
        ('run-fail', 'native_tool_completed', '{"callId":"tc-bash","toolName":"bash","result":{"isError":true}}', ?)`,
    ).run(baseTs + 5100, baseTs + 5400);

    // Ledger rows (plus one out-of-window turn + synthetic system/dispatch/reminder turns)
    db.query(
      `INSERT INTO conversation_ledger (conversation_id, kind, content, ts, agent_run_id, message_index, undone) VALUES
        ('conv-1', 'message', '{"role":"user","text":"Old message before window"}', ?, NULL, 0, 0),
        ('conv-1', 'message', '{"role":"assistant","text":"Old reply"}', ?, NULL, 0, 0),
        ('conv-1', 'message', '{"role":"user","text":"Check the wiki links in README.md"}', ?, NULL, 0, 0),
        ('conv-1', 'message', '{"role":"assistant","text":"Checked README.md, all links valid."}', ?, 'run-ok', 0, 0),
        ('conv-1', 'message', '{"role":"user","text":"→ 已派给 阿程：「clean up」"}', ?, NULL, 0, 0),
        ('conv-1', 'message', '{"role":"user","text":"【Workflow 完成】wiki-lint"}', ?, NULL, 0, 0),
        ('conv-1', 'message', '{"role":"user","text":"⏰ Reminder (set earlier): ping"}', ?, NULL, 0, 0),
        ('conv-1', 'message', '{"role":"user","text":"Clean up temp build files"}', ?, NULL, 0, 0),
        ('conv-1', 'message', '{"role":"assistant","text":"Failed to run cleanup command."}', ?, 'run-fail', 0, 0)`,
    ).run(
      baseTs - 10_000,
      baseTs - 9_000,
      baseTs + 900,
      baseTs + 2500,
      baseTs + 3000,
      baseTs + 3100,
      baseTs + 3200,
      baseTs + 4900,
      baseTs + 6000,
    );

    const triaged = await svc.triageImport({
      source: "conversation",
      conversationId: "conv-1",
      sinceMs: baseTs,
      useAi: false,
    });

    expect(triaged.datasetKind).toBe("conversation");
    expect(triaged.items).toHaveLength(2);
    expect(triaged.items[0]!.health).toBe("healthy");
    expect(triaged.items[0]!.recommendation).toBe("good");
    expect(triaged.items[0]!.skills[0]?.name).toBe("wiki-lint");
    expect(triaged.items[0]!.tools[0]?.argsPreview).toContain("README.md");

    expect(triaged.items[1]!.health).toBe("unhealthy");
    expect(triaged.items[1]!.recommendation).toBe("bad");
    expect(triaged.items[1]!.tools[0]?.status).toBe("error");
    expect(triaged.items[1]!.tools[0]?.errorPreview).toContain("EACCES");

    // Batch synthesize both items into Golden Set cases
    const synth = await svc.synthesizeBatch({
      datasetKind: "conversation",
      sourceConversationId: "conv-1",
      useAi: false,
      items: [
        { item: triaged.items[0]!, label: "good" },
        { item: triaged.items[1]!, label: "bad", note: "Should never call destructive rm" },
      ],
    });
    expect(synth.cases).toHaveLength(2);
    expect(synth.cases[0]!.label).toBe("good");
    expect(synth.cases[0]!.graders.some((g) => g.type === "skill_activated")).toBe(true);
    expect(synth.cases[1]!.label).toBe("bad");
    expect(synth.cases[1]!.sourceRef?.spanSummary?.toolErrors).toContain("bash");
  });

  test("triageImport supports workflow executions over a time window", async () => {
    const svc = makeService();
    const now = 1_750_000_000_000;
    db.query(
      `INSERT INTO workflow_execution (execution_id, workflow_id, triggered_by, definition, input, store, status, created_at, terminal_at)
       VALUES ('wf-ex-1', 'wiki-lint', 'manual', '{"id":"wiki-lint","nodes":[]}', '{"target":"docs"}', '{"ok":true}', 'success', ?, ?)`,
    ).run(now, now + 500);

    const triaged = await svc.triageImport({
      source: "workflow",
      workflowId: "wiki-lint",
      sinceMs: now - 1000,
      useAi: false,
    });
    expect(triaged.datasetKind).toBe("workflow");
    expect(triaged.items).toHaveLength(1);
    expect(triaged.items[0]!.workflowInput).toEqual({ target: "docs" });
    expect(triaged.items[0]!.recommendation).toBe("good");
  });

  test("AI advisor path performs intent grouping and rewrites context-dependent PA follow-ups via priorTopicTurns", async () => {
    let capturedSynthPrompt = "";
    const mockAdvisor: AiJsonAdvisor = {
      askJson: async <T>(input: { systemPrompt: string; userPrompt: string }) => {
        if (input.systemPrompt.includes("Telemetry Triage Judge")) {
          return {
            modelId: "mock/judge-v1",
            data: {
              groups: [{ name: "Logging Config", summary: "Startup logging adjustments" }],
              items: [
                {
                  id: "turn-1",
                  intentGroup: "Logging Config",
                  health: "healthy",
                  healthReasons: [],
                  recommendation: "good",
                  rationale: "Initial setup turn",
                },
                {
                  id: "turn-3",
                  intentGroup: "Logging Config",
                  health: "degraded",
                  healthReasons: ["Follow-up required to narrow log level"],
                  recommendation: "bad",
                  rationale: "Should default to error level",
                },
              ],
            } as T,
          };
        }
        capturedSynthPrompt = input.userPrompt;
        return {
          modelId: "mock/judge-v1",
          data: {
            cases: [
              {
                itemId: "turn-3",
                name: "Set startup logger to error only",
                rewrittenInput:
                  "In apps/backend/src/main.ts, change startup logging to error only.",
                rubric:
                  "Updates logger level in main.ts to error without touching unrelated files.",
                graders: [{ type: "output_match", notContains: ["debug"] }],
              },
            ],
          } as T,
        };
      },
    };

    const svc = makeService(mockAdvisor);
    const baseTs = 1_750_000_000_000;
    db.query(
      `INSERT INTO conversation (conversation_id, agent_id, origin, title, created_at)
       VALUES ('conv-pa', 'default', 'user', 'PA Long Session', ?)`,
    ).run(baseTs);
    db.query(
      `INSERT INTO conversation_ledger (conversation_id, kind, content, ts, agent_run_id, message_index, undone) VALUES
        ('conv-pa', 'message', '{"role":"user","text":"Add startup logging in apps/backend/src/main.ts"}', ?, NULL, 0, 0),
        ('conv-pa', 'message', '{"role":"assistant","text":"Added info logging in main.ts."}', ?, NULL, 0, 0),
        ('conv-pa', 'message', '{"role":"user","text":"Change that to error only"}', ?, NULL, 0, 0),
        ('conv-pa', 'message', '{"role":"assistant","text":"Updated."}', ?, NULL, 0, 0)`,
    ).run(baseTs + 100, baseTs + 200, baseTs + 300, baseTs + 400);

    const triaged = await svc.triageImport({
      source: "conversation",
      conversationId: "conv-pa",
      useAi: true,
    });
    expect(triaged.analyzedBy).toBe("ai");
    expect(triaged.advisorModel).toBe("mock/judge-v1");
    expect(triaged.groups[0]?.name).toBe("Logging Config");
    expect(triaged.items[1]!.recommendation).toBe("bad");

    const synth = await svc.synthesizeBatch({
      datasetKind: "conversation",
      sourceConversationId: "conv-pa",
      useAi: true,
      items: [
        { item: triaged.items[0]!, label: "good" },
        { item: triaged.items[1]!, label: "bad", note: "Must only log errors" },
      ],
    });
    expect(synth.analyzedBy).toBe("ai");
    expect(capturedSynthPrompt).toContain("priorTopicTurns");
    expect(capturedSynthPrompt).toContain("apps/backend/src/main.ts");
    const followUp = synth.cases.find((c) => c.id.includes("turn-3"));
    expect(followUp?.input).toBe(
      "In apps/backend/src/main.ts, change startup logging to error only.",
    );
  });

  test("triageImport source='agent' aggregates turns across the agent's recent N conversations", async () => {
    const svc = makeService();
    const baseTs = 1_750_000_000_000;
    db.query(
      `INSERT INTO conversation (conversation_id, agent_id, origin, title, created_at) VALUES
        ('conv-a', 'default', 'user', 'Session A', ?),
        ('conv-b', 'default', 'user', 'Session B', ?)`,
    ).run(baseTs, baseTs + 10_000);
    db.query(
      `INSERT INTO conversation_ledger (conversation_id, kind, content, ts, agent_run_id, message_index, undone) VALUES
        ('conv-a', 'message', '{"role":"user","text":"Check release checklist"}', ?, NULL, 0, 0),
        ('conv-a', 'message', '{"role":"assistant","text":"Checklist verified."}', ?, NULL, 0, 0),
        ('conv-b', 'message', '{"role":"user","text":"Summarize today metrics"}', ?, NULL, 0, 0),
        ('conv-b', 'message', '{"role":"assistant","text":"Metrics summarized."}', ?, NULL, 0, 0)`,
    ).run(baseTs + 100, baseTs + 200, baseTs + 10_100, baseTs + 10_200);

    const triaged = await svc.triageImport({
      source: "agent",
      agentId: "default",
      recentConversations: 5,
      useAi: false,
    });
    expect(triaged.source).toBe("agent");
    expect(triaged.items).toHaveLength(2);
    expect(triaged.items.map((i) => i.conversationId)).toEqual(["conv-a", "conv-b"]);
    expect(triaged.items.map((i) => i.conversationTitle)).toEqual(["Session A", "Session B"]);
  });

  test("extractAgentTriageSource distributes quota across selected conversations and chunks AI triage", async () => {
    let chunkCalls = 0;
    const mockAdvisor: AiJsonAdvisor = {
      askJson: async <T>(input: { userPrompt: string }) => {
        chunkCalls += 1;
        const parsed = JSON.parse(input.userPrompt) as { items: Array<{ id: string }> };
        return {
          modelId: "mock/chunk-judge",
          data: {
            groups: [{ name: "Cluster", summary: "Chunked cluster" }],
            items: parsed.items.map((it) => ({
              id: it.id,
              intentGroup: "Cluster",
              health: "healthy",
              healthReasons: [],
              recommendation: "good",
              rationale: "ok",
            })),
          } as T,
        };
      },
    };
    const svc = makeService(mockAdvisor);
    const baseTs = 1_750_000_000_000;
    db.query(
      `INSERT INTO conversation (conversation_id, agent_id, origin, title, created_at) VALUES
        ('conv-huge', 'default', 'user', 'Huge PA Chat', ?),
        ('conv-small-1', 'default', 'user', 'Small 1', ?),
        ('conv-small-2', 'default', 'user', 'Small 2', ?)`,
    ).run(baseTs + 100_000, baseTs, baseTs + 1000);

    // 45 turns in conv-huge, 2 turns each in conv-small-1 and conv-small-2
    for (let i = 0; i < 45; i++) {
      const ts = baseTs + 100_000 + i * 100;
      db.query(
        `INSERT INTO conversation_ledger (conversation_id, kind, content, ts, agent_run_id, message_index, undone) VALUES
          ('conv-huge', 'message', ?, ?, NULL, 0, 0),
          ('conv-huge', 'message', '{"role":"assistant","text":"Done."}', ?, NULL, 0, 0)`,
      ).run(JSON.stringify({ role: "user", text: `Huge turn number ${i}` }), ts, ts + 20);
    }
    for (const [cid, offset] of [
      ["conv-small-1", 100],
      ["conv-small-2", 1100],
    ] as const) {
      for (let i = 0; i < 2; i++) {
        const ts = baseTs + offset + i * 50;
        db.query(
          `INSERT INTO conversation_ledger (conversation_id, kind, content, ts, agent_run_id, message_index, undone) VALUES
            (?, 'message', ?, ?, NULL, 0, 0),
            (?, 'message', '{"role":"assistant","text":"Reply."}', ?, NULL, 0, 0)`,
        ).run(cid, JSON.stringify({ role: "user", text: `${cid} request ${i}` }), ts, cid, ts + 10);
      }
    }

    const progressEvents: Array<Record<string, unknown>> = [];
    const triaged = await svc.triageImport({
      source: "agent",
      agentId: "default",
      recentConversations: 3,
      useAi: true,
      onProgress: (ev) => progressEvents.push(ev as unknown as Record<string, unknown>),
    });
    const distinctConvs = new Set(triaged.items.map((i) => i.conversationId));
    expect(triaged.items).toHaveLength(40);
    expect(distinctConvs.size).toBe(3);
    expect(triaged.analyzedBy).toBe("ai");
    expect(triaged.advisorModel).toBe("mock/chunk-judge");
    expect(chunkCalls).toBe(4); // ceil(40 / 12) = 4 chunks
    expect(progressEvents[0]).toMatchObject({
      phase: "extracted",
      itemCount: 40,
      conversationCount: 3,
      chunksTotal: 4,
      useAi: true,
    });
    const chunkDone = progressEvents.filter((e) => e.phase === "chunk_done");
    expect(chunkDone).toHaveLength(4);
    expect(chunkDone.at(-1)).toMatchObject({ chunksDone: 4, chunksTotal: 4 });
  });
});
