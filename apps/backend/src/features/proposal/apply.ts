/** ADR 0040/0076: a proposal is adopted by APPLYING it.
 *
 *  The durable half was missing: `POST /api/proposal-decisions/:id {"decision":
 *  "adopted"}` marked the row and applied nothing, so the inbox could report a
 *  decision that never reached the agent (measured 2026-11-23: `{"ok":true}` and
 *  the config unchanged). Adoption now means applied, or it is refused and the
 *  row stays pending.
 *
 *  Kinds without a server-side application are refused here rather than marked:
 *  "adopted" must never be a word the deployment cannot stand behind.
 */
import { AGENT_DRAFT_ID } from "@chengchenccc/api-contract";
import { bootstrapLocalRepoIfEmpty, type ProjectDeliveryMode } from "../project/index.js";
import type { ProposalApplyResult, ProposalKind } from "./domain.js";

export interface ApplyDeps {
  /** Create a brand-new agent from an `agent_config` draft (`targetId === "new"`). */
  createAgent?: (
    input: Record<string, unknown>,
    soul?: string,
  ) => Promise<{ id: string; name: string }>;
  /** Patch an existing agent with the proposed config. Throws on validation. */
  updateAgent: (agentId: string, input: Record<string, unknown>) => Promise<void>;
  /** Optional SOUL.md writer when an `agent_config` proposal includes `soul`. */
  writeAgentSoul?: (agentId: string, soul: string) => Promise<void>;
  /** Register a project and attach it to the named members (one decision). */
  createProject: (input: {
    name: string;
    repoUrl: string;
    defaultBranch?: string;
    deliveryMode?: ProjectDeliveryMode;
    attachTo: readonly string[];
  }) => Promise<string>;
  /** Change the metadata of a registered project. Throws on validation, or when it is gone. */
  updateProject?: (projectId: string, patch: ProjectPatch) => Promise<void>;
  /** The definition a workflow id holds now, or null when it has none. */
  readWorkflowDefinition?: (workflowId: string) => Promise<unknown>;
  /** ADR 0084 D2: adopt a workflow_definition proposal by writing, git-committing,
   *  and resyncing triggers on the backend. */
  saveWorkflowDefinition?: (workflowId: string, definition: unknown) => Promise<void>;
  /** Adopt a `skill_evolve` proposal by writing the improved SKILL.md. */
  adoptSkill?: (skillName: string, content: string) => Promise<void>;
}

export class ProposalNotApplicable extends Error {}

/** The stored payload of an `agent_config` proposal can be either the nested
 *  `agent.yml` shape (`runtime_config`) or the flat shape (`agent_create`,
 *  Auto-Tune, Rewind fork). Mapping both here lets 1-click adoption work
 *  identically for every producer. */
export function agentUpdateFromConfig(payload: Record<string, unknown>): Record<string, unknown> {
  const runtime = (payload.runtime_config ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const put = (key: string, value: unknown): void => {
    if (value !== undefined) out[key] = value;
  };
  put("name", payload.name);
  put("description", payload.description);
  put("skills", payload.skills);
  put("role", payload.role);
  put("harness", runtime.harness ?? payload.harness);
  put("model", runtime.model ?? payload.model);
  put("reasoningEffort", runtime.reasoning_effort ?? payload.reasoningEffort);
  put("permissionMode", runtime.permission_mode ?? payload.permissionMode);
  put("denyWritePaths", runtime.deny_write_paths);
  put("allowWritePaths", runtime.allow_write_paths);
  put("denyCommands", runtime.deny_commands);
  put("maxSteps", runtime.max_steps === 0 ? undefined : runtime.max_steps);
  put("projects", runtime.projects ?? payload.projects);
  const servers = runtime.mcp_servers;
  if (Array.isArray(servers)) {
    out.mcpServers = servers.map((entry) => {
      const row = entry as { server_id?: unknown; serverId?: unknown; enabled?: unknown };
      return {
        serverId: String(row.serverId ?? row.server_id ?? ""),
        enabled: row.enabled === true,
      };
    });
  }
  return out;
}

export function agentCreateFromConfig(payload: Record<string, unknown>): Record<string, unknown> {
  const fields = agentUpdateFromConfig(payload);
  const name = typeof fields.name === "string" ? fields.name.trim() : "";
  if (name === "") {
    throw new ProposalNotApplicable("the new-member proposal has no name");
  }
  return {
    ...fields,
    name,
    harness: typeof fields.harness === "string" && fields.harness.trim() ? fields.harness : "oma",
  };
}

export async function applyProposal(input: {
  kind: ProposalKind;
  targetId: string;
  payload: unknown;
  deps: ApplyDeps;
}): Promise<ProposalApplyResult> {
  const payload = (input.payload ?? {}) as Record<string, unknown>;
  if (input.kind === "agent_config") {
    const soul = typeof payload.soul === "string" && payload.soul.trim() ? payload.soul : undefined;
    if (input.targetId === AGENT_DRAFT_ID) {
      if (!input.deps.createAgent) {
        throw new ProposalNotApplicable(
          "creating a new member directly from a proposal is not enabled here",
        );
      }
      const created = await input.deps.createAgent(agentCreateFromConfig(payload), soul);
      return {
        action: "created",
        resourceKind: "agent",
        resourceId: created.id,
        label: created.name,
      };
    }
    const patch = agentUpdateFromConfig(payload);
    if (Object.keys(patch).length > 0) {
      await input.deps.updateAgent(input.targetId, patch);
    }
    if (soul !== undefined && input.deps.writeAgentSoul) {
      await input.deps.writeAgentSoul(input.targetId, soul);
    }
    const label =
      typeof payload.name === "string" && payload.name.trim()
        ? payload.name.trim()
        : input.targetId;
    return {
      action: "updated",
      resourceKind: "agent",
      resourceId: input.targetId,
      label,
    };
  }
  if (input.kind === "project_creation") {
    const name = typeof payload.name === "string" ? payload.name : "";
    const repoUrl = typeof payload.repoUrl === "string" ? payload.repoUrl : "";
    if (name === "" || repoUrl === "") {
      throw new ProposalNotApplicable("the proposal names no project or repository");
    }
    const attachTo = Array.isArray(payload.attachTo)
      ? payload.attachTo.filter((item): item is string => typeof item === "string")
      : [];
    const defaultBranch =
      typeof payload.defaultBranch === "string" ? payload.defaultBranch : undefined;
    const deliveryMode: ProjectDeliveryMode | undefined =
      payload.deliveryMode === "trunk" || payload.deliveryMode === "branch"
        ? payload.deliveryMode
        : undefined;
    // Human explicitly approved this project: if it points to a new/empty
    // local `file://` path, initialize a bare initial commit so the very first
    // worker dispatch does not deadlock on `git clone --mirror` exit 128.
    await bootstrapLocalRepoIfEmpty(repoUrl);
    const projectId = await input.deps.createProject({
      name,
      repoUrl,
      attachTo,
      ...(defaultBranch !== undefined ? { defaultBranch } : {}),
      ...(deliveryMode !== undefined ? { deliveryMode } : {}),
    });
    return {
      action: "created",
      resourceKind: "project",
      resourceId: projectId,
      label: name,
    };
  }
  if (input.kind === "project_update") {
    if (!input.deps.updateProject) {
      throw new ProposalNotApplicable("project changes cannot be applied here");
    }
    const patch = projectPatchFrom(payload);
    await input.deps.updateProject(input.targetId, patch);
    return {
      action: "updated",
      resourceKind: "project",
      resourceId: input.targetId,
      label: patch.name ?? input.targetId,
    };
  }
  if (input.kind === "skill_evolve") {
    const skillName =
      typeof payload.skillName === "string" && payload.skillName.trim()
        ? payload.skillName.trim()
        : input.targetId;
    const content =
      typeof payload.proposedContent === "string" ? payload.proposedContent.trim() : "";
    if (!content) {
      throw new ProposalNotApplicable("skill_evolve proposal has no proposedContent");
    }
    if (!input.deps.adoptSkill) {
      throw new ProposalNotApplicable("skill adoption is not wired");
    }
    try {
      await input.deps.adoptSkill(skillName, content);
      return {
        action: "updated",
        resourceKind: "skill",
        resourceId: skillName,
        label: skillName,
      };
    } catch (err) {
      throw new ProposalNotApplicable(err instanceof Error ? err.message : String(err));
    }
  }

  // workflow_definition (ADR 0084 D2): unwrap envelope `{ definition, ... }` or
  // accept bare WorkflowDefinition. When saveWorkflowDefinition is wired, adopting
  // persists + git-commits + resyncs triggers directly; otherwise fall back to
  // verifying the editor already saved the identical JSON.
  const definition =
    typeof payload.definition === "object" && payload.definition !== null
      ? payload.definition
      : payload;
  if (input.deps.saveWorkflowDefinition) {
    try {
      await input.deps.saveWorkflowDefinition(input.targetId, definition);
      return {
        action: "saved",
        resourceKind: "workflow",
        resourceId: input.targetId,
        label: input.targetId,
      };
    } catch (err) {
      throw new ProposalNotApplicable(err instanceof Error ? err.message : String(err));
    }
  }
  if (!input.deps.readWorkflowDefinition) {
    throw new ProposalNotApplicable("workflow changes cannot be recorded here");
  }
  const saved = await input.deps.readWorkflowDefinition(input.targetId);
  if (saved === null || !sameJson(saved, definition)) {
    throw new ProposalNotApplicable(
      "the saved definition is not this proposal; save it in the workflow editor first, or discard the proposal",
    );
  }
  return {
    action: "saved",
    resourceKind: "workflow",
    resourceId: input.targetId,
    label: input.targetId,
  };
}

/** Whether two JSON values are the same document, whatever the key order. */
export function sameJson(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

function stableJson(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>).sort(([x], [y]) =>
      x < y ? -1 : x > y ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The metadata a project proposal can change. */
export interface ProjectPatch {
  name?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  deliveryMode?: ProjectDeliveryMode;
}

/** The changes a `project_update` payload names. A field it does not name is left alone; an
 *  empty repository or branch means "clear it". */
export function projectPatchFrom(payload: Record<string, unknown>): ProjectPatch {
  const patch: ProjectPatch = {};
  if (typeof payload.name === "string") patch.name = payload.name;
  if (typeof payload.repoUrl === "string") {
    patch.repoUrl = payload.repoUrl === "" ? null : payload.repoUrl;
  }
  if (typeof payload.defaultBranch === "string") {
    patch.defaultBranch = payload.defaultBranch === "" ? null : payload.defaultBranch;
  }
  if (payload.deliveryMode === "branch" || payload.deliveryMode === "trunk") {
    patch.deliveryMode = payload.deliveryMode;
  }
  return patch;
}

const PROJECT_STRING_FIELDS = ["name", "repoUrl", "defaultBranch", "deliveryMode"] as const;

/** What an adoption applies: the stored payload, or — for a project — the values the human
 *  reviewed in a form before saving. Only the fields the kind can carry come from the override,
 *  and never the target. */
export function reviewedPayload(kind: ProposalKind, stored: unknown, override: unknown): unknown {
  const isProject = kind === "project_creation" || kind === "project_update";
  if (override === undefined || !isProject) return stored;
  const base = objectOf(stored);
  const extra = objectOf(override);
  const out: Record<string, unknown> = { ...base };
  for (const key of PROJECT_STRING_FIELDS) {
    if (typeof extra[key] === "string") out[key] = extra[key];
  }
  if (Array.isArray(extra.attachTo)) out.attachTo = stringsOf(extra.attachTo);
  return out;
}

function objectOf(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) return {};
  return value as Record<string, unknown>;
}

function stringsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item !== "");
}
