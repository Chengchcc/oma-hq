import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { identityTextOf } from "../features/agent/agent-identity.js";
import type { AgentService } from "../features/agent/service.js";
import type { AgentRun } from "../features/agent-run/domain.js";
import type { BackendRunOutcome } from "../features/agent-run/protocol/index.js";
import {
  contentVersion,
  skillInputCause,
  skillSpanRecords,
} from "../features/runtime-ops/era-spans.js";
import type { RuntimeOpsStore } from "../features/runtime-ops/store.js";

/** ADR 0087: the two live-only ERA span facts.
 *
 *  - `span_meta` (before spawn): the persona version, i.e. a hash of the
 *    agent's SOUL.md identity only (or the eval run's `prompt_override` when
 *    an eval A/B trial overrides the persona). USER.md, the front-desk
 *    discipline and the model are deliberately left out so a platform rule
 *    change never looks like a persona change; the model rides the agent span
 *    on its own.
 *  - `skill_span` (at settle): per skill load, its resolved name, id, version,
 *    source, trigger, load ok flag and any subfiles read. Timing and nesting
 *    are projected on read. */
export function createEraSpanRecorders(deps: {
  db: Database;
  dataDir: string;
  agentSvc: Pick<AgentService, "getById">;
  opsStore: Pick<RuntimeOpsStore, "appendRunEvent">;
  nodeSvc?: {
    getNode(nodeId: string): { nodeId: string; name: string; kind: string; os: string } | null;
  };
}) {
  const seededAgents = (): Set<string> => {
    try {
      const marker = join(deps.dataDir, ".agent-seed.json");
      if (!existsSync(marker)) return new Set();
      const parsed = JSON.parse(readFileSync(marker, "utf8")) as { seeded?: string[] };
      return new Set(parsed.seeded ?? []);
    } catch {
      return new Set();
    }
  };

  const evalPromptOverride = (authorization: string | null): string | null => {
    if (!authorization?.startsWith("eval:")) return null;
    const evalRunId = authorization.slice("eval:".length);
    if (!evalRunId) return null;
    try {
      const row = deps.db
        .query("SELECT prompt_override AS promptOverride FROM eval_run WHERE eval_run_id = ?")
        .get(evalRunId) as { promptOverride: string | null } | null;
      const text = row?.promptOverride?.trim();
      return text ? text : null;
    } catch {
      return null;
    }
  };

  const isWorkflowNodeRun = (runId: string): boolean =>
    deps.db.query("SELECT 1 FROM workflow_node_run WHERE run_id = ? LIMIT 1").get(runId) !== null;

  return {
    async recordRunSpanMeta(run: AgentRun, resolvedNodeId?: string): Promise<void> {
      const agent = await deps.agentSvc.getById(run.agentId).catch(() => null);
      let persona: string | null = null;
      const override = evalPromptOverride(run.authorization ?? null);
      if (override !== null) {
        persona = identityTextOf(override) ?? override;
      } else if (agent) {
        try {
          persona = identityTextOf(readFileSync(join(agent.workspacePath, "SOUL.md"), "utf8"));
        } catch {
          persona = null;
        }
      }
      const nodeId = resolvedNodeId || agent?.config?.runtime_config?.default_node_id || "local";
      const nodeInfo = deps.nodeSvc?.getNode(nodeId);
      try {
        deps.db.query("UPDATE agent_run SET node_id = ? WHERE run_id = ?").run(nodeId, run.runId);
      } catch {
        // ignore if run not yet visible
      }
      deps.opsStore.appendRunEvent(run.runId, "span_meta", {
        "agent.name": agent?.config.name ?? run.agentId,
        // "none" groups every run of an agent that has no written persona yet.
        "agent.version": persona === null ? "none" : contentVersion(persona),
        "agent.source": seededAgents().has(run.agentId) ? "builtin" : "local",
        "hub.id": hostname(),
        "node.id": nodeId,
        "node.name": nodeInfo?.name ?? nodeId,
        "node.kind": nodeInfo?.kind ?? (nodeId === "local" ? "local" : "remote"),
        "node.os": nodeInfo?.os ?? process.platform,
      });
    },

    async recordSkillSpans(
      run: AgentRun,
      outcome: BackendRunOutcome,
      inputText: string,
    ): Promise<void> {
      const records = skillSpanRecords({
        messages: outcome.messages,
        skillRoots: run.skillRoots ?? [],
        inputText,
        inputCause: skillInputCause({
          authorization: run.authorization ?? null,
          workflowNode: isWorkflowNodeRun(run.runId),
        }),
      });
      for (const record of records) {
        deps.opsStore.appendRunEvent(run.runId, "skill_span", { ...record });
      }
    },
  };
}
