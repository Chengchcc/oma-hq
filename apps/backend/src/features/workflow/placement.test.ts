import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkflowDefinition } from "@chengchenccc/workflow";
import { openDb } from "../../infra/sqlite/db.js";
import { sqliteWorkflowExecutionAdapter } from "./adapter-sqlite.js";
import { createWorkflowExecutionService } from "./service.js";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wf-placement-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

const MINIMAL_DEF: WorkflowDefinition = {
  version: 1,
  id: "placement-demo",
  nodes: [
    { id: "start", type: "start" },
    { id: "end", type: "end", status: "success" },
  ],
  edges: [{ from: "start", to: "end" }],
};

describe("ADR 0089 Phase D: workflow execution node placement", () => {
  test("persists optional workflow_execution.node_id through createExecution, startExecution, and SQLite lookup", async () => {
    const dir = makeTempDir();
    const db = openDb(join(dir, "backend.db"));
    const port = sqliteWorkflowExecutionAdapter(db);
    let seq = 0;
    const svc = createWorkflowExecutionService({
      port,
      idGen: () => `exec_${++seq}`,
      nodeRunners: {},
    });

    const row = await svc.runToCompletion("exec_pinned", {
      workflowId: "placement-demo",
      definition: MINIMAL_DEF,
      input: {},
      nodeId: "node_gpu_1",
    });
    expect(row.nodeId).toBe("node_gpu_1");
    expect(row.status).toBe("success");

    const fetched = await port.getExecution("exec_pinned");
    expect(fetched?.nodeId).toBe("node_gpu_1");

    // Verify the SQLite join used by wiring-agent-run's resolveRunTargetNodeId resolves the pinned nodeId.
    await port.appendNodeRun({
      executionId: "exec_pinned",
      nodeId: "step_agent",
      runId: "run_wf_1",
      status: "running",
      order: 1,
    });
    const resolved = db
      .query(
        `SELECT we.node_id AS node_id
         FROM workflow_node_run wnr
         JOIN workflow_execution we ON we.execution_id = wnr.execution_id
         WHERE wnr.run_id = ? AND we.node_id IS NOT NULL
         LIMIT 1`,
      )
      .get("run_wf_1") as { node_id: string | null } | null;
    expect(resolved?.node_id).toBe("node_gpu_1");

    // Unpinned execution defaults to null (deferring to project/agent default node).
    const unpinned = await svc.runToCompletion("exec_default", {
      workflowId: "placement-demo",
      definition: MINIMAL_DEF,
      input: {},
    });
    expect(unpinned.nodeId).toBeNull();

    db.close();
  });
});
