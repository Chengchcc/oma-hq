/** AHP chat state to Lark deliveries (ADR 0040: the surface contract is AHP).
 *
 *  Same books as the SSE path: one delivery row per message id, an intent state
 *  before the send and a terminal one after, plus the rule that a run card owning a
 *  run's delivery suppresses the text. The difference is that this reads *state*, so
 *  no seq cursor is needed - the table already answers what was delivered, which is
 *  what makes re-running the same state safe.
 *
 *  Attention discipline (ADR 0061):
 *  - At most ONE text message per run (sibling assistant parts are coalesced,
 *    and standalone `⚑ 核验：` delivery-gate notes are never pushed as separate
 *    IM pings).
 *  - Internal worker handoffs (`result:*` -> next `agent_dispatch`) are marked
 *    silently without notifying the human.
 *  - In `quiet` mode (default in production), Web-originated user turns stay on
 *    Web while Lark replies, urgent input requests, and terminal worker
 *    deliveries still land in Lark.
 *
 *  The identity comes from the part's `_meta.messageId`, which the projection
 *  carries out of the ledger. */
import type { Database } from "bun:sqlite";
import { isSucceededMessageState, MessageStateSchema } from "@chengchenccc/message";
import type { ChatState, ResponsePart } from "@microsoft/agent-host-protocol";
import {
  type ConversationNotifyMode,
  isDeliveryGateNote,
  shouldDeliverSettledTurn,
} from "./attention-policy.js";
import {
  getMessageDelivery,
  getRunCard,
  rebindConversation,
  runCardOwnsDelivery,
  runIdFromMessageId,
  upsertMessageDelivery,
} from "./bindings-sqlite.js";
import { larkIdempotencyKey } from "./lark-idempotency.js";

export interface AhpDeliveryTarget {
  readonly conversationId: string;
  readonly larkChatId: string;
}

export interface AhpDeliveryDeps {
  readonly db: Database;
  /** ADR 0060 D3: which agent this bot speaks for. A message authored by a
   *  DIFFERENT agent shares the ledger but must never leave through this bot
   *  as its own words - the human would read the worker as the front desk.
   *  Absent = no filtering (surfaces that carry exactly one agent). */
  readonly selfAgentId?: string;
  /** Static attention mode (used by tests); `getNotifyMode` takes precedence. */
  readonly notifyMode?: ConversationNotifyMode;
  /** Live attention mode lookup so `/quiet` and `/mirror` take effect on the
   *  very next AHP frame without restarting the watcher. */
  readonly getNotifyMode?: () => ConversationNotifyMode;
  readonly onSend: (chatId: string, text: string, idempotencyKey: string) => Promise<void>;
  /** Optional CardKit renderer for actionable workflow system notices. Returns
   *  `true` if sent as a card; `false` degrades cleanly to plain `onSend`. */
  readonly onSendWorkflowAlert?: (
    chatId: string,
    text: string,
    idempotencyKey: string,
  ) => Promise<boolean>;
  /** Optional CardKit renderer for settled run deliveries (e.g. `result:*`
   *  final summaries that did not open a live streaming card). Returns `true`
   *  if sent as a completed card; `false` degrades cleanly to plain `onSend`. */
  readonly onSendRunCard?: (input: {
    chatId: string;
    runId: string;
    text: string;
  }) => Promise<boolean>;
  readonly onRebind?: (oldConversationId: string, newConversationId: string) => void;
  readonly sendTextOnly?: (chatId: string, text: string, conversationId?: string) => Promise<void>;
  /** A produced artifact (#65 output direction), carried to the chat by the
   *  transport owner: bytes are fetched, uploaded and replied into the topic
   *  there, so this layer stays ignorant of the wire. */
  readonly onSendImage?: (chatId: string, uri: string, filename: string) => Promise<void>;
  /** The state itself, for whatever else watches this conversation. The run card reads its own
   *  run out of it (ADR 0040 decision 4), so it is fed the same snapshot the delivery is. */
  readonly onChatState?: (state: ChatState, target: AhpDeliveryTarget) => void | Promise<void>;
}

const WORKFLOW_ALERT_PREFIXES = [
  "【Workflow 等待人工确认】",
  "【Workflow 完成 · 需要你裁决】",
  "【Workflow 失败】",
  "【Workflow 定时熔断】",
] as const;

/** Extract an actionable workflow lifecycle notice posted by the backend as a
 *  system ledger-only row (`authorAgentId === "system"`, empty `responseParts`).
 *  These bypass `quiet` mode so human approval gates & failures never get missed
 *  when a workflow was started from Web / API / Cron rather than Lark. */
function extractActionableSystemAlert(
  turn: ChatState["turns"][number],
): { readonly messageId: string; readonly text: string } | null {
  if (turn.responseParts.length > 0) return null;
  const msg: unknown = turn.message;
  if (typeof msg !== "object" || msg === null) return null;
  const text = "text" in msg && typeof msg.text === "string" ? msg.text.trim() : "";
  if (text === "" || !WORKFLOW_ALERT_PREFIXES.some((p) => text.startsWith(p))) return null;
  if (!("_meta" in msg) || typeof msg._meta !== "object" || msg._meta === null) return null;
  const meta = msg._meta;
  const author =
    "authorAgentId" in meta && typeof meta.authorAgentId === "string" ? meta.authorAgentId : "";
  const messageId = "messageId" in meta && typeof meta.messageId === "string" ? meta.messageId : "";
  if (author !== "system" || messageId === "") return null;
  return { messageId, text };
}

/** Mark every already-settled turn in `state.turns` as delivered for `target`
 *  without sending to Lark. Used when `/bind` attaches a pre-existing Web
 *  conversation to a Lark chat so historical messages do not flood the group
 *  while `state.activeTurn` and all future turns still deliver normally. */
export function markSettledTurnsDelivered(
  state: ChatState,
  target: AhpDeliveryTarget,
  db: Database,
): number {
  let marked = 0;
  const now = Date.now();
  for (const turn of state.turns) {
    marked += markPartsDeliveredSilently(turn.responseParts, target, db);
    const alert = extractActionableSystemAlert(turn);
    if (alert) {
      const existing = getMessageDelivery(
        db,
        target.conversationId,
        alert.messageId,
        target.larkChatId,
      );
      if (!existing || !isSucceededMessageState(MessageStateSchema.parse(existing.lastState))) {
        upsertMessageDelivery(db, {
          conversationId: target.conversationId,
          messageId: alert.messageId,
          larkChatId: target.larkChatId,
          lastState: "done",
          lastSeq: 0,
          updatedAt: now,
        });
        marked++;
      }
    }
  }
  return marked;
}

function markPartsDeliveredSilently(
  parts: readonly ResponsePart[],
  target: AhpDeliveryTarget,
  db: Database,
): number {
  let marked = 0;
  const now = Date.now();
  for (const part of parts) {
    let key: string | undefined;
    if ((part.kind as string) === "markdown") {
      key = messageIdOf(part);
    } else if ((part.kind as string) === "contentRef") {
      const ct = contentTypeOf(part);
      if (ct?.startsWith("image/")) key = uriOf(part);
    }
    if (!key) continue;
    const existing = getMessageDelivery(db, target.conversationId, key, target.larkChatId);
    if (existing && isSucceededMessageState(MessageStateSchema.parse(existing.lastState))) {
      continue;
    }
    upsertMessageDelivery(db, {
      conversationId: target.conversationId,
      messageId: key,
      larkChatId: target.larkChatId,
      lastState: "done",
      lastSeq: 0,
      updatedAt: now,
    });
    marked++;
  }
  return marked;
}

/** Sends whatever the state says has not been sent yet. Safe to re-run. */
export async function deliverChatState(
  state: ChatState,
  target: AhpDeliveryTarget,
  deps: AhpDeliveryDeps,
): Promise<void> {
  const notifyMode = deps.getNotifyMode?.() ?? deps.notifyMode ?? "mirror";
  if (notifyMode === "off") {
    // `/unbind` mutes the session: no proactive output leaves the bot, including
    // workflow system alerts and streaming active-turn text. Mark settled parts
    // and alerts delivered silently so re-enabling never replays history.
    for (const turn of state.turns) {
      const systemAlert = extractActionableSystemAlert(turn);
      if (systemAlert) {
        record(deps, target, systemAlert.messageId, "done");
      }
      for (const part of turn.responseParts) {
        if ((part.kind as string) === "systemNotification") {
          handleContinuity(part, target, deps);
        }
      }
      markPartsDeliveredSilently(turn.responseParts, target, deps.db);
    }
    if (state.activeTurn) {
      for (const part of state.activeTurn.responseParts) {
        if ((part.kind as string) === "systemNotification") {
          handleContinuity(part, target, deps);
        }
      }
    }
    await deps.onChatState?.(state, target);
    return;
  }
  for (const turn of state.turns) {
    // High-priority workflow lifecycle alerts (human gates, adjudication, failures)
    // arrive as system ledger-only turns with empty responseParts — always deliver
    // them once (bypassing quiet mode) so Web/Cron workflows never go unnoticed.
    const systemAlert = extractActionableSystemAlert(turn);
    if (systemAlert) {
      if (isDelivered(deps.db, target, systemAlert.messageId)) continue;
      const key = larkIdempotencyKey(target.larkChatId, systemAlert.messageId, 0);
      if (deps.onSendWorkflowAlert) {
        const sentAsCard = await deps
          .onSendWorkflowAlert(target.larkChatId, systemAlert.text, key)
          .catch(() => false);
        if (sentAsCard) {
          upsertMessageDelivery(deps.db, {
            conversationId: target.conversationId,
            messageId: systemAlert.messageId,
            larkChatId: target.larkChatId,
            lastState: "done",
            lastSeq: 0,
            updatedAt: Date.now(),
          });
          continue;
        }
      }
      await sendOneText(
        systemAlert.messageId,
        systemAlert.text,
        [systemAlert.messageId],
        target,
        deps,
      );
      continue;
    }
    const originatedInLark = getRunCard(deps.db, turn.id) !== null;
    const deliverable = shouldDeliverSettledTurn({
      turn,
      notifyMode,
      originatedInLark,
    });
    if (!deliverable) {
      // Continuity notices always apply; prose/images are marked silently so
      // reconnects never replay suppressed Web turns or internal handoffs.
      for (const part of turn.responseParts) {
        if ((part.kind as string) === "systemNotification") {
          handleContinuity(part, target, deps);
        }
      }
      markPartsDeliveredSilently(turn.responseParts, target, deps.db);
      continue;
    }
    await deliverSettledTurnParts(turn.responseParts, target, deps);
  }
  if (state.activeTurn) {
    const activeOriginatedInLark = getRunCard(deps.db, state.activeTurn.id) !== null;
    await deliverActiveTurnParts(state.activeTurn.responseParts, target, deps, {
      deliverContentRef: notifyMode === "mirror" || activeOriginatedInLark,
    });
  }
  await deps.onChatState?.(state, target);
}

interface PendingMarkdownItem {
  readonly messageId: string;
  readonly runId: string | null;
  readonly text: string;
}

function isDelivered(db: Database, target: AhpDeliveryTarget, messageId: string): boolean {
  const existing = getMessageDelivery(db, target.conversationId, messageId, target.larkChatId);
  return Boolean(existing && isSucceededMessageState(MessageStateSchema.parse(existing.lastState)));
}

function eligibleMarkdownItems(
  parts: readonly ResponsePart[],
  target: AhpDeliveryTarget,
  deps: AhpDeliveryDeps,
): PendingMarkdownItem[] {
  const items: PendingMarkdownItem[] = [];
  for (const part of parts) {
    if ((part.kind as string) !== "markdown") continue;
    const messageId = messageIdOf(part);
    const text = textOf(part);
    if (messageId === undefined || text === undefined || text === "") continue;

    // ADR 0060 D3: the ledger is shared but this bot is one voice. Another
    // agent's prose reaches the human through the front desk's rewrite, never
    // as this bot's first person.
    const author = metaOf(part)?.authorAgentId;
    if (
      typeof author === "string" &&
      deps.selfAgentId !== undefined &&
      author !== deps.selfAgentId
    ) {
      continue;
    }

    // ADR 0031 section 8: when a run card owns this chat's delivery, the card
    // is the UX, so skip text sends for that run.
    const runId = runIdFromMessageId(messageId);
    if (runId && runCardOwnsDelivery(deps.db, runId, target.larkChatId)) continue;

    items.push({ messageId, runId, text });
  }
  return items;
}

/** Deliver a settled turn's parts with 1-run -> max-1-message coalescing:
 *  sibling assistant parts of the same run are joined into one clean message,
 *  and standalone `⚑ 核验：` delivery-gate notes never trigger separate IM pings. */
async function deliverSettledTurnParts(
  parts: readonly ResponsePart[],
  target: AhpDeliveryTarget,
  deps: AhpDeliveryDeps,
): Promise<void> {
  // 1. Handle continuity notifications first.
  for (const part of parts) {
    if ((part.kind as string) === "systemNotification") {
      handleContinuity(part, target, deps);
    }
  }

  // 2. Coalesce markdown parts per `runId` (preserving insertion order).
  const markdownItems = eligibleMarkdownItems(parts, target, deps);
  const runGroups = new Map<string, PendingMarkdownItem[]>();
  const orderedUnits: Array<
    { kind: "run"; runId: string } | { kind: "single"; item: PendingMarkdownItem }
  > = [];

  for (const item of markdownItems) {
    if (item.runId) {
      let group = runGroups.get(item.runId);
      if (!group) {
        group = [];
        runGroups.set(item.runId, group);
        orderedUnits.push({ kind: "run", runId: item.runId });
      }
      group.push(item);
    } else {
      orderedUnits.push({ kind: "single", item });
    }
  }

  for (const unit of orderedUnits) {
    if (unit.kind === "single") {
      if (isDeliveryGateNote(unit.item.text)) {
        if (!isDelivered(deps.db, target, unit.item.messageId)) {
          record(deps, target, unit.item.messageId, "done");
        }
        continue;
      }
      await sendOneText(unit.item.messageId, unit.item.text, [unit.item.messageId], target, deps);
      continue;
    }

    const group = runGroups.get(unit.runId) ?? [];
    const allIds = group.map((item) => item.messageId);
    // If every message in the run is already marked done, skip.
    if (allIds.every((id) => isDelivered(deps.db, target, id))) continue;

    // Drop standalone `⚑ 核验：` notes so they never ping as a separate message.
    const substantive = group.filter((item) => !isDeliveryGateNote(item.text));
    if (substantive.length === 0) {
      for (const id of allIds) {
        if (!isDelivered(deps.db, target, id)) record(deps, target, id, "done");
      }
      continue;
    }

    // If any substantive part was already sent earlier, mark any remaining
    // sibling/gate parts done without sending a duplicate message.
    if (substantive.some((item) => isDelivered(deps.db, target, item.messageId))) {
      for (const id of allIds) {
        if (!isDelivered(deps.db, target, id)) record(deps, target, id, "done");
      }
      continue;
    }

    const canonical = substantive[substantive.length - 1]!;
    const combinedText = substantive.map((item) => item.text.trim()).join("\n\n");
    if (deps.onSendRunCard && getRunCard(deps.db, unit.runId) === null) {
      const sentAsCard = await deps
        .onSendRunCard({ chatId: target.larkChatId, runId: unit.runId, text: combinedText })
        .catch(() => false);
      if (sentAsCard) {
        for (const id of allIds) {
          record(deps, target, id, "done");
        }
        continue;
      }
    }
    await sendOneText(canonical.messageId, combinedText, allIds, target, deps);
  }

  // 3. Deliver produced images (each deduplicated by artifact URI).
  for (const part of parts) {
    if ((part.kind as string) === "contentRef") {
      await deliverContentRef(part, target, deps);
    }
  }
}

/** Active turns are still streaming: defer `run:`-scoped markdown parts until the
 *  turn folds into `state.turns` so partial chunks never leak as multiple texts
 *  and quiet-handoff classification sees the full turn. Non-`run:` legacy parts
 *  keep immediate delivery. */
async function deliverActiveTurnParts(
  parts: readonly ResponsePart[],
  target: AhpDeliveryTarget,
  deps: AhpDeliveryDeps,
  opts: { readonly deliverContentRef: boolean },
): Promise<void> {
  for (const part of parts) {
    switch (part.kind as string) {
      case "markdown": {
        const messageId = messageIdOf(part);
        const text = textOf(part);
        if (messageId === undefined || text === undefined || text === "") break;
        if (runIdFromMessageId(messageId) !== null) break;
        if (isDeliveryGateNote(text)) break;
        const author = metaOf(part)?.authorAgentId;
        if (
          typeof author === "string" &&
          deps.selfAgentId !== undefined &&
          author !== deps.selfAgentId
        ) {
          break;
        }
        await sendOneText(messageId, text, [messageId], target, deps);
        break;
      }
      case "systemNotification":
        handleContinuity(part, target, deps);
        break;
      case "contentRef":
        if (opts.deliverContentRef) {
          await deliverContentRef(part, target, deps);
        }
        break;
      default:
        break;
    }
  }
}

async function sendOneText(
  primaryMessageId: string,
  text: string,
  allMessageIds: readonly string[],
  target: AhpDeliveryTarget,
  deps: AhpDeliveryDeps,
): Promise<void> {
  if (isDelivered(deps.db, target, primaryMessageId)) return;

  // Record intent before sending: a crash replays this, and the same idempotency
  // key makes that replay a no-op on Lark's side.
  record(deps, target, primaryMessageId, "streaming");
  try {
    await deps.onSend(
      target.larkChatId,
      text,
      larkIdempotencyKey(target.conversationId, primaryMessageId, target.larkChatId),
    );
    for (const id of allMessageIds) {
      record(deps, target, id, "done");
    }
  } catch (err) {
    // Record the failure and let it out: the watcher's loop reconnects on a throw, which re-reads
    // the snapshot and re-runs this delivery. Swallowing it would leave the reply unsent with
    // nothing left to trigger another attempt.
    record(deps, target, primaryMessageId, "error");
    console.error(`[ahp-delivery] send failed for ${primaryMessageId}:`, err);
    throw err;
  }
}

/** Continuity: rebind the conversation this table belongs to, and tell the user. */
function handleContinuity(
  part: ResponsePart,
  target: AhpDeliveryTarget,
  deps: AhpDeliveryDeps,
): void {
  const newConversationId = metaOf(part)?.newConversationId;
  if (typeof newConversationId !== "string") return;
  if (!rebindConversation(deps.db, target.conversationId, newConversationId)) return;
  console.log(
    `[ahp-delivery] rebind ${target.larkChatId}: ${target.conversationId} -> ${newConversationId}`,
  );
  deps.onRebind?.(target.conversationId, newConversationId);
  if (deps.sendTextOnly) {
    void deps
      .sendTextOnly(target.larkChatId, "已开启新的对话。", newConversationId)
      .catch((err) => {
        console.error(
          `[ahp-delivery] rebind notice failed for ${newConversationId}:`,
          err instanceof Error ? err.message : String(err),
        );
      });
  }
}

function record(
  deps: AhpDeliveryDeps,
  target: AhpDeliveryTarget,
  messageId: string,
  lastState: string,
): void {
  upsertMessageDelivery(deps.db, {
    conversationId: target.conversationId,
    messageId,
    larkChatId: target.larkChatId,
    lastState,
    lastSeq: 0,
    updatedAt: Date.now(),
  });
}

/** `_meta` is optional and not every part kind declares it; the `in` check narrows the union, so
 *  this reads the field without asserting a shape (bare casts are banned in this app). */
function metaOf(part: ResponsePart): Record<string, unknown> | undefined {
  if (!("_meta" in part)) return undefined;
  const meta = part._meta;
  return typeof meta === "object" && meta !== null ? meta : undefined;
}

function messageIdOf(part: ResponsePart): string | undefined {
  const messageId = metaOf(part)?.messageId;
  return typeof messageId === "string" ? messageId : undefined;
}

function uriOf(part: ResponsePart): string | undefined {
  if (!("uri" in part)) return undefined;
  return typeof part.uri === "string" ? part.uri : undefined;
}

function contentTypeOf(part: ResponsePart): string | undefined {
  if (!("contentType" in part)) return undefined;
  return typeof part.contentType === "string" ? part.contentType : undefined;
}

/** A tool's produced image (#65): the bytes live in the artifact store, and the
 *  part only carries a reference. Only images travel this way; other content
 *  types have no delivery here yet and are skipped rather than guessed at.
 *
 *  The URI is the identity: every responsePart is re-delivered on reconnect, so
 *  the same artifact must land once — the delivery row answers that, exactly as
 *  it does for text. */
async function deliverContentRef(
  part: ResponsePart,
  target: AhpDeliveryTarget,
  deps: AhpDeliveryDeps,
): Promise<void> {
  const uri = uriOf(part);
  const contentType = contentTypeOf(part);
  if (uri === undefined || contentType === undefined) return;
  if (!contentType.startsWith("image/")) return;
  if (!deps.onSendImage) return;
  const existing = getMessageDelivery(deps.db, target.conversationId, uri, target.larkChatId);
  if (existing && isSucceededMessageState(MessageStateSchema.parse(existing.lastState))) return;
  const filename = uri.split("/").pop() ?? "image";
  record(deps, target, uri, "streaming");
  try {
    await deps.onSendImage(target.larkChatId, uri, filename);
    record(deps, target, uri, "done");
  } catch (err) {
    record(deps, target, uri, "error");
    console.error(`[ahp-delivery] image send failed for ${uri}:`, err);
    throw err;
  }
}

function textOf(part: ResponsePart): string | undefined {
  if (!("content" in part)) return undefined;
  return typeof part.content === "string" ? part.content : undefined;
}
