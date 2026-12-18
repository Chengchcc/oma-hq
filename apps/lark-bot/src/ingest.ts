import type { Database } from "bun:sqlite";
import { parseOwnerCommand } from "./access-requests.js";
import {
  assignTopicKeys,
  chatHasConversations,
  confirmInbound,
  findConversationByTopicKey,
  forgetConversationBinding,
  getConversationBinding,
  getConversationNotifyMode,
  getMemberBinding,
  inboundExists,
  isApprovedAccessRequester,
  listActiveRunCards,
  listTopicKeys,
  newestConversationForChat,
  putConversationBinding,
  putMemberBinding,
  rebindConversation,
  rememberTopicKeys,
  replaceChatConversationBinding,
  reserveInbound,
  setConversationNotifyMode,
  setTopicRoot,
  upsertConversationBinding,
} from "./bindings-sqlite.js";
import { createClient } from "./client.js";
import type { LarkMessageEvent } from "./event-parser.js";
import { isBotMentioned, isMentionAll } from "./event-parser.js";
import { larkImageKeysOf, stripImageMarkers } from "./image-fetch.js";
import {
  decideInbound,
  type LarkAccessConfig,
  normalizeGroups,
  resolveReplyMode,
} from "./inbound-policy.js";
import type { WorkflowCardState } from "./run-card/workflow-card.js";
import { parseSlashCommand, SLASH_HELP_TEXT } from "./slash-commands.js";
import { topicKeysToRemember, topicLookupKeys, topicRootMessageId } from "./topic-routing.js";

export interface IngestContext {
  db: Database;
  selfAgentId: string;
  selfAgentName: string;
  botDisplayName: string | null;
  backendUrl: string;
  backendAuthToken: string | null;
  profile: string;
  /** Reply to a control command (/stop, /bind) — direct text send, not a
   * conversation message. Optional `conversationId` pins the reply into that
   * conversation's topic instead of guessing the chat's newest topic. */
  onCommandReply?: (chatId: string, text: string, conversationId?: string) => Promise<void>;
  /** ADR 0067: a DM from someone outside the allowlist is an access request.
   *  The caller persists it and tells both sides; ingest only decides that it
   *  IS one (the policy stays pure). */
  onAccessRequested?: (input: { openId: string; chatId: string }) => Promise<void>;
  /** ADR 0067: the operator's `/approve`/`/deny` in their own DM. Only called
   *  when the sender IS an owner - the check lives here, where the config is. */
  onAccessCommand?: (input: {
    operatorId: string;
    command: { kind: "approve" | "deny"; openId: string };
  }) => Promise<void>;
  /** ADR 0067: the agent's Web-configured host for card links (null = none),
   *  recorded per event so a card carries an address the operator can reach. */
  setCardHost?: (url: string | null) => void;
  /** Notify the caller whenever the agent's live Lark access/reply config is
   *  read so outbound card/reply paths reuse the latest replyMode. */
  onLarkConfigLoaded?: (cfg: LarkAccessConfig) => void;
  /** Create + send the workflow progress card for this chat; null = no card
   *  (not configured or the platform refused) and the watcher falls back to
   *  plain text lines. */
  onWorkflowCard?: (
    chatId: string,
    workflowId: string,
    executionId?: string,
  ) => Promise<{ update: (state: WorkflowCardState) => Promise<boolean> } | null>;
  /** Called when a new conversation is bound (one per topic) — allows
   *  dynamic AHP subscription. `skipInitialHistory` suppresses re-sending
   *  pre-existing Web turns when `/bind` attaches an existing conversation. */
  onNewBinding?: (
    conversationId: string,
    larkChatId: string,
    opts?: { skipInitialHistory?: boolean },
  ) => void;
  /** Called when a stale binding is forgotten (404 from backend) so the caller
   *  closes and deletes its orphaned AHP watcher. */
  onForgetBinding?: (conversationId: string) => void;
  /** Called when an existing conversation binding is rebound to a new
   *  conversation (e.g. `/new` inside a group topic). */
  onRebindBinding?: (
    oldConversationId: string,
    newConversationId: string,
    larkChatId: string,
  ) => void;
  /** Fetch a Feishu image (#65): a message's image is a resource of that
   *  message, so the id is part of the call. Absent or failed = logged; a
   *  message that is nothing but an unresolvable image is skipped. */
  fetchImage?: (
    messageId: string,
    fileKey: string,
  ) => Promise<{ base64: string; mediaType: string } | null>;
  /** M15.1: Called for each triggered run — starts streaming card lifecycle */
  /** ADR 0060 D3: `agentId` says WHOSE run started. A surface speaks for one
   *  agent; a worker's run must not get this agent's card. */
  onTriggeredRun?: (
    runId: string,
    conversationId: string,
    sourceMessageId: string,
    agentId?: string,
  ) => void;
  /** ADR 0037: called for a message that has to WAIT — it became a queued
   *  input behind the running turn, so it gets its own card saying so. */
  onQueuedInput?: (
    inputId: string,
    conversationId: string,
    sourceMessageId: string,
    agentId?: string,
  ) => void;
}
export interface IngestResult {
  action: "consumed" | "skipped" | "error";
  conversationId?: string;
  ledgerSeq?: number;
  triggered: boolean;
  triggeredRuns: Array<{ agentId: string; runId: string }>;
}

/**
 * Process one Lark message event through the reserve→POST→confirm pipeline.
 * See spec §4.3 for the full pseudocode and rationale.
 */
/** Download each key, keeping order; failures drop out (a caption with a
 *  dead image still posts its text). Capped at four: a picture flood is not a
 *  conversation. */
async function resolveImages(
  keys: readonly string[],
  fetchImage: (imageKey: string) => Promise<{ base64: string; mediaType: string } | null>,
): Promise<Array<{ type: "image"; mediaType: string; base64: string }>> {
  const settled = await Promise.all(keys.slice(0, 4).map((key) => fetchImage(key)));
  return settled.flatMap((image) =>
    image ? [{ type: "image" as const, mediaType: image.mediaType, base64: image.base64 }] : [],
  );
}

/** One shared "what exists" line for both the bare /run listing and a typo:
 *  the list is fetched from the same endpoint the web console uses. */
async function listHint(client: ReturnType<typeof createClient>): Promise<string> {
  try {
    const { data } = await client.api["workflow-definitions"].get();
    const ids = (data?.definitions ?? [])
      .filter((d) => d.valid && !d.scriptNodesBlocked)
      .map((d) => d.workflowId);
    return ids.length > 0 ? `可用的是：${ids.join("、")}。` : "当前没有任何可用的 workflow。";
  } catch {
    return "";
  }
}

/** Node-level progress diff: which node ids completed since last look.
 *  Pure so the diff itself is testable without waiting on poll intervals. */
export function newlyCompleted(
  seen: ReadonlySet<string>,
  nodeRuns: ReadonlyArray<{ nodeId?: unknown; status?: unknown }>,
): string[] {
  return nodeRuns
    .filter(
      (r): r is { nodeId: string; status: string } =>
        typeof r.nodeId === "string" && r.status === "completed",
    )
    .map((r) => r.nodeId)
    .filter((id) => !seen.has(id));
}

/** Flow-back, terminal slice: a workflow started from chat reports its
 *  outcome back to the same chat. Polls the execution detail every 5s (cap
 *  30min, 5 consecutive failures = lost); live card updates are the next
 *  slice - this closes the loop so /run is never fire-and-forget. */
const WORKFLOW_FETCH_TIMEOUT_MS = 15_000;

/** Per-scope single-flight lock so concurrent first messages (or concurrent 404
 *  re-opens) for the same DM/topic serialize room creation instead of spawning
 *  duplicate backend conversations and orphaned watchers. */
const roomOpenLocks = new Map<string, Promise<void>>();

async function withScopeLock<T>(scopeKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = roomOpenLocks.get(scopeKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  roomOpenLocks.set(scopeKey, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (roomOpenLocks.get(scopeKey) === tail) {
      roomOpenLocks.delete(scopeKey);
    }
  }
}

async function watchExecutionAndReport(opts: {
  executionId: string;
  workflowId: string;
  chatId: string;
  backendUrl: string;
  token: string;
  reply: (chatId: string, text: string) => Promise<void>;
  card?: { update: (state: WorkflowCardState) => Promise<boolean> } | null;
}): Promise<void> {
  let cardOk = opts.card !== null && opts.card !== undefined;
  const deadline = Date.now() + 30 * 60_000;
  let failures = 0;
  let saidWaiting = false;
  const seenNodes = new Set<string>();
  let lastNodes: Array<{ nodeId: string; status: string }> = [];
  let lastFailureReason: string | null = null;
  while (Date.now() < deadline) {
    await new Promise((res) => {
      setTimeout(res, 5_000);
    });
    let body: unknown;
    try {
      const res = await fetch(`${opts.backendUrl}/api/workflow-executions/${opts.executionId}`, {
        headers: { "x-auth-token": opts.token },
        signal: AbortSignal.timeout(WORKFLOW_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      body = await res.json();
      failures = 0;
    } catch {
      failures++;
      if (failures >= 5) {
        await opts.reply(
          opts.chatId,
          `workflow ${opts.workflowId} 的进度跟丢了，请到 Web 控制台查看。`,
        );
        return;
      }
      continue;
    }
    const exec = (body ?? {}) as { status?: string; output?: Record<string, unknown> };
    // Node-level progress, one line per newly completed node: the chat sees
    // the workflow advance instead of one long silence then a verdict.
    try {
      const traceRes = await fetch(
        `${opts.backendUrl}/api/workflow-executions/${opts.executionId}/trace`,
        {
          headers: { "x-auth-token": opts.token },
          signal: AbortSignal.timeout(WORKFLOW_FETCH_TIMEOUT_MS),
        },
      );
      if (traceRes.ok) {
        const trace = (await traceRes.json()) as {
          nodeRuns?: ReadonlyArray<{ nodeId?: unknown; status?: unknown; error?: unknown }>;
        };
        const rawNodes = trace.nodeRuns ?? [];
        const nodes = rawNodes.map((r) => ({
          nodeId: typeof r.nodeId === "string" ? r.nodeId : "?",
          status: typeof r.status === "string" ? r.status : "unknown",
        }));
        lastNodes = nodes;
        const failedNode = rawNodes.find((r) => r.status === "failed");
        if (failedNode && typeof failedNode.error === "string" && failedNode.error.length > 0) {
          lastFailureReason = failedNode.error.slice(0, 200);
        }
        const fresh = newlyCompleted(seenNodes, rawNodes);
        if (fresh.length > 0) {
          for (const id of fresh) seenNodes.add(id);
          if (cardOk && opts.card) {
            cardOk = await opts.card.update({
              workflowId: opts.workflowId,
              status: "running",
              executionId: opts.executionId,
              nodes,
            });
          }
          if (!cardOk) {
            await opts.reply(
              opts.chatId,
              `workflow ${opts.workflowId} 进度：${fresh.join("、")} 完成（累计 ${seenNodes.size} 个节点）。`,
            );
          }
        }
      }
    } catch {
      /* progress is best-effort; the terminal verdict is the contract */
    }
    if (exec.status === "waiting_human" && !saidWaiting) {
      saidWaiting = true;
      const waitingNodeId = lastNodes.find((n) => n.status === "waiting_human")?.nodeId;
      if (cardOk && opts.card && waitingNodeId) {
        // The card itself asks the question now: approve/deny buttons in
        // place, no detour through the web console.
        cardOk = await opts.card.update({
          workflowId: opts.workflowId,
          status: "waiting_human",
          executionId: opts.executionId,
          waitingNodeId,
          nodes: lastNodes,
        });
      }
      await opts.reply(
        opts.chatId,
        waitingNodeId && cardOk
          ? `workflow ${opts.workflowId} 在等确认，可直接点卡片上的按钮。`
          : `workflow ${opts.workflowId} 在等人工确认，请到 Web 处理。`,
      );
      continue;
    }
    if (exec.status === "success" || exec.status === "failure" || exec.status === "custom") {
      const cardStatus = exec.status === "failure" ? "failure" : "success";
      if (cardOk && opts.card) {
        // No assignment: the card is frozen after this; nobody reads it again.
        await opts.card.update({
          workflowId: opts.workflowId,
          status: cardStatus,
          nodes: lastNodes,
          outputSummary:
            exec.output && Object.keys(exec.output).length > 0
              ? JSON.stringify(exec.output).slice(0, 300)
              : undefined,
        });
      }
      const summary =
        exec.output && Object.keys(exec.output).length > 0
          ? ` 输出：${JSON.stringify(exec.output).slice(0, 300)}`
          : "";
      await opts.reply(
        opts.chatId,
        `workflow ${opts.workflowId} ${exec.status === "failure" ? "失败了" : "跑完了"}。${exec.status === "failure" && lastFailureReason ? ` 原因：${lastFailureReason}` : ""}${summary}`,
      );
      return;
    }
  }
  await opts.reply(
    opts.chatId,
    `workflow ${opts.workflowId} 已超过 30 分钟仍在运行，请到 Web 控制台查看最新进度。`,
  );
}

/** A 404 from the messages route: the conversation no longer exists. Anything
 *  else (a 500, an invalid body) is a real fault and must not trigger recreation
 *  - that would silently throw away the operator's room on a transient error. */
function isGone(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const status = (error as { status?: unknown }).status;
  if (status === 404) return true;
  const value = (error as { value?: unknown }).value;
  const message =
    typeof value === "object" && value !== null && "error" in value
      ? String((value as { error: unknown }).error)
      : "";
  return /not found/i.test(message);
}

export async function ingest(event: LarkMessageEvent, ctx: IngestContext): Promise<IngestResult> {
  const { db, selfAgentId, botDisplayName, backendUrl, backendAuthToken, onNewBinding } = ctx;
  const client = createClient(backendUrl, backendAuthToken);

  // ─── H7: sender authorization, BEFORE any binding/conversation state ───
  // Bot senders never drive a run (bot-to-bot loop guard); humans must be
  // on the agent's open_id allowlist when one is configured. Empty
  // allowlist = single-operator default, everyone allowed.
  if (event.sender_type !== undefined && event.sender_type !== "user") {
    return { action: "skipped", triggered: false, triggeredRuns: [] };
  }
  const agentRes = await client.api.agents({ id: selfAgentId }).get();
  const agentData: unknown = agentRes.data;
  if (
    agentRes.error ||
    typeof agentData !== "object" ||
    agentData === null ||
    !("lark" in agentData)
  ) {
    console.error(`[ingest] agent config fetch failed: ${JSON.stringify(agentRes.error)}`);
    return { action: "error", triggered: false, triggeredRuns: [] };
  }
  // The agent's lark config comes back as JSON with the DTO's field names
  // (agent/http.ts). Single-step cast at a wire boundary the contract test
  // tracks; the policy module validates every field it reads.
  // The DTO's `groups` is an array; normalizeGroups accepts both shapes so the
  // per-chat rules key the way decideInbound expects (they were inert before).
  const wireLark = agentData.lark as LarkAccessConfig & { groups?: unknown };
  const larkCfg: LarkAccessConfig = { ...wireLark, groups: normalizeGroups(wireLark.groups) };
  ctx.onLarkConfigLoaded?.(larkCfg);
  const replyMode = resolveReplyMode(larkCfg, event.chat_id);
  const latestChatConvId = newestConversationForChat(db, event.chat_id);
  const latestChatBinding = latestChatConvId ? getConversationBinding(db, latestChatConvId) : null;
  // Plain groups default to direct cards (1 chat = 1 conversation); native
  // Feishu topic chats (carrying `thread_id` or `chatMode === "topic"`) and
  // groups explicitly configured with `replyMode: "thread"` use topic routing.
  const useThread =
    event.chat_type === "group" &&
    (Boolean(event.thread_id) || latestChatBinding?.chatMode === "topic" || replyMode === "thread");
  // ADR 0067: the operator configures the card host in the Web; the bot flag is
  // only the fallback. Recorded here because this is where the config is read.
  const configuredHost = (wireLark as { webUrl?: unknown }).webUrl;
  if (typeof configuredHost === "string" && configuredHost !== "") {
    ctx.setCardHost?.(configuredHost);
  }
  const mentionedBot = isBotMentioned(event, botDisplayName);
  const mentionAll = isMentionAll(event);
  // Reading the binding is the only way to know whether this chat is already
  // in use, which is what keeps a pre-existing group answering after the
  // group default became "not answered". A read creates no state, so it
  // stays inside the authorize-before-any-side-effect rule.
  const chatInUse = chatHasConversations(db, event.chat_id);
  const decision = decideInbound({
    cfg: larkCfg,
    chatId: event.chat_id,
    chatType: event.chat_type,
    senderId: event.sender_id,
    mentionedBot,
    mentionAll,
    chatInUse,
  });
  // ADR 0067: the operator answers access requests from their own DM. Checked
  // BEFORE the agent turn so `/approve` never becomes a prompt - an owner's
  // command is administration, not conversation. Only an allowlisted sender
  // counts as an owner (a "*" allowlist allows everyone to talk, not to grant).
  if (event.chat_type !== "group") {
    const command = parseOwnerCommand(event.content);
    if (command) {
      const hasExplicitOwners = (larkCfg.ownerIds?.length ?? 0) > 0;
      const owners = (hasExplicitOwners ? (larkCfg.ownerIds ?? []) : larkCfg.allowedSenders).filter(
        (id) => id !== "*" && (hasExplicitOwners || !isApprovedAccessRequester(db, id)),
      );
      if (owners.includes(event.sender_id)) {
        await ctx.onAccessCommand?.({ operatorId: event.sender_id, command });
        console.log(`[ingest] access ${command.kind} by ${event.sender_id} for ${command.openId}`);
        return { action: "consumed", triggered: false, triggeredRuns: [] };
      }
    }
  }
  if (decision.outcome === "skip") {
    // Logged, not silent: "why did the bot ignore this message" is the first
    // question when access control misbehaves, and the reason names the layer.
    console.log(
      `[ingest] skipped (${decision.reason}) chat=${event.chat_id} type=${event.chat_type} sender=${event.sender_id}`,
    );
    // ADR 0067: a stranger's DM is a request, not noise. Told once, so the
    // person is not left thinking the bot is broken.
    if (decision.reason === "dm_denied") {
      await ctx.onAccessRequested?.({
        openId: event.sender_id,
        chatId: event.chat_id,
      });
    }
    return { action: "skipped", triggered: false, triggeredRuns: [] };
  }
  const addressed = decision.outcome === "answer";
  if (!addressed) {
    console.log(`[ingest] observing (${decision.reason}) chat=${event.chat_id}`);
  }

  // ─── Images: keys in the content become bytes, bytes become blocks ───
  // (#65). The key arrives either as the platform's JSON (a bare image
  // message) or INLINE in lark-cli's rendered markdown (a captioned post —
  // the shape a user actually sends, verified live), so the scan runs on every
  // message regardless of type. Captioned text survives; a message that is
  // ONLY an unresolvable image is skipped here, before any state — the same
  // "never trigger a run on nothing" rule as the auth gate.
  let postContent: string | Array<Record<string, unknown>>;
  {
    const keys = ctx.fetchImage ? larkImageKeysOf(event.content) : [];
    const caption = keys.length > 0 ? stripImageMarkers(event.content) : event.content;
    const images =
      keys.length > 0 && ctx.fetchImage
        ? await resolveImages(keys, (key) => ctx.fetchImage!(event.message_id, key))
        : [];
    if (keys.length > 0 && images.length < keys.length) {
      // Not silent: a caption-only post after an image is indistinguishable
      // from a delivery failure unless the failure says so.
      console.log(
        `[ingest] image fetch incomplete chat=${event.chat_id} keys=${keys.length} resolved=${images.length}`,
      );
    }
    if (images.length > 0) {
      postContent = [...(caption.length > 0 ? [{ type: "text", text: caption }] : []), ...images];
    } else if (caption.length > 0) {
      postContent = caption;
    } else if (keys.length > 0) {
      console.log(
        `[ingest] skipped (image unavailable) chat=${event.chat_id} keys=${keys.join(",")}`,
      );
      return { action: "skipped", triggered: false, triggeredRuns: [] };
    } else {
      postContent = event.content;
    }
  }

  // ─── Slash commands (addressed only: DMs or @-mentioned in groups) ───
  const slashCmd = addressed ? parseSlashCommand(event.content, event.mentions) : null;
  if (slashCmd?.kind === "help") {
    await ctx.onCommandReply?.(event.chat_id, SLASH_HELP_TEXT);
    return { action: "consumed", triggered: false, triggeredRuns: [] };
  }
  if (slashCmd?.kind === "notify_mode") {
    if (inboundExists(db, event.event_id, event.message_id)) {
      return { action: "skipped", triggered: false, triggeredRuns: [] };
    }
    reserveInbound(db, event.event_id, event.message_id, event.chat_id);
    const lookupKeysForMode = topicLookupKeys(event);
    let targetConv: string | null = null;
    if (event.chat_type !== "group") {
      targetConv = newestConversationForChat(db, event.chat_id);
    } else {
      for (const k of lookupKeysForMode) {
        const cid = findConversationByTopicKey(db, event.chat_id, k);
        if (cid) {
          targetConv = cid;
          break;
        }
      }
      targetConv ??= newestConversationForChat(db, event.chat_id);
    }
    if (!targetConv) {
      confirmInbound(db, event.event_id, null, null);
      await ctx.onCommandReply?.(
        event.chat_id,
        "当前还没有绑定的会话，先直接对话或使用 `/bind <会话ID>` 绑定后再切换通知模式。",
      );
      return { action: "consumed", triggered: false, triggeredRuns: [] };
    }
    if (slashCmd.mode === null) {
      const current = getConversationNotifyMode(db, targetConv);
      confirmInbound(db, event.event_id, targetConv, null);
      const desc =
        current === "off"
          ? "当前为 **已静音 (`off`)**：此会话不会自动推送审批/提问或最终交付到飞书。发送 `/quiet` 或 `/bind <会话ID>` 可恢复通知。"
          : current === "quiet"
            ? "当前为 **安静模式 (`quiet`)**：仅推送飞书回复、审批/提问与最终交付（不镜像 Web 普通对话，不发中间接力播报）。发送 `/mirror` 可开启 Web 同步镜像。"
            : "当前为 **镜像模式 (`mirror`)**：会同步推送 Web 端对话到飞书（内部 worker 接力仍保持静默）。发送 `/quiet` 可切回安静模式。";
      await ctx.onCommandReply?.(event.chat_id, desc, targetConv);
      return {
        action: "consumed",
        conversationId: targetConv,
        triggered: false,
        triggeredRuns: [],
      };
    }
    setConversationNotifyMode(db, targetConv, slashCmd.mode);
    confirmInbound(db, event.event_id, targetConv, null);
    const reply =
      slashCmd.mode === "quiet"
        ? "已切换为 **安静模式 (`quiet`)**：仅推送飞书回复、审批/提问与最终交付，不再同步刷屏 Web 普通对话。"
        : "已切换为 **镜像模式 (`mirror`)**：Web 端的新回复也会同步推送到此飞书群（内部 worker 接力仍静默）。随时发 `/quiet` 可切回安静模式。";
    await ctx.onCommandReply?.(event.chat_id, reply, targetConv);
    return { action: "consumed", conversationId: targetConv, triggered: false, triggeredRuns: [] };
  }
  if (slashCmd?.kind === "stop") {
    if (inboundExists(db, event.event_id, event.message_id)) {
      return { action: "skipped", triggered: false, triggeredRuns: [] };
    }
    reserveInbound(db, event.event_id, event.message_id, event.chat_id);
    const cards = listActiveRunCards(db, event.chat_id);
    let cancelled = 0;
    let failed = 0;
    for (const card of cards) {
      const { error } = await client.api["agent-runs"]({ runId: card.runId }).cancel.post();
      if (!error) cancelled++;
      else {
        failed++;
        console.error(`[ingest] cancel ${card.runId} failed: ${JSON.stringify(error)}`);
      }
    }
    confirmInbound(db, event.event_id, null, null);
    // Success is silent: the card itself flips to the grey cancelled frame.
    // Text only when there was nothing to stop or a cancel failed.
    if (failed === 0 && cancelled > 0) {
      return { action: "consumed", triggered: false, triggeredRuns: [] };
    }
    const reply =
      failed > 0
        ? `停止失败（${failed} 个任务），请重试或到 Web 处理。`
        : "当前没有正在运行的任务。";
    await ctx.onCommandReply?.(event.chat_id, reply);
    return { action: "consumed", triggered: false, triggeredRuns: [] };
  }
  if (slashCmd?.kind === "compact") {
    if (inboundExists(db, event.event_id, event.message_id)) {
      return { action: "skipped", triggered: false, triggeredRuns: [] };
    }
    reserveInbound(db, event.event_id, event.message_id, event.chat_id);
    const lookupKeysForCompact = topicLookupKeys(event);
    let targetConv: string | null = null;
    if (event.chat_type !== "group") {
      targetConv = newestConversationForChat(db, event.chat_id);
    } else {
      for (const k of lookupKeysForCompact) {
        const cid = findConversationByTopicKey(db, event.chat_id, k);
        if (cid) {
          targetConv = cid;
          break;
        }
      }
      targetConv ??= newestConversationForChat(db, event.chat_id);
    }
    if (!targetConv) {
      confirmInbound(db, event.event_id, null, null);
      await ctx.onCommandReply?.(event.chat_id, "当前还没有进行中的对话。");
      return { action: "consumed", triggered: false, triggeredRuns: [] };
    }
    const { error, status } = await client.api.conversations({ id: targetConv }).compact.post();
    confirmInbound(db, event.event_id, targetConv, null);
    if (error) {
      const reply =
        status === 501
          ? "当前后端未配置会话压缩模型（BACKEND_SUMMARY_MODEL），如需清空上下文请发送 /new。"
          : "压缩对话失败，请稍后重试。";
      await ctx.onCommandReply?.(event.chat_id, reply);
      return {
        action: "consumed",
        conversationId: targetConv,
        triggered: false,
        triggeredRuns: [],
      };
    }
    await ctx.onCommandReply?.(event.chat_id, "已压缩当前对话的历史上下文。");
    return { action: "consumed", conversationId: targetConv, triggered: false, triggeredRuns: [] };
  }
  if (slashCmd?.kind === "run_list") {
    const { data } = await client.api["workflow-definitions"].get();
    const defs = (data?.definitions ?? []).filter((d) => d.valid && !d.scriptNodesBlocked);
    const reply =
      defs.length === 0
        ? "当前没有任何可用的 workflow。"
        : `可用的 workflow（${defs.length} 个）：\n` +
          defs
            .map(
              (d) =>
                `- ${d.workflowId}${d.name ? `（${d.name}）` : ""}${d.description ? ` — ${d.description}` : ""}`,
            )
            .join("\n") +
          "\n用法：/run <名字> <要说的话>";
    await ctx.onCommandReply?.(event.chat_id, reply);
    return { action: "consumed", triggered: false, triggeredRuns: [] };
  }
  if (slashCmd?.kind === "run") {
    if (inboundExists(db, event.event_id, event.message_id)) {
      return { action: "skipped", triggered: false, triggeredRuns: [] };
    }
    reserveInbound(db, event.event_id, event.message_id, event.chat_id);
    const workflowId = slashCmd.workflowId;
    const { data, error } = await client.api["workflow-executions"].post({
      workflowRef: { path: `${workflowId}.workflow.json` },
      input: { source: "lark", chatId: event.chat_id, prompt: slashCmd.prompt },
    });
    confirmInbound(db, event.event_id, null, null);
    const execId = !error ? (data as { executionId?: string }).executionId : undefined;
    const reply = error
      ? `没有启动成：workflow ${workflowId} 不存在。${await listHint(client)}`
      : `已启动 workflow ${workflowId}（执行 ${execId ?? "?"}），跑完我会回来报结果。`;
    await ctx.onCommandReply?.(event.chat_id, reply);
    if (!error && backendAuthToken && execId) {
      const wfCard = await ctx
        .onWorkflowCard?.(event.chat_id, workflowId, execId)
        .catch(() => null);
      void watchExecutionAndReport({
        executionId: execId,
        workflowId,
        chatId: event.chat_id,
        backendUrl,
        token: backendAuthToken,
        reply: async (chatId, text) => {
          await ctx.onCommandReply?.(chatId, text);
        },
        card: wfCard,
      }).catch((err) => {
        console.error(
          `[ingest] workflow watch failed for ${execId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
    return { action: "consumed", triggered: false, triggeredRuns: [] };
  }
  if (slashCmd?.kind === "bind") {
    if (!slashCmd.conversationId) {
      await ctx.onCommandReply?.(
        event.chat_id,
        "用法：/bind <会话ID>（支持直接粘贴 Web 会话链接或点击 Web 顶栏「绑定飞书」复制命令）。",
      );
      return { action: "consumed", triggered: false, triggeredRuns: [] };
    }
    if (inboundExists(db, event.event_id, event.message_id)) {
      return { action: "skipped", triggered: false, triggeredRuns: [] };
    }
    reserveInbound(db, event.event_id, event.message_id, event.chat_id);

    const targetConvId = slashCmd.conversationId;
    const { data: convData, error: convError } = await client.api
      .conversations({ id: targetConvId })
      .get();
    if (convError || typeof convData !== "object" || convData === null) {
      confirmInbound(db, event.event_id, null, null);
      await ctx.onCommandReply?.(
        event.chat_id,
        `未找到会话 \`${targetConvId}\`，请确认会话 ID 是否正确。`,
      );
      return { action: "consumed", triggered: false, triggeredRuns: [] };
    }
    const convRecord = convData as Record<string, unknown>;
    const convAgentId =
      typeof convRecord.agentId === "string" && convRecord.agentId.length > 0
        ? convRecord.agentId
        : null;
    if (convAgentId && convAgentId !== selfAgentId) {
      confirmInbound(db, event.event_id, null, null);
      await ctx.onCommandReply?.(
        event.chat_id,
        `会话 \`${targetConvId}\` 属于成员 \`${convAgentId}\`，与当前机器人（\`${selfAgentId}\`）不匹配，无法绑定。`,
      );
      return { action: "consumed", triggered: false, triggeredRuns: [] };
    }

    const existingBinding = getConversationBinding(db, targetConvId);
    const movedFromOtherChat =
      existingBinding !== null && existingBinding.larkChatId !== event.chat_id;
    const alreadySameChat =
      existingBinding !== null && existingBinding.larkChatId === event.chat_id;

    if (movedFromOtherChat) {
      forgetConversationBinding(db, targetConvId);
      ctx.onForgetBinding?.(targetConvId);
    }

    let mid = getMemberBinding(db, event.chat_id, event.sender_id);
    if (!mid) {
      mid = `human:lark:${event.sender_id}`;
      putMemberBinding(db, event.chat_id, event.sender_id, mid);
    }

    const prevId = newestConversationForChat(db, event.chat_id);
    const prevBinding = prevId ? getConversationBinding(db, prevId) : null;
    const nextCreatedAt = Math.max(Date.now(), (prevBinding?.createdAt ?? 0) + 1);
    const bindRememberKeys = topicKeysToRemember(event);

    // One group = one inbound conversation in flat mode: the new binding
    // replaces every other conversation previously bound to this chat. In
    // topic mode the keys being assigned belong to this topic: assignTopicKeys
    // moves them to the new conversation, and an old owner is unbound only when
    // it has no remaining topic keys in this chat (it may still own another
    // topic, whose binding and watcher must stay alive).
    const replacedConversationIds: string[] = [];
    const binding = {
      conversationId: targetConvId,
      larkChatId: event.chat_id,
      chatType: event.chat_type,
      chatMode:
        alreadySameChat && existingBinding.chatMode
          ? existingBinding.chatMode
          : (prevBinding?.chatMode ?? null),
      topicRootMessageId: useThread ? topicRootMessageId(event) : null,
      createdAt: nextCreatedAt,
    };

    if (!useThread) {
      replacedConversationIds.push(...replaceChatConversationBinding(db, binding));
      if (slashCmd.notifyMode) {
        setConversationNotifyMode(db, targetConvId, slashCmd.notifyMode);
      } else if (getConversationNotifyMode(db, targetConvId) === "off") {
        // `/unbind` mutes the session; an explicit `/bind` is the way back.
        setConversationNotifyMode(db, targetConvId, "quiet");
      }
    } else {
      const previousTopicOwners = new Set<string>();
      for (const key of bindRememberKeys) {
        const owner = findConversationByTopicKey(db, event.chat_id, key);
        if (owner && owner !== targetConvId) previousTopicOwners.add(owner);
      }
      db.transaction(() => {
        upsertConversationBinding(db, binding);
        assignTopicKeys(db, event.chat_id, targetConvId, bindRememberKeys, nextCreatedAt);
        if (slashCmd.notifyMode) {
          setConversationNotifyMode(db, targetConvId, slashCmd.notifyMode);
        }
      })();
      for (const oldId of previousTopicOwners) {
        const oldBinding = getConversationBinding(db, oldId);
        if (oldBinding?.larkChatId !== event.chat_id) continue;
        // assignTopicKeys already reassigned this topic's keys to the target;
        // any keys left for the old conversation belong to other topics.
        if (listTopicKeys(db, event.chat_id, oldId).length > 0) continue;
        forgetConversationBinding(db, oldId);
        replacedConversationIds.push(oldId);
      }
    }

    for (const oldId of replacedConversationIds) {
      ctx.onForgetBinding?.(oldId);
    }

    onNewBinding?.(targetConvId, event.chat_id, { skipInitialHistory: !alreadySameChat });
    confirmInbound(db, event.event_id, targetConvId, null);

    const activeMode = getConversationNotifyMode(db, targetConvId);
    const modeNote =
      activeMode === "mirror"
        ? "当前为镜像模式（`/quiet` 可切安静模式）。"
        : "默认安静模式：仅推飞书回复、审批/提问与最终交付（`/mirror` 可开启 Web 同步镜像）。";

    const rawTitle =
      typeof convRecord.title === "string" && convRecord.title.trim().length > 0
        ? convRecord.title.trim()
        : null;
    const label = rawTitle ? `「${rawTitle}」（${targetConvId}）` : `\`${targetConvId}\``;
    const scopeLabel = useThread ? "此话题" : "当前飞书群";
    const replacedNote =
      replacedConversationIds.length > 0
        ? `已替换旧会话 ${replacedConversationIds.map((id) => `\`${id}\``).join("、")}（旧会话不再向${scopeLabel}推送）。`
        : "";
    const replyText = movedFromOtherChat
      ? `已将会话 ${label} 改绑至当前飞书群（原群已解绑）。${replacedNote}${modeNote}`
      : replacedConversationIds.length > 0
        ? `已绑定会话 ${label} 至${scopeLabel}，${replacedNote}${modeNote}`
        : alreadySameChat
          ? `会话 ${label} 已绑定当前飞书群，已同步到${scopeLabel}。${modeNote}`
          : `已绑定会话 ${label} 至${scopeLabel}（历史消息不重复刷屏）。${modeNote}`;
    await ctx.onCommandReply?.(event.chat_id, replyText, targetConvId);
    return {
      action: "consumed",
      conversationId: targetConvId,
      triggered: false,
      triggeredRuns: [],
    };
  }
  if (slashCmd?.kind === "unbind") {
    if (inboundExists(db, event.event_id, event.message_id)) {
      return { action: "skipped", triggered: false, triggeredRuns: [] };
    }
    reserveInbound(db, event.event_id, event.message_id, event.chat_id);
    if (slashCmd.invalidArgument) {
      confirmInbound(db, event.event_id, null, null);
      await ctx.onCommandReply?.(
        event.chat_id,
        "参数无效。用法：`/unbind`（解绑当前对话最近会话）或 `/unbind <会话ID>`（指定会话解绑/静音）。",
      );
      return { action: "consumed", triggered: false, triggeredRuns: [] };
    }
    let targetConvId: string | null;
    let hadBinding: boolean;
    if (slashCmd.conversationId) {
      const binding = getConversationBinding(db, slashCmd.conversationId);
      if (binding && binding.larkChatId !== event.chat_id) {
        confirmInbound(db, event.event_id, null, null);
        await ctx.onCommandReply?.(
          event.chat_id,
          `会话 \`${slashCmd.conversationId}\` 绑定在其他飞书对话，请到对应对话中解绑。`,
        );
        return { action: "consumed", triggered: false, triggeredRuns: [] };
      }
      targetConvId = slashCmd.conversationId;
      hadBinding = binding !== null;
    } else {
      targetConvId = newestConversationForChat(db, event.chat_id);
      hadBinding = targetConvId !== null;
    }
    if (!targetConvId) {
      confirmInbound(db, event.event_id, null, null);
      await ctx.onCommandReply?.(event.chat_id, "当前没有已绑定的会话，无需解绑。");
      return { action: "consumed", triggered: false, triggeredRuns: [] };
    }
    if (hadBinding) forgetConversationBinding(db, targetConvId);
    setConversationNotifyMode(db, targetConvId, "off");
    ctx.onForgetBinding?.(targetConvId);
    confirmInbound(db, event.event_id, targetConvId, null);
    await ctx.onCommandReply?.(
      event.chat_id,
      hadBinding
        ? `已解绑会话 \`${targetConvId}\`，并关闭该会话的自动兜底推送。发送 /bind <会话ID> 可重新绑定并恢复通知。`
        : `会话 \`${targetConvId}\` 当前未绑定；已关闭该会话的自动兜底推送（静音）。发送 /bind <会话ID> 可重新绑定并恢复通知。`,
    );
    return {
      action: "consumed",
      conversationId: targetConvId,
      triggered: false,
      triggeredRuns: [],
    };
  }
  if (slashCmd?.kind === "new") {
    if (inboundExists(db, event.event_id, event.message_id)) {
      return { action: "skipped", triggered: false, triggeredRuns: [] };
    }
    reserveInbound(db, event.event_id, event.message_id, event.chat_id);
    const { data: convData, error: convError } = await client.api.conversations.post({
      agentId: selfAgentId,
    });
    if (convError || typeof convData !== "object" || convData === null) {
      console.error(`[ingest] /new create conversation failed: ${JSON.stringify(convError)}`);
      confirmInbound(db, event.event_id, null, null);
      await ctx.onCommandReply?.(event.chat_id, "开启新对话失败，请稍后重试。");
      return { action: "error", triggered: false, triggeredRuns: [] };
    }
    const freshRoom = (convData as Record<string, unknown>).conversationId as string;
    const newLookupKeys = topicLookupKeys(event);
    const newRememberKeys = topicKeysToRemember(event);
    let mid = getMemberBinding(db, event.chat_id, event.sender_id);
    if (!mid) {
      mid = `human:lark:${event.sender_id}`;
      putMemberBinding(db, event.chat_id, event.sender_id, mid);
    }

    if (!useThread) {
      // Single-room model (DM per ADR 0067 D4, or plain group in direct replyMode):
      // replace the previous conversation in this chat so only the fresh room
      // remains the inbound target (one chat = one conversation); the old
      // watcher is closed through onForgetBinding.
      const prevId = newestConversationForChat(db, event.chat_id);
      const prevBinding = prevId ? getConversationBinding(db, prevId) : null;
      const nextCreatedAt = Math.max(Date.now(), (prevBinding?.createdAt ?? 0) + 1);
      const replaced = replaceChatConversationBinding(db, {
        conversationId: freshRoom,
        larkChatId: event.chat_id,
        chatType: event.chat_type,
        chatMode: prevBinding?.chatMode ?? null,
        topicRootMessageId: null,
        createdAt: nextCreatedAt,
      });
      for (const oldId of replaced) ctx.onForgetBinding?.(oldId);
      onNewBinding?.(freshRoom, event.chat_id);
    } else {
      let oldTopicConv: string | null = null;
      for (const k of newLookupKeys) {
        const cid = findConversationByTopicKey(db, event.chat_id, k);
        if (cid) {
          oldTopicConv = cid;
          break;
        }
      }
      if (oldTopicConv && rebindConversation(db, oldTopicConv, freshRoom)) {
        rememberTopicKeys(db, event.chat_id, freshRoom, newRememberKeys, Date.now());
        if (ctx.onRebindBinding) {
          ctx.onRebindBinding(oldTopicConv, freshRoom, event.chat_id);
        } else {
          onNewBinding?.(freshRoom, event.chat_id);
        }
      } else {
        db.transaction(() => {
          putConversationBinding(db, {
            conversationId: freshRoom,
            larkChatId: event.chat_id,
            chatType: event.chat_type,
            chatMode: null,
            topicRootMessageId: topicRootMessageId(event),
            createdAt: Date.now(),
          });
          rememberTopicKeys(db, event.chat_id, freshRoom, newRememberKeys, Date.now());
        })();
        onNewBinding?.(freshRoom, event.chat_id);
      }
    }

    if (!slashCmd.initialPrompt) {
      confirmInbound(db, event.event_id, freshRoom, null);
      await ctx.onCommandReply?.(event.chat_id, "已开启新的对话。");
      return { action: "consumed", conversationId: freshRoom, triggered: false, triggeredRuns: [] };
    }

    // `/new <prompt>`: immediately send the prompt into the fresh room.
    const { data: msgData, error: msgError } = await client.api
      .conversations({ id: freshRoom })
      .messages.post({
        senderMemberId: event.chat_type === "group" ? mid : undefined,
        trigger: true,
        content: slashCmd.initialPrompt,
        mode: "normal",
      });
    if (msgError || typeof msgData !== "object" || msgData === null) {
      console.error(`[ingest] /new POST /messages failed: ${JSON.stringify(msgError)}`);
      return { action: "error", conversationId: freshRoom, triggered: false, triggeredRuns: [] };
    }
    const body = msgData as Record<string, unknown>;
    const seq = body.seq as number;
    const triggeredRuns = (body.triggeredRuns ?? []) as Array<{
      agentId: string;
      runId: string;
      inputId?: string;
      queued?: boolean;
    }>;
    confirmInbound(db, event.event_id, freshRoom, seq);
    for (const entry of triggeredRuns) {
      if (entry.runId) {
        ctx.onTriggeredRun?.(entry.runId, freshRoom, event.message_id, entry.agentId);
      } else if (entry.queued && entry.inputId) {
        ctx.onQueuedInput?.(entry.inputId, freshRoom, event.message_id, entry.agentId);
      }
    }
    return {
      action: "consumed",
      conversationId: freshRoom,
      ledgerSeq: seq,
      triggered: true,
      triggeredRuns,
    };
  }
  // ─── Step 0: Idempotent reserve (local sqlite transaction) ───
  // Reserve before POST: if POST succeeds but confirm fails, the event won't re-POST.
  // Trade-off: "lose an inbound rather than duplicate a run trigger" (spec §5.3).
  // ─── Topic resolution (ADR 0037) ───
  // The conversation boundary is the Lark TOPIC, not the chat: a message that
  // opens one starts a conversation, and only a reply inside it continues that
  // same one. `lookupKeys` is what may already identify the topic (a thread
  // id, or the root message of a reply chain); `rememberKeys` is what we store
  // once we know which conversation it belongs to.
  const lookupKeys = topicLookupKeys(event);
  const rememberKeys = topicKeysToRemember(event);

  let memberId = "";
  let conversationId = "";
  // ─── Step 0: Idempotent reserve (local sqlite transaction) ───
  const reserveResult = db.transaction(() => {
    if (inboundExists(db, event.event_id, event.message_id)) {
      return {
        ok: false as const,
        needCreateConv: false as const,
        conversationId: null as string | null,
      };
    }
    reserveInbound(db, event.event_id, event.message_id, event.chat_id);

    // Resolve or create human member
    let mid = getMemberBinding(db, event.chat_id, event.sender_id);
    if (!mid) {
      mid = `human:lark:${event.sender_id}`;
      putMemberBinding(db, event.chat_id, event.sender_id, mid);
    }
    memberId = mid;

    // Single-room chats (DMs per ADR 0067 D4, or plain groups in `"direct"`
    // replyMode): the chat itself is the conversation boundary (1 chat = 1 room).
    // Topic chats and `"thread"`-mode groups keep the per-thread boundary (ADR 0037).
    if (!useThread) {
      const existing = newestConversationForChat(db, event.chat_id);
      if (existing) {
        conversationId = existing;
        return { ok: true as const, needCreateConv: false as const, conversationId: existing };
      }
      // No conversation yet: this message opens the chat's single room.
      return {
        ok: true as const,
        needCreateConv: true as const,
        conversationId: null as string | null,
      };
    }

    // Continue the topic if any of its keys is already known: a topic-chat
    // reply carries the topic's thread id, and a p2p reply chain resolves by
    // the message it hangs off until Lark assigns that chain a thread id.
    for (const key of lookupKeys) {
      const cid = findConversationByTopicKey(db, event.chat_id, key);
      if (!cid) continue;
      // Learn the keys this message carries but we did not know (the thread id
      // of a p2p chain appears only on the SECOND reply).
      rememberTopicKeys(db, event.chat_id, cid, rememberKeys, Date.now());
      // A message carrying topic context names the topic's root (`root_id`),
      // or IS it (a topic-chat top-level message). Recording it here is what
      // lets a LATER answer reply into the same topic; the first writer wins,
      // so a conversation that already has a root keeps it.
      if (lookupKeys.length > 0) {
        setTopicRoot(db, cid, topicRootMessageId(event));
      }
      conversationId = cid;
      return { ok: true as const, needCreateConv: false as const, conversationId: cid };
    }

    // No key resolved: this message opens a topic.
    return {
      ok: true as const,
      needCreateConv: true as const,
      conversationId: null as string | null,
    };
  })();

  if (!reserveResult.ok) return { action: "skipped", triggered: false, triggeredRuns: [] };

  /** Open a room and bind this Lark context to it. Used on the first message
   *  AND when a room was deleted under us (a surface can do that). */
  async function openRoom(): Promise<string | null> {
    const { data: convData, error: convError } = await client.api.conversations.post({
      agentId: selfAgentId,
    });
    if (convError) {
      console.error(`[ingest] create conversation failed: ${JSON.stringify(convError)}`);
      return null;
    }
    if (typeof convData !== "object" || convData === null) {
      console.error("[ingest] create conversation returned non-object");
      return null;
    }
    return (convData as Record<string, unknown>).conversationId as string;
  }

  /** Bind this Lark context to a room: the next message must resolve here. */
  function bindRoom(roomId: string): void {
    const prevId = newestConversationForChat(db, event.chat_id);
    const prevBinding = prevId ? getConversationBinding(db, prevId) : null;
    const nextCreatedAt = Math.max(Date.now(), (prevBinding?.createdAt ?? 0) + 1);
    const binding = {
      conversationId: roomId,
      larkChatId: event.chat_id,
      chatType: event.chat_type,
      chatMode: prevBinding?.chatMode ?? null,
      // Topic/thread mode roots the topic on this message; direct mode & DMs
      // stay flat with no topic root.
      topicRootMessageId: useThread ? topicRootMessageId(event) : null,
      createdAt: nextCreatedAt,
    };
    if (!useThread) {
      const replaced = replaceChatConversationBinding(db, binding, () => {
        putMemberBinding(db, event.chat_id, event.sender_id, memberId);
      });
      for (const oldId of replaced) ctx.onForgetBinding?.(oldId);
    } else {
      db.transaction(() => {
        putConversationBinding(db, binding);
        rememberTopicKeys(db, event.chat_id, roomId, rememberKeys, nextCreatedAt);
        putMemberBinding(db, event.chat_id, event.sender_id, memberId);
      })();
    }
    onNewBinding?.(roomId, event.chat_id);
  }

  const scopeKey = !useThread
    ? `flat:${event.chat_id}`
    : `topic:${event.chat_id}:${lookupKeys[0] ?? event.message_id}`;

  function findExistingBoundRoom(): string | null {
    if (!useThread) {
      return newestConversationForChat(db, event.chat_id);
    }
    for (const key of lookupKeys) {
      const cid = findConversationByTopicKey(db, event.chat_id, key);
      if (cid) return cid;
    }
    return null;
  }

  // ─── Create conversation if needed (serialized per scope) ───
  if (reserveResult.needCreateConv) {
    const resolved = await withScopeLock(scopeKey, async () => {
      const existing = findExistingBoundRoom();
      if (existing) {
        if (useThread) {
          rememberTopicKeys(db, event.chat_id, existing, rememberKeys, Date.now());
          if (lookupKeys.length > 0) setTopicRoot(db, existing, topicRootMessageId(event));
        }
        return existing;
      }
      const created = await openRoom();
      if (created === null) return null;
      memberId = `human:lark:${event.sender_id}`;
      bindRoom(created);
      return created;
    });
    if (resolved === null) return { action: "error", triggered: false, triggeredRuns: [] };
    conversationId = resolved;
  } else {
    conversationId = reserveResult.conversationId!;
    // memberId was already set during the transaction above
  }

  // ─── Step 1: trigger decision (1:1 conversation model) ───
  // Each conversation belongs to one agent (selfAgentId). DMs always trigger;
  // group chats trigger when addressed (mention policy) and otherwise post
  // ledger-only context (`trigger: false`).
  const shouldTrigger = event.chat_type === "p2p" || addressed;
  const senderMemberId = event.chat_type === "group" ? memberId : undefined;

  // ─── Step 2: POST /messages ───
  const postMessage = () =>
    client.api.conversations({ id: conversationId }).messages.post({
      senderMemberId,
      trigger: shouldTrigger,
      content: postContent,
      // Each Lark message is its OWN turn (ADR 0037): "normal" keeps the
      // backend from folding this message into the running turn as a steer,
      // so a busy branch queues it and it becomes its own run later — which
      // is what gives every message its own card.
      mode: "normal",
    });

  try {
    let posted = await postMessage();
    if (posted.error && isGone(posted.error)) {
      // The room was DELETED under us (a surface can do that). Keeping the
      // binding would fail every later message forever, so forget it, open a
      // fresh room and retry ONCE - serialized so concurrent 404s reuse one room.
      const goneConversationId = conversationId;
      console.error(
        `[ingest] conversation ${goneConversationId} is gone; opening a new room for chat ${event.chat_id}`,
      );
      const fresh = await withScopeLock(scopeKey, async () => {
        const current = findExistingBoundRoom();
        if (current && current !== goneConversationId) return current;
        forgetConversationBinding(db, goneConversationId);
        ctx.onForgetBinding?.(goneConversationId);
        const created = await openRoom();
        if (created === null) return null;
        bindRoom(created);
        return created;
      });
      if (fresh === null) {
        return { action: "error", conversationId, triggered: false, triggeredRuns: [] };
      }
      conversationId = fresh;
      posted = await postMessage();
    }
    const { data: msgData, error: msgError } = posted;

    if (msgError) {
      console.error(`[ingest] POST /messages failed: ${JSON.stringify(msgError)}`);
      return { action: "error", conversationId, triggered: false, triggeredRuns: [] };
    }
    if (typeof msgData !== "object" || msgData === null) {
      console.error("[ingest] POST /messages returned non-object");
      return { action: "error", conversationId, triggered: false, triggeredRuns: [] };
    }
    const body = msgData as Record<string, unknown>;
    const seq = body.seq as number;
    const triggeredRuns = (body.triggeredRuns ?? []) as Array<{
      agentId: string;
      runId: string;
      inputId?: string;
      queued?: boolean;
    }>;

    // ─── Step 3: Confirm inbound (backfill ledger_seq) ───
    db.transaction(() => {
      confirmInbound(db, event.event_id, conversationId, seq);
    })();

    const triggered = shouldTrigger || (triggeredRuns?.length ?? 0) > 0;
    const runs = triggeredRuns ?? [];

    // Card lifecycle per triggered entry. Two shapes, deliberately distinct:
    //  - a run started  -> its streaming card (the run is the unit of work);
    //  - queued instead -> this message waits behind the running turn and gets
    //    its own card in a queued state (ADR 0037). "" is never a run id: it
    //    used to create a card row that could never settle.
    for (const entry of runs) {
      if (entry.runId) {
        ctx.onTriggeredRun?.(entry.runId, conversationId, event.message_id, entry.agentId);
      } else if (entry.queued && entry.inputId) {
        ctx.onQueuedInput?.(entry.inputId, conversationId, event.message_id, entry.agentId);
      }
    }

    return {
      action: "consumed",
      conversationId,
      ledgerSeq: seq,
      triggered,
      triggeredRuns: runs,
    };
  } catch (err) {
    console.error("[ingest] error:", err instanceof Error ? err.message : String(err));
    return { action: "error", conversationId, triggered: false, triggeredRuns: [] };
  }
}
