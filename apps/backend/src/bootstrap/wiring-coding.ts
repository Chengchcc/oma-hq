import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseNodeRootSpec } from "@chengchenccc/message";
import type { BackendConfig } from "../config.js";
import type { AgentService } from "../features/agent/index.js";
import {
  type CodingHarness,
  type CodingTarget,
  createCodingWorkspaceReader,
  createSqliteCodingTerminalStore,
  createTerminalRegistry,
  isCodingHarness,
  type PersistedTerminal,
  type TerminalCommand,
} from "../features/coding/index.js";
import { LOCAL_NODE_ID, type NodeGateway, type NodeService } from "../features/nodes/index.js";
import type { ProjectPort, ProjectService } from "../features/project/index.js";
import { createWorktreeOps } from "../features/project/worktree-ops.js";
import type { createWorkspaceService } from "../features/workspace/service.js";
import { ConflictError, NotFoundError, ValidationError } from "../infra/domain-errors.js";
import { resolveOmaCommand } from "../infra/oma-command.js";

export interface CodingWiringDeps {
  config: BackendConfig;
  db: Database;
  agentSvc: AgentService;
  projectPort: ProjectPort;
  projectSvc: ProjectService;
  workspaceSvc: ReturnType<typeof createWorkspaceService>;
  nodeSvc?: NodeService;
  nodeGateway?: NodeGateway;
}

/** Wire read-only ADR 0077 worktree inspection and Coding page PTY terminals. */
export function wireCodingAndWorktrees(deps: CodingWiringDeps) {
  const { config, db, agentSvc, projectPort, projectSvc, workspaceSvc, nodeSvc, nodeGateway } =
    deps;

  // ADR 0076 / ADR 0077: read-only git inspection over requirement-owned checkouts.
  const worktreeOps = createWorktreeOps({
    dataDir: config.dataDir,
    projectPort,
    listWorkspacesForProject: (projectId) => workspaceSvc.listForProject(projectId),
    ...(nodeGateway ? { nodeGateway } : {}),
  });

  const shellBin = Bun.which("bash") ?? "/bin/bash";

  const resolveCodingTarget = async (
    projectId: string | null | undefined,
    agentId: string,
    workspaceId?: string,
    opts?: { nodeId?: string; cwd?: string },
  ): Promise<CodingTarget> => {
    const agents = await agentSvc.list(true);
    const agent = agents.find((a) => a.id === agentId);
    if (!agent) throw new NotFoundError("agent", agentId);
    const oma = resolveOmaCommand(config);
    const shQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const omaLaunchLine = [oma.executable, ...(oma.args ?? [])].map(shQuote).join(" ");
    const configuredHarness = agent.config.runtime_config.harness;
    const defaultHarness: CodingHarness = isCodingHarness(configuredHarness)
      ? configuredHarness
      : "oma";
    const requestedNodeId =
      opts?.nodeId ?? agent.config.runtime_config.default_node_id ?? LOCAL_NODE_ID;
    if (requestedNodeId && requestedNodeId !== LOCAL_NODE_ID) {
      if (!nodeGateway || !nodeSvc) {
        throw new ConflictError(`Remote execution node "${requestedNodeId}" is not configured`);
      }
      const node = nodeSvc.getNode(requestedNodeId);
      if (!node) throw new NotFoundError("machine node", requestedNodeId);
      if (!nodeGateway.isNodeOnline(requestedNodeId)) {
        throw new ConflictError(`Machine "${node.name}" (${requestedNodeId}) is offline`);
      }
      const parsedRoots = node.roots.map((r) => parseNodeRootSpec(r));
      const preferredRoot = parsedRoots.find((r) => r.mode === "rw") ?? parsedRoots[0];
      const remoteCwd = opts?.cwd?.trim() || preferredRoot?.path;
      if (!remoteCwd) {
        throw new ValidationError(
          `Machine "${node.name}" has no allowed root directory. Start oma link with --root <dir> or specify a directory.`,
        );
      }
      const makeRemotePane = (cmd: string): TerminalCommand => ({
        executable: "/bin/sh",
        args: ["-lc", `${cmd} --continue; exec "\${SHELL:-/bin/sh}"`],
      });
      const remoteOmaPane = makeRemotePane("oma");
      return {
        nodeId: requestedNodeId,
        cwd: remoteCwd,
        // Empty executable tells remote NativePtyHost to launch the machine's own $SHELL.
        shell: { executable: "", args: [] },
        omaLaunch: "oma",
        omaPane: remoteOmaPane,
        harnessLaunch: { oma: "oma", claude: "claude", pi: "pi", omp: "omp" },
        harnessPane: {
          oma: remoteOmaPane,
          claude: makeRemotePane("claude"),
          pi: makeRemotePane("pi"),
          omp: makeRemotePane("omp"),
        },
        defaultHarness,
      };
    }
    const harnessLaunch: Record<CodingHarness, string> = {
      oma: omaLaunchLine,
      claude: "claude",
      pi: "pi",
      omp: "omp",
    };
    const makePane = (
      cmd: string,
      env: Record<string, string | undefined> | undefined,
    ): TerminalCommand => ({
      executable: shellBin,
      args: ["-c", `${cmd} --continue; exec ${shQuote(shellBin)}`],
      env,
    });
    const targetOf = (cwd: string, omaEnv?: Record<string, string | undefined>): CodingTarget => {
      const env = omaEnv ?? oma.env;
      const omaPane = makePane(omaLaunchLine, env);
      return {
        nodeId: LOCAL_NODE_ID,
        cwd,
        shell: { executable: shellBin, args: [], env },
        omaLaunch: omaLaunchLine,
        omaPane,
        harnessLaunch,
        harnessPane: {
          oma: omaPane,
          claude: makePane("claude", env),
          pi: makePane("pi", env),
          omp: makePane("omp", env),
        },
        defaultHarness,
      };
    };
    if (workspaceId) {
      const ws = workspaceSvc.getById(workspaceId);
      if (!ws) throw new NotFoundError("workspace", workspaceId);
      if (!existsSync(ws.path)) throw new NotFoundError("workspace path", ws.path);
      return targetOf(ws.path);
    }
    // ADR 0073: no project = a terminal in the agent's OWN workspace.
    if (projectId === null || projectId === undefined) return targetOf(agent.workspacePath);
    const project = projectSvc.getById(projectId);
    if (!project) throw new NotFoundError("project", projectId);
    // ADR 0077: prefer the newest open requirement checkout for this project;
    // fall back to the agent's workspace if none has been materialized yet.
    const openWs = workspaceSvc.listForProject(projectId).find((ws) => existsSync(ws.path));
    return targetOf(openWs ? openWs.path : agent.workspacePath);
  };

  // Boot restore (P2 + ADR 0082 D3): persisted in SQLite `coding_terminal`
  // (one-time import from legacy `terminals.json` if table is empty).
  const codingStateFile = join(config.dataDir, "coding", "terminals.json");
  const codingTerminalStore = createSqliteCodingTerminalStore(db);
  codingTerminalStore.importLegacyJsonIfEmpty(codingStateFile);
  // Remote terminals whose node is offline when Hub boots are held here so
  // sync() does not delete them from SQLite; once the node reconnects, they
  // re-attach to the still-alive PTYs on that node with full spool replay.
  const pendingRemoteTerminals = new Map<string, PersistedTerminal>();

  const codingRegistry = createTerminalRegistry({
    persist: (snapshot) => {
      const liveIds = new Set(snapshot.map((s) => s.terminalId));
      const merged = [
        ...snapshot,
        ...[...pendingRemoteTerminals.values()].filter((p) => !liveIds.has(p.terminalId)),
      ];
      codingTerminalStore.saveAll(merged);
    },
    ...(nodeGateway
      ? {
          remotePty: {
            open: (nodeId, opts, callbacks) => nodeGateway.openRemotePty(nodeId, opts, callbacks),
            write: (nodeId, sessionId, data) => nodeGateway.writeRemotePty(nodeId, sessionId, data),
            resize: (nodeId, sessionId, cols, rows) =>
              nodeGateway.resizeRemotePty(nodeId, sessionId, cols, rows),
            kill: (nodeId, sessionId) => nodeGateway.killRemotePty(nodeId, sessionId),
            isOnline: (nodeId) => nodeGateway.hasLiveConnection(nodeId),
          },
        }
      : {}),
  });

  const codingWorkspaceReader = createCodingWorkspaceReader({
    db,
    agentSvc,
    worktreeOps,
    registry: codingRegistry,
  });

  const spawnRestoredEntry = async (entry: PersistedTerminal): Promise<void> => {
    const entryNodeId = entry.nodeId ?? LOCAL_NODE_ID;
    const target = await resolveCodingTarget(
      entry.projectId,
      entry.agentId,
      entry.workspaceId ?? undefined,
      { nodeId: entryNodeId, cwd: entry.cwd },
    );
    const cwd =
      entryNodeId === LOCAL_NODE_ID ? (existsSync(entry.cwd) ? entry.cwd : target.cwd) : target.cwd;
    const command = isCodingHarness(entry.kind)
      ? (target.harnessPane?.[entry.kind] ?? target.omaPane)
      : target.shell;
    codingRegistry.spawn({
      terminalId: entry.terminalId,
      projectId: entry.projectId,
      agentId: entry.agentId,
      workspaceId: entry.workspaceId ?? null,
      conversationId: entry.conversationId ?? null,
      requirementId: entry.requirementId ?? null,
      nodeId: entryNodeId,
      cwd,
      title: entry.title,
      kind: entry.kind,
      command,
    });
  };

  const restorePendingForNode = async (nodeId: string): Promise<void> => {
    const due = [...pendingRemoteTerminals.values()].filter((e) => e.nodeId === nodeId);
    if (due.length === 0) return;
    for (const entry of due) {
      pendingRemoteTerminals.delete(entry.terminalId);
      if (codingRegistry.get(entry.terminalId)) continue;
      try {
        await spawnRestoredEntry(entry);
      } catch {
        // node or agent gone — drop cleanly
      }
    }
    codingRegistry.sync();
  };

  nodeGateway?.onLinkEvent((ev) => {
    if (ev.kind === "resumed") {
      void restorePendingForNode(ev.nodeId);
    }
  });

  const restoreCodingTerminals = async (): Promise<void> => {
    for (const entry of codingTerminalStore.loadAll()) {
      try {
        const entryNodeId = entry.nodeId ?? LOCAL_NODE_ID;
        if (entryNodeId !== LOCAL_NODE_ID && !nodeGateway?.isNodeOnline(entryNodeId)) {
          if (nodeSvc?.getNode(entryNodeId)) {
            pendingRemoteTerminals.set(entry.terminalId, entry);
          }
          continue;
        }
        if (
          entryNodeId === LOCAL_NODE_ID &&
          nodeGateway &&
          !nodeGateway.hasLiveConnection(LOCAL_NODE_ID) &&
          existsSync(join(homedir(), ".oma", "node", "node.sock"))
        ) {
          pendingRemoteTerminals.set(entry.terminalId, entry);
          continue;
        }
        await spawnRestoredEntry(entry);
      } catch {
        // agent/project gone — drop silently; sync() below prunes it
      }
    }
    // Prune skipped entries (agent/project gone) while keeping offline-node entries intact.
    codingRegistry.sync();
  };
  return {
    worktreeOps,
    resolveCodingTarget,
    codingRegistry,
    codingWorkspaceReader,
    restoreCodingTerminals,
  };
}
