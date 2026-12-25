import { join } from "node:path";
import type { Message } from "@chengchenccc/message";
import { verifyHubTicket } from "@chengchenccc/message/node";
import type { FeatureSet } from "../app.js";
import { createAgentSvc } from "../features/agent/agent-compose.js";
import { createAgentIdentityStore } from "../features/agent/agent-identity.js";
import { AgentBusyError } from "../features/agent/index.js";
import {
  createAgentContextService,
  sqliteAgentContextAdapter,
} from "../features/agent-context/index.js";
import type { LedgerMessageResolver } from "../features/agent-context/ports.js";
import {
  type AgentRunExecutionService,
  type AgentRunService,
  sqliteAgentRunAdapter,
} from "../features/agent-run/index.js";
import type { RecallHit } from "../features/agent-run/recall.js";
import {
  createArtifactFsAdapter,
  createArtifactService,
  createSqliteArtifactIndexAdapter,
} from "../features/artifact/index.js";
import { createConversationFeature } from "../features/conversation/conversation-compose.js";
import { sqliteConversationAdapter } from "../features/conversation/index.js";
import { createConfiguredSummarizer } from "../features/conversation/summarize.js";
import { type EvalMockAskSession, resolveEvalMockAsk } from "../features/evals/index.js";
import { createMcpRuntimeStatusStore } from "../features/mcp/index.js";
import {
  createNodeGateway,
  createNodeService,
  loadOrCreateManagerKeys,
  type ManagerHubClient,
  startLocalNodeUdsBridge,
  startManagerHubClient,
} from "../features/nodes/index.js";
import type {
  ProductToolsService,
  ProductToolsServiceDeps,
} from "../features/product-tools/index.js";
import { createWorkspaceLockRegistry } from "../features/project/workspace-lock.js";
import {
  createProposalService,
  type ProposalService,
  sqliteProposalAdapter,
} from "../features/proposal/index.js";
import {
  createRequirementService,
  sqliteRequirementAdapter,
} from "../features/requirement/index.js";
import { createFsWikiStore, createWikiService } from "../features/wiki/index.js";
import type { WorkflowExecutionService } from "../features/workflow/index.js";
import { createAiJsonAdvisor } from "../infra/ai-advisor.js";
import { createEntityLabelResolver } from "../infra/entity-labels.js";
import { ulid } from "../infra/ids.js";
import type { BackendServices } from "./services.js";
import {
  buildAgentSystemPrompt,
  createRoleOfAgent,
  wireAgentRunExecution,
  wireAgentRunService,
  wireRunCoordination,
} from "./wiring-agent-run.js";
import { wireAhp } from "./wiring-ahp.js";
import { wireCatalogs } from "./wiring-catalog.js";
import { wireCodingAndWorktrees } from "./wiring-coding.js";
import { wireEvals } from "./wiring-evals.js";
import { wireLifecycle } from "./wiring-lifecycle.js";
import { wireOpsAndMcp } from "./wiring-ops-mcp.js";
import { wireProductTools } from "./wiring-product-tools.js";
import { wireFeatureSet } from "./wiring-routes.js";
import { seedDefaultTeamAndWorkflows } from "./wiring-seed.js";
import { wireWorkflows } from "./wiring-workflows.js";
import { wireWorkspaceAndRecall } from "./wiring-workspace.js";

export { buildAgentSystemPrompt };

export interface InstalledFeatures {
  featureSet: FeatureSet;
  proposalSvc: ProposalService;
  agentRunService: AgentRunService;
  agentRunExecution: AgentRunExecutionService;
  productTools: ProductToolsService;
  workflowExecutionService: WorkflowExecutionService;
  bindHubHttpHandler(fn: (req: Request) => Promise<Response> | Response): void;

  prepare(): Promise<void>;
  start(): Promise<void>;
  dispose(): Promise<void>;
}

/** Composition root: instantiates core domain services and wires the 9
 *  domain wiring modules in strict dependency order. */
export async function installFeatures(services: BackendServices): Promise<InstalledFeatures> {
  const { config, db, settingsSvc, mcpClientManager, larkBotRegistry } = services;

  // ─── 1. Providers, Harnesses, Model & Skill-Pack Catalogs ───
  const {
    providerSvc,
    codingAgentCatalog,
    refreshOmaProviderEnv,
    omaAcpArgv,
    harnessCatalog,
    servedModelKnowledge,
    skillPackPort,
    skillPackSvc,
  } = await wireCatalogs({ config, db, ulid, settingsSvc, probeEnv: process.env });
  const mcpRuntimeStatus = createMcpRuntimeStatusStore();
  const aiAdvisor = createAiJsonAdvisor({
    preferredModel: config.summaryModel,
    omaHome: config.omaHome,
    credentialFor: (id) => providerSvc.credentialFor(id),
    listConfiguredProviders: () =>
      providerSvc
        .list()
        .filter((p) => p.configured)
        .map((p) => p.id),
  });

  // ─── 2. Proposals & Agent Service ───────────────────────────
  const proposalSvc = createProposalService({ port: sqliteProposalAdapter(db), idGen: ulid });
  const managerKeys = loadOrCreateManagerKeys(config.dataDir);
  const nodeSvc = createNodeService(services.db, {
    managerPubKeys: () => managerKeys.publicKeys(),
  });
  nodeSvc.ensureLocalNode();
  const nodeGateway = createNodeGateway(nodeSvc, {
    mcpUpstreamUrl: config.productToolsMcpUrl,
    managerKeyPair: managerKeys.activeKeyPair(),
  });
  const localNodeBridge = startLocalNodeUdsBridge(nodeGateway);
  let hubHttpHandler: ((req: Request) => Promise<Response> | Response) | null = null;
  let hubAhpHandler:
    | ((
        query: string,
        send: (frame: string) => void,
      ) => { handle(frame: string): void; close(): void } | null)
    | null = null;
  let managerHubClient: ManagerHubClient | null = null;
  if (config.hubSocketPath || config.hubWsUrl) {
    managerHubClient = startManagerHubClient({
      ...(config.hubSocketPath ? { socketPath: config.hubSocketPath } : {}),
      ...(config.hubWsUrl ? { hubWsUrl: config.hubWsUrl } : {}),
      keyPair: managerKeys.activeKeyPair(),
      nodeSvc,
      nodeGateway,
      handleHttpRequest: (req) =>
        hubHttpHandler
          ? hubHttpHandler(req)
          : new Response("Manager HTTP handler not ready", { status: 503 }),
      openAhpTunnel: (query, send) => (hubAhpHandler ? hubAhpHandler(query, send) : null),
    });
  }

  const busyGuard: { check: ((agentId: string) => void) | undefined } = { check: undefined };
  const workspaceLocks = createWorkspaceLockRegistry();
  const reconcileAgent: {
    fn: (agentId: string, prevProjects?: string[]) => Promise<void>;
  } = { fn: async () => {} };

  const agentSvc = createAgentSvc(db, config, larkBotRegistry, {
    onAgentCreate: async (agentId: string) => {
      await skillPackSvc.setAgentPacks(agentId, ["builtin"]);
      await reconcileAgent.fn(agentId);
    },
    onAgentUpdate: async (agentId: string, prevProjects: string[]) => {
      await reconcileAgent.fn(agentId, prevProjects);
      const live = db
        .query(
          "SELECT run_id FROM agent_run WHERE agent_id = ? AND status IN ('running','waiting')",
        )
        .all(agentId) as Array<{ run_id: string }>;
      for (const row of live) {
        services.opsStore.appendRunEvent(row.run_id, "config_changed_during_run", { agentId });
      }
    },
    assertNoActiveRun: (agentId: string) => busyGuard.check?.(agentId),
    ...(services.larkProfileInit ? { profileInit: services.larkProfileInit } : {}),
  });

  // ─── 3. Ledger, Context, Run Port, Requirements, Wiki & Artifacts ──
  const convPort = sqliteConversationAdapter(db);
  const ledgerResolver: LedgerMessageResolver = {
    async resolveMessage(conversationId, ledgerSeq) {
      const entry = convPort.getLedgerEntry(conversationId, ledgerSeq);
      if (entry?.kind !== "message") return null;
      return (entry.content as unknown as Message) ?? null;
    },
  };
  const contextPort = sqliteAgentContextAdapter(db, { ulid });
  const contextSvc = createAgentContextService({
    port: contextPort,
    idGen: { ulid },
    ledgerResolver,
  });
  const roleOfAgent = createRoleOfAgent(db);
  const agentRunPort = sqliteAgentRunAdapter(db, {
    contextPort,
    ledgerResolver,
    idGen: { ulid },
    roleOfAgent,
  });
  busyGuard.check = (agentId: string) => {
    const row = db
      .query(
        `SELECT 1 FROM agent_run
         WHERE agent_id = ?
           AND status IN ('running','waiting','commit_failed') LIMIT 1`,
      )
      .get(agentId);
    if (row) throw new AgentBusyError(agentId);
  };

  const requirementSvc = createRequirementService({
    port: sqliteRequirementAdapter(db),
    idGen: ulid,
  });
  const wikiSvc = createWikiService({ store: createFsWikiStore(join(config.dataDir, "wiki")) });
  const identityStore = createAgentIdentityStore({
    dataDir: config.dataDir,
    getAgent: (id: string) => agentSvc.getById(id),
  });
  const entityLabels = createEntityLabelResolver(db, {
    workflowDir: join(config.dataDir, "workflows"),
  });
  const artifactService = createArtifactService(
    createSqliteArtifactIndexAdapter({
      inner: createArtifactFsAdapter(join(config.dataDir, "artifacts")),
      db,
      labelResolver: entityLabels,
    }),
    {
      db,
      nodeGateway,
      getLocalAllowedRoots: () => {
        const local = nodeSvc.getNode("local");
        return local && local.roots.length > 0 ? local.roots : [join(config.dataDir, "artifacts")];
      },
      ...(managerHubClient
        ? {
            spliceTransfer: (input) => managerHubClient!.spliceTransfer(input),
          }
        : {}),
    },
  );
  void artifactService.backfill().catch((err: unknown) => {
    console.error("[artifacts] index backfill failed:", err instanceof Error ? err.message : err);
  });

  // ─── 4. Ops, Projects, MCP Bridge, Workspaces & AHP ─────────
  const enabledMcpServers = new Set(
    (config.enabledMcpServers ?? "product-tools,agent,workflow")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean),
  );
  const mcpUrls: { workflow: string | null; agentConfig: string | null } = {
    workflow: null,
    agentConfig: null,
  };

  const {
    getSetupManager,
    disposeSetupManager,
    opsSvc,
    larkSurfaceFactsOf,
    projectPort,
    projectSvc,
    mcpSvc,
    prepareMcpBridge,
    productToolsManifest,
    reconcileAgent: reconcileAgentImpl,
  } = wireOpsAndMcp({
    config,
    db,
    ulid,
    agentSvc,
    convPort,
    skillPackPort,
    larkBotRegistry,
    opsStore: services.opsStore,
    mcpClientManager,
    mcpRuntimeStatus,
    entityLabels,
    enabledMcpServers,
    getWorkflowMcpUrl: () => mcpUrls.workflow,
    getAgentConfigMcpUrl: () => mcpUrls.agentConfig,
    aiAdvisor,
    nodeGateway,
  });
  reconcileAgent.fn = reconcileAgentImpl;

  const {
    workspaceSvc,
    checkoutOf,
    peekWorkspaceFor,
    workspaceForRun,
    modelCostsSnapshot,
    budgetGate,
    memoryRecall,
  } = wireWorkspaceAndRecall({
    config,
    db,
    ulid,
    agentSvc,
    convPort,
    agentRunPort,
    requirementSvc,
    settingsSvc,
    codingAgentCatalog,
    getProjectSvc: () => projectSvc,
  });

  const { browserWsBase, ahpHost, chatWriter } = wireAhp({
    config,
    agentSvc,
    harnessCatalog,
    convPort,
    agentRunPort,
    artifactService,
    opsStore: services.opsStore,
    peekWorkspaceFor,
  });
  hubAhpHandler = ahpHost.openTunnelConnection;

  // ─── 5. Agent Runs, Conversations, Product Tools & Execution ─
  const agentRunService = wireAgentRunService({
    config,
    db,
    agentSvc,
    agentRunPort,
    contextSvc,
    ledgerResolver,
    identityStore,
    skillPackPort,
    convPort,
    projectSvc,
    proposalSvc,
    opsStore: services.opsStore,
    ulid,
  });

  // Only genuine mutual cycles remain late-bound: conv ↔ execution ↔ productTools ↔ workflows.
  let agentRunExecutionRef: AgentRunExecutionService | null = null;
  let productToolsRef: ProductToolsService | null = null;
  let workflowToolsRef: NonNullable<ProductToolsServiceDeps["workflows"]> | null = null;
  let evalToolsRef: NonNullable<ProductToolsServiceDeps["evals"]> | null = null;

  const summarizeFromConfig = createConfiguredSummarizer(config.summaryModel, (id) =>
    providerSvc.credentialFor(id),
  );
  const conv = createConversationFeature({
    convPort,
    agentSvc,
    agentRunService,
    configRevisionOf: async (id: string) => {
      try {
        return (await agentSvc.getById(id)).updatedAt;
      } catch {
        return 1;
      }
    },
    summarize: summarizeFromConfig,
    resolveLedgerMessage: (conversationId, ledgerSeq) =>
      ledgerResolver.resolveMessage(conversationId, ledgerSeq),
    dispatchRun: async (runId) => {
      await agentRunExecutionRef?.dispatch(runId);
    },
    injectSteer: async (branchId, input, opts) => {
      await agentRunExecutionRef?.injectSteer(branchId, input, opts);
    },
    isLive: (runId) => agentRunExecutionRef?.isLive(runId) ?? false,
    isInflight: (runId) => agentRunExecutionRef?.isInflight(runId) ?? false,
    abortStaleRun: async (runId) => {
      await agentRunExecutionRef?.abortStaleRun(runId);
    },
    onContinuityRecorded: (input) => {
      void chatWriter
        .announceContinuity(input)
        .catch((err) =>
          console.error(
            `[bootstrap] continuity announcement failed for ${input.conversationId}:`,
            err,
          ),
        );
    },
    onLedgerMessageAppended: (input) => {
      void chatWriter
        .announceLedgerTurn(input)
        .catch((err) =>
          console.error(
            `[bootstrap] ledger turn announcement failed for ${input.conversationId}:`,
            err,
          ),
        );
    },
    onMessagesUndone: ({ conversationId }) => {
      void chatWriter.announceMessagesUndone(conversationId).catch((err) => {
        console.error(`[ahp] undo announce failed for ${conversationId}:`, err);
      });
    },
    contextService: contextSvc,
    uploadImageAttachment: async ({ conversationId, mediaType, base64 }) => {
      const ext =
        mediaType === "image/jpeg"
          ? "jpg"
          : mediaType === "image/gif"
            ? "gif"
            : mediaType === "image/webp"
              ? "webp"
              : "png";
      const safeConv = conversationId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12) || "chat";
      const uploaded = await artifactService.upload({
        folder: "attachments",
        filename: `${safeConv}-${ulid().slice(-10)}.${ext}`,
        content: base64,
        encoding: "base64",
        source: { conversationId },
      });
      return { url: uploaded.url };
    },
    resolvePatchedSystemPrompt: async (agentId, promptPatch) => {
      const identity = await identityStore.getIdentity(agentId);
      const agentRow = await agentSvc.getById(agentId).catch(() => null);
      const baseSoul = (identity.soul ?? "").trim();
      const mergedSoul = baseSoul ? `${baseSoul}\n\n${promptPatch.trim()}` : promptPatch.trim();
      return (
        buildAgentSystemPrompt(mergedSoul, identity.user, {
          role: agentRow?.config.role ?? null,
        }) ?? mergedSoul
      );
    },
    answerPendingTextAsk: async (conversationId, text) => {
      if (!productToolsRef) return false;
      const ask = await productToolsRef.pendingTextAskForConversation(conversationId);
      if (!ask) {
        void productToolsRef.observeOrphanTextAnswer(conversationId);
        return false;
      }
      return await productToolsRef.resolveAskDurable(ask.runId, ask.callId, {
        answers: [{ id: ask.questionId, selectedValues: [], freeText: text }],
      });
    },
  });

  const { notifyDispatcher, onRequestCreated } = wireRunCoordination({
    agentSvc,
    agentRunPort,
    contextPort,
    convPort,
    convSvc: conv.convSvc,
    roleOfAgent,
    injectSteer: async (branchId, input, opts) => {
      await agentRunExecutionRef?.injectSteer(branchId, input, opts);
    },
  });

  const recallByRun = new Map<string, readonly RecallHit[]>();
  const evalMockAskSessions = new Map<string, EvalMockAskSession>();
  const {
    reminderSvc,
    productTools,
    productToolsTokenRegistry,
    workflowMcpUrl,
    agentConfigMcpUrl,
    closeMcpServers,
  } = await wireProductTools({
    config,
    db,
    ulid,
    settingsSvc,
    opsStore: services.opsStore,
    agentSvc,
    agentRunPort,
    contextPort,
    convPort,
    convSvc: conv.convSvc,
    artifactService,
    requirementSvc,
    wikiSvc,
    proposalSvc,
    projectSvc,
    workspaceSvc,
    checkoutOf,
    chatWriter,
    enabledMcpServers,
    recallByRun,
    notifyDispatcher,
    onRequestCreated,
    injectSteer: async (branchId, input, opts) => {
      await agentRunExecutionRef?.injectSteer(branchId, input, opts);
    },
    getAgentRunExecution: () => agentRunExecutionRef,
    getWorkflowTools: () => workflowToolsRef,
    getEvalTools: () => evalToolsRef,
    runDiagnose: async ({ runId, windowHours }) => {
      if (runId) {
        return opsSvc.diagnoseRun(runId, { useAi: false });
      }
      const hours = windowHours ?? 24;
      const sinceMs = Date.now() - hours * 3_600_000;
      return opsSvc.telemetryDigest({ sinceMs, scope: "production" });
    },
    listModels: async ({ filter, visionOnly, availableOnly }) => {
      const listing = await codingAgentCatalog.list();
      const needle = filter?.toLowerCase();
      const models = listing.models
        .filter((m) => (availableOnly !== false ? m.available !== false : true))
        .filter((m) => (visionOnly ? m.inputModalities.includes("image") : true))
        .filter((m) =>
          needle
            ? m.id.toLowerCase().includes(needle) || m.displayName.toLowerCase().includes(needle)
            : true,
        )
        .map((m) => ({
          id: m.id,
          displayName: m.displayName,
          available: m.available !== false,
          reasoning: m.reasoning,
          inputModalities: m.inputModalities,
          contextWindow: m.contextWindow,
          cost: m.cost,
        }));
      return { total: models.length, models };
    },
    resolveEvalAskAnswer: ({ conversationId, questions }) => {
      const session = evalMockAskSessions.get(conversationId);
      return session ? resolveEvalMockAsk(session, questions) : null;
    },
  });
  productToolsRef = productTools;
  mcpUrls.workflow = workflowMcpUrl;
  mcpUrls.agentConfig = agentConfigMcpUrl;

  const { agentRunExecution, sandboxProxy } = await wireAgentRunExecution({
    config,
    db,
    ulid,
    settingsSvc,
    opsStore: services.opsStore,
    agentSvc,
    agentRunPort,
    agentRunService,
    contextPort,
    convPort,
    ledgerResolver,
    artifactService,
    requirementSvc,
    workspaceSvc,
    workspaceForRun,
    workspaceLocks,
    budgetGate,
    memoryRecall,
    chatWriter,
    mcpRuntimeStatus,
    prepareMcpBridge,
    productToolsManifest,
    enabledMcpServers,
    omaAcpArgv,
    productTools,
    productToolsTokenRegistry,
    roleOfAgent,
    recallByRun,
    notifyDispatcher,
    onRequestCreated,
    nodeSvc,
    nodeGateway,
  });
  agentRunExecutionRef = agentRunExecution;

  // ─── 6. Coding Terminals, Workflows, Auth & Routes ──────────
  const {
    worktreeOps,
    resolveCodingTarget,
    codingRegistry,
    codingWorkspaceReader,
    restoreCodingTerminals,
  } = wireCodingAndWorktrees({
    config,
    db,
    agentSvc,
    projectPort,
    projectSvc,
    workspaceSvc,
    nodeSvc,
    nodeGateway,
  });

  const {
    workflowExecutionService,
    workflowTriggerScheduler,
    workflowProductTools,
    saveWorkflowDefinition,
    workflowApp,
  } = wireWorkflows({
    config,
    db,
    ulid,
    settingsSvc,
    agentSvc,
    agentRunPort,
    agentRunService,
    agentRunExecution,
    convPort,
    conversationService: conv.convSvc,
    artifactService,
    requirementSvc,
    workspaceSvc,
    projectSvc,
    proposalSvc,
    reminderSvc,
    entityLabels,
  });
  workflowToolsRef = workflowProductTools;

  const { evalSvc } = wireEvals({
    config,
    db,
    ulid,
    agentSvc,
    identityStore,
    agentRunPort,
    convPort,
    convSvc: conv.convSvc,
    workflowExecutionService,
    evalMockAskSessions,
    aiAdvisor,
    proposalSvc,
    requirementSvc,
    skillPackPort,
    listAvailableModels: async () => {
      try {
        const listing = await codingAgentCatalog.list();
        return listing.models.filter((m) => m.available !== false).map((m) => m.id);
      } catch {
        return [];
      }
    },
  });
  evalToolsRef = {
    list: async ({ suiteId, limit }) => {
      if (suiteId) {
        return {
          suiteId,
          runs: evalSvc.listEvalRuns({ suiteId, limit: limit ?? 10 }),
        };
      }
      return { suites: evalSvc.listSuites() };
    },
    inspect: async ({ evalRunId, includeDiagnosis }) => {
      const detail = evalSvc.getEvalRun(evalRunId);
      const diagnosis =
        includeDiagnosis !== false
          ? await evalSvc.diagnoseEvalRun(evalRunId, { useAi: false })
          : undefined;
      return { ...detail, ...(diagnosis ? { diagnosis } : {}) };
    },
    run: async (input) =>
      evalSvc.startEvalRun(input.suiteId, {
        label: input.label,
        modelOverride: input.modelOverride,
        promptOverride: input.promptOverride,
        reasoningEffort: input.reasoningEffort,
        rerunFailedFrom: input.rerunFailedFrom,
        caseIds: input.caseIds,
        maxTotalCostUsd: input.maxTotalCostUsd ?? 0.3,
        wait: input.wait !== false,
      }),
    diff: async ({ baselineRunId, candidateRunId }) =>
      evalSvc.diffRuns(baselineRunId, candidateRunId),
    addCase: async ({ runId, suiteId, feedback, input, rubric, caseName }) => {
      if (runId) {
        const draft = await evalSvc.synthesizeCaseFromRun({
          runId,
          feedback,
          suiteId,
          useAi: true,
        });
        const saved = evalSvc.promoteToEvalCase({
          runId,
          suiteId: draft.suiteId,
          suiteName: draft.suiteName,
          caseId: draft.case.id,
          caseName: caseName ?? draft.case.name,
          tags: draft.case.tags,
          note: feedback,
          input: input ?? draft.case.input,
          rubric,
          graders: rubric ? undefined : draft.case.graders,
          targetAgentId: draft.targetRef,
        });
        return {
          suiteId: saved.suite.id,
          caseId: saved.case.id,
          caseName: saved.case.name,
          rationale: draft.rationale,
          source: draft.source,
          graders: saved.case.graders,
        };
      }
      const targetSuiteId = suiteId ?? "front-desk-routing";
      const saved = evalSvc.promoteToEvalCase({
        suiteId: targetSuiteId,
        caseName,
        note: feedback,
        input,
        rubric: rubric ?? feedback,
      });
      return {
        suiteId: saved.suite.id,
        caseId: saved.case.id,
        caseName: saved.case.name,
        graders: saved.case.graders,
      };
    },
    autoTune: async ({ evalRunId, goal, maxCandidates, maxTotalCostUsd, autoPropose }) =>
      evalSvc.autoTuneEvalRun(evalRunId, {
        goal,
        maxCandidates,
        maxTotalCostUsd: maxTotalCostUsd ?? 0.3,
        autoPropose,
        useAi: true,
      }),
  };

  const { passwordSvc, prepare, start, dispose } = await wireLifecycle({
    config,
    db,
    settingsSvc,
    agentSvc,
    agentRunExecution,
    workflowExecutionService,
    workflowTriggerScheduler,
    reminderSvc,
    artifactService,
    codingRegistry,
    restoreCodingTerminals,
    larkBotRegistry,
    closeMcpServers,
    closeSandboxProxy: async () => {
      managerHubClient?.stop();
      localNodeBridge?.stop();
      nodeGateway.dispose();
      await sandboxProxy?.close();
    },
    disposeSetupManager,
  });

  const featureSet = wireFeatureSet({
    config,
    db,
    ulid,
    agentSvc,
    skillPackSvc,
    reconcileAgent: (id) => reconcileAgent.fn(id),
    identityStore,
    larkBotRegistry,
    getSetupManager,
    larkSurfaceFactsOf,
    projectSvc,
    worktreeOps,
    convSvc: conv.convSvc,
    entityLabels,
    reminderSvc,
    opsSvc,
    opsStore: services.opsStore,
    aiAdvisor,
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
    signPtyTicket: (opts) => managerKeys.signPtyTicket(opts),
    verifyPtyTicket: (token, terminalId) => {
      const res = verifyHubTicket(token, managerKeys.publicKeys());
      if (!res.ok || res.payload.kind !== "pty") return false;
      if (res.payload.terminalId && res.payload.terminalId !== terminalId) return false;
      return true;
    },
  });

  await seedDefaultTeamAndWorkflows({ config, agentSvc, codingAgentCatalog });
  const seededAgents = await agentSvc.list();
  const defaultFront = seededAgents.find((a) => a.config.role !== "worker");
  if (defaultFront) {
    try {
      evalSvc.seedDefaultRoutingSuite(defaultFront.id);
    } catch (err) {
      console.warn("[bootstrap] seed default eval suite failed:", err);
    }
  }

  for (const agent of await agentSvc.list()) {
    try {
      await reconcileAgent.fn(agent.id);
    } catch (err) {
      console.warn(`[bootstrap] startup reconcile failed for ${agent.id}:`, err);
    }
  }

  return {
    featureSet,
    proposalSvc,
    agentRunService,
    agentRunExecution,
    productTools,
    workflowExecutionService,
    bindHubHttpHandler(fn: (req: Request) => Promise<Response> | Response) {
      hubHttpHandler = fn;
    },
    prepare,
    start,
    dispose,
  };
}
