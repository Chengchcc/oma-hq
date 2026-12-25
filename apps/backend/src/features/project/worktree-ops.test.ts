import { describe, expect, test } from "bun:test";
import { ConflictError } from "../../infra/domain-errors.js";
import { openDb } from "../../infra/sqlite/db.js";
import { sqliteProjectAdapter } from "./adapter-sqlite.js";
import { createProjectService } from "./service.js";
import { createWorktreeOps } from "./worktree-ops.js";

describe("ADR 0089 Phase B remote project placement & worktreeOps", () => {
  test("persists project.nodeId + localPath, forwards status/diff to online remote node, and 409s when offline", async () => {
    const db = openDb(":memory:");
    const port = sqliteProjectAdapter(db);
    let seq = 0;
    const svc = createProjectService({ port, idGen: () => `proj_${++seq}` });

    const localProj = svc.createProject({ name: "local-repo" });
    expect(localProj.nodeId).toBe("local");
    expect(localProj.localPath).toBeNull();

    const remoteProj = svc.createProject({
      name: "mac-repo",
      nodeId: "node_mac",
      localPath: "/Users/me/code/app",
      defaultBranch: "main",
    });
    expect(remoteProj.nodeId).toBe("node_mac");
    expect(remoteProj.localPath).toBe("/Users/me/code/app");

    let online = false;
    const ops = createWorktreeOps({
      dataDir: "/tmp/unused",
      projectPort: port,
      listWorkspacesForProject: () => [],
      nodeGateway: {
        isNodeOnline: (nodeId) => online && nodeId === "node_mac",
        workspaceStatus: async (_nodeId, cwd) => ({
          exists: true,
          isGitRepo: true,
          branch: "feat/remote",
          ahead: 2,
          behind: 0,
          dirtyFiles: [` M ${cwd}/index.ts`],
        }),
        workspaceDiff: async () => ({
          diff: "diff --git a/index.ts b/index.ts\n+console.log('remote');\n",
          truncated: false,
        }),
      },
    });

    // Offline target node fails explicitly with ConflictError (409), never falls back to Hub.
    await expect(ops.status(remoteProj.projectId)).rejects.toBeInstanceOf(ConflictError);
    await expect(ops.diff(remoteProj.projectId, "remote-checkout")).rejects.toBeInstanceOf(
      ConflictError,
    );

    // Online target node forwards status and diff over workspace.* RPCs.
    online = true;
    const statuses = await ops.status(remoteProj.projectId);
    expect(statuses).toEqual([
      {
        workspaceId: "remote-checkout",
        requirementId: null,
        branch: "feat/remote",
        path: "/Users/me/code/app",
        ahead: 2,
        behind: 0,
        worktreeReady: true,
      },
    ]);

    const diff = await ops.diff(remoteProj.projectId, "remote-checkout");
    expect(diff).toContain("+console.log('remote');");

    // Rejects path traversal in localPath.
    expect(() => svc.update(remoteProj.projectId, { localPath: "/Users/me/../../etc" })).toThrow(
      /localPath/,
    );
  });
});
