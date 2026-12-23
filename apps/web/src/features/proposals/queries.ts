import { queryOptions } from "@tanstack/react-query";
import { api, type PendingProposalRow, type ProposalKindName } from "@/lib/api";

export const proposalKeys = {
  all: ["proposals"] as const,
  pending: ["proposals", "pending"] as const,
  forConversation: (conversationId: string) =>
    ["proposals", "conversation", conversationId] as const,
};

/** Every proposal still waiting for a decision. */
export function pendingProposalsQuery() {
  return queryOptions({
    queryKey: proposalKeys.pending,
    queryFn: () => api.listPendingProposals(),
  });
}

/** Proposals originated in one conversation (pending + resolved history). */
export function conversationProposalsQuery(conversationId: string) {
  return queryOptions({
    queryKey: proposalKeys.forConversation(conversationId),
    queryFn: () => api.listConversationProposals(conversationId),
    enabled: conversationId.trim() !== "",
  });
}

/** The kinds in the order the inbox lists them. */
export const PROPOSAL_KINDS: readonly ProposalKindName[] = [
  "agent_config",
  "workflow_definition",
  "project_creation",
  "project_update",
  "skill_evolve",
];

export const PROPOSAL_KIND_LABELS: Record<ProposalKindName, string> = {
  agent_config: "Agent config",
  workflow_definition: "Workflow definition",
  project_creation: "New project",
  project_update: "Project change",
  skill_evolve: "Skill auto-evolve",
};

/** The editor that owns a proposal's target. An `agent_config` proposal is reviewed in the
 *  agent's editor. A `workflow_definition` proposal can be verified and adopted directly in the
 *  inbox (ADR 0084) OR opened in the workflow editor as an unsaved draft. */
export function owningEditorHref(
  proposal: Pick<PendingProposalRow, "kind" | "targetId">,
): string | null {
  if (proposal.kind === "agent_config") return `/team/${proposal.targetId}/edit`;
  if (proposal.kind === "workflow_definition") return `/workflows/${proposal.targetId}?edit=1`;
  return null;
}

/** Whether adopting the proposal here applies it at once. All four kinds
 *  (new/updated member, workflow definition, project create/update) now apply
 *  directly on the server, while agent & workflow editors stay available for
 *  deeper customization. */
export function appliesFromInbox(
  _proposal: Pick<PendingProposalRow, "kind" | "targetId">,
): boolean {
  return true;
}

/** The page where the proposal's kind of resource lives, for looking at what it would change. */
export function resourcePageHref(kind: ProposalKindName): string | null {
  if (kind === "project_creation") return "/team/projects";
  if (kind === "project_update") return "/team/projects";
  return null;
}
