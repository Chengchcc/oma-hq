import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRun } from "../features/agent-run/domain.js";
import type { BackendRunOutcome } from "../features/agent-run/protocol/index.js";
import { contentVersion } from "../features/runtime-ops/era-spans.js";
import { RuntimeOpsStore } from "../features/runtime-ops/store.js";
import { openDb } from "../infra/sqlite/db.js";
import { createEraSpanRecorders } from "./wiring-era-spans.js";

describe("createEraSpanRecorders", () => {
  let db: Database;
  let tmpDir: string;
  let agentDir: string;
  let skillDir: string;
  let ops: RuntimeOpsStore;

  beforeEach(() => {
    db = openDb(":memory:");
    db.exec("PRAGMA foreign_keys = OFF");
    tmpDir = mkdtempSync(join(tmpdir(), "wiring-era-spans-"));
    agentDir = join(tmpDir, "agents", "default");
    skillDir = join(tmpDir, "builtin-skills");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(skillDir, "wiki_manage"), { recursive: true });
    writeFileSync(join(agentDir, "SOUL.md"), "# Disk Persona\nOriginal soul.\n", "utf8");
    writeFileSync(
      join(skillDir, "wiki_manage", "SKILL.md"),
      "---\nname: wiki_manage\n---\n# Wiki\n",
      "utf8",
    );
    writeFileSync(
      join(tmpDir, ".agent-seed.json"),
      JSON.stringify({ seeded: ["default"] }),
      "utf8",
    );
    ops = new RuntimeOpsStore(db);
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeRun(overrides: Partial<AgentRun> = {}): AgentRun {
    return {
      runId: "r1",
      branchId: "b1",
      conversationId: "c1",
      agentId: "default",
      modelRef: { backendKind: "acp", modelId: "acp/oma" },
      status: "running",
      idempotencyKey: "k1",
      terminalResult: null,
      configRevision: 1,
      workspace: null,
      productTools: null,
      systemPrompt: null,
      skillRoots: [skillDir],
      permissionMode: null,
      toolPolicy: null,
      todoSnapshot: null,
      nativeSessionRef: null,
      authorization: "user",
      risk: null,
      parentRunId: null,
      requirementId: null,
      createdAt: Date.now(),
      terminalAt: null,
      resultNotifiedAt: null,
      ...overrides,
    };
  }

  test("recordRunSpanMeta uses eval_run.prompt_override when present, otherwise disk SOUL.md", async () => {
    const recorders = createEraSpanRecorders({
      db,
      dataDir: tmpDir,
      agentSvc: {
        getById: async () =>
          ({
            id: "default",
            workspacePath: agentDir,
            config: { name: "Personal Agent" },
          }) as never,
      },
      opsStore: ops,
    });

    // Normal run: reads disk SOUL.md and marks seeded agent as builtin.
    await recorders.recordRunSpanMeta(makeRun({ runId: "r-disk", authorization: "user" }));
    const diskEv = ops.listRunEvents("r-disk")[0];
    expect(diskEv?.type).toBe("span_meta");
    expect(diskEv?.data["agent.source"]).toBe("builtin");
    expect(diskEv?.data["agent.version"]).toBe(contentVersion("# Disk Persona\nOriginal soul.\n"));

    // Eval run with promptOverride: hashes promptOverride so A/B splits cleanly.
    db.query(
      `INSERT INTO eval_run (eval_run_id, suite_id, target_kind, target_ref, prompt_override, status, trials, concurrency, created_at)
       VALUES ('ev-ab', 's1', 'agent', 'default', '# Candidate B\nBetter instructions.', 'running', 1, 1, ?)`,
    ).run(Date.now());
    await recorders.recordRunSpanMeta(makeRun({ runId: "r-eval", authorization: "eval:ev-ab" }));
    const evalEv = ops.listRunEvents("r-eval")[0];
    expect(evalEv?.data["agent.version"]).toBe(
      contentVersion("# Candidate B\nBetter instructions."),
    );
    expect(evalEv?.data["agent.version"]).not.toBe(diskEv?.data["agent.version"]);
  });

  test("recordSkillSpans marks eval prompt skill mention as trigger=user and autonomous pick as trigger=model", async () => {
    const recorders = createEraSpanRecorders({
      db,
      dataDir: tmpDir,
      agentSvc: { getById: async () => null as never },
      opsStore: ops,
    });
    const outcome: BackendRunOutcome = {
      status: "completed",
      messages: [
        {
          role: "assistant",
          blocks: [
            { type: "tool_use", id: "call-1", name: "skill_load", input: { name: "wiki_manage" } },
          ],
        },
        {
          role: "tool",
          blocks: [{ type: "tool_result", tool_use_id: "call-1", content: "ok" }],
        },
      ],
    };

    await recorders.recordSkillSpans(
      makeRun({ runId: "r-eval-named", authorization: "eval:ev-1" }),
      outcome,
      "请用 /wiki_manage 整理一下",
    );
    expect(ops.listRunEvents("r-eval-named")[0]?.data).toMatchObject({
      name: "wiki_manage",
      trigger: "user",
      ok: true,
    });

    await recorders.recordSkillSpans(
      makeRun({ runId: "r-eval-auto", authorization: "eval:ev-1" }),
      outcome,
      "帮我整理一下知识库",
    );
    expect(ops.listRunEvents("r-eval-auto")[0]?.data).toMatchObject({
      name: "wiki_manage",
      trigger: "model",
      ok: true,
    });
  });
});
