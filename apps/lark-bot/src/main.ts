import { unlinkSync } from "node:fs";
import type { CommentFileType } from "@larksuite/channel";
import {
  type CardActionResponse,
  createLarkChannel,
  type CardActionEvent as SdkCardActionEvent,
} from "@larksuite/channel";
import type { ChatState } from "@microsoft/agent-host-protocol";
import { z } from "zod";
import {
  ownerDecidedText,
  ownerNoticeText,
  parseOwnerCommand,
  requesterApprovedText,
  requesterDeniedText,
  requesterPendingText,
} from "./access-requests.js";
import type { WatcherHandle } from "./ahp-watcher.js";
import { watchConversationOverAhp } from "./ahp-watcher.js";
import { parseArgs } from "./args.js";
import { shouldStartCrossSurfaceCard } from "./attention-policy.js";
import {
  chatHasConversations,
  countPendingDeliveries,
  decideAccessRequest,
  ensureTopicRoot,
  findConversationByComment,
  findConversationByTopicKey,
  getAccessRequest,
  getCommentBinding,
  getCommentSubscription,
  getConversationBinding,
  getConversationNotifyMode,
  getDefaultP2pChatIdForOwners,
  getInputCard,
  getProposalCardByProposalId,
  getRunCard,
  insertRunCard,
  isApprovedAccessRequester,
  listBoundChats,
  listConversationBindings,
  listNonTerminalRunCards,
  newestConversationForChat,
  pruneFlatChatBindings,
  putCommentSubscription,
  putProposalCard,
  putWorkflowCard,
  recordAccessRequest,
  rememberTopicKeys,
  updateChatMode,
  updateProposalCardState,
  updateRunCard,
} from "./bindings-sqlite.js";
import { bootstrap } from "./bootstrap.js";
import {
  type CommentTrigger,
  toCardActionLine,
  toCommentTrigger,
  toLarkMessageEvent,
} from "./channel-adapters.js";
import { chatNameOf, chatsNeedingName, pruneChatNames, rememberChatName } from "./chat-names.js";
import { createClient } from "./client.js";
import { ackCommentProcessing, markCommentDone } from "./comment-ack.js";
import { formatPendingQuestion, parseApprovalAnswer } from "./comment-approval.js";
import { commentBodyOf, commentReplyTextOf } from "./comment-body.js";
import { commentChatId, isCommentChatId } from "./comment-scope.js";
import { collectHealth, deriveLarkHealthState, postHeartbeat } from "./diagnostics.js";
import { composeCommentRunText, fetchDocText } from "./doc-context.js";
import { subscribeDocEvents } from "./doc-subscription.js";
import type { LarkMessageEvent } from "./event-parser.js";
import { fetchLarkImage, larkImageKeysOf } from "./image-fetch.js";
import { imageBytesFromArtifact } from "./image-upload.js";
import {
  authorizeChatActor,
  type LarkAccessConfig,
  type LarkReplyMode,
  matchesAllowlist,
  normalizeGroups,
  resolveReplyMode,
} from "./inbound-policy.js";
import { ingest } from "./ingest.js";
import { ingestComment } from "./ingest-comment.js";
import {
  createTokenProvider,
  resolveProfileCredentials,
  verifyLarkCredentials,
} from "./lark-api.js";
import { MergeHold, renderMergedMessages } from "./merge-hold.js";
import {
  type AttentionProposalItem,
  closeStaleEphemeralWatchers,
  hasNewCompletedProposalTool,
  syncUnboundConversationsToP2p,
} from "./p2p-fallback.js";
import { type CardActionDeps, handleCardActionLine } from "./run-card/card-actions.js";
import { createCardKitClient } from "./run-card/card-kit.js";
import {
  type RunCardMeta,
  renderRunCard,
  roomPageUrl,
  runPageUrl,
} from "./run-card/card-renderer.js";
import {
  cardStateFromChatTurn,
  initialRunCardState,
  type RunCardFeedbackState,
  type RunCardState,
} from "./run-card/card-state.js";
import { isOwnAgentRun } from "./run-card/ownership.js";
import { type LarkProposalItem, renderProposalCard } from "./run-card/proposal-card.js";
import {
  liveQueuedInputCards,
  markQueuedCardCancelled,
  markQueuedCardSteered,
  startQueuedCard,
} from "./run-card/queued-card.js";
import type { RunCardWatcherHandle } from "./run-card/run-card-watcher.js";
import { watchRunCard } from "./run-card/run-card-watcher.js";
import {
  extractWorkflowNoticeGateActions,
  parseWorkflowNotice,
  renderWorkflowCard,
  renderWorkflowNoticeCard,
  type WorkflowCardNode,
  type WorkflowNoticeCardInput,
} from "./run-card/workflow-card.js";
import { safeAgentId } from "./safe-agent-id.js";
import { sendTextOnly } from "./send-text-only.js";
import { sendMessage } from "./sender.js";
import { parseSlashCommand } from "./slash-commands.js";
import { replyInThreadFor, topicLookupKeys } from "./topic-routing.js";
import { sendImageIntoTopic, sendIntoTopic } from "./topic-send.js";

const args = parseArgs(process.argv.slice(2));

/** ADR 0067: the host behind Lark card links. The Web-configured value wins
 *  (it is the address the operator can actually reach); the launch flag is the
 *  fallback. Declared here, ABOVE every card path: restored bindings start run
 *  cards during startup, before any inbound event refreshes it, and a `let`
 *  further down the file is in its temporal dead zone at that moment
 *  (ReferenceError, live 2026-11-19). */
let cardHost: string | null = args.webUrl ?? null;
/** Live snapshot of the agent's Lark access/reply config (refreshed on boot,
 *  on every inbound ingest, and on demand after 15s TTL for Web-originated
 *  sends). Declared here to stay above all restored card/watcher paths. */
let cachedLarkAccessConfig: LarkAccessConfig | null = null;
let cachedLarkAccessConfigAt = 0;

function replyModeForChat(chatId: string): LarkReplyMode {
  return resolveReplyMode(cachedLarkAccessConfig, chatId);
}

async function freshReplyModeForChat(chatId: string): Promise<LarkReplyMode> {
  if (!cachedLarkAccessConfig || Date.now() - cachedLarkAccessConfigAt > 15_000) {
    await fetchLarkAccessConfig();
  }
  return replyModeForChat(chatId);
}

const state = await bootstrap(args);
if (state.webUrl) cardHost = state.webUrl;

const profile = args.larkProfile ?? `agent:${safeAgentId(args.agentId)}`;

// ─── The channel (ADR 0044) ───
// Created before the watchers below: a restored comment conversation can be
// delivered to as soon as its watcher starts, and that path needs the channel
// to already exist.
const { appId, appSecret, baseUrl } = resolveProfileCredentials(profile);

// Live transport + credential health tracked for truthful heartbeats.
let everConnected = false;
let authError: string | null = null;
/** Tracked separately so cardTokens (which reads fresh disk credentials) cannot
 *  clear an alert that the running WebSocket holds a stale in-memory secret. */
let diskCredentialMismatch: string | null = null;
let channelError: string | null = null;
let unrecoverableError: string | null = null;
let emitHeartbeatNow: (() => Promise<void>) | null = null;
const effectiveAuthError = (): string | null => diskCredentialMismatch ?? authError;

const channel = createLarkChannel({
  appId,
  appSecret,
  // `raw` carries event_id (the dedup key) and the fields the normal form drops.
  includeRawEvent: true,
  keepalive: {
    enabled: true,
    onUnrecoverable: () => {
      unrecoverableError = "Lark WebSocket unrecoverable after repeated reconnect failures";
      console.error(`[lark-bot] ${unrecoverableError}`);
      void emitHeartbeatNow?.();
    },
  },
  // Access control stays ours (inbound-policy.ts) — never pre-filter here.
  policy: { requireMention: false, dmMode: "open" },
  source: "my-agent-team/lark-bot",
  ...(baseUrl.includes("larksuite") ? { domain: baseUrl } : {}),
});

const COMMENT_FILE_TYPES = new Set<CommentFileType>(["doc", "docx", "sheet", "file"]);
/** The comment API accepts four file types; a stored string is checked, not
 *  asserted (bare casts are banned in this app). */
function isCommentFileType(value: string): value is CommentFileType {
  return COMMENT_FILE_TYPES.has(value as CommentFileType);
}

/** ADR 0044 decision 6: cloud-doc events are per FILE — without this call the
 *  platform never notifies us about this document at all. Idempotent on its
 *  side (measured: `get_subscribe` → `is_subscribe: true`), and remembered
 *  locally so a restart does not re-post it blindly. */
async function ensureDocSubscribed(fileToken: string, fileType: string): Promise<void> {
  if (getCommentSubscription(state.db, fileToken)) return;
  if (!isCommentFileType(fileType)) {
    console.warn(`[lark-bot] comment file type '${fileType}' is not subscribable`);
    return;
  }
  const result = await subscribeDocEvents(cardTokens, fileToken, fileType);
  if (!result.ok) {
    console.error(
      `[lark-bot] subscribe failed for ${fileToken}: ${result.status} ${result.detail}`,
    );
    return;
  }
  putCommentSubscription(state.db, { fileToken, fileType, subscribedAt: Date.now() });
  console.log(`[lark-bot] subscribed document ${fileToken} (${fileType})`);
}

/** One reply into a comment line, no bookkeeping. */
async function replyIntoComment(conversationId: string, text: string): Promise<void> {
  const binding = getCommentBinding(state.db, conversationId);
  if (!binding) throw new Error(`no comment binding for conversation ${conversationId}`);
  if (!isCommentFileType(binding.fileType)) {
    throw new Error(`comment file type '${binding.fileType}' cannot be replied to`);
  }
  const target = await channel.comments.resolveTarget(binding.fileToken, binding.fileType);
  if (!target) throw new Error(`comment target unresolved for ${binding.fileToken}`);
  // The comment API has no idempotency token: the delivery ledger is what keeps
  // a replay from posting twice (a done row short-circuits before reaching us).
  await channel.comments.reply(target, binding.commentId, text);
}

/** A comment in a parked thread answers the pending action instead of starting
 *  a run (ADR 0037's rule - a reply in the thread IS the answer). Deliberately
 *  checked BEFORE the mention gate: "允许" is not an @-mention. Caller MUST
 *  have already authorized `trigger.operatorOpenId`. Returns true when consumed. */
async function maybeResolveCommentPending(trigger: CommentTrigger): Promise<boolean> {
  if (!isCommentFileType(trigger.fileType)) return false;
  const conversationId = findConversationByComment(state.db, trigger.fileToken, trigger.commentId);
  if (!conversationId) return false;
  const pending = commentPending.get(conversationId);
  if (!pending) return false;

  const fetched = await channel.comments
    .fetch({ fileToken: trigger.fileToken, fileType: trigger.fileType }, trigger.commentId)
    .catch(() => null);
  if (!fetched) return false;
  // Raw reply text without the inline-comment quote prefix so exact answers
  // ("允许"/"拒绝") match even on inline selected-text comments.
  const replyText = commentReplyTextOf(fetched, trigger.replyId);
  if (replyText === "") return false;

  if (pending.kind === "ask") {
    const { error } = await actionBackendClient.api["product-tools"].ask.resolve.post({
      runId: pending.runId,
      callId: pending.callId,
      answer: {
        answers: [{ id: pending.questionId, selectedValues: [], freeText: replyText }],
      },
    });
    commentPending.delete(conversationId);
    if (error) {
      console.error(
        `[lark-bot] comment ask answer failed for ${pending.callId}: ${JSON.stringify(error)}`,
      );
      await replyIntoComment(
        conversationId,
        "没能把你的回答送进那条 run（可能已经过期），请再试一次。",
      ).catch(() => {});
      return true;
    }
    console.log(`[lark-bot] comment answered ask ${pending.callId}`);
    await replyIntoComment(conversationId, "已收到你的回答，继续执行。").catch(() => {});
    return true;
  }

  const decision = parseApprovalAnswer(replyText);
  if (!decision) return false;

  const { error } = await actionBackendClient.api["agent-runs"]({
    runId: pending.runId,
  }).approval.post({ callId: pending.callId, decision });
  // Clear pending even on error so an expired/already-resolved action never
  // permanently hijacks later replies in this comment thread.
  commentPending.delete(conversationId);
  if (error) {
    console.error(
      `[lark-bot] comment answer failed for ${pending.callId}: ${JSON.stringify(error)}`,
    );
    await replyIntoComment(
      conversationId,
      "没能把你的答复送进那条 run（可能已经过期），请再说一次。",
    ).catch(() => {});
    return true;
  }
  console.log(`[lark-bot] comment answered ${pending.callId} with ${decision}`);
  await replyIntoComment(
    conversationId,
    decision === "allow" ? "已允许，继续执行。" : "已拒绝，跳过这一步。",
  ).catch(() => {});
  return true;
}

/** A parked run's question, posted into its comment line once per action. */
async function surfaceCommentPending(conversationId: string, chat: ChatState): Promise<void> {
  const runId = commentRunIds.get(conversationId);
  if (!runId) return;
  const projected = cardStateFromChatTurn(chat, runId);
  if (projected?.terminal) {
    commentPending.delete(conversationId);
    commentRunIds.delete(conversationId);
    return;
  }
  const pending = projected?.pendingAction;
  if (!pending) {
    // Clear stale entry once resolved (e.g. via Web) or expired.
    if (commentPending.get(conversationId)?.runId === runId) {
      commentPending.delete(conversationId);
    }
    return;
  }
  if (commentPending.get(conversationId)?.callId === pending.callId) return;

  // Reserve synchronously BEFORE awaiting network I/O so concurrent AHP frames
  // do not post duplicate prompts into the same comment thread.
  const entry = {
    runId,
    callId: pending.callId,
    kind: pending.kind,
    questionId: pending.questionId,
    askedIn: "",
  };
  commentPending.set(conversationId, entry);

  const text = formatPendingQuestion({
    kind: pending.kind,
    detail: pending.prompt,
    ...(pending.toolName ? { toolName: pending.toolName } : {}),
  });
  try {
    await replyIntoComment(conversationId, text);
    console.log(`[lark-bot] comment asked for ${pending.kind} ${pending.callId}`);
  } catch (err) {
    if (commentPending.get(conversationId)?.callId === pending.callId) {
      commentPending.delete(conversationId);
    }
    console.error(
      `[lark-bot] comment question failed for ${conversationId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** The run's ANSWER into its thread, plus the terminal reaction (ADR 0037's
 *  "answer inside the topic", comment edition). */
async function sendIntoComment(conversationId: string, text: string): Promise<void> {
  await replyIntoComment(conversationId, text);
  // A comment line has no card to paint, so the reaction is its only signal:
  // swap the acknowledgement for the terminal mark now that the answer is in.
  const binding = getCommentBinding(state.db, conversationId);
  if (!binding || !isCommentFileType(binding.fileType)) return;
  const target = await channel.comments.resolveTarget(binding.fileToken, binding.fileType);
  const ackKey = commentChatId(binding.fileToken, binding.commentId);
  const ackedReplyId = commentAckReplyIds.get(ackKey);
  if (target && ackedReplyId) {
    commentAckReplyIds.delete(ackKey);
    await markCommentDone(channel.comments, target, ackedReplyId);
  }
}

const ConversationCreated = z.object({ conversationId: z.string().min(1) });
/** The message POST's answer: `{seq, triggeredRuns:[{runId, inputId}]}`. */
const TriggeredRuns = z.object({
  triggeredRuns: z.array(z.object({ runId: z.string().min(1) })).optional(),
});

/** The reply that carries a comment line's acknowledgement, keyed by
 *  `commentChatId(fileToken, commentId)`. Memory-only on purpose: after a
 *  restart an in-flight run keeps its processing reaction instead of risking a
 *  mark on the wrong reply. */
const commentAckReplyIds = new Map<string, string>();

/** The run each comment line started, so its chat state can be read for a
 *  pending action (the card lane gets the same id from its own callback). */
const commentRunIds = new Map<string, string>();

/** The question a parked comment line is waiting on, and the reply it was asked
 *  in. Memory-only, like the acknowledgement: a restart forgets it, and the
 *  worst case is a parked run the thread does not ask about. */
const commentPending = new Map<
  string,
  { runId: string; callId: string; kind: "approval" | "ask"; questionId: string; askedIn: string }
>();

/** One comment notice: subscribe the document, read the body, start a turn. */
async function handleComment(trigger: CommentTrigger): Promise<void> {
  await ensureDocSubscribed(trigger.fileToken, trigger.fileType);
  if (!isCommentFileType(trigger.fileType)) return;

  const fetched = await channel.comments
    .fetch({ fileToken: trigger.fileToken, fileType: trigger.fileType }, trigger.commentId)
    .catch((err) => {
      console.error(
        `[lark-bot] comment fetch failed for ${trigger.commentId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    });
  if (!fetched) return;

  const body = commentBodyOf(fetched, trigger.replyId);
  if (body === "") {
    console.log(`[lark-bot] comment ${trigger.commentId} has no readable body; skipping`);
    return;
  }

  // Place processing reaction only after confirming a readable body so empty
  // mentions never leave an orphaned "Typing" reaction behind.
  const ackKey = commentChatId(trigger.fileToken, trigger.commentId);
  if (trigger.replyId) {
    const acked = await ackCommentProcessing(
      channel.comments,
      { fileToken: trigger.fileToken, fileType: trigger.fileType },
      trigger.replyId,
    );
    if (acked) commentAckReplyIds.set(ackKey, trigger.replyId);
  }

  // The comment is the REQUEST; the document is the CONTEXT. Without the text,
  // an ask about the document can only be attempted with tools - and a comment
  // lane has no place to ask for approval (live, 2026-10-14).
  const docText = await fetchDocText({ profile, fileToken: trigger.fileToken });
  const text = composeCommentRunText({ body, fileToken: trigger.fileToken, docText });

  const result = await ingestComment(trigger, text, {
    db: state.db,
    createConversation: async () => {
      const { data, error } = await actionBackendClient.api.conversations.post({
        agentId: args.agentId,
      });
      const parsed = ConversationCreated.safeParse(data);
      if (error || !parsed.success) {
        console.error(`[lark-bot] comment conversation create failed: ${JSON.stringify(error)}`);
        return null;
      }
      return parsed.data.conversationId;
    },
    postMessage: async ({ conversationId, senderMemberId, text: body }) => {
      const { data, error } = await actionBackendClient.api
        .conversations({ id: conversationId })
        .messages.post({ senderMemberId, content: body });
      // The run id is what lets the comment lane read this run's pending action
      // out of the chat state (the card lane gets it from its own callback).
      const triggered = TriggeredRuns.safeParse(data);
      const runId = triggered.success ? triggered.data.triggeredRuns?.[0]?.runId : undefined;
      return {
        ...(error ? { error: JSON.stringify(error) } : {}),
        ...(runId ? { runId } : {}),
      };
    },
    // The watcher is what delivers the answer; the synthetic chat id routes it
    // back into the comment thread (see sendIntoComment).
    onNewBinding: (conversationId, chatId) => ensureWatcher(conversationId, chatId),
  });
  if (result.action !== "triggered") {
    commentAckReplyIds.delete(ackKey);
  }
  // Remembered so a parked action can be surfaced into this thread later; the
  // chat state does not name its run, and the card lane gets the id from its
  // own callback instead.
  if (result.conversationId && result.runId) {
    commentRunIds.set(result.conversationId, result.runId);
  }
  console.log(`[lark-bot] comment ${trigger.commentId} → ${result.action}`);
}

// ─── AHP watchers: one per bound (or P2P-fallback) conversation (ADR 0040) ───
const watchers = new Map<string, WatcherHandle>();
/** Which Lark chat each active watcher delivers to, so `/bind` seamlessly
 *  replaces an ephemeral P2P fallback watcher with the newly bound group chat. */
const watcherChats = new Map<string, string>();
/** Watchers created by the P2P fallback rail (not durable bindings). Each
 *  sync closes the ones no longer in its desired set so the rail stays a
 *  bounded view of recent activity instead of growing forever. */
const ephemeralWatchers = new Set<string>();
/** Latest AHP ChatState snapshot per watched conversation so a newly started
 *  run card (e.g. a parked waiting approval on an unbound conversation) paints
 *  immediately without waiting for another live AHP push. */
const latestChatStates = new Map<string, ChatState>();

function closeWatcher(conversationId: string): void {
  const existing = watchers.get(conversationId);
  if (existing) {
    existing.close();
    watchers.delete(conversationId);
  }
  watcherChats.delete(conversationId);
  ephemeralWatchers.delete(conversationId);
  latestChatStates.delete(conversationId);
}

// Run cards answer runs in these same conversations, and the chat state that arrives at the
// watcher below is where they read what their run is doing (ADR 0040 decision 4). They are
// declared before the watchers so a state arriving during startup already has somewhere to go.
const cardWatchers = new Map<string, RunCardWatcherHandle>();
/** Synchronous single-flight set preventing concurrent startRunCard calls for
 *  the same runId (e.g. onTriggeredRun racing onChatState) from creating two cards. */
const startingCards = new Set<string>();

/** Proposal card state: caches latest proposal shapes for in-place card updates
 *  and tracks completed proposal-producing tool calls for zero-I/O fast-path sync. */
const proposalItemCache = new Map<string, LarkProposalItem>();
const proposalCardInFlight = new Set<string>();
const seenProposalToolCalls = new Set<string>();

const workflowNoticeCache = new Map<
  string,
  { cardKitId: string; sequence: number; input: WorkflowNoticeCardInput }
>();

const WorkflowTracePreviewSchema = z.object({
  nodeRuns: z
    .array(
      z.object({
        nodeId: z.string(),
        status: z.string(),
      }),
    )
    .optional(),
  pendingHuman: z
    .object({
      nodeId: z.string(),
      status: z.string().optional(),
      form: z.unknown().optional(),
    })
    .nullable()
    .optional(),
});

async function sendWorkflowNoticeCard(
  conversationId: string,
  larkChatId: string,
  text: string,
): Promise<boolean> {
  if (isCommentChatId(larkChatId)) return false;
  const notice = parseWorkflowNotice(text);
  if (!notice) return false;

  let nodes: WorkflowCardNode[] | undefined;
  let actions: WorkflowNoticeCardInput["actions"];
  if (notice.executionId) {
    try {
      const res = await fetch(
        `${args.backendUrl}/api/workflow-executions/${encodeURIComponent(notice.executionId)}/trace`,
        {
          headers: { "x-auth-token": args.backendAuthToken ?? "" },
          signal: AbortSignal.timeout(5_000),
        },
      );
      if (res.ok) {
        const parsed = WorkflowTracePreviewSchema.safeParse(await res.json().catch(() => null));
        if (parsed.success) {
          const latestByNode = new Map<string, string>();
          for (const nr of parsed.data.nodeRuns ?? []) {
            if (nr.nodeId === "start" || nr.status === "superseded") continue;
            latestByNode.set(nr.nodeId, nr.status);
          }
          if (latestByNode.size > 0) {
            nodes = [...latestByNode.entries()].map(([nodeId, status]) => ({ nodeId, status }));
          }
          if (
            notice.kind === "waiting_human" &&
            parsed.data.pendingHuman &&
            parsed.data.pendingHuman.status !== "resolved"
          ) {
            const gateNodeId = parsed.data.pendingHuman.nodeId || notice.nodeId;
            if (gateNodeId) {
              actions = extractWorkflowNoticeGateActions(
                notice.executionId,
                gateNodeId,
                parsed.data.pendingHuman.form,
              );
            }
          }
        }
      }
    } catch {
      // Best-effort trace enrichment: fall back to text-parsed card without trace details.
    }
  }

  const cardInput: WorkflowNoticeCardInput = {
    notice,
    ...(nodes ? { nodes } : {}),
    ...(actions && actions.length > 0 ? { actions } : {}),
    webUrl: cardHost,
  };
  const created = await cardClient
    .createCard(renderWorkflowNoticeCard(cardInput))
    .catch(() => null);
  if (!created?.ok) return false;

  const binding = getConversationBinding(state.db, conversationId);
  const replyMode = await freshReplyModeForChat(larkChatId);
  const replyInThread = binding ? replyInThreadFor(binding.chatMode, replyMode) : false;
  const replyTo = replyInThread ? (binding?.topicRootMessageId ?? undefined) : undefined;
  const sent = await cardClient
    .sendCard(larkChatId, created.cardId, {
      ...(replyTo ? { replyTo, replyInThread } : {}),
    })
    .catch(() => null);
  if (!sent?.ok) return false;

  if (notice.executionId) {
    putWorkflowCard(state.db, {
      larkMessageId: sent.messageId,
      larkChatId,
      executionId: notice.executionId,
      cardKitId: created.cardId,
    });
    workflowNoticeCache.set(sent.messageId, {
      cardKitId: created.cardId,
      sequence: 1,
      input: cardInput,
    });
    if (workflowNoticeCache.size > 200) {
      const oldest = workflowNoticeCache.keys().next().value;
      if (oldest !== undefined) workflowNoticeCache.delete(oldest);
    }
  }
  return true;
}

/** Reconcile one proposal from the unified `/api/attention` inbox:
 *  - Pending + unseen + valid targetChatId -> create & send interactive Proposal Card
 *  - Already sent + status changed (adopted/discarded on Web) -> update card in-place */
async function reconcileProposalCard(
  item: AttentionProposalItem,
  targetChatId: string | null,
): Promise<"sent" | "updated" | "noop"> {
  if (proposalCardInFlight.has(item.id)) return "noop";
  proposalCardInFlight.add(item.id);
  try {
    proposalItemCache.set(item.id, item);
    if (proposalItemCache.size > 200) {
      const oldest = proposalItemCache.keys().next().value;
      if (oldest !== undefined) proposalItemCache.delete(oldest);
    }
    const existing = getProposalCardByProposalId(state.db, item.id);
    if (!existing) {
      if (item.status !== "pending" || !targetChatId || isCommentChatId(targetChatId)) {
        return "noop";
      }
      const created = await cardClient
        .createCard(renderProposalCard(item, { webUrl: cardHost }))
        .catch(() => null);
      if (!created?.ok) return "noop";
      const binding = item.conversationId
        ? getConversationBinding(state.db, item.conversationId)
        : null;
      const replyMode = await freshReplyModeForChat(targetChatId);
      const replyInThread =
        binding && binding.larkChatId === targetChatId
          ? replyInThreadFor(binding.chatMode, replyMode)
          : false;
      const replyTo = replyInThread ? (binding?.topicRootMessageId ?? undefined) : undefined;
      const sent = await cardClient
        .sendCard(targetChatId, created.cardId, {
          ...(replyTo ? { replyTo, replyInThread } : {}),
        })
        .catch(() => null);
      if (!sent?.ok) return "noop";
      putProposalCard(state.db, {
        proposalId: item.id,
        larkMessageId: sent.messageId,
        larkChatId: targetChatId,
        cardKitId: created.cardId,
        status: item.status,
        sequence: 1,
      });
      return "sent";
    }
    if (existing.status !== item.status && existing.cardKitId) {
      const nextSeq = existing.sequence + 1;
      const updated = await cardClient
        .updateCard(existing.cardKitId, renderProposalCard(item, { webUrl: cardHost }), nextSeq)
        .catch(() => null);
      if (updated?.ok) {
        updateProposalCardState(state.db, item.id, {
          status: item.status,
          sequence: nextSeq,
        });
        return "updated";
      }
    }
    return "noop";
  } finally {
    proposalCardInFlight.delete(item.id);
  }
}

function activeTurnAuthorAgentId(chat: ChatState): string | undefined {
  for (const part of chat.activeTurn?.responseParts ?? []) {
    if ("_meta" in part && typeof part._meta === "object" && part._meta !== null) {
      const author = "authorAgentId" in part._meta ? part._meta.authorAgentId : undefined;
      if (typeof author === "string" && author.length > 0) return author;
    }
  }
  return undefined;
}

/** Deliver a settled run summary (e.g. a `result:*` final delivery that did not
 *  open a live streaming card) as a finished Lark Card with room/run links and
 *  the subtle 👍/👎 feedback footer instead of bare plain text. */
async function sendCompletedRunCard(
  conversationId: string,
  larkChatId: string,
  runId: string,
  text: string,
): Promise<boolean> {
  if (isCommentChatId(larkChatId)) return false;
  if (cardWatchers.has(runId) || startingCards.has(runId) || getRunCard(state.db, runId)) {
    return false;
  }
  startingCards.add(runId);
  try {
    const startedAt = Date.now();
    const cardState: RunCardState = {
      ...initialRunCardState(),
      phase: "streaming",
      output: text,
      terminal: { status: "completed", error: null },
    };
    const meta: RunCardMeta = {
      runId,
      startedAt,
      roomUrl: roomPageUrl(cardHost, conversationId),
      webUrl: runPageUrl(cardHost, runId),
    };
    const created = await cardClient.createCard(renderRunCard(cardState, meta)).catch(() => null);
    if (!created?.ok) return false;

    const binding = getConversationBinding(state.db, conversationId);
    let chatMode = binding?.chatMode ?? null;
    if (chatMode === null) {
      chatMode = await cardClient.getChatMode(larkChatId).catch(() => null);
      if (chatMode && binding) updateChatMode(state.db, conversationId, chatMode);
    }
    const replyMode = await freshReplyModeForChat(larkChatId);
    const replyInThread = replyInThreadFor(chatMode, replyMode);
    const isDirect = chatMode === "p2p" || binding?.chatType === "p2p" || !replyInThread;
    const replyTo = isDirect ? null : ensureTopicRoot(state.db, larkChatId, conversationId);

    const sent = await cardClient
      .sendCard(larkChatId, created.cardId, { replyTo, replyInThread })
      .catch(() => null);
    if (!sent?.ok) return false;

    insertRunCard(state.db, {
      runId,
      conversationId,
      larkChatId,
      sourceMessageId: null,
    });
    updateRunCard(state.db, runId, {
      status: "completed",
      cardKitId: created.cardId,
      larkMessageId: sent.messageId,
      cardSeq: 1,
      accumulated: text,
      streamingEnabled: false,
    });
    rememberSealedCard(runId, cardState, meta);
    const keys = sent.threadId ? [sent.messageId, sent.threadId] : [sent.messageId];
    rememberTopicKeys(state.db, larkChatId, conversationId, keys, Date.now());
    return true;
  } finally {
    startingCards.delete(runId);
  }
}

function ensureWatcher(
  conversationId: string,
  larkChatId: string,
  opts?: { skipInitialHistory?: boolean; ephemeral?: boolean },
) {
  const existing = watchers.get(conversationId);
  if (existing) {
    if (watcherChats.get(conversationId) === larkChatId) {
      // A durable watcher stays durable; only promote ephemeral -> durable.
      if (!opts?.ephemeral) ephemeralWatchers.delete(conversationId);
      return;
    }
    closeWatcher(conversationId);
  }
  const handle = watchConversationOverAhp(conversationId, larkChatId, {
    db: state.db,
    // ADR 0060 D3: this bot speaks for ONE agent. Another member's prose in
    // the shared ledger is not ours to deliver as our own.
    selfAgentId: args.agentId,
    getNotifyMode: () =>
      isCommentChatId(larkChatId) ? "mirror" : getConversationNotifyMode(state.db, conversationId),
    backendUrl: args.backendUrl,
    backendAuthToken: args.backendAuthToken,
    skipInitialHistory: opts?.skipInitialHistory,
    onSendWorkflowAlert: async (chatId, text) =>
      sendWorkflowNoticeCard(conversationId, chatId, text),
    onSendRunCard: async ({ chatId, runId, text }) =>
      sendCompletedRunCard(conversationId, chatId, runId, text),
    onSend: async (chatId, text, idempotencyKey) => {
      // A comment lane answers into its own thread (ADR 0044): the synthetic
      // chat id is where that identity travels.
      if (isCommentChatId(chatId)) {
        await sendIntoComment(conversationId, text);
        return;
      }
      // The bridge's text delivery must land in the conversation's TOPIC too: a
      // top-level post is a NEW topic in a topic chat, so a path that forgets
      // its reply target scatters one conversation across many topics
      // (observed live: every delivered answer became its own topic).
      const result = await sendIntoTopic({
        db: state.db,
        profile,
        chatId,
        conversationId,
        text,
        idempotencyKey,
        replyMode: await freshReplyModeForChat(chatId),
      });
      if (!result.ok) {
        const msg = result.error ?? "unknown lark send error";
        console.error(`[lark-bot] send failed for ${chatId}: ${msg}`);
        // Throwing matters: the delivery records the failure instead of claiming the message
        // landed, and the watcher reconnects, which re-runs the delivery from the same state.
        throw new Error(msg);
      }
    },
    // One update path for the channel: a state that does not carry a card's run is a no-op
    // there, so broadcasting costs a map walk and keeps the seam free of routing tables.
    onChatState: (chat) => {
      latestChatStates.set(conversationId, chat);
      for (const handle of cardWatchers.values()) void handle.update(chat);
      // ADR 0071: a run started from ANOTHER surface (the API, the web, a
      // workflow) has no Lark source message, so ingest never started its card
      // and this room's answer arrived as PLAIN TEXT.
      //
      // Only the LIVE turn: a finished turn from before this bot started must
      // not get a retro card (startup painted three stale ones once). A run that
      // completes before its first state frame still falls back to text, which
      // is the status quo and is better than a card nobody was waiting for.
      // Only IM chats carry run cards (never comment threads, whose synthetic
      // chatId would create orphaned cards and suppress comment text delivery),
      // and never for another worker agent's turn (ADR 0060 D3).
      const activeTurn = chat.activeTurn;
      const live = activeTurn?.id;
      const authorAgentId = activeTurnAuthorAgentId(chat);
      const notifyMode = getConversationNotifyMode(state.db, conversationId);
      if (
        activeTurn &&
        live &&
        !isCommentChatId(larkChatId) &&
        isOwnAgentRun(args.agentId, authorAgentId) &&
        !cardWatchers.has(live) &&
        !startingCards.has(live) &&
        !getRunCard(state.db, live) &&
        shouldStartCrossSurfaceCard({ turn: activeTurn, notifyMode })
      ) {
        console.log(`[lark-bot] run ${live} came from another surface; starting its card`);
        void startRunCard(live, conversationId, larkChatId, null);
      }
      // A comment line has no card to paint, so a parked run's question has to
      // go into the thread itself. The state is read through the SAME
      // projection the card uses, so the two cannot disagree about the ask.
      if (isCommentChatId(larkChatId)) {
        void surfaceCommentPending(conversationId, chat);
      } else if (hasNewCompletedProposalTool(chat, seenProposalToolCalls)) {
        void runP2pFallbackSync();
      }
    },
    // M15.1: Handle conversation rebind from surface.control
    onRebind: (oldConvId, newConvId) => {
      closeWatcher(oldConvId);
      ensureWatcher(newConvId, larkChatId);
    },
    // M15.1: Send text directly to Lark (not through conversation ingest).
    // Still inside the topic (ADR 0037): uses `overrideConversationId` when
    // rebinding so the notice targets the newly bound conversation.
    sendTextOnly: async (chatId, text, overrideConversationId) => {
      const targetConvId = overrideConversationId ?? conversationId;
      if (isCommentChatId(chatId)) {
        await sendIntoComment(targetConvId, text);
        return;
      }
      const result = await sendIntoTopic({
        db: state.db,
        profile,
        chatId,
        conversationId: targetConvId,
        text,
        replyMode: await freshReplyModeForChat(chatId),
      });
      if (!result.ok) {
        console.error(`[lark-bot] sendTextOnly failed for ${chatId}: ${result.error}`);
      }
    },
    // #65 output direction: the part carries a reference, so the bytes come out
    // of OUR store (privileged token) and Feishu gets its own copy under its
    // own key. Throwing on failure is load-bearing: the delivery records the
    // failure and the watcher's reconnect re-runs it from the same state.
    onSendImage: async (chatId, uri, filename) => {
      // A comment reply carries text elements only, so there is nowhere to put
      // bytes. Saying so beats delivering a comment that mentions an image the
      // reader cannot find.
      if (isCommentChatId(chatId)) {
        await sendIntoComment(
          conversationId,
          `（产物 ${filename} 无法投递到这个 surface：评论回复暂不支持附件）`,
        );
        return;
      }
      const res = await fetch(
        `${args.backendUrl}/api/artifacts/download?url=${encodeURIComponent(uri)}`,
        {
          ...(args.backendAuthToken ? { headers: { "x-auth-token": args.backendAuthToken } } : {}),
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!res.ok) throw new Error(`artifact fetch failed: http ${res.status}`);
      // The download route answers the store's honest shape: bytes as base64 in
      // a JSON envelope, not a raw byte stream. Assuming raw bytes is exactly
      // how this path once handed Feishu a JSON document to render as an image.
      const image = imageBytesFromArtifact(await res.json());
      if (!image) throw new Error("artifact is not a decodable image");
      console.log(
        `[lark-bot] artifact for delivery: ${image.mediaType} ${image.bytes.byteLength}B`,
      );
      const result = await sendImageIntoTopic({
        db: state.db,
        provider: cardTokens,
        chatId,
        conversationId,
        bytes: image.bytes,
        filename,
        mediaType: image.mediaType,
        replyMode: await freshReplyModeForChat(chatId),
      });
      if (!result.ok) throw new Error(result.error ?? "unknown lark image send error");
      console.log(`[lark-bot] image delivered into topic: ${filename} → ${result.messageId}`);
    },
    onGone: () => {
      if (watchers.get(conversationId) === handle) {
        watchers.delete(conversationId);
        watcherChats.delete(conversationId);
        ephemeralWatchers.delete(conversationId);
        latestChatStates.delete(conversationId);
      }
    },
  });
  watchers.set(conversationId, handle);
  watcherChats.set(conversationId, larkChatId);
  if (opts?.ephemeral) ephemeralWatchers.add(conversationId);
  else ephemeralWatchers.delete(conversationId);
  console.log(`[lark-bot] AHP watcher started: ${conversationId} → ${larkChatId}`);
}

// ─── Run cards (ADR 0031) — one per live run ───
// Hot path is direct HTTPS (CardKit client + tenant token recovered from
// lark-cli's local secret store); lark-cli keeps profiles, inbound events
// and the rare plain-text fallback sends.
const cardTokens = createTokenProvider(profile, {
  onAuthResult: (ok, error) => {
    const prev = effectiveAuthError();
    authError = ok ? null : (error ?? "Lark tenant token authentication failed");
    if (prev !== effectiveAuthError()) void emitHeartbeatNow?.();
  },
});
const cardClient = createCardKitClient(cardTokens);

const MAX_SEALED_CARD_CACHE = 200;
const sealedCardCache = new Map<string, { state: RunCardState; meta: RunCardMeta }>();

function rememberSealedCard(runId: string, state_: RunCardState, meta: RunCardMeta): void {
  sealedCardCache.delete(runId);
  sealedCardCache.set(runId, { state: state_, meta });
  if (sealedCardCache.size > MAX_SEALED_CARD_CACHE) {
    const oldest = sealedCardCache.keys().next().value;
    if (oldest !== undefined) sealedCardCache.delete(oldest);
  }
}

/** Update a completed run card's footer in-place after a 👍/👎/tag/undo click.
 *  Falls back to the persisted `run_card` row if the bot restarted since seal. */
async function redrawRunCardFeedback(runId: string, feedback: RunCardFeedbackState): Promise<void> {
  const row = getRunCard(state.db, runId);
  if (!row?.cardKitId) return;
  const cached = sealedCardCache.get(runId);
  const baseState: RunCardState = cached?.state ?? {
    ...initialRunCardState(),
    output: row.accumulated,
    terminal: { status: "completed", error: null },
  };
  const meta: RunCardMeta = cached?.meta ?? {
    runId,
    startedAt: row.createdAt,
    roomUrl: roomPageUrl(cardHost, row.conversationId),
    webUrl: runPageUrl(cardHost, runId),
  };
  const updatedState: RunCardState = { ...baseState, feedback };
  rememberSealedCard(runId, updatedState, meta);
  const nextSeq = row.cardSeq + 1;
  updateRunCard(state.db, runId, { cardSeq: nextSeq });
  const outcome = await cardClient
    .updateCard(row.cardKitId, renderRunCard(updatedState, meta), nextSeq)
    .catch(() => null);
  if (outcome && !outcome.ok) {
    console.warn(`[lark-bot] feedback card redraw failed for ${runId}: ${outcome.error}`);
  }
}

async function startRunCard(
  runId: string,
  conversationId: string,
  larkChatId: string,
  sourceMessageId: string | null = null,
  adopt?: { cardKitId: string; larkMessageId: string },
) {
  if (isCommentChatId(larkChatId)) return;
  if (cardWatchers.has(runId) || startingCards.has(runId)) return;
  startingCards.add(runId);
  try {
    // Where this answer belongs (ADR 0037 + 0067 D4). A GROUP chat answers into
    // its conversation's topic; a DM is one flat room, so its card is posted into
    // the chat with no reply target at all - a reply here would carve the DM into
    // a topic the operator never asked for.
    const binding = getConversationBinding(state.db, conversationId);
    let chatMode = binding?.chatMode ?? null;
    if (chatMode === null) {
      chatMode = await cardClient.getChatMode(larkChatId);
      if (chatMode) updateChatMode(state.db, conversationId, chatMode);
    }
    const replyMode = await freshReplyModeForChat(larkChatId);
    // Reply targeting: native topic chats always use threads (ADR 0037); plain
    // groups obey the configurable `replyMode` (default `"direct"` = cards in
    // chat, `"thread"` = in-thread replies); DMs always stay direct (ADR 0067 D4).
    const replyInThread = replyInThreadFor(chatMode, replyMode);
    const isDirect = chatMode === "p2p" || binding?.chatType === "p2p" || !replyInThread;
    const replyTo = isDirect ? null : ensureTopicRoot(state.db, larkChatId, conversationId);
    const handle = await watchRunCard(runId, conversationId, larkChatId, {
      db: state.db,
      backendUrl: args.backendUrl,
      backendAuthToken: args.backendAuthToken,
      cardClient,
      webUrl: runPageUrl(cardHost, runId),
      roomUrl: roomPageUrl(cardHost, conversationId),
      sourceMessageId,
      replyTo,
      replyInThread,
      ...(adopt ? { adopt } : {}),
      onSettled: (settledId) => {
        cardWatchers.delete(settledId);
      },
      onSealed: ({ runId: sealedRunId, state: sealedState, meta: sealedMeta }) => {
        rememberSealedCard(sealedRunId, sealedState, sealedMeta);
      },
      sendText: async (chatId, text, idempotencyKey, reply) => {
        const result = await sendMessage(profile, chatId, text, idempotencyKey, reply);
        if (!result.ok) throw new Error(result.error ?? "unknown lark send error");
      },
    });
    cardWatchers.set(runId, handle);
    const cachedChatState = latestChatStates.get(conversationId);
    if (cachedChatState) void handle.update(cachedChatState);
    console.log(
      `[lark-bot] run card started: ${runId} → ${larkChatId}${replyTo ? ` (topic reply → ${replyTo})` : ""}`,
    );
  } finally {
    startingCards.delete(runId);
  }
}

/** Restore AHP watchers, live run cards, and queued input cards AFTER credential
 *  verification and channel.connect() succeed so aborted startups never leave
 *  orphan watchers mutating SQLite. */
function startRestoredWatchers(): void {
  // Legacy databases may predate the one-conversation-per-flat-chat rule:
  // prune their duplicate flat bindings before starting watchers so an old
  // conversation cannot resume pushing into the same group.
  for (const staleId of pruneFlatChatBindings(state.db, {
    // Same replyMode source as inbound `useThread`; if the config could not be
    // loaded, defer plain-group cleanup rather than guessing.
    isThreadReplyMode: (chatId) =>
      cachedLarkAccessConfig === null || replyModeForChat(chatId) === "thread",
  })) {
    closeWatcher(staleId);
  }
  for (const binding of listConversationBindings(state.db)) {
    ensureWatcher(binding.conversationId, binding.larkChatId);
  }
  for (const card of listNonTerminalRunCards(state.db)) {
    void startRunCard(card.runId, card.conversationId, card.larkChatId, card.sourceMessageId);
  }
  for (const inputId of liveQueuedInputCards(state.db)) {
    const row = getInputCard(state.db, inputId);
    if (!row) continue;
    const binding = getConversationBinding(state.db, row.conversationId);
    const replyInThread = replyInThreadFor(
      binding?.chatMode ?? null,
      replyModeForChat(row.larkChatId),
    );
    startQueuedCard(inputId, row.conversationId, row.larkChatId, {
      db: state.db,
      backendUrl: args.backendUrl,
      backendAuthToken: args.backendAuthToken,
      cardClient,
      replyTo: replyInThread ? (binding?.topicRootMessageId ?? null) : null,
      replyInThread,
      onPromoted: (promotedInput, runId, cardKitId, larkMessageId) => {
        if (!cardKitId || !larkMessageId) return;
        console.log(`[lark-bot] queued card promoted (restored): ${promotedInput} → run ${runId}`);
        void startRunCard(runId, row.conversationId, row.larkChatId, null, {
          cardKitId,
          larkMessageId,
        });
      },
    });
  }
  void runP2pFallbackSync();
}

let p2pFallbackInflight = false;
let p2pFallbackQueued = false;
async function runP2pFallbackSync(): Promise<void> {
  if (p2pFallbackInflight) {
    p2pFallbackQueued = true;
    return;
  }
  p2pFallbackInflight = true;
  try {
    // Fallback recipients are owners only: never leak an unbound approval to
    // whichever allowed sender DM'd the bot last.
    const p2pChatId = getDefaultP2pChatIdForOwners(state.db, await ownersOf());
    const result = await syncUnboundConversationsToP2p({
      backendUrl: args.backendUrl,
      backendAuthToken: args.backendAuthToken,
      selfAgentId: args.agentId,
      isFrontDesk: args.agentId === "default",
      getDefaultP2pChatId: () => p2pChatId,
      getConversationNotifyMode: (cid) => getConversationNotifyMode(state.db, cid),
      isConversationBound: (cid) => getConversationBinding(state.db, cid) !== null,
      getBoundChatId: (cid) => {
        const binding = getConversationBinding(state.db, cid);
        if (!binding || isCommentChatId(binding.larkChatId)) return null;
        return binding.larkChatId;
      },
      hasRunCard: (rid) =>
        cardWatchers.has(rid) || startingCards.has(rid) || getRunCard(state.db, rid) !== null,
      ensureP2pWatcher: (cid, targetChatId) => {
        ensureWatcher(cid, targetChatId, { skipInitialHistory: true, ephemeral: true });
      },
      startRunCard: (rid, cid, targetChatId) => {
        console.log(`[lark-bot] unbound attention run ${rid} (${cid}) → P2P ${targetChatId}`);
        void startRunCard(rid, cid, targetChatId, null);
      },
      reconcileProposalCard,
      log: (msg) => console.warn(msg),
    });
    if (result.ephemeralDesiredComplete) {
      closeStaleEphemeralWatchers(
        ephemeralWatchers,
        new Set(result.ephemeralConversationIds),
        closeWatcher,
      );
    }
  } finally {
    p2pFallbackInflight = false;
    if (p2pFallbackQueued) {
      p2pFallbackQueued = false;
      void runP2pFallbackSync();
    }
  }
}

const p2pFallbackTimer = setInterval(() => {
  void runP2pFallbackSync();
}, 15_000);
p2pFallbackTimer.unref?.();
/** Resolve display names for newly bound chats, off the beat's critical path.
 *  One API call per chat, once an hour at most (chat-names.ts). */
let refreshingNames = false;
async function refreshChatNames(): Promise<void> {
  if (refreshingNames) return;
  refreshingNames = true;
  try {
    const bound = listBoundChats(state.db).map((chat) => chat.chatId);
    pruneChatNames(new Set(bound));
    for (const chatId of chatsNeedingName(bound)) {
      const info = await cardClient.getChatInfo(chatId).catch(() => null);
      rememberChatName(chatId, info?.name ?? null);
    }
  } finally {
    refreshingNames = false;
  }
}

const CREDENTIAL_PROBE_INTERVAL_MS = 120_000;
let lastCredProbeAt = 0;

async function probeActiveCredentials(force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - lastCredProbeAt < CREDENTIAL_PROBE_INTERVAL_MS) return;
  lastCredProbeAt = now;

  // Detect out-of-band profile secret rotation on disk while this process still
  // holds the old secret in memory.
  try {
    const disk = resolveProfileCredentials(profile);
    if (disk.appId !== appId || disk.appSecret !== appSecret) {
      diskCredentialMismatch = "Lark credentials changed on disk; restart lark-bot to apply";
      return;
    }
    diskCredentialMismatch = null;
  } catch (err) {
    diskCredentialMismatch = `Lark profile unreadable: ${err instanceof Error ? err.message : String(err)}`;
    return;
  }

  const check = await verifyLarkCredentials({ appId, appSecret, baseUrl });
  if (check.ok) {
    authError = null;
  } else {
    authError = check.error;
    console.error(`[lark-bot] ${check.error}`);
  }
}

async function emitHeartbeat(): Promise<void> {
  const wsState = channel.getConnectionStatus()?.state;
  const derived = deriveLarkHealthState({
    wsState,
    everConnected,
    authError: effectiveAuthError(),
    channelError,
    unrecoverableError,
  });
  const health = collectHealth(
    args.agentId,
    profile,
    { conversation: watchers.size, runDelta: 0 },
    derived.lastError,
    countPendingDeliveries(state.db),
    listBoundChats(state.db, chatNameOf),
    derived.status,
  );
  await postHeartbeat(health, args.backendUrl, args.backendAuthToken);
}
emitHeartbeatNow = emitHeartbeat;

// ─── Inbound events (ADR 0044) ───
// The official channel SDK owns the long connection; lark-cli's event bus is
// gone on purpose — the platform routes each event to ONE random client per
// app, so running both would silently drop roughly half of them.
let ready = false;

/** A message carrying an image never merges and never waits: its body (text +
 *  image blocks) is assembled downstream, and a merged version of that is not
 *  this layer's job. It goes straight through, exactly as before #83. */
function isMergeable(event: LarkMessageEvent): boolean {
  return larkImageKeysOf(event.content).length === 0;
}

/** One ingest. `event` may be a merged batch (merge-batch.ts): the ids it
 *  carries are the first original's, which is what the ack reaction and the
 *  run card attach to. */
/** ADR 0067: the host behind Lark card links. The Web-configured value wins
 *  (it is the address the operator can actually reach); the launch flag is the
 *  fallback for a bot started before anyone configured one. Refreshed per
 *  event - the agent config it comes from is fetched per event anyway. */
async function runIngest(event: LarkMessageEvent): Promise<void> {
  const result = await ingest(event, {
    db: state.db,
    selfAgentId: args.agentId,
    selfAgentName: state.selfAgentName,
    botDisplayName: state.botDisplayName,
    backendUrl: args.backendUrl,
    backendAuthToken: args.backendAuthToken,
    profile,
    // #65: image messages download with the same tenant token CardKit uses.
    fetchImage: (messageId, fileKey) => fetchLarkImage(cardTokens, messageId, fileKey),
    onNewBinding: (conversationId, larkChatId, opts) => {
      // A new topic opened: watch its conversation (each topic is its own
      // conversation now, so this is the only place watchers are created at
      // runtime — startup restores the rest).
      ensureWatcher(conversationId, larkChatId, opts);
      // Resolve chat name and push an immediate heartbeat so Web shows the
      // bound Lark group name without waiting for the 30s interval.
      void refreshChatNames()
        .then(() => emitHeartbeat())
        .catch(() => {});
    },
    onForgetBinding: (oldConversationId) => {
      closeWatcher(oldConversationId);
      void emitHeartbeat().catch(() => {});
    },
    onRebindBinding: (oldConversationId, newConversationId, larkChatId) => {
      closeWatcher(oldConversationId);
      ensureWatcher(newConversationId, larkChatId);
      void refreshChatNames()
        .then(() => emitHeartbeat())
        .catch(() => {});
    },
    // ADR 0031: a triggered run gets its streaming card immediately.
    // ADR 0037 decision 2: a message that has to wait gets its own card in a
    // queued state; when the backend promotes it into a run, the SAME card
    // takes that run over (`adopt`), so nothing new appears in the topic.
    onQueuedInput: (inputId, conversationId, sourceMessageId, agentId) => {
      // ADR 0060 D3: a queued input for another member (a dispatch to a
      // worker) is that worker's work, not this bot's answer.
      if (!isOwnAgentRun(args.agentId, agentId)) return;
      // #83's trigger: key by conversation+sender so different senders' messages
      // are never merged under one actor's identity/permissions.
      const holdKey = `${conversationId}:${event.sender_id}`;
      merger.hold(holdKey);
      const binding = getConversationBinding(state.db, conversationId);
      const replyInThread = replyInThreadFor(
        binding?.chatMode ?? null,
        replyModeForChat(event.chat_id),
      );
      startQueuedCard(inputId, conversationId, event.chat_id, {
        db: state.db,
        backendUrl: args.backendUrl,
        backendAuthToken: args.backendAuthToken,
        cardClient,
        replyTo: replyInThread ? (binding?.topicRootMessageId ?? null) : null,
        replyInThread,
        onPromoted: (promotedInput, runId, cardKitId, larkMessageId) => {
          // The queued input is now a run: whatever accumulated behind it ships
          // as its own input (queued, as it should be, behind this run).
          void merger.release(holdKey);
          if (!cardKitId || !larkMessageId) return;
          console.log(`[lark-bot] queued card promoted: ${promotedInput} → run ${runId}`);
          void startRunCard(runId, conversationId, event.chat_id, sourceMessageId, {
            cardKitId,
            larkMessageId,
          });
        },
      });
    },
    onTriggeredRun: (runId, conversationId, _sourceMessageId, agentId) => {
      // ADR 0060 D3: a worker's run is not this bot's turn. Suppressing the
      // card also suppresses its text (the card was what held the text back),
      // so the matching delivery filter lives in ahp-delivery.
      if (!isOwnAgentRun(args.agentId, agentId)) return;
      // The user's own message is what the ack reaction goes on; the card is a
      // separate message the bot sends into the chat. The TOPIC's root is what
      // it must reply to (`root_id` when this message is already inside a
      // topic, otherwise the message itself opens one).
      void startRunCard(runId, conversationId, event.chat_id, event.message_id);
    },
    onWorkflowCard: async (chatId, workflowId, executionId) => {
      // Card first, text always as the fallback: if the platform refuses the
      // card (quota, schema), the watcher degrades to plain lines, never to
      // silence.
      try {
        const created = await cardClient.createCard(
          renderWorkflowCard({ workflowId, status: "running", nodes: [] }),
        );
        if (!created.ok) return null;
        const sent = await cardClient.sendCard(chatId, created.cardId, {});
        if (!sent.ok) return null;
        if (executionId) {
          putWorkflowCard(state.db, {
            larkMessageId: sent.messageId,
            larkChatId: chatId,
            executionId,
            cardKitId: created.cardId,
          });
        }
        let sequence = 1;
        let streamingClosed = false;
        return {
          update: async (wfState) => {
            if (wfState.status === "waiting_human" && !streamingClosed) {
              sequence += 1;
              await cardClient.closeStreaming(created.cardId, sequence).catch(() => null);
              streamingClosed = true;
            }
            sequence += 1;
            const res = await cardClient.updateCard(
              created.cardId,
              renderWorkflowCard(wfState),
              sequence,
            );
            if (!res.ok) return false;
            if (
              (wfState.status === "success" || wfState.status === "failure") &&
              !streamingClosed
            ) {
              sequence += 1;
              await cardClient.closeStreaming(created.cardId, sequence).catch(() => null);
              streamingClosed = true;
            }
            return true;
          },
        };
      } catch {
        return null;
      }
    },
    setCardHost: (url) => {
      cardHost = url ?? args.webUrl ?? null;
    },
    onLarkConfigLoaded: (cfg) => {
      cachedLarkAccessConfig = cfg;
      cachedLarkAccessConfigAt = Date.now();
    },
    // ADR 0067: a stranger's DM becomes a request the operator answers. The
    // stranger is told once; the operator gets one line per person, with the
    // exact command to send back.
    onAccessRequested: async ({ openId, chatId }) => {
      // A p2p chat is named after the person, so the operator can recognize
      // them instead of reading an open_id. Best effort: no name is fine.
      const chatName = await cardClient.getChatInfo(chatId).catch(() => null);
      const { row, created } = recordAccessRequest(state.db, {
        openId,
        chatId,
        displayName: chatName?.name ?? "",
        now: Date.now(),
      });
      if (row.status !== "pending") {
        console.log(`[lark-bot] access request from ${openId} ignored: already ${row.status}`);
        return;
      }
      if (created) {
        await sendTextOnly(profile, chatId, requesterPendingText());
      }
      for (const owner of await ownersOf()) {
        const sent = await sendTextOnly(
          profile,
          "",
          ownerNoticeText({
            displayName: row.displayName,
            openId,
            created,
          }),
          { toUserId: owner },
        );
        if (!sent.ok) console.error(`[lark-bot] owner notice failed: ${sent.error}`);
      }
    },
    onAccessCommand: async ({ operatorId, command }) => {
      const approve = command.kind === "approve";
      const existing = getAccessRequest(state.db, command.openId);
      if (existing?.status !== "pending") {
        await sendTextOnly(profile, "", "没有待处理的申请（可能已经批复过）。", {
          toUserId: operatorId,
        });
        return;
      }
      if (approve) {
        const granted = await grantSender(command.openId);
        if (!granted) {
          await sendTextOnly(
            profile,
            "",
            `批准 ${command.openId} 失败（后端写入白名单失败），申请仍保留为待处理，请稍后重试。`,
            { toUserId: operatorId },
          );
          return;
        }
      }
      const changed = decideAccessRequest(state.db, {
        openId: command.openId,
        approve,
        decidedBy: operatorId,
        now: Date.now(),
      });
      if (!changed) {
        await sendTextOnly(profile, "", "没有待处理的申请（可能已经批复过）。", {
          toUserId: operatorId,
        });
        return;
      }
      const req = getAccessRequest(state.db, command.openId);
      if (req) {
        await sendTextOnly(
          profile,
          req.chatId,
          approve ? requesterApprovedText() : requesterDeniedText(),
        );
      }
      await sendTextOnly(profile, "", ownerDecidedText({ openId: command.openId, approve }), {
        toUserId: operatorId,
      });
    },
    onCommandReply: async (chatId, text, conversationId) => {
      // Chat-wide notice ("nothing to stop"), or topic-pinned notice (`/bind`),
      // answered in the target topic (or chat's newest topic) rather than
      // spawning an orphan topic.
      const targetConversation = conversationId ?? newestConversationForChat(state.db, chatId);
      const result = targetConversation
        ? await sendIntoTopic({
            db: state.db,
            profile,
            chatId,
            conversationId: targetConversation,
            text,
            replyMode: replyModeForChat(chatId),
          })
        : await sendTextOnly(profile, chatId, text);
      if (!result.ok) {
        console.error(`[lark-bot] command reply failed: ${result.error}`);
      }
    },
  });

  if (result.action === "consumed") {
    console.log(
      `[lark-bot] ingested: ${event.chat_type} seq=${result.ledgerSeq} triggered=${result.triggered} chat=${event.chat_id} thread=${event.thread_id ?? "-"} root=${event.root_id ?? "-"} reply_to=${event.reply_to ?? "-"}`,
    );
  }
}

// #83: while this conversation's previous input is still queued, added messages
// accumulate and ship as ONE input (with the count in its text) instead of each
// becoming its own run. Idle conversations hold nothing — see merge-hold.ts for
// why the first shape (a 600ms window) was wrong.
const merger = new MergeHold<LarkMessageEvent>({
  // A hold that is never released (its input got cancelled, its watcher went
  // away) must not swallow messages: this cap delivers them late instead.
  maxHoldMs: 30_000,
  dedupKey: (event) => event.message_id || event.event_id,
  onFlush: async (batch) => {
    const [first, ...rest] = batch;
    if (!first) return;
    if (rest.length === 0) {
      await runIngest(first);
      return;
    }
    console.log(
      `[lark-bot] merged ${batch.length} messages from ${first.sender_id} in ${first.chat_id}`,
    );
    await runIngest({
      ...first,
      content: renderMergedMessages(batch.map((event) => event.content)),
    });
  },
});

function isControlCommandEvent(event: LarkMessageEvent): boolean {
  if (parseSlashCommand(event.content, event.mentions) !== null) return true;
  return parseOwnerCommand(event.content) !== null;
}

/** The key holds are tracked under: `<conversationId>:<sender_id>` so messages
 *  from different actors never coalesce under one sender's identity. DMs resolve
 *  directly via `newestConversationForChat` (ADR 0067 D4: DMs have no topic rows). */
function mergeKeyOf(event: LarkMessageEvent): string {
  if (event.chat_type !== "group") {
    const newest = newestConversationForChat(state.db, event.chat_id);
    return newest ? `${newest}:${event.sender_id}` : `new:${event.chat_id}:${event.sender_id}`;
  }
  const keys = topicLookupKeys(event);
  for (const key of keys) {
    const conversationId = findConversationByTopicKey(state.db, event.chat_id, key);
    if (conversationId) return `${conversationId}:${event.sender_id}`;
  }
  if (keys.length === 0) {
    const newest = newestConversationForChat(state.db, event.chat_id);
    if (newest) return `${newest}:${event.sender_id}`;
  }
  return `new:${event.chat_id}:${event.sender_id}:${keys.join(",")}`;
}

/** One inbound message, already adapted to the shared contract by
 *  `toLarkMessageEvent` (ADR 0044). */
async function handleEvent(event: LarkMessageEvent): Promise<void> {
  if (!ready) {
    console.log(`[lark-bot] first event received — marking ready (event_id=${event.event_id})`);
    ready = true;
  }
  // Receiving a live event over an open socket clears any sticky transient error.
  if (everConnected && channelError && channel.getConnectionStatus()?.state === "connected") {
    channelError = null;
  }

  // Non-user senders and control commands (/new, /clear, /compact, /help, /stop,
  // /run, /approve, /deny) MUST bypass MergeHold so bot messages never piggyback
  // on a user batch and commands execute immediately.
  if (
    (event.sender_type !== undefined && event.sender_type !== "user") ||
    isControlCommandEvent(event)
  ) {
    await runIngest(event);
    return;
  }

  const key = mergeKeyOf(event);
  if (merger.isHolding(key)) {
    if (isMergeable(event)) {
      merger.add(key, event);
      return;
    }
    // An image cannot join a batch: deliver what accumulated first, so the
    // conversation keeps its order.
    await merger.release(key);
  }
  await runIngest(event);
}

// ─── Card action callbacks (ADR 0031 §6; ADR 0044) ───
// Clicks arrive on the same channel connection — no public ingress. The adapter
// rebuilds the NDJSON line this pipeline parses, so the trust model (validate
// against the local run_card row) is unchanged.
const actionBackendClient = createClient(args.backendUrl, args.backendAuthToken);

const AgentLarkConfigSchema = z.object({
  lark: z
    .object({
      enabled: z.boolean().optional(),
      webUrl: z.string().nullable().optional(),
      allowedSenders: z.array(z.string()).optional(),
      ownerIds: z.array(z.string()).optional(),
      groupPolicy: z.enum(["open", "allowlist", "disabled"]).optional(),
      groups: z.unknown().optional(),
      requireMention: z.boolean().optional(),
      respondToMentionAll: z.boolean().optional(),
      replyMode: z.enum(["direct", "thread"]).optional(),
    })
    .optional(),
});

async function fetchLarkAccessConfig(): Promise<LarkAccessConfig | null> {
  try {
    const resp = await actionBackendClient.api.agents({ id: args.agentId }).get();
    if (resp.error) return null;
    const parsed = AgentLarkConfigSchema.safeParse(resp.data);
    if (!parsed.success || !parsed.data.lark) return null;
    const lk = parsed.data.lark;
    const configuredHost = lk.webUrl?.trim();
    cardHost = configuredHost || args.webUrl || null;
    const cfg: LarkAccessConfig = {
      allowedSenders: lk.allowedSenders ?? [],
      ...(lk.ownerIds ? { ownerIds: lk.ownerIds } : {}),
      ...(lk.groupPolicy ? { groupPolicy: lk.groupPolicy } : {}),
      groups: normalizeGroups(lk.groups),
      ...(lk.requireMention !== undefined ? { requireMention: lk.requireMention } : {}),
      ...(lk.respondToMentionAll !== undefined
        ? { respondToMentionAll: lk.respondToMentionAll }
        : {}),
      ...(lk.replyMode ? { replyMode: lk.replyMode } : {}),
    };
    cachedLarkAccessConfig = cfg;
    cachedLarkAccessConfigAt = Date.now();
    return cfg;
  } catch {
    return null;
  }
}

async function ownersOf(): Promise<string[]> {
  const cfg = await fetchLarkAccessConfig();
  if (!cfg) return [];
  const hasExplicitOwners = (cfg.ownerIds?.length ?? 0) > 0;
  const candidates = hasExplicitOwners ? (cfg.ownerIds ?? []) : cfg.allowedSenders;
  return candidates.filter(
    (id) => id !== "*" && (hasExplicitOwners || !isApprovedAccessRequester(state.db, id)),
  );
}

/** ADR 0067: write an approved person into the agent's DM allowlist. Re-read
 *  the list from the backend instead of a cached copy - the operator may have
 *  edited it in the Web a second ago, and a merge on stale data would drop
 *  that edit. Returns false on GET/PATCH failure so callers never wipe owners
 *  or commit stale approval rows. */
async function grantSender(openId: string): Promise<boolean> {
  const cfg = await fetchLarkAccessConfig();
  if (!cfg) {
    console.error(`[lark-bot] granting ${openId} aborted: failed to read current allowlist`);
    return false;
  }
  const current = [...cfg.allowedSenders];
  if (current.includes(openId) || current.includes("*")) return true;
  const patched = await actionBackendClient.api
    .agents({ id: args.agentId })
    .patch({ lark: { enabled: true, allowedSenders: [...current, openId] } });
  if (patched.error) {
    console.error(`[lark-bot] granting ${openId} failed: ${JSON.stringify(patched.error)}`);
    return false;
  }
  return true;
}
const cardActionDeps: CardActionDeps = {
  db: state.db,
  authorizeOperator: async ({ chatId, operatorId }) => {
    const cfg = await fetchLarkAccessConfig();
    if (!cfg) return false;
    const newest = newestConversationForChat(state.db, chatId);
    const binding = newest ? getConversationBinding(state.db, newest) : null;
    const chatType = binding?.chatType ?? "p2p";
    return authorizeChatActor({
      cfg,
      chatId,
      chatType,
      operatorId,
      chatInUse: chatHasConversations(state.db, chatId),
    });
  },
  cancelRun: async (runId) => {
    const { error } = await actionBackendClient.api["agent-runs"]({ runId }).cancel.post();
    return { error: error ?? undefined };
  },
  resolveApproval: async (runId, callId, decision) => {
    const { error } = await actionBackendClient.api["agent-runs"]({ runId }).approval.post({
      callId,
      decision,
    });
    return { error: error ?? undefined };
  },
  cancelQueuedInput: async (inputId) => {
    const record = getInputCard(state.db, inputId);
    if (!record) return { error: "unknown input" };
    const { error } = await actionBackendClient.api
      .conversations({ id: record.conversationId })
      .inputs({ inputId })
      .cancel.post();
    if (!error) {
      await markQueuedCardCancelled({ db: state.db, cardClient }, inputId);
      void merger.releaseMatching((k) => k.startsWith(`${record.conversationId}:`));
    }
    return { error: error ?? undefined };
  },
  steerQueuedInput: async (inputId) => {
    const record = getInputCard(state.db, inputId);
    if (!record) return { error: "unknown input" };
    // keepIfIdle: the turn ending between render and click is not the user's
    // mistake — the message stays queued and the next turn takes it (#64).
    const { error } = await actionBackendClient.api
      .conversations({ id: record.conversationId })
      .inputs({ inputId })
      .steer.post({ keepIfIdle: true });
    if (!error) {
      await markQueuedCardSteered({ db: state.db, cardClient }, inputId);
      void merger.releaseMatching((k) => k.startsWith(`${record.conversationId}:`));
    }
    return { error: error ?? undefined };
  },
  resolveWorkflowHuman: async (executionId, nodeId, approved, opts) => {
    try {
      const answer = opts?.answer ?? { approved };
      const res = await fetch(
        `${args.backendUrl}/api/workflow-executions/human-tasks/batch-resolve`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-auth-token": args.backendAuthToken ?? "",
          },
          body: JSON.stringify({ decisions: [{ executionId, nodeId, answer }] }),
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!res.ok) return { error: { status: res.status } };
      if (opts?.messageId) {
        const cached = workflowNoticeCache.get(opts.messageId);
        if (cached) {
          const nextSeq = cached.sequence + 1;
          const resolvedLabel = opts.label ?? (approved ? "已批准" : "已拒绝");
          await cardClient
            .updateCard(
              cached.cardKitId,
              renderWorkflowNoticeCard({ ...cached.input, resolvedLabel }),
              nextSeq,
            )
            .catch(() => null);
          cached.sequence = nextSeq;
          workflowNoticeCache.delete(opts.messageId);
        }
      }
      return {};
    } catch (err) {
      return { error: { message: err instanceof Error ? err.message : "fetch failed" } };
    }
  },
  handoffWorkflowHuman: async (executionId, nodeId, opts) => {
    try {
      const res = await fetch(
        `${args.backendUrl}/api/workflow-executions/${encodeURIComponent(executionId)}/human-task/handoff`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-auth-token": args.backendAuthToken ?? "",
          },
          body: JSON.stringify({ nodeId }),
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!res.ok) return { error: { status: res.status } };
      if (opts?.messageId) {
        const cached = workflowNoticeCache.get(opts.messageId);
        if (cached) {
          const nextSeq = cached.sequence + 1;
          await cardClient
            .updateCard(
              cached.cardKitId,
              renderWorkflowNoticeCard({
                ...cached.input,
                resolvedLabel: "已交回 Agent 接管（当前会话继续推进）",
                resolvedHeader: { prefix: "🤝 已交回 Agent 接管", template: "indigo" },
              }),
              nextSeq,
            )
            .catch(() => null);
          cached.sequence = nextSeq;
          workflowNoticeCache.delete(opts.messageId);
        }
      }
      return {};
    } catch (err) {
      return { error: { message: err instanceof Error ? err.message : "fetch failed" } };
    }
  },
  replayWorkflowNode: async (executionId, fromNodeId, opts) => {
    try {
      const res = await fetch(
        `${args.backendUrl}/api/workflow-executions/${encodeURIComponent(executionId)}/replay`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-auth-token": args.backendAuthToken ?? "",
          },
          body: JSON.stringify({ fromNodeId }),
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!res.ok) return { error: { status: res.status } };
      const parsedResp = z
        .object({ executionId: z.string().optional() })
        .safeParse(await res.json().catch(() => null));
      const newExecutionId = parsedResp.success ? parsedResp.data.executionId : undefined;
      if (opts?.messageId) {
        const cached = workflowNoticeCache.get(opts.messageId);
        if (cached) {
          const nextSeq = cached.sequence + 1;
          const shortNew = newExecutionId ? `（新执行 ${newExecutionId.slice(0, 12)}）` : "";
          await cardClient
            .updateCard(
              cached.cardKitId,
              renderWorkflowNoticeCard({
                ...cached.input,
                resolvedLabel: `已从节点 \`${fromNodeId}\` 发起重放${shortNew}`,
                resolvedHeader: { prefix: "🔄 已发起节点重放", template: "blue" },
              }),
              nextSeq,
            )
            .catch(() => null);
          cached.sequence = nextSeq;
          workflowNoticeCache.delete(opts.messageId);
        }
      }
      return { ...(newExecutionId ? { newExecutionId } : {}) };
    } catch (err) {
      return { error: { message: err instanceof Error ? err.message : "fetch failed" } };
    }
  },
  resolveProposal: async (proposalId, decision) => {
    try {
      const res = await fetch(
        `${args.backendUrl}/api/proposal-decisions/${encodeURIComponent(proposalId)}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-auth-token": args.backendAuthToken ?? "",
          },
          body: JSON.stringify({ decision }),
          signal: AbortSignal.timeout(20_000),
        },
      );
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        return { error: { status: res.status, body: body.slice(0, 120) } };
      }
      const parsedResp = z
        .object({ summary: z.string().optional() })
        .safeParse(await res.json().catch(() => null));
      const summary = parsedResp.success ? parsedResp.data.summary : undefined;
      const existing = getProposalCardByProposalId(state.db, proposalId);
      const cached = proposalItemCache.get(proposalId);
      if (existing?.cardKitId && cached) {
        const nextSeq = existing.sequence + 1;
        const updatedItem: LarkProposalItem = {
          ...cached,
          status: decision,
          resolutionSummary: summary ?? cached.resolutionSummary,
        };
        proposalItemCache.set(proposalId, updatedItem);
        await cardClient
          .updateCard(
            existing.cardKitId,
            renderProposalCard(updatedItem, { webUrl: cardHost }),
            nextSeq,
          )
          .catch(() => null);
        updateProposalCardState(state.db, proposalId, { status: decision, sequence: nextSeq });
      }
      return {};
    } catch (err) {
      return { error: { message: err instanceof Error ? err.message : "fetch failed" } };
    }
  },
  resolveAsk: async ({ runId, callId, questionId, selectedValue, freeText }) => {
    const { error } = await actionBackendClient.api["product-tools"].ask.resolve.post({
      runId,
      callId,
      answer: {
        answers: [
          {
            id: questionId,
            selectedValues: selectedValue ? [selectedValue] : [],
            freeText: freeText ?? "",
          },
        ],
      },
    });
    return { error: error ?? undefined };
  },
  submitRunFeedback: async ({ runId, rating, tag }) => {
    const FeedbackResponseSchema = z
      .object({
        requirementAction: z
          .object({
            action: z.enum(["none", "keep_open", "closed", "reopened"]),
            requirementId: z.string().optional(),
            title: z.string().optional(),
          })
          .optional(),
      })
      .passthrough();

    const applyAction = async (
      reqAction:
        | {
            action: "none" | "keep_open" | "closed" | "reopened";
            requirementId?: string;
            title?: string;
          }
        | undefined,
    ) => {
      const nextFeedback: RunCardFeedbackState = {
        rating,
        ...(tag ? { tag } : {}),
        ...(reqAction?.action === "closed" && reqAction.requirementId && reqAction.title
          ? { closedRequirement: { id: reqAction.requirementId, title: reqAction.title } }
          : {}),
        ...(reqAction?.action === "reopened" && reqAction.requirementId && reqAction.title
          ? { reopenedRequirement: { id: reqAction.requirementId, title: reqAction.title } }
          : {}),
      };
      await redrawRunCardFeedback(runId, nextFeedback);
    };

    const requestPromise = (async () => {
      const res = await fetch(`${args.backendUrl}/api/run-feedback`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-auth-token": args.backendAuthToken ?? "",
        },
        body: JSON.stringify({
          feedbackId: `lark:${runId}`,
          runId,
          rating,
          tags: tag ? [tag] : [],
        }),
        signal: AbortSignal.timeout(18_000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        return { error: { status: res.status, body: body.slice(0, 120) } as unknown };
      }
      const parsed = FeedbackResponseSchema.safeParse(await res.json().catch(() => null));
      return {
        reqAction: parsed.success ? parsed.data.requirementAction : undefined,
      };
    })();

    // Feishu's card callback ack times out at ~3s, whereas 👍 may run an AI
    // closure check. Race against 1.5s: fast responses redraw once immediately;
    // slower ones ack "已赞" right away and patch in the archive notice when done.
    if (rating === "up") {
      const settled = await Promise.race([
        requestPromise.then((r) => ({ kind: "done" as const, res: r })),
        new Promise<{ kind: "slow" }>((resolve) =>
          setTimeout(() => resolve({ kind: "slow" }), 1500),
        ),
      ]);
      if (settled.kind === "done") {
        if ("error" in settled.res && settled.res.error) return { error: settled.res.error };
        await applyAction(settled.res.reqAction);
        return {};
      }
      await redrawRunCardFeedback(runId, { rating: "up" });
      void requestPromise
        .then(async (r) => {
          if ("error" in r && r.error) return;
          if (r.reqAction?.action === "closed") {
            await applyAction(r.reqAction);
          }
        })
        .catch(() => {});
      return {};
    }

    try {
      const res = await requestPromise;
      if ("error" in res && res.error) return { error: res.error };
      await applyAction(res.reqAction);
      return {};
    } catch (err) {
      return { error: { message: err instanceof Error ? err.message : "fetch failed" } };
    }
  },
  reopenRequirement: async ({ runId, requirementId }) => {
    try {
      const res = await fetch(
        `${args.backendUrl}/api/requirements/${encodeURIComponent(requirementId)}`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "x-auth-token": args.backendAuthToken ?? "",
          },
          body: JSON.stringify({ status: "open" }),
          signal: AbortSignal.timeout(12_000),
        },
      );
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        return { error: { status: res.status, body: body.slice(0, 120) } };
      }
      const prev = sealedCardCache.get(runId)?.state.feedback;
      await redrawRunCardFeedback(runId, {
        rating: prev?.rating ?? "up",
        ...(prev?.closedRequirement ? { closedRequirement: prev.closedRequirement } : {}),
        undone: true,
      });
      return {};
    } catch (err) {
      return { error: { message: err instanceof Error ? err.message : "fetch failed" } };
    }
  },
  log: (message) => console.log(`[lark-bot] ${message}`),
};

// ─── Handlers on the channel created above ───
/** A click must come back with an answer: the platform shows the user whatever
 *  the handler returns (ADR 0044 decision 3), and a handler that returns
 *  nothing reads as "the target service did not respond". */
function cardActionToast(outcome: string): CardActionResponse {
  const text: Record<string, string> = {
    stopped: "已停止这个 run",
    answered: "已提交",
    approved: "已批准执行",
    "approved-always": "已允许本轮同类操作",
    denied: "已拒绝",
    "rejected-always": "已拒绝本轮同类操作",
    "workflow-human-resolved": "已提交审批决定",
    "proposal-adopted": "已采纳并应用提案",
    "proposal-discarded": "已丢弃该提案",
    "proposal-failed": "提案处理失败，请前往 Web 查看",
    "input-cancelled": "已取消这条排队消息",
    "input-steered": "已作为追加指示发送",
    "feedback-up": "已记录点赞",
    "feedback-down": "已记录反馈，可点选原因或继续说明",
    "feedback-tagged": "已记录原因，下一轮会按此调整",
    "req-reopened": "已撤销归档，事项恢复进行中",
    "feedback-failed": "反馈提交失败，请稍后重试",
    unauthorized: "你没有权限操作这张卡片",
    rejected: "这张卡片已失效或不属于这个会话",
    duplicate: "这条操作已经处理过了",
  };
  const ok =
    outcome === "stopped" ||
    outcome === "answered" ||
    outcome === "approved" ||
    outcome === "approved-always" ||
    outcome === "denied" ||
    outcome === "rejected-always" ||
    outcome === "workflow-human-resolved" ||
    outcome === "proposal-adopted" ||
    outcome === "proposal-discarded" ||
    outcome === "input-cancelled" ||
    outcome === "input-steered" ||
    outcome === "feedback-up" ||
    outcome === "feedback-down" ||
    outcome === "feedback-tagged" ||
    outcome === "req-reopened";
  return {
    toast: { type: ok ? "success" : "error", content: text[outcome] ?? `未处理：${outcome}` },
  };
}

channel.on({
  comment: async (evt) => {
    const trigger = toCommentTrigger(evt);
    if (!trigger) {
      console.warn("[lark-bot] dropped an unusable comment event");
      return;
    }
    // ADR 0044 decision 5: never answer our own kind. The platform does not
    // notify us about a bot's own comment today (measured), so this is the
    // guard for the future rather than the reason the early spikes saw nothing.
    if (trigger.fromAgent) {
      console.log(`[lark-bot] comment ignored (agent-originated): ${trigger.commentId}`);
      return;
    }
    // Enforce allowlist BEFORE both pending-action approval resolution AND new
    // run triggers so unallowlisted doc collaborators cannot drive runs or
    // forge approvals in parked comment threads.
    const cfg = await fetchLarkAccessConfig();
    if (!cfg || !matchesAllowlist(cfg.allowedSenders, trigger.operatorOpenId)) {
      console.log(
        `[lark-bot] comment skipped (unauthorized operator=${trigger.operatorOpenId}) comment=${trigger.commentId}`,
      );
      return;
    }
    // A reply in a parked thread answers the question instead of starting a run
    // (ADR 0037's rule) - checked BEFORE the mention gate, because "允许" is not
    // an @-mention and the mention gate would drop it.
    if (await maybeResolveCommentPending(trigger)) return;
    // Only an @-mention of the bot starts a turn.
    if (!trigger.mentionedBot) {
      console.log(`[lark-bot] comment ignored (bot not mentioned): ${trigger.commentId}`);
      return;
    }
    return handleComment(trigger).catch((err) => {
      console.error(
        `[lark-bot] comment handling failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  },
  message: (msg) => {
    const event = toLarkMessageEvent(msg);
    if (!event) {
      console.warn(`[lark-bot] dropped an unusable message event: ${msg.messageId}`);
      return;
    }
    return handleEvent(event).catch((err) => {
      console.error(
        `[lark-bot] event handling failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  },
  cardAction: async (action: SdkCardActionEvent) => {
    const outcome = await handleCardActionLine(toCardActionLine(action), cardActionDeps).catch(
      (err) => {
        console.error(
          `[lark-bot] card action failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return "error";
      },
    );
    console.log(`[lark-bot] card action: ${outcome}`);
    return cardActionToast(outcome);
  },
  error: (err) => {
    const detail = `${err.code} ${err.message}`.trim();
    console.error(`[lark-bot] channel error: ${detail}`);
    channelError = `Lark channel error: ${detail}`;
    if (/auth|secret|token|credential|10003|10014|99991663|401|403/i.test(detail)) {
      authError = channelError;
    }
    void emitHeartbeat();
  },
  reconnecting: () => {
    console.warn("[lark-bot] channel reconnecting");
    channelError = channelError ?? "Lark WebSocket reconnecting";
    void emitHeartbeat();
  },
  reconnected: () => {
    console.log("[lark-bot] channel reconnected");
    channelError = null;
    unrecoverableError = null;
    void probeActiveCredentials(true).finally(() => emitHeartbeat());
  },
});

// Verify credentials and establish the long connection BEFORE ever reporting
// "running". If auth fails (e.g. rotated/invalid secret), immediately post an
// "error" heartbeat so the Web Channels page surfaces the failure right away.
await probeActiveCredentials(true);
if (effectiveAuthError()) {
  await emitHeartbeat();
  try {
    unlinkSync(state.pidFile);
  } catch {
    /* best-effort */
  }
  state.db.close();
  console.error(`[lark-bot] aborting startup due to credential error: ${effectiveAuthError()}`);
  process.exit(1);
}

try {
  await channel.connect();
  everConnected = true;
  channelError = null;
  unrecoverableError = null;
} catch (err) {
  const detail = err instanceof Error ? err.message : String(err);
  channelError = `Lark connect failed: ${detail}`;
  await probeActiveCredentials(true);
  await emitHeartbeat();
  try {
    unlinkSync(state.pidFile);
  } catch {
    /* best-effort */
  }
  state.db.close();
  console.error(`[lark-bot] channel.connect failed: ${detail}`);
  process.exit(1);
}

console.log(
  `[lark-bot] channel connected app=${appId} status=${JSON.stringify(channel.getConnectionStatus())}`,
);

// Preload the agent's live Lark config (including replyMode) before starting
// restored watchers and queued cards.
await fetchLarkAccessConfig();
// Start restored watchers/cards only after credentials & channel are live.
startRestoredWatchers();

// Emit first truthful heartbeat immediately, then resolve chat names and
// republish so Web sees group display names right after boot.
void emitHeartbeat().then(() =>
  refreshChatNames()
    .then(() => emitHeartbeat())
    .catch(() => {}),
);
let heartbeatInflight = false;
const heartbeatTimer = setInterval(() => {
  if (heartbeatInflight) return;
  heartbeatInflight = true;
  void probeActiveCredentials()
    .then(() => emitHeartbeat())
    .catch(() => {})
    .finally(() => {
      heartbeatInflight = false;
    });
  void refreshChatNames();
}, 30_000);

// Idempotent graceful shutdown shared by SIGTERM and SIGINT.
const cleanup = () => {
  clearInterval(heartbeatTimer);
  clearInterval(p2pFallbackTimer);
  // Release PID lock so a new instance can start
  try {
    unlinkSync(state.pidFile);
  } catch {
    /* best-effort */
  }
  for (const [, w] of watchers) w.close();
  watchers.clear();
  watcherChats.clear();
  ephemeralWatchers.clear();
  latestChatStates.clear();
  for (const [, c] of cardWatchers) c.close();
  cardWatchers.clear();
};

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[lark-bot] ${signal} — draining held messages, disconnecting channel`);
  // Flush held batches before teardown (bounded so shutdown never hangs).
  await Promise.race([merger.flushAll().catch(() => {}), Bun.sleep(5_000)]);
  cleanup();
  await Promise.race([channel.disconnect().catch(() => {}), Bun.sleep(3_000)]);
  try {
    state.db.close();
  } catch {
    /* best-effort */
  }
  process.exit(0);
}

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

console.log(
  `[lark-bot] started for agent=${args.agentId} profile=${profile} conversations=${state.restoredConversationIds.length}`,
);
