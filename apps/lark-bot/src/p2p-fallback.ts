import type { ChatState } from "@microsoft/agent-host-protocol";
import { z } from "zod";
import type { ConversationNotifyMode } from "./attention-policy.js";
import type { LarkProposalItem } from "./run-card/proposal-card.js";

/**
 * Unified attention & P2P fallback sync for Lark Bot.
 *
 * Replaces per-conversation streaming-frame proposal polling with ONE global
 * `GET /api/attention` poll (plus a zero-I/O tool-completion fast-path):
 * 1. Pending human approvals / asks (`awaitingYou`) on unbound conversations
 *    owned by this agent (or `origin === "workflow"` worker children for the
 *    front desk) immediately open an interactive Approval/Ask card in the
 *    default P2P DM.
 * 2. Pending configuration proposals (`pendingProposals`) route to the bound
 *    Lark chat if bound, or fall back to the default P2P DM when unbound;
 *    resolved proposals (`recentProposalDecisions`) update open Lark cards
 *    in-place so Web approvals stay in sync with zero per-conversation polling.
 * 3. Recent unbound top-level Web conversations of this agent get a quiet-mode
 *    P2P AHP watcher (`skipInitialHistory: true`) so asks, approvals, and
 *    terminal `result:*` summaries land in P2P while ordinary chat stays quiet.
 */

const MAX_EPHEMERAL_P2P_CONVS = 10;
const CONVERSATION_FETCH_LIMIT = 200;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_SEEN_PROPOSAL_TOOL_CALLS = 500;

/** MCP tools that file a pending proposal (`agent_config`, `workflow_definition`,
 *  `project_creation`, `project_update`). Used purely as a zero-I/O latency
 *  fast-path so newly created proposals trigger an immediate attention sync
 *  instead of waiting for the 15s tick. */
const PROPOSAL_TOOL_RE = /(?:^|__)(?:agent_create|agent_write|workflow_write|project_propose)$/;

const AttentionProposalSchema = z.object({
  id: z.string(),
  kind: z.enum(["agent_config", "workflow_definition", "project_creation", "project_update"]),
  targetId: z.string(),
  payload: z.unknown(),
  status: z.enum(["pending", "adopted", "discarded"]),
  conversationId: z.string().nullable(),
  agentId: z.string().nullable().optional(),
  createdAt: z.number(),
  resolvedAt: z.number().nullable(),
  resolutionSummary: z.string().nullable(),
});

export interface AttentionProposalItem extends LarkProposalItem {
  readonly agentId: string | null;
}

const AttentionResponseSchema = z.object({
  awaitingYou: z
    .array(
      z.object({
        actionId: z.string(),
        runId: z.string(),
        kind: z.string(),
        conversationId: z.string(),
        agentId: z.string(),
        runStatus: z.string().optional(),
        origin: z.string().nullable().optional(),
        parentConversationId: z.string().nullable().optional(),
      }),
    )
    .optional(),
  pendingProposals: z.array(AttentionProposalSchema).optional(),
  recentProposalDecisions: z.array(AttentionProposalSchema).optional(),
});

const ConversationListSchema = z.array(
  z.object({
    conversationId: z.string(),
    agentId: z.string().nullable().optional(),
    parentConversationId: z.string().nullable().optional(),
    origin: z.string().nullable().optional(),
    createdAt: z.number().optional(),
    lastActivityAt: z.number().nullable().optional(),
  }),
);

/** Pure, zero-I/O check run inside `onChatState`: returns `true` iff `chat.activeTurn`
 *  contains a newly completed proposal-producing tool call not yet recorded in `seen`. */
export function hasNewCompletedProposalTool(chat: ChatState, seen: Set<string>): boolean {
  const parts = chat.activeTurn?.responseParts;
  if (!parts || parts.length === 0) return false;
  let foundNew = false;
  for (const part of parts) {
    if (part.kind !== "toolCall") continue;
    const tc = part.toolCall;
    if (tc?.status !== "completed") continue;
    if (!PROPOSAL_TOOL_RE.test(tc.toolName)) continue;
    if (seen.has(tc.toolCallId)) continue;
    if (seen.size >= MAX_SEEN_PROPOSAL_TOOL_CALLS) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    seen.add(tc.toolCallId);
    foundNew = true;
  }
  return foundNew;
}

export interface P2pFallbackDeps {
  readonly backendUrl: string;
  readonly backendAuthToken: string | null;
  readonly selfAgentId: string;
  /** Front-desk bot also catches unbound `origin: "workflow"` (and legacy
   *  `workflow:*`) worker approvals so workflow child sessions never stall
   *  silently without a Lark bot. */
  readonly isFrontDesk: boolean;
  readonly getDefaultP2pChatId: () => string | null;
  /** True when the conversation already has a durable group/p2p binding. */
  readonly isConversationBound: (conversationId: string) => boolean;
  /** Resolve the bound Lark chat id for a conversation (null if unbound). */
  readonly getBoundChatId?: (conversationId: string) => string | null;
  /** Session-level attention mode; `off` (written by `/unbind`) excludes the
   *  conversation from every P2P fallback surface. */
  readonly getConversationNotifyMode?: (conversationId: string) => ConversationNotifyMode;
  /** True when a run card is already active or persisted for `runId`. */
  readonly hasRunCard: (runId: string) => boolean;
  readonly ensureP2pWatcher: (conversationId: string, p2pChatId: string) => void;
  readonly startRunCard: (runId: string, conversationId: string, p2pChatId: string) => void;
  /** Send a new pending proposal card (when `targetChatId` is non-null) or
   *  update an existing open Lark proposal card in-place when resolved on Web. */
  readonly reconcileProposalCard?: (
    proposal: AttentionProposalItem,
    targetChatId: string | null,
  ) => Promise<"sent" | "updated" | "noop">;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (msg: string) => void;
}

export interface P2pFallbackSyncResult {
  readonly p2pChatId: string | null;
  readonly attentionCardsStarted: number;
  readonly unboundWatchersEnsured: number;
  readonly proposalsSent: number;
  readonly proposalsUpdated: number;
  /** Ephemeral watcher conversations desired by this sync (awaitingYou +
   *  recent unbound Web top-10). The caller closes every ephemeral watcher
   *  outside this set. */
  readonly ephemeralConversationIds: readonly string[];
  /** False when a fetch failed or a payload shape mismatched, so the desired
   *  set is partial and must not be used to reclaim watchers. */
  readonly ephemeralDesiredComplete: boolean;
}

/** Close ephemeral watchers whose conversation is no longer in `desired`.
 *  Returns how many were closed; durable watchers are never passed here. */
export function closeStaleEphemeralWatchers(
  activeEphemeralIds: Iterable<string>,
  desiredConversationIds: ReadonlySet<string>,
  closeWatcher: (conversationId: string) => void,
): number {
  let closed = 0;
  for (const conversationId of [...activeEphemeralIds]) {
    if (desiredConversationIds.has(conversationId)) continue;
    closeWatcher(conversationId);
    closed += 1;
  }
  return closed;
}

function resolveProposalTargetChat(
  proposal: AttentionProposalItem,
  deps: P2pFallbackDeps,
  p2pChatId: string | null,
): string | null {
  if (
    proposal.conversationId &&
    deps.getConversationNotifyMode?.(proposal.conversationId) === "off"
  ) {
    return null;
  }
  if (proposal.conversationId) {
    const boundChat = deps.getBoundChatId?.(proposal.conversationId) ?? null;
    if (boundChat) return boundChat;
    if (deps.isConversationBound(proposal.conversationId)) return null;
  }
  if (!p2pChatId) return null;
  const ownedBySelf = proposal.agentId === deps.selfAgentId;
  const unownedForFrontDesk = deps.isFrontDesk && proposal.agentId === null;
  return ownedBySelf || unownedForFrontDesk ? p2pChatId : null;
}

export async function syncUnboundConversationsToP2p(
  deps: P2pFallbackDeps,
): Promise<P2pFallbackSyncResult> {
  const p2pChatId = deps.getDefaultP2pChatId();
  if (!p2pChatId && !deps.reconcileProposalCard) {
    return {
      p2pChatId: null,
      attentionCardsStarted: 0,
      unboundWatchersEnsured: 0,
      proposalsSent: 0,
      proposalsUpdated: 0,
      ephemeralConversationIds: [],
      ephemeralDesiredComplete: false,
    };
  }

  const doFetch = deps.fetchImpl ?? fetch;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (deps.backendAuthToken) headers["x-auth-token"] = deps.backendAuthToken;

  let attentionCardsStarted = 0;
  let unboundWatchersEnsured = 0;
  let proposalsSent = 0;
  let proposalsUpdated = 0;
  // Without a recipient we never observe the full desired set (the owner
  // lookup may also have failed), so the caller must keep existing watchers.
  let ephemeralDesiredComplete = p2pChatId !== null;
  const desiredEphemeral = new Set<string>();
  const ensureEphemeral = (conversationId: string, chatId: string) => {
    deps.ensureP2pWatcher(conversationId, chatId);
    desiredEphemeral.add(conversationId);
    unboundWatchersEnsured += 1;
  };

  // 1. Unified global attention pass: unbound approvals/asks + proposals (bound & unbound)
  try {
    const res = await doFetch(`${deps.backendUrl}/api/attention`, {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.ok) {
      const parsed = AttentionResponseSchema.safeParse(await res.json().catch(() => null));
      if (!parsed.success) {
        ephemeralDesiredComplete = false;
        deps.log?.(`[lark-bot] p2p attention payload shape mismatch: ${parsed.error.message}`);
      } else {
        if (p2pChatId) {
          for (const item of parsed.data.awaitingYou ?? []) {
            if (deps.isConversationBound(item.conversationId)) continue;
            if (deps.getConversationNotifyMode?.(item.conversationId) === "off") continue;
            const ownedBySelf = item.agentId === deps.selfAgentId;
            const isWorkflowChild =
              item.origin === "workflow" || item.conversationId.startsWith("workflow:");
            const workflowChildForFrontDesk = deps.isFrontDesk && isWorkflowChild;
            if (!ownedBySelf && !workflowChildForFrontDesk) continue;

            ensureEphemeral(item.conversationId, p2pChatId);
            if (!deps.hasRunCard(item.runId)) {
              deps.startRunCard(item.runId, item.conversationId, p2pChatId);
              attentionCardsStarted += 1;
            }
          }
        }

        if (deps.reconcileProposalCard) {
          for (const raw of parsed.data.pendingProposals ?? []) {
            const item: AttentionProposalItem = { ...raw, agentId: raw.agentId ?? null };
            const targetChatId = resolveProposalTargetChat(item, deps, p2pChatId);
            if (!targetChatId) continue;
            const outcome = await deps
              .reconcileProposalCard(item, targetChatId)
              .catch(() => "noop");
            if (outcome === "sent") proposalsSent += 1;
            else if (outcome === "updated") proposalsUpdated += 1;
          }
          for (const raw of parsed.data.recentProposalDecisions ?? []) {
            const item: AttentionProposalItem = { ...raw, agentId: raw.agentId ?? null };
            const outcome = await deps.reconcileProposalCard(item, null).catch(() => "noop");
            if (outcome === "updated") proposalsUpdated += 1;
          }
        }
      }
    } else {
      ephemeralDesiredComplete = false;
    }
  } catch (err) {
    ephemeralDesiredComplete = false;
    deps.log?.(
      `[lark-bot] p2p attention sync failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // 2. Recent unbound top-level Web conversations of this agent -> quiet P2P rail
  //    (skip eval & background workflow runs here — active workflow approvals/asks
  //    are already caught by step 1 above so cron runs never crowd out Web chats)
  if (p2pChatId) {
    try {
      const res = await doFetch(
        `${deps.backendUrl}/api/conversations?agentId=${encodeURIComponent(deps.selfAgentId)}&limit=${CONVERSATION_FETCH_LIMIT}`,
        {
          headers,
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        },
      );
      if (res.ok) {
        const parsed = ConversationListSchema.safeParse(await res.json().catch(() => null));
        if (!parsed.success) {
          ephemeralDesiredComplete = false;
          deps.log?.(
            `[lark-bot] p2p conversations payload shape mismatch: ${parsed.error.message}`,
          );
        } else {
          const activityAt = (conv: {
            lastActivityAt?: number | null;
            createdAt?: number;
          }): number => conv.lastActivityAt ?? conv.createdAt ?? 0;
          const candidates = parsed.data
            .filter((conv) => {
              if (conv.parentConversationId) return false;
              if (
                conv.origin === "eval" ||
                conv.origin === "workflow" ||
                conv.conversationId.startsWith("workflow:")
              ) {
                return false;
              }
              if (deps.isConversationBound(conv.conversationId)) return false;
              if (deps.getConversationNotifyMode?.(conv.conversationId) === "off") return false;
              return true;
            })
            .sort((a, b) => activityAt(b) - activityAt(a));
          for (const conv of candidates.slice(0, MAX_EPHEMERAL_P2P_CONVS)) {
            ensureEphemeral(conv.conversationId, p2pChatId);
          }
        }
      } else {
        ephemeralDesiredComplete = false;
      }
    } catch (err) {
      ephemeralDesiredComplete = false;
      deps.log?.(
        `[lark-bot] p2p unbound conversation sync failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    p2pChatId,
    attentionCardsStarted,
    unboundWatchersEnsured,
    proposalsSent,
    proposalsUpdated,
    ephemeralConversationIds: [...desiredEphemeral],
    ephemeralDesiredComplete,
  };
}
