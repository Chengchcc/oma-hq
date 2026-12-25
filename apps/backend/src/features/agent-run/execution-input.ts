import type { ContentBlock, Message } from "@chengchenccc/message";
import { PRODUCT_CONSENTED_MCP_TOOLS, PRODUCT_MCP_EXPANDABLE_VARS } from "../agent/index.js";
import type { AgentRun, BranchInput } from "./domain.js";
import type {
  BackendRunInput,
  ProjectedHistoryItem,
  ResumeDecision,
  WorkspaceBinding,
} from "./protocol/index.js";

/** The final answer of a canonical run sequence (ADR 0017): the last
 *  assistant message carrying text. Used for mention cascade and surface
 *  display; returns undefined when the run produced no final text. */
export function finalAnswerMessage(messages: readonly Message[] | undefined): Message | undefined {
  return [...(messages ?? [])]
    .reverse()
    .find((m) => m.role === "assistant" && (m.text?.trim() ?? "") !== "");
}

/** Normalized events worth persisting for telemetry. Text/thinking deltas
 *  are transient and large; usage lives on agent_run.terminal_result.
 *
 *  HITL (approval_request / ask_requested) belongs here: a parked run is
 *  otherwise invisible in the event log, so "no rows" reads like "no events"
 *  while the run sits waiting for a human (diagnosed the hard way,
 *  2026-09-28: a parked run looked eventless). The payload is the same
 *  record the pending_action row already stores. */
export const TELEMETRY_EVENT_TYPES = new Set([
  "status",
  "native_tool_started",
  "native_tool_completed",
  "approval_requested",
  "ask_requested",
  "delegation_batch_started",
  "delegation_agent_started",
  "delegation_agent_completed",
  "delegation_batch_completed",
  "backend.acp.job_state",
]);

function renderBlock(b: ContentBlock, depth = 0): string {
  const pad = "  ".repeat(depth);
  if (b.type === "text") return `${pad}${b.text}`;
  if (b.type === "tool_use") {
    return `${pad}[tool ${b.name}] ${JSON.stringify(b.input ?? {}).slice(0, 400)}`;
  }
  if (b.type === "tool_result") {
    const body = b.content.length > 4000 ? `${b.content.slice(0, 4000)}… [truncated]` : b.content;
    return `${pad}[${b.is_error ? "tool error" : "tool result"}] ${body}`;
  }
  return `${pad}[${b.type}]`;
}

function renderHistoryBridge(history: readonly ProjectedHistoryItem[]): string {
  return history
    .map((h) => {
      const who = h.message.role === "user" ? "User" : "Assistant";
      const body =
        h.message.text && h.message.text.trim() !== ""
          ? h.message.text
          : Array.isArray(h.message.blocks)
            ? h.message.blocks
                .map((b) => renderBlock(b))
                .filter(Boolean)
                .join("\n")
            : "";
      return `${who}: ${body}`;
    })
    .join("\n\n");
}

function renderTodoSection(todoSnapshot: string | null): string | null {
  if (!todoSnapshot) return null;
  try {
    const items = JSON.parse(todoSnapshot) as readonly {
      id: string;
      text: string;
      status: string;
    }[];
    if (items.length === 0) return null;
    const marks = { pending: "- [ ]", in_progress: "- [~]", done: "- [x]" };
    return `## Current Tasks\n${items
      .map((t) => {
        const mark = marks[t.status as keyof typeof marks] ?? "- [ ]";
        return `${mark} ${t.text} (id: ${t.id})`;
      })
      .join("\n")}`;
  } catch {
    return null;
  }
}

/** Assemble the BackendRunInput for a run's single input. The run's
 *  systemPrompt + skillRoots are the frozen snapshot persisted at Run
 *  creation - never re-resolved at dispatch (recovery reuses them); they
 *  stay in the contract as the run-scoped override channel (ADR 0020).
 *  The Product Context (identity + current task list) rides the same
 *  prompt so CLI backends carry their run identity into product tools. */
export function buildRunInput(
  run: AgentRun,
  history: readonly ProjectedHistoryItem[],
  input: BranchInput,
  workspace: WorkspaceBinding,
  cliSessionRef: string | undefined,
  lastTodo: string | null,
  productToolsToken: string,
  /** ADR 0038: present only on a resume dispatch — decisions that complete
   * the interrupted turn child-side. */
  resume?: { readonly decisions: readonly ResumeDecision[] },
  /** ADR 0055: the recalled block for the message this run answers. Frozen
   *  with the run's system prompt, so a continuation carries the same reading
   *  of "那个". Empty = nothing to recall. */
  recallBlock?: string,
  /** Secret env values + expandable var names extracted from user MCP servers
   *  when rewriting `.mcp.json` before spawn. */
  mcpBridge?: {
    readonly env?: Readonly<Record<string, string>>;
    readonly expandableVars?: readonly string[];
    readonly remoteMcpServers?: Readonly<Record<string, Record<string, unknown>>>;
  },
  /** ADR 0088: target execution node id (omitted or "local" = local hub host). */
  nodeId?: string,
  /** ADR 0089 D6: remote Node-local materialized skillRoots overriding Hub paths on wire. */
  skillRootsOverride?: readonly string[],
): BackendRunInput {
  const inputText = input.message.text ?? "";
  // `enqueueAndAcquire` ingests the just-posted user message into the branch's
  // ledger refs before `projectHistory` runs. Drop that trailing duplicate when
  // bridging a fresh `session/new` so the current prompt is not sent twice.
  const priorHistory = (() => {
    const last = history[history.length - 1];
    if (last?.message.role !== "user") return history;
    const sameId = Boolean(input.message.id) && last.message.id === input.message.id;
    const sameText =
      inputText.trim() !== "" && (last.message.text ?? "").trim() === inputText.trim();
    return sameId || sameText ? history.slice(0, -1) : history;
  })();
  const bridge = !cliSessionRef && priorHistory.length > 0 ? renderHistoryBridge(priorHistory) : "";
  const runSnapshot: {
    runId: string;
    model: typeof run.modelRef;
    configRevision: number;
    permissionMode?: "ask" | "auto" | "deny" | "yolo";
    /** Frozen write-path policy (allow-rules); the ACP child turns it into
     *  OMA_DENY_WRITE_PATHS / OMA_ALLOW_WRITE_PATHS. */
    toolPolicy?: {
      deny: string[];
      allow: string[];
      denyCommands?: string[];
      disabledTools?: string[];
    };
    systemPrompt?: string;
    skillRoots?: readonly string[];
    cliSessionRef?: string;
  } = {
    runId: run.runId,
    model: run.modelRef,
    configRevision: run.configRevision,
  };

  // Product tools are authenticated by the run's bearer token (minted at
  // dispatch, revoked at settle) — the MCP layer takes the run from the token
  // and ignores any `identity` argument. Keep `systemPrompt` strictly static
  // across consecutive runs on the same branch so provider KV caches hit on
  // Turn 0; per-run volatile context (current todo snapshot, recall hits)
  // rides in the trailing user turn instead of mutating message #0.
  const productContext = [
    "## Product Context",
    "Your conversation identity (reference only — product tools read it from the",
    "session token, never from your arguments):",
    `- conversationId: ${run.conversationId}`,
    `- agentId: ${run.agentId}`,
    `- branchId: ${run.branchId}`,
  ].join("\n");
  if (run.systemPrompt) {
    runSnapshot.systemPrompt = `${run.systemPrompt}\n\n${productContext}`;
  } else {
    runSnapshot.systemPrompt = productContext;
  }
  const effectiveSkillRoots = skillRootsOverride ?? run.skillRoots;
  if (effectiveSkillRoots && effectiveSkillRoots.length > 0) {
    runSnapshot.skillRoots = effectiveSkillRoots;
  }
  if (run.toolPolicy) runSnapshot.toolPolicy = run.toolPolicy;
  if (cliSessionRef) runSnapshot.cliSessionRef = cliSessionRef;
  if (run.permissionMode) {
    runSnapshot.permissionMode = run.permissionMode as "ask" | "auto" | "deny" | "yolo";
  }
  const todoSection = renderTodoSection(lastTodo);
  const turnContextParts = [
    ...(todoSection ? [todoSection] : []),
    ...(recallBlock && recallBlock.trim() !== "" ? [recallBlock.trim()] : []),
  ];
  const turnContext =
    turnContextParts.length > 0
      ? `<turn_context>\n${turnContextParts.join("\n\n")}\n</turn_context>`
      : "";
  const decoratedText = [bridge, inputText, turnContext].filter(Boolean).join("\n\n");
  const decoratedMessage =
    bridge || turnContext ? { ...input.message, text: decoratedText } : input.message;
  return {
    input: {
      inputId: input.inputId,
      message: decoratedMessage,
    },
    run: runSnapshot,
    workspace,
    productToolsToken,
    mcpExpandableVars: mcpBridge?.expandableVars?.length
      ? [...PRODUCT_MCP_EXPANDABLE_VARS, ...mcpBridge.expandableVars]
      : PRODUCT_MCP_EXPANDABLE_VARS,
    ...(mcpBridge?.env && Object.keys(mcpBridge.env).length > 0 ? { mcpEnv: mcpBridge.env } : {}),
    ...(mcpBridge?.remoteMcpServers && Object.keys(mcpBridge.remoteMcpServers).length > 0
      ? { remoteMcpServers: mcpBridge.remoteMcpServers }
      : {}),
    consentedMcpTools: PRODUCT_CONSENTED_MCP_TOOLS,
    metadata: {
      conversationId: run.conversationId,
      agentId: run.agentId,
      branchId: run.branchId,
    },
    // ADR 0038: present only on a resume dispatch.
    ...(resume ? { resume } : {}),
    ...(nodeId ? { nodeId } : {}),
  };
}
