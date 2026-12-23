/** A change an agent proposed but did not make (ADR 0040). An MCP tool cannot apply a config or a
 *  definition rewrite: it proposes one, and the target page adopts it as an unsaved edit the human
 *  commits. The row is what makes the tool's own answer true — the page can be opened later and the
 *  proposal is still there to review. */
/** `project_creation` and `project_update` differ in one thing: the first registers a project the
 *  registry lacks, the second changes the metadata of one that is already registered. */
export type ProposalKind =
  | "agent_config"
  | "workflow_definition"
  | "project_creation"
  | "project_update"
  | "skill_evolve";
export type ProposalStatus = "pending" | "adopted" | "discarded";

export interface PendingProposal {
  id: string;
  kind: ProposalKind;
  targetId: string;
  /** What was proposed, as the tool sent it. Unknown out here on purpose: a page renders what it
   *  recognises, exactly as it does for a saved config or definition. */
  payload: unknown;
  conversationId: string | null;
  createdAt: number;
}

/** A proposal surfaced in its originating conversation (pending or already decided). */
export interface ConversationProposal extends PendingProposal {
  status: ProposalStatus;
  resolvedAt: number | null;
  resolutionSummary: string | null;
}

/** Concrete server-side side effect returned by `applyProposal` on adoption. */
export interface ProposalApplyResult {
  readonly action: "created" | "updated" | "saved";
  readonly resourceKind: "agent" | "project" | "workflow" | "skill";
  readonly resourceId: string;
  readonly label: string;
}

/** The stored shape: the payload is JSON text until the service parses it. */
export interface ProposalRow {
  id: string;
  kind: string;
  targetId: string;
  payload: string;
  status: string;
  conversationId: string | null;
  resolutionSummary: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

const KINDS = [
  "agent_config",
  "workflow_definition",
  "project_creation",
  "project_update",
  "skill_evolve",
] as const satisfies readonly ProposalKind[];

/** A kind that came off the wire. Only the tools write proposals, so an unknown one is a bug or a
 *  hand-edited row: it is refused rather than guessed at. */
export function isProposalKind(value: unknown): value is ProposalKind {
  return typeof value === "string" && (KINDS as readonly string[]).includes(value);
}
