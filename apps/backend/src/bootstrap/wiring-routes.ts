import type { Database } from "bun:sqlite";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { chatUri } from "@chengchenccc/ahp-client";
import type { FeatureSet } from "../app.js";
import type { BackendConfig } from "../config.js";
import type { AgentIdentityStore } from "../features/agent/agent-identity.js";
import { type AgentService, agentRoutes } from "../features/agent/index.js";
import type { BudgetGate } from "../features/agent-run/budget-gate.js";
import {
  type AgentRunExecutionService,
  type AgentRunPort,
  type AgentRunService,
  agentRunRoutes,
} from "../features/agent-run/index.js";
import type { AhpHost } from "../features/ahp/index.js";
import { type ArtifactService, artifactRoutes } from "../features/artifact/index.js";
import { authRoutes, type PasswordService } from "../features/auth/index.js";
import {
  type CodingTarget,
  type CodingWorkspaceReader,
  codingRoutes,
  type TerminalRegistry,
} from "../features/coding/index.js";
import { conversationRoutes } from "../features/conversation/index.js";
import type { ConversationService } from "../features/conversation/service.js";
import { type EvalService, evalRoutes } from "../features/evals/index.js";
import type { LarkBotRegistry, LarkSetupManager } from "../features/lark-bot/index.js";
import { type McpService, mcpRoutes } from "../features/mcp/index.js";
import {
  applyServedAvailability,
  bareModelId,
  type createOmaModelCatalog,
  type HarnessCatalog,
  harnessRoutes,
  modelRoutes,
  providerOfModelId,
  type ServedModelKnowledge,
} from "../features/models/index.js";
import { type NodeGateway, type NodeService, nodeRoutes } from "../features/nodes/index.js";
import type { ProductToolsService } from "../features/product-tools/index.js";
import { type ProjectService, projectRoutes } from "../features/project/index.js";
import type { WorktreeOps } from "../features/project/worktree-ops.js";
import {
  ProposalNotApplicable,
  type ProposalService,
  proposalRoutes,
} from "../features/proposal/index.js";
import { type ProviderService, providerRoutes } from "../features/provider/index.js";
import { type ReminderService, reminderRoutes } from "../features/reminder/index.js";
import { type RequirementService, requirementRoutes } from "../features/requirement/index.js";
import {
  opsRoutes,
  type RuntimeOpsService,
  type RuntimeOpsStore,
} from "../features/runtime-ops/index.js";
import { type SettingsService, settingsRoutes } from "../features/settings/index.js";
import {
  type SkillPackRow,
  type SkillPackService,
  skillPackRoutes,
} from "../features/skill-pack/index.js";
import { type WikiService, wikiRoutes } from "../features/wiki/index.js";
import type { AiJsonAdvisor } from "../infra/ai-advisor.js";
import { ConflictError, NotFoundError } from "../infra/domain-errors.js";
import type { EntityLabelResolver } from "../infra/entity-labels.js";
import type { wireOpsAndMcp } from "./wiring-ops-mcp.js";
import type { wireWorkspaceAndRecall } from "./wiring-workspace.js";
export interface FeatureRoutesWiringDeps {
  config: BackendConfig;
  db: Database;
  aiAdvisor?: AiJsonAdvisor | null;
  ulid: () => string;
  agentSvc: AgentService;
  skillPackSvc: SkillPackService;
  reconcileAgent: (agentId: string) => Promise<void>;
  identityStore: AgentIdentityStore;
  larkBotRegistry: LarkBotRegistry;
  getSetupManager: () => LarkSetupManager;
  larkSurfaceFactsOf: ReturnType<typeof wireOpsAndMcp>["larkSurfaceFactsOf"];
  projectSvc: ProjectService;
  worktreeOps: WorktreeOps;
  convSvc: ConversationService;
  entityLabels: EntityLabelResolver;
  reminderSvc: ReminderService;
  opsSvc: RuntimeOpsService;
  opsStore: RuntimeOpsStore;
  evalSvc: EvalService;
  agentRunPort: AgentRunPort;
  agentRunService: AgentRunService;
  agentRunExecution: AgentRunExecutionService;
  modelCostsSnapshot: ReturnType<typeof wireWorkspaceAndRecall>["modelCostsSnapshot"];
  budgetGate: BudgetGate;
  codingRegistry: TerminalRegistry;
  codingWorkspaceReader: CodingWorkspaceReader;
  resolveCodingTarget: (
    projectId: string | null | undefined,
    agentId: string,
    workspaceId?: string,
    opts?: { nodeId?: string; cwd?: string },
  ) => Promise<CodingTarget>;
  browserWsBase: string;
  ahpHost: AhpHost;
  requirementSvc: RequirementService;
  wikiSvc: WikiService;
  mcpSvc: McpService;
  workflowApp: FeatureSet["workflowExecutions"];
  saveWorkflowDefinition: (workflowId: string, definition: unknown) => Promise<void>;
  artifactService: ArtifactService;
  productTools: ProductToolsService;
  settingsSvc: SettingsService;
  proposalSvc: ProposalService;
  passwordSvc: PasswordService;
  providerSvc: ProviderService;
  refreshOmaProviderEnv: () => void;
  harnessCatalog: HarnessCatalog;
  codingAgentCatalog: ReturnType<typeof createOmaModelCatalog>;
  servedModelKnowledge: ServedModelKnowledge;
  nodeSvc: NodeService;
  nodeGateway: NodeGateway;
  signPtyTicket?: (opts: {
    terminalId: string;
    nodeId: string;
    sessionId: string;
    ttlMs?: number;
  }) => string;
  verifyPtyTicket?: (ticket: string, terminalId: string) => boolean;
}

/** Assemble the HTTP/WS FeatureSet mounted by Elysia in `createApp()`. */
export function wireFeatureSet(deps: FeatureRoutesWiringDeps): FeatureSet {
  const {
    config,
    db,
    ulid,
    agentSvc,
    skillPackSvc,
    reconcileAgent,
    identityStore,
    larkBotRegistry,
    getSetupManager,
    larkSurfaceFactsOf,
    projectSvc,
    worktreeOps,
    convSvc,
    entityLabels,
    reminderSvc,
    opsSvc,
    opsStore,
    evalSvc,
    agentRunPort,
    agentRunService,
    agentRunExecution,
    modelCostsSnapshot,
    budgetGate,
    codingRegistry,
    codingWorkspaceReader,
    resolveCodingTarget,
    browserWsBase,
    ahpHost,
    requirementSvc,
    wikiSvc,
    mcpSvc,
    workflowApp,
    saveWorkflowDefinition,
    artifactService,
    productTools,
    settingsSvc,
    proposalSvc,
    passwordSvc,
    providerSvc,
    refreshOmaProviderEnv,
    harnessCatalog,
    codingAgentCatalog,
    servedModelKnowledge,
    nodeSvc,
    nodeGateway,
    signPtyTicket,
    verifyPtyTicket,
  } = deps;

  return {
    agents: agentRoutes(
      agentSvc,
      {
        listForAgent: (id: string) =>
          skillPackSvc
            .listForAgent(id)
            .then((rows: SkillPackRow[]) =>
              rows.map((r) => ({ id: r.id, name: r.name, status: r.status })),
            ),
        setAgentPacks: async (id: string, packIds: string[]) => {
          await skillPackSvc.setAgentPacks(id, packIds);
          await reconcileAgent(id);
        },
      },
      identityStore,
      (id: string) => larkBotRegistry.statusOf(id),
      getSetupManager,
      (id: string) => projectSvc.exists(id),
      // Skill pack symlinks resolve into `<dataDir>/skill-packs`; narrow the
      // read-only workspace viewer to ONLY that subdir so sibling secrets stay unreachable.
      [join(config.dataDir, "skill-packs")],
      larkSurfaceFactsOf,
    ),
    conversations: conversationRoutes(
      convSvc,
      ulid,
      (id: string) => projectSvc.exists(id),
      async (id: string) => {
        try {
          return (await agentSvc.getById(id)).config.role;
        } catch {
          return undefined;
        }
      },
      {
        conversationIdsForRequirement: (requirementId: string) => {
          const rows = db
            .query(
              `SELECT conversation_id FROM conversation_requirement WHERE requirement_id = ?
               UNION
               SELECT conversation_id FROM conversation WHERE current_requirement_id = ?
               UNION
               SELECT origin_conversation_id AS conversation_id FROM requirement WHERE requirement_id = ? AND origin_conversation_id IS NOT NULL`,
            )
            .all(requirementId, requirementId, requirementId) as Array<{ conversation_id: string }>;
          return rows.map((r) => r.conversation_id);
        },
        labelResolver: entityLabels,
      },
    ),
    reminders: reminderRoutes(reminderSvc),
    ops: opsRoutes(opsSvc, {
      enterDrain: (reason) => agentRunExecution.enterDrain(reason),
      cancelDrain: () => agentRunExecution.cancelDrain(),
      getDrainStatus: async () => {
        const status = await agentRunExecution.getDrainStatus();
        const runningWorkflows = (
          db
            .query(
              `SELECT execution_id, workflow_id FROM workflow_execution WHERE status = 'running'`,
            )
            .all() as Array<{ execution_id: string; workflow_id: string }>
        ).map((r) => ({ executionId: r.execution_id, workflowId: r.workflow_id }));
        return {
          ...status,
          runningWorkflows,
          readyForRestart: status.runningRuns.length === 0 && runningWorkflows.length === 0,
        };
      },
    }),
    evals: evalRoutes(evalSvc),
    agentRuns: agentRunRoutes({
      db,
      agentRunService,
      agentRunExecution,
      // ADR 0075 P4b: correct a machine answer and notify the worker in its own room.
      correctAnswer: async ({ actionId, response }) => {
        const action = await agentRunPort.getPendingAction(actionId);
        if (action === null) return { ok: false as const, error: "request not found" };
        if (action.status !== "resolved") {
          return { ok: false as const, error: "only a resolved request can be corrected" };
        }
        const answeredBy = action.answeredBy ?? null;
        if (answeredBy === null || answeredBy === "user") {
          return { ok: false as const, error: "no agent answer to correct" };
        }
        if (agentRunPort.correctActionResponse === undefined) {
          return { ok: false as const, error: "correction is not supported by this port" };
        }
        opsStore.appendRunEvent(action.runId, "answer_corrected", {
          actionId,
          originalAnsweredBy: answeredBy,
          originalEvidence: action.evidence ?? [],
          correctedBy: "user",
        });
        await agentRunPort.correctActionResponse(actionId, response);
        const run = await agentRunPort.getRun(action.runId).catch(() => null);
        if (run === null) return { ok: true as const };
        await convSvc.postMessage({
          conversationId: run.conversationId,
          senderMemberId: "user",
          content: [
            `【更正】你之前请求 ${actionId} 的回答已由人更正。`,
            "以这次的内容为准，重做受影响的部分；如有冲突，说明你按哪一条执行。",
            `更正内容：${JSON.stringify(response).slice(0, 800)}`,
          ].join("\n"),
        });
        return { ok: true as const };
      },
      modelCosts: modelCostsSnapshot,
      budgetGate,
      labelResolver: entityLabels,
    }),
    coding: codingRoutes({
      registry: codingRegistry,
      resolveTarget: resolveCodingTarget,
      wsBase: browserWsBase,
      labelResolver: entityLabels,
      listWorkspaces: () => codingWorkspaceReader.listWorkspaces(),
      listActiveRuns: () => codingWorkspaceReader.listActiveRuns(),
      resolveNodeName: (nodeId: string) => {
        if (nodeId === "local") return "Local Hub";
        return nodeSvc.getNode(nodeId)?.name ?? nodeId;
      },
      signPtyTicket,
      verifyPtyTicket,
      inspectTerminalGit: async (info) => {
        if (info.nodeId !== "local") {
          return nodeGateway.inspectRemoteGit(info.nodeId, info.cwd);
        }
        const runGit = async (args: string[]) => {
          const proc = Bun.spawn(["git", ...args], {
            cwd: info.cwd,
            stdout: "pipe",
            stderr: "pipe",
          });
          const [stdout, exitCode] = await Promise.all([
            new Response(proc.stdout).text(),
            proc.exited,
          ]);
          return { stdout, exitCode };
        };
        const inside = await runGit(["rev-parse", "--is-inside-work-tree"]);
        if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
          return { isGitRepo: false };
        }
        const [branchRes, statusRes, diffRes] = await Promise.all([
          runGit(["rev-parse", "--abbrev-ref", "HEAD"]),
          runGit(["status", "--porcelain"]),
          runGit(["diff", "HEAD"]),
        ]);
        const dirtyFiles = statusRes.stdout
          .split("\n")
          .map((line) => line.trimEnd())
          .filter((line) => line.length > 0);
        const rawDiff = diffRes.exitCode === 0 ? diffRes.stdout : (await runGit(["diff"])).stdout;
        const MAX = 100_000;
        const truncated = rawDiff.length > MAX;
        return {
          isGitRepo: true,
          branch: branchRes.exitCode === 0 ? branchRes.stdout.trim() : "HEAD",
          dirtyFiles,
          diff: truncated ? rawDiff.slice(0, MAX) : rawDiff,
          truncated,
        };
      },
      deleteWorkspace: async (workspaceId: string) => {
        const row = db
          .query(
            "SELECT workspace_id, project_id, path, branch, status FROM workspace WHERE workspace_id = ? LIMIT 1",
          )
          .get(workspaceId) as {
          workspace_id: string;
          project_id: string;
          path: string;
          branch: string;
          status: string;
        } | null;
        if (row?.status !== "open") {
          throw new NotFoundError("workspace", workspaceId);
        }
        const activeRuns = await codingWorkspaceReader.listActiveRuns();
        const busy = activeRuns.some(
          (run) => run.workspaceRoot !== null && run.workspaceRoot === row.path,
        );
        if (busy) {
          throw new ConflictError("Workspace has active agent runs; stop them first.");
        }
        let closedTerminals = 0;
        for (const term of codingRegistry.list()) {
          if (term.workspaceId === workspaceId || term.cwd === row.path) {
            codingRegistry.close(term.terminalId);
            closedTerminals += 1;
          }
        }
        if (row.path && existsSync(row.path)) {
          const mirrorPath = join(config.dataDir, "projects", `${row.project_id}.git`);
          if (existsSync(mirrorPath)) {
            await Bun.$`git -C ${mirrorPath} worktree remove --force ${row.path}`.quiet().nothrow();
            await Bun.$`git -C ${mirrorPath} worktree prune`.quiet().nothrow();
          }
          if (existsSync(row.path)) {
            rmSync(row.path, { recursive: true, force: true });
          }
        }
        db.query(
          "UPDATE workspace SET status = 'released', updated_at = ? WHERE workspace_id = ?",
        ).run(Date.now(), workspaceId);
        return { deleted: true as const, closedTerminals };
      },
      requirementOfConversation: (conversationId: string) => {
        const row = db
          .query(
            "SELECT current_requirement_id FROM conversation WHERE conversation_id = ? LIMIT 1",
          )
          .get(conversationId) as { current_requirement_id: string | null } | null;
        return row?.current_requirement_id ?? null;
      },
    }),
    ahp: ahpHost.routes,
    requirements: requirementRoutes(requirementSvc, {
      requirementIdsForConversation: (conversationId: string) => {
        const rows = db
          .query(
            `SELECT requirement_id FROM conversation_requirement WHERE conversation_id = ?
             UNION
             SELECT current_requirement_id AS requirement_id FROM conversation WHERE conversation_id = ? AND current_requirement_id IS NOT NULL`,
          )
          .all(conversationId, conversationId) as Array<{ requirement_id: string }>;
        return rows.map((r) => r.requirement_id);
      },
      labelResolver: entityLabels,
    }),
    wiki: wikiRoutes(wikiSvc),
    projects: projectRoutes(projectSvc, worktreeOps),
    skillPacks: skillPackRoutes(skillPackSvc, config.dataDir, {
      advisor: deps.aiAdvisor ?? null,
      builtinSkillsDir: config.builtinSkillsDir,
    }),
    mcp: mcpRoutes(mcpSvc),
    workflowExecutions: workflowApp,
    artifacts: artifactRoutes(artifactService),
    productTools,
    settings: settingsRoutes(settingsSvc),
    // ADR 0040: proposal adoption reuses the same service paths as HTTP routes.
    proposal: proposalRoutes(
      proposalSvc,
      {
        createAgent: async (input, soul) => {
          const projects = Array.isArray(input.projects)
            ? input.projects.filter(
                (pid): pid is string => typeof pid === "string" && projectSvc.exists(pid),
              )
            : [];
          const { projects: _projects, ...createInput } = input;
          const created = await agentSvc.create(
            createInput as unknown as Parameters<typeof agentSvc.create>[0],
          );
          if (projects.length > 0) {
            await agentSvc.update(created.id, { projects });
          }
          if (soul !== undefined && soul.trim() !== "") {
            await identityStore.updateIdentity(created.id, { soul });
          }
          return { id: created.id, name: created.config.name };
        },
        updateAgent: async (agentId, input) => {
          await agentSvc.update(agentId, input as Parameters<typeof agentSvc.update>[1]);
        },
        writeAgentSoul: async (agentId, soul) => {
          await identityStore.updateIdentity(agentId, { soul });
        },
        createProject: async ({ name, repoUrl, defaultBranch, deliveryMode, attachTo }) => {
          const created = await projectSvc.createProject({
            name,
            repoUrl,
            ...(defaultBranch !== undefined ? { defaultBranch } : {}),
            ...(deliveryMode !== undefined ? { deliveryMode } : {}),
          });
          for (const agentId of attachTo) {
            const agent = await agentSvc.getById(agentId).catch(() => null);
            if (!agent) continue;
            const current = agent.config.runtime_config.projects;
            if (current.includes(created.projectId)) continue;
            await agentSvc.update(agentId, { projects: [...current, created.projectId] });
          }
          return created.projectId;
        },
        readWorkflowDefinition: async (workflowId) => {
          if (!/^[A-Za-z0-9._-]+$/.test(workflowId)) return null;
          const file = join(config.dataDir, "workflows", `${workflowId}.workflow.json`);
          if (!existsSync(file)) return null;
          return JSON.parse(await Bun.file(file).text());
        },
        saveWorkflowDefinition,
        adoptSkill: async (skillName, content) => {
          await evalSvc.adoptSkillSource({ skillName, content });
        },
        updateProject: async (projectId, patch) => {
          try {
            await projectSvc.update(projectId, patch);
          } catch (err) {
            throw new ProposalNotApplicable(err instanceof Error ? err.message : String(err));
          }
        },
      },
      {
        onResolved: async ({ proposal, decision, summary }) => {
          if (!proposal.conversationId) return;
          const label = decision === "adopted" ? "已采纳提案" : "已忽略提案";
          await convSvc
            .postMessage({
              conversationId: proposal.conversationId,
              senderMemberId: "user",
              trigger: false,
              content: `【${label}】${summary}`,
            })
            .catch(() => {});
          ahpHost.server.invalidate(chatUri(proposal.conversationId));
        },
      },
    ),
    auth: authRoutes(passwordSvc),
    providers: providerRoutes(providerSvc, { onChange: refreshOmaProviderEnv }),
    harnesses: harnessRoutes(harnessCatalog),
    models: modelRoutes({
      list: async () => {
        const rows = (await codingAgentCatalog.list()).models.map((m) => ({
          ...m,
          backendKind: "oma",
        }));
        const providerIds = [...new Set(rows.map((m) => providerOfModelId(m.id)))];
        servedModelKnowledge.refresh(providerIds);
        return mergeLiveDiscoveredModels(rows, providerIds, servedModelKnowledge);
      },
      refresh: async () => {
        const syncRes = await servedModelKnowledge.syncNow();
        codingAgentCatalog.invalidate();
        harnessCatalog.invalidate();
        const rows = (await codingAgentCatalog.list()).models.map((m) => ({
          ...m,
          backendKind: "oma",
        }));
        const providerIds = [
          ...new Set([...rows.map((m) => providerOfModelId(m.id)), ...syncRes.updatedProviders]),
        ];
        return {
          models: mergeLiveDiscoveredModels(rows, providerIds, servedModelKnowledge),
          updatedProviders: syncRes.updatedProviders,
          failedProviders: syncRes.failedProviders,
        };
      },
    }),
    nodes: nodeRoutes(nodeSvc, nodeGateway, { signPtyTicket }),
  };
}

function mergeLiveDiscoveredModels(
  rows: Array<{
    id: string;
    displayName?: string;
    available?: boolean;
    reasoning: boolean;
    inputModalities: readonly string[];
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
    contextWindow: number;
    maxOutputTokens: number;
    backendKind: string;
  }>,
  providerIds: readonly string[],
  servedModelKnowledge: ServedModelKnowledge,
) {
  const existingIds = new Set(rows.map((m) => m.id));
  const mapped = rows.map((m) => {
    const pid = providerOfModelId(m.id);
    const bare = bareModelId(m.id);
    const live = servedModelKnowledge.discovered(pid)?.find((d) => d.id === bare);
    return {
      id: m.id,
      name: live?.name && m.displayName === bare ? live.name : (m.displayName ?? m.id),
      available: applyServedAvailability(m.available, servedModelKnowledge.serves(pid, bare)),
      reasoning: live?.reasoning ?? m.reasoning,
      input: live?.input ?? m.inputModalities,
      cost: m.cost,
      contextWindow: live?.contextWindow ?? m.contextWindow,
      maxTokens: live?.maxTokens ?? m.maxOutputTokens,
      backendKind: m.backendKind,
    };
  });

  // Include newly discovered models from live provider probes even before
  // `oma --list-models` re-spawns from models-cache.json.
  for (const pid of providerIds) {
    const liveModels = servedModelKnowledge.discovered(pid);
    if (!liveModels) continue;
    for (const d of liveModels) {
      const compositeId = `${pid}/${d.id}`;
      if (existingIds.has(compositeId)) continue;
      existingIds.add(compositeId);
      mapped.push({
        id: compositeId,
        name: d.name ?? d.id,
        available: true,
        reasoning: d.reasoning ?? false,
        input: d.input ?? ["text"],
        cost: {
          input: d.cost?.input ?? 0,
          output: d.cost?.output ?? 0,
          cacheRead: d.cost?.cacheRead ?? 0,
          cacheWrite: d.cost?.cacheWrite ?? 0,
        },
        contextWindow: d.contextWindow ?? 200_000,
        maxTokens: d.maxTokens ?? 8_192,
        backendKind: "oma",
      });
    }
  }
  return mapped;
}
