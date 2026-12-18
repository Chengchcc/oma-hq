import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import path, { join } from "node:path";
import { and, desc, eq, inArray, isNull, notInArray, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { type ConversationNotifyMode, DEFAULT_NOTIFY_MODE } from "./attention-policy.js";
import { isCommentChatId } from "./comment-scope.js";
import * as schema from "./db/schema.js";
import { safeAgentId } from "./safe-agent-id.js";

/** One backend conversation and the Lark chat it is delivered to. Keyed by
 *  conversation, not chat (ADR 0037): a chat holds one conversation per topic,
 *  so the delivery cursor belongs to the conversation. */
export interface ConversationBinding {
  conversationId: string;
  larkChatId: string;
  chatType: string;
  /** Lark `chat_mode` ("group" | "topic"); null until looked up. A topic chat
   *  needs `reply_in_thread` when we answer, a normal one rejects it. */
  chatMode: string | null;
  /** The message rooting this conversation's topic; every answer replies to
   *  it. Null until known: a p2p conversation gets one only once we have sent
   *  something (see `topicRootMessageId` in the schema). */
  topicRootMessageId: string | null;
  createdAt: number;
}

export interface MemberBinding {
  larkChatId: string;
  larkOpenId: string;
  memberId: string;
}

export interface InboundRecord {
  larkEventId: string;
  larkMessageId: string;
  larkChatId: string;
  conversationId: string | null;
  ledgerSeq: number | null;
  status: string;
}

// ─── Connection ────────────────────────────────────────────────────

export function openBindings(agentId: string, stateRoot: string): Database {
  const dir = join(stateRoot, "lark-bot", safeAgentId(agentId));
  mkdirSync(dir, { recursive: true });
  const dbfile = join(dir, "bindings.sqlite");
  const db = new Database(dbfile);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");

  // M20: drizzle-kit migrate replaces ensureSchema() DDL + migrateRunStreamSchema() ALTER hack.
  const d = drizzle(db, { schema, casing: "snake_case" });
  const migrationsFolder = path.resolve(import.meta.dirname, "../drizzle");
  migrate(d, { migrationsFolder });

  // Per-conversation Lark attention mode (`quiet` default vs opt-in `mirror`).
  db.exec(
    `CREATE TABLE IF NOT EXISTS conversation_notify_mode (
       conversation_id TEXT PRIMARY KEY,
       mode TEXT NOT NULL DEFAULT 'quiet',
       updated_at INTEGER NOT NULL
     )`,
  );

  return db;
}

/** Attention mode for a conversation (`quiet` by default; `/mirror` opts in;
 *  `/unbind` writes `off` to mute the session's fallback rail). */
export function getConversationNotifyMode(
  db: Database,
  conversationId: string,
): ConversationNotifyMode {
  const row = db
    .query("SELECT mode FROM conversation_notify_mode WHERE conversation_id = ?")
    .get(conversationId) as { mode: string } | null;
  if (row?.mode === "mirror" || row?.mode === "off") return row.mode;
  return DEFAULT_NOTIFY_MODE;
}

export function setConversationNotifyMode(
  db: Database,
  conversationId: string,
  mode: ConversationNotifyMode,
): void {
  db.query(
    `INSERT INTO conversation_notify_mode (conversation_id, mode, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(conversation_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at`,
  ).run(conversationId, mode, Date.now());
}

// ─── Helpers ───────────────────────────────────────────────────────

function d(db: Database) {
  return drizzle(db, { schema, casing: "snake_case" });
}

// ─── conversation_binding (ADR 0037) ──────────────────────────────

function toConversationBinding(
  row: typeof schema.conversationBinding.$inferSelect,
): ConversationBinding {
  return {
    conversationId: row.conversationId,
    larkChatId: row.larkChatId,
    chatType: row.chatType,
    chatMode: row.chatMode,
    topicRootMessageId: row.topicRootMessageId,
    createdAt: row.createdAt,
  };
}

export function getConversationBinding(
  db: Database,
  conversationId: string,
): ConversationBinding | null {
  const row = d(db)
    .select()
    .from(schema.conversationBinding)
    .where(eq(schema.conversationBinding.conversationId, conversationId))
    .get();
  return row ? toConversationBinding(row) : null;
}

export function listConversationBindings(db: Database): ConversationBinding[] {
  return d(db).select().from(schema.conversationBinding).all().map(toConversationBinding);
}

/** Most recent P2P DM chat bound to this bot — used as the default attention
 *  fallback rail for unbound Web/workflow conversations. */
export function getDefaultP2pChatId(db: Database): string | null {
  const row = d(db)
    .select({ larkChatId: schema.conversationBinding.larkChatId })
    .from(schema.conversationBinding)
    .where(eq(schema.conversationBinding.chatType, "p2p"))
    .orderBy(desc(schema.conversationBinding.createdAt))
    .limit(1)
    .get();
  return row?.larkChatId ?? null;
}

/** Most recent P2P DM chat belonging to one of `ownerOpenIds`. The fallback
 *  rail must never leak unbound approvals to whoever DM'd the bot last: only
 *  an owner's chat qualifies, and an empty owner list (or a `"*"`-only
 *  allowlist, already filtered by the caller) yields no fallback at all. */
export function getDefaultP2pChatIdForOwners(
  db: Database,
  ownerOpenIds: readonly string[],
): string | null {
  const owners = ownerOpenIds.filter((id) => id.length > 0 && id !== "*");
  if (owners.length === 0) return null;
  const row = d(db)
    .select({ larkChatId: schema.conversationBinding.larkChatId })
    .from(schema.conversationBinding)
    .innerJoin(
      schema.memberBinding,
      eq(schema.memberBinding.larkChatId, schema.conversationBinding.larkChatId),
    )
    .where(
      and(
        eq(schema.conversationBinding.chatType, "p2p"),
        inArray(schema.memberBinding.larkOpenId, owners),
      ),
    )
    .orderBy(desc(schema.conversationBinding.createdAt))
    .limit(1)
    .get();
  return row?.larkChatId ?? null;
}

/** Insert a conversation's binding. Conflict = it already exists (restart,
 *  rebind race): keep the stored cursor, never reset it. */
export function putConversationBinding(db: Database, binding: ConversationBinding): void {
  d(db)
    .insert(schema.conversationBinding)
    .values({
      conversationId: binding.conversationId,
      larkChatId: binding.larkChatId,
      chatType: binding.chatType,
      chatMode: binding.chatMode,
      topicRootMessageId: binding.topicRootMessageId,
      createdAt: binding.createdAt,
    })
    .onConflictDoNothing()
    .run();
}

/** Insert or replace a conversation's Lark binding (used by explicit `/bind`
 *  so attaching an existing Web conversation updates its target chat/topic). */
export function upsertConversationBinding(db: Database, binding: ConversationBinding): void {
  d(db)
    .insert(schema.conversationBinding)
    .values({
      conversationId: binding.conversationId,
      larkChatId: binding.larkChatId,
      chatType: binding.chatType,
      chatMode: binding.chatMode,
      topicRootMessageId: binding.topicRootMessageId,
      createdAt: binding.createdAt,
    })
    .onConflictDoUpdate({
      target: schema.conversationBinding.conversationId,
      set: {
        larkChatId: binding.larkChatId,
        chatType: binding.chatType,
        chatMode: binding.chatMode,
        topicRootMessageId: binding.topicRootMessageId,
        createdAt: binding.createdAt,
      },
    })
    .run();
}

/** Drop one conversation's rows that live under a chat: its topic keys in that
 *  chat, its comment binding (when that table exists) and its binding row. */
function removeConversationRows(db: Database, larkChatId: string, conversationId: string): void {
  d(db)
    .delete(schema.topicBinding)
    .where(
      and(
        eq(schema.topicBinding.larkChatId, larkChatId),
        eq(schema.topicBinding.conversationId, conversationId),
      ),
    )
    .run();
  try {
    d(db)
      .delete(schema.commentBinding)
      .where(eq(schema.commentBinding.conversationId, conversationId))
      .run();
  } catch {
    /* minimal test DBs without comment_binding table */
  }
  d(db)
    .delete(schema.conversationBinding)
    .where(eq(schema.conversationBinding.conversationId, conversationId))
    .run();
}

/** Replace the flat conversation binding for a chat (one chat = one inbound
 *  conversation). Every other conversation bound to the chat is dropped in the
 *  same transaction, together with its topic keys in this chat and its comment
 *  binding, and the removed conversation ids are returned so the caller can
 *  close their AHP watchers. `within` runs inside the same transaction so a
 *  caller can persist accompanying rows (e.g. the member binding) atomically.
 *  This is the binding-layer guarantee behind "one group, one conversation":
 *  direct-mode routing never has to pick a winner by `created_at`. */
export function replaceChatConversationBinding(
  db: Database,
  binding: ConversationBinding,
  within?: () => void,
): string[] {
  return db.transaction(() => {
    const others = d(db)
      .select({ conversationId: schema.conversationBinding.conversationId })
      .from(schema.conversationBinding)
      .where(eq(schema.conversationBinding.larkChatId, binding.larkChatId))
      .all()
      .map((row) => row.conversationId)
      .filter((id) => id !== binding.conversationId);
    for (const conversationId of others) {
      removeConversationRows(db, binding.larkChatId, conversationId);
    }
    upsertConversationBinding(db, binding);
    within?.();
    return others;
  })();
}

/** Startup reconciliation for databases created before the replacement rule:
 *  a FLAT chat (p2p / direct group) may still hold several bindings. Flat is
 *  identified by trusted routing signals only: p2p chats are always flat
 *  (ADR 0067 D4); native topic chats have `chat_mode = "topic"`; plain groups
 *  configured for threaded replies (`replyMode: "thread"`, resolved from the
 *  same config source as inbound `useThread`) legitimately hold one
 *  conversation per topic even before an `omt_…` thread key is recorded.
 *  `topicRootMessageId` is NOT a topic signal — flat chats set it when their
 *  first card is sent. Flat chats keep the newest binding and drop older rows,
 *  their topic keys in that chat and their comment bindings; the removed ids
 *  are returned so startup can skip/close their AHP watchers. */
export function pruneFlatChatBindings(
  db: Database,
  options: {
    isThreadReplyMode: (larkChatId: string) => boolean;
  },
): string[] {
  return db.transaction(() => {
    const rows = d(db).select().from(schema.conversationBinding).all().map(toConversationBinding);
    const byChat = new Map<string, ConversationBinding[]>();
    for (const row of rows) {
      const list = byChat.get(row.larkChatId);
      if (list) list.push(row);
      else byChat.set(row.larkChatId, [row]);
    }
    const removed: string[] = [];
    for (const [chatId, bindings] of byChat) {
      if (bindings.length < 2) continue;
      if (bindings.some((b) => b.chatMode === "topic")) continue;
      const isP2p = bindings.every((b) => b.chatType === "p2p" || b.chatMode === "p2p");
      if (!isP2p) {
        if (options.isThreadReplyMode(chatId)) continue;
        const hasThreadKeys = d(db)
          .select({ topicKey: schema.topicBinding.topicKey })
          .from(schema.topicBinding)
          .where(eq(schema.topicBinding.larkChatId, chatId))
          .all()
          .some((row) => row.topicKey.startsWith("omt_"));
        if (hasThreadKeys) continue;
      }
      const sorted = [...bindings].sort(
        (a, b) => b.createdAt - a.createdAt || a.conversationId.localeCompare(b.conversationId),
      );
      for (const stale of sorted.slice(1)) {
        removeConversationRows(db, chatId, stale.conversationId);
        removed.push(stale.conversationId);
      }
    }
    return removed;
  })();
}

// ─── comment_binding / comment_subscription (ADR 0044) ─────────────

/** One comment line (document + comment thread) and the conversation it owns. */
export interface CommentBinding {
  conversationId: string;
  fileToken: string;
  fileType: string;
  commentId: string;
  createdAt: number;
}

function toCommentBinding(row: typeof schema.commentBinding.$inferSelect): CommentBinding {
  return {
    conversationId: row.conversationId,
    fileToken: row.fileToken,
    fileType: row.fileType,
    commentId: row.commentId,
    createdAt: row.createdAt,
  };
}

export function getCommentBinding(db: Database, conversationId: string): CommentBinding | null {
  const row = d(db)
    .select()
    .from(schema.commentBinding)
    .where(eq(schema.commentBinding.conversationId, conversationId))
    .get();
  return row ? toCommentBinding(row) : null;
}

export function listCommentBindings(db: Database): CommentBinding[] {
  return d(db).select().from(schema.commentBinding).all().map(toCommentBinding);
}

/** The conversation a comment line already owns. Looked up by the comment's own
 *  identity, because that is what an inbound notice carries — the conversation
 *  id is only known after the first notice. */
export function findConversationByComment(
  db: Database,
  fileToken: string,
  commentId: string,
): string | null {
  const row = d(db)
    .select({ conversationId: schema.commentBinding.conversationId })
    .from(schema.commentBinding)
    .where(
      and(
        eq(schema.commentBinding.fileToken, fileToken),
        eq(schema.commentBinding.commentId, commentId),
      ),
    )
    .get();
  return row?.conversationId ?? null;
}

/** Bind a comment line to its conversation. Conflict = already bound: the
 *  stored conversation keeps it, so a restart or a repeated delivery can never
 *  fork a second conversation for the same thread. */
export function putCommentBinding(db: Database, binding: CommentBinding): void {
  d(db)
    .insert(schema.commentBinding)
    .values({
      conversationId: binding.conversationId,
      fileToken: binding.fileToken,
      fileType: binding.fileType,
      commentId: binding.commentId,
      createdAt: binding.createdAt,
    })
    .onConflictDoNothing()
    .run();
}

/** Whether this document's events are already registered on the platform.
 *  Cloud-doc events are per-file (ADR 0044 decision 6), so this is what keeps
 *  a restart from re-subscribing blindly. */
export function getCommentSubscription(
  db: Database,
  fileToken: string,
): { fileToken: string; fileType: string; subscribedAt: number } | null {
  const row = d(db)
    .select()
    .from(schema.commentSubscription)
    .where(eq(schema.commentSubscription.fileToken, fileToken))
    .get();
  return row ?? null;
}

export function putCommentSubscription(
  db: Database,
  rec: { fileToken: string; fileType: string; subscribedAt: number },
): void {
  d(db).insert(schema.commentSubscription).values(rec).onConflictDoNothing().run();
}

/** Record the message that roots this conversation's topic, once. A
 *  conversation that already has a root keeps it: the first answer created it,
 *  and later answers must reply to that same message rather than to
 *  themselves. */
export function setTopicRoot(db: Database, conversationId: string, messageId: string): void {
  d(db)
    .update(schema.conversationBinding)
    .set({ topicRootMessageId: messageId })
    .where(
      and(
        eq(schema.conversationBinding.conversationId, conversationId),
        isNull(schema.conversationBinding.topicRootMessageId),
      ),
    )
    .run();
}

/** The message a conversation's answers must reply to (ADR 0037).
 *
 *  Normally recorded explicitly, but rows created before that column existed
 *  have none — and a missing root is not cosmetic: the answer is posted top
 *  level, which in a TOPIC chat opens a NEW topic instead of staying in this
 *  one. So derive it from the topic keys (the oldest `om_` key is the message
 *  that opened the topic) and persist the derivation once. */
export function ensureTopicRoot(
  db: Database,
  larkChatId: string,
  conversationId: string,
): string | null {
  const binding = getConversationBinding(db, conversationId);
  if (binding?.topicRootMessageId) return binding.topicRootMessageId;
  const derived = listTopicKeys(db, larkChatId, conversationId).find((k) => k.startsWith("om_"));
  if (!derived) return null;
  setTopicRoot(db, conversationId, derived);
  return derived;
}

/** The conversation a chat-scoped message belongs to: its NEWEST topic. Used
 *  by control replies, which are chat-wide ("nothing to stop") but must still
 *  land where the user is looking instead of opening a topic of their own. */
/** Drop everything that points at a conversation the backend no longer has.
 *
 *  A surface can delete a room; the bot's binding then points at nothing and
 *  every later message dies on a 404. Forgetting the binding is what lets the
 *  next message open a fresh room instead of failing forever. */
export function forgetConversationBinding(db: Database, conversationId: string): void {
  db.transaction(() => {
    d(db)
      .delete(schema.topicBinding)
      .where(eq(schema.topicBinding.conversationId, conversationId))
      .run();
    try {
      d(db)
        .delete(schema.commentBinding)
        .where(eq(schema.commentBinding.conversationId, conversationId))
        .run();
    } catch {
      /* minimal test DBs without comment_binding table */
    }
    d(db)
      .delete(schema.conversationBinding)
      .where(eq(schema.conversationBinding.conversationId, conversationId))
      .run();
  })();
}

export function newestConversationForChat(db: Database, larkChatId: string): string | null {
  const row = d(db)
    .select({ conversationId: schema.conversationBinding.conversationId })
    .from(schema.conversationBinding)
    .where(eq(schema.conversationBinding.larkChatId, larkChatId))
    .orderBy(desc(schema.conversationBinding.createdAt))
    .limit(1)
    .get();
  return row?.conversationId ?? null;
}

export function updateChatMode(db: Database, conversationId: string, chatMode: string): void {
  d(db)
    .update(schema.conversationBinding)
    .set({ chatMode })
    .where(eq(schema.conversationBinding.conversationId, conversationId))
    .run();
}

/** Does this chat already hold a conversation? The access policy reads it to
 *  keep an in-use chat answering after the group default became "not
 *  answered" (ADR 0034) — under ADR 0037 "in use" means "any topic bound". */
export function chatHasConversations(db: Database, larkChatId: string): boolean {
  const row = d(db)
    .select({ conversationId: schema.conversationBinding.conversationId })
    .from(schema.conversationBinding)
    .where(eq(schema.conversationBinding.larkChatId, larkChatId))
    .limit(1)
    .get();
  return row !== undefined;
}

// ─── topic_binding (ADR 0037: which Lark object identifies a topic) ──

export function findConversationByTopicKey(
  db: Database,
  larkChatId: string,
  topicKey: string,
): string | null {
  const row = d(db)
    .select({ conversationId: schema.topicBinding.conversationId })
    .from(schema.topicBinding)
    .where(
      and(
        eq(schema.topicBinding.larkChatId, larkChatId),
        eq(schema.topicBinding.topicKey, topicKey),
      ),
    )
    .get();
  return row?.conversationId ?? null;
}

/** Remember that these Lark objects all identify one conversation's topic.
 *  Called on BOTH paths: when opening a topic (record the message id a later
 *  reply will point at) and when resolving one (learn the `thread_id` Lark
 *  assigns to a p2p reply chain only after the first reply). Idempotent, and a
 *  key already owned by another conversation is left with its owner. */
export function rememberTopicKeys(
  db: Database,
  larkChatId: string,
  conversationId: string,
  keys: readonly string[],
  createdAt: number,
): void {
  for (const key of keys) {
    if (!key) continue;
    d(db)
      .insert(schema.topicBinding)
      .values({ larkChatId, topicKey: key, conversationId, createdAt })
      .onConflictDoNothing()
      .run();
  }
}

/** Explicitly assign topic keys to a conversation, overwriting any prior owner
 *  (used by `/bind` when rebinding an existing group topic to a Web session). */
export function assignTopicKeys(
  db: Database,
  larkChatId: string,
  conversationId: string,
  keys: readonly string[],
  createdAt: number,
): void {
  for (const key of keys) {
    if (!key) continue;
    d(db)
      .insert(schema.topicBinding)
      .values({ larkChatId, topicKey: key, conversationId, createdAt })
      .onConflictDoUpdate({
        target: [schema.topicBinding.larkChatId, schema.topicBinding.topicKey],
        set: { conversationId, createdAt },
      })
      .run();
  }
}

/** Topic keys mapped to a conversation, oldest first — the topic's own root
 *  was recorded when it opened, so the caller that needs a reply target
 *  (a MESSAGE id, not a thread id) finds the root before any later key. */
export function listTopicKeys(db: Database, larkChatId: string, conversationId: string): string[] {
  return d(db)
    .select({ topicKey: schema.topicBinding.topicKey })
    .from(schema.topicBinding)
    .where(
      and(
        eq(schema.topicBinding.larkChatId, larkChatId),
        eq(schema.topicBinding.conversationId, conversationId),
      ),
    )
    .orderBy(schema.topicBinding.createdAt, schema.topicBinding.topicKey)
    .all()
    .map((row) => row.topicKey);
}

// ─── member_binding ────────────────────────────────────────────────

export function getMemberBinding(
  db: Database,
  larkChatId: string,
  larkOpenId: string,
): string | null {
  const row = d(db)
    .select({ memberId: schema.memberBinding.memberId })
    .from(schema.memberBinding)
    .where(
      and(
        eq(schema.memberBinding.larkChatId, larkChatId),
        eq(schema.memberBinding.larkOpenId, larkOpenId),
      ),
    )
    .get();
  return row?.memberId ?? null;
}

export function putMemberBinding(
  db: Database,
  larkChatId: string,
  larkOpenId: string,
  memberId: string,
): void {
  d(db)
    .insert(schema.memberBinding)
    .values({ larkChatId, larkOpenId, memberId })
    .onConflictDoNothing()
    .run();
}

export function getMemberBindingsForChat(db: Database, larkChatId: string): MemberBinding[] {
  return d(db)
    .select()
    .from(schema.memberBinding)
    .where(eq(schema.memberBinding.larkChatId, larkChatId))
    .all()
    .map((row) => ({
      larkChatId: row.larkChatId,
      larkOpenId: row.larkOpenId,
      memberId: row.memberId,
    }));
}

// ─── input_card (ADR 0037: the card of a message that has to WAIT) ──

export interface InputCardRecord {
  inputId: string;
  conversationId: string;
  larkChatId: string;
  cardKitId: string | null;
  larkMessageId: string | null;
  status: string;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

function parseInputCard(row: typeof schema.inputCard.$inferSelect): InputCardRecord {
  return {
    inputId: row.inputId,
    conversationId: row.conversationId,
    larkChatId: row.larkChatId,
    cardKitId: row.cardKitId,
    larkMessageId: row.larkMessageId,
    status: row.status,
    lastError: row.lastError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function insertInputCard(
  db: Database,
  rec: { inputId: string; conversationId: string; larkChatId: string; now: number },
): void {
  d(db)
    .insert(schema.inputCard)
    .values({
      inputId: rec.inputId,
      conversationId: rec.conversationId,
      larkChatId: rec.larkChatId,
      createdAt: rec.now,
      updatedAt: rec.now,
    })
    .onConflictDoNothing()
    .run();
}

export function getInputCard(db: Database, inputId: string): InputCardRecord | null {
  const row = d(db)
    .select()
    .from(schema.inputCard)
    .where(eq(schema.inputCard.inputId, inputId))
    .get();
  return row ? parseInputCard(row) : null;
}

/** The queued card carried by one Lark message (cancel callbacks arrive with a
 *  message id, exactly like the run-card controls). */
export function getInputCardByLarkMessage(
  db: Database,
  larkMessageId: string,
): InputCardRecord | null {
  const row = d(db)
    .select()
    .from(schema.inputCard)
    .where(eq(schema.inputCard.larkMessageId, larkMessageId))
    .get();
  return row ? parseInputCard(row) : null;
}

export function updateInputCard(
  db: Database,
  inputId: string,
  patch: Partial<Omit<InputCardRecord, "inputId" | "createdAt">>,
): void {
  d(db)
    .update(schema.inputCard)
    .set({ ...patch, updatedAt: Date.now() })
    .where(eq(schema.inputCard.inputId, inputId))
    .run();
}

/** Queued cards still waiting: what the promotion poll works from. Terminal
 *  ones (`promoted` / `cancelled`) are kept as the dedup/audit record. */
export function listQueuedInputCards(db: Database): InputCardRecord[] {
  return d(db)
    .select()
    .from(schema.inputCard)
    .where(eq(schema.inputCard.status, "queued"))
    .all()
    .map(parseInputCard);
}

// ─── inbound_message (reserve → confirm flow) ──────────────────────

export function inboundExists(db: Database, larkEventId: string, larkMessageId: string): boolean {
  const row = d(db)
    .select({ one: schema.inboundMessage.larkEventId })
    .from(schema.inboundMessage)
    .where(
      or(
        eq(schema.inboundMessage.larkEventId, larkEventId),
        eq(schema.inboundMessage.larkMessageId, larkMessageId),
      ),
    )
    .get();
  return row !== undefined;
}

export function reserveInbound(
  db: Database,
  eventId: string,
  messageId: string,
  chatId: string,
): void {
  d(db)
    .insert(schema.inboundMessage)
    .values({
      larkEventId: eventId,
      larkMessageId: messageId,
      larkChatId: chatId,
      status: "processing",
      createdAt: Date.now(),
    })
    .run();
}

export function confirmInbound(
  db: Database,
  eventId: string,
  conversationId: string | null,
  ledgerSeq: number | null,
): void {
  d(db)
    .update(schema.inboundMessage)
    .set({ conversationId, ledgerSeq, status: "posted" })
    .where(eq(schema.inboundMessage.larkEventId, eventId))
    .run();
}

// ─── Rebind a conversation (backend fork / kind switch) ─────────────

/** The backend forked the branch into a new conversation id: move the binding
 *  and its topic keys across, and start the cursor at 0 (a fork has its own
 *  ledger). Topic keys must move with it — otherwise the next reply in the
 *  same Lark topic would open a NEW conversation instead of following. */
export function rebindConversation(
  db: Database,
  oldConversationId: string,
  newConversationId: string,
): boolean {
  return db.transaction(() => {
    const moved = d(db)
      .update(schema.conversationBinding)
      .set({ conversationId: newConversationId })
      .where(eq(schema.conversationBinding.conversationId, oldConversationId))
      .run();
    // drizzle-orm 0.44 types .run() as void for SQLite; runtime returns { changes }.
    const changes = (moved as unknown as { changes: number }).changes;
    if (changes === 0) return false;
    d(db)
      .update(schema.topicBinding)
      .set({ conversationId: newConversationId })
      .where(eq(schema.topicBinding.conversationId, oldConversationId))
      .run();
    try {
      d(db)
        .update(schema.commentBinding)
        .set({ conversationId: newConversationId })
        .where(eq(schema.commentBinding.conversationId, oldConversationId))
        .run();
    } catch {
      /* minimal test DBs without comment_binding table */
    }
    return true;
  })();
}

// ─── Message delivery tracking ─────────────────────────────────────

export interface MessageDeliveryRecord {
  conversationId: string;
  messageId: string;
  larkChatId: string;
  lastState: string;
  lastSeq: number;
  updatedAt: number;
}

/** Deliveries still in flight: rows whose last state is not terminal
 *  (`done`/`error`). The bot reports this in its heartbeat, so the Lark
 *  surface view can say whether it is holding messages it could not send —
 *  a number the wizard otherwise has no way to see. */
export function countPendingDeliveries(db: Database): number {
  return d(db)
    .select({ messageId: schema.messageDelivery.messageId })
    .from(schema.messageDelivery)
    .where(notInArray(schema.messageDelivery.lastState, ["done", "error"]))
    .all().length;
}

export function getMessageDelivery(
  db: Database,
  conversationId: string,
  messageId: string,
  larkChatId: string,
): MessageDeliveryRecord | null {
  const row = d(db)
    .select()
    .from(schema.messageDelivery)
    .where(
      and(
        eq(schema.messageDelivery.conversationId, conversationId),
        eq(schema.messageDelivery.messageId, messageId),
        eq(schema.messageDelivery.larkChatId, larkChatId),
      ),
    )
    .get();
  if (!row) return null;
  return {
    conversationId: row.conversationId,
    messageId: row.messageId,
    larkChatId: row.larkChatId,
    lastState: row.lastState,
    lastSeq: row.lastSeq,
    updatedAt: row.updatedAt,
  };
}

export function upsertMessageDelivery(db: Database, rec: MessageDeliveryRecord): void {
  d(db)
    .insert(schema.messageDelivery)
    .values({
      conversationId: rec.conversationId,
      messageId: rec.messageId,
      larkChatId: rec.larkChatId,
      lastState: rec.lastState,
      lastSeq: rec.lastSeq,
      updatedAt: rec.updatedAt,
    })
    .onConflictDoUpdate({
      target: [
        schema.messageDelivery.conversationId,
        schema.messageDelivery.messageId,
        schema.messageDelivery.larkChatId,
      ],
      set: {
        lastState: rec.lastState,
        lastSeq: rec.lastSeq,
        updatedAt: rec.updatedAt,
      },
    })
    .run();
}

// ─── run_card (ADR 0031: Lark Run card delivery state) ────────────

export interface RunCardRecord {
  runId: string;
  conversationId: string;
  larkChatId: string;
  larkMessageId: string | null;
  /** The CardKit card entity the hot path streams into. */
  cardKitId: string | null;
  /** Strictly increasing per card — CardKit stream/replace ordering. */
  cardSeq: number;
  sourceMessageId: string | null;
  /** "OnIt" reaction on the user's message while the run is live. */
  ackReactionId: string | null;
  status: string;
  accumulated: string;
  toolCount: number;
  /** CardKit streaming mode currently on for this card (0 after an
   *  interactive frame closed it — it cannot be resumed). */
  streamingEnabled: boolean;
  /** Live painting given up after repeated CardKit failures. */
  degraded: boolean;
  cardSendFailed: number;
  cardUpdateFailed: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Statuses that still own the run's UX (card alive or about to seal). */
const RUN_CARD_ACTIVE_LIST = ["creating", "streaming", "waiting"] as const;
const RUN_CARD_ACTIVE_STATUSES: Record<string, true> = {
  creating: true,
  streaming: true,
  waiting: true,
};

function parseRunCard(row: typeof schema.runCard.$inferSelect): RunCardRecord {
  return {
    runId: row.runId,
    conversationId: row.conversationId,
    larkChatId: row.larkChatId,
    larkMessageId: row.larkMessageId,
    cardKitId: row.cardKitId,
    cardSeq: row.cardSeq,
    sourceMessageId: row.sourceMessageId,
    ackReactionId: row.ackReactionId,
    status: row.status,
    accumulated: row.accumulated,
    toolCount: row.toolCount,
    streamingEnabled: row.streamingEnabled !== 0,
    degraded: row.degraded !== 0,
    cardSendFailed: row.cardSendFailed,
    cardUpdateFailed: row.cardUpdateFailed,
    lastError: row.lastError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function getRunCard(db: Database, runId: string): RunCardRecord | null {
  const row = d(db).select().from(schema.runCard).where(eq(schema.runCard.runId, runId)).get();
  return row ? parseRunCard(row) : null;
}

export function insertRunCard(
  db: Database,
  rec: {
    runId: string;
    conversationId: string;
    larkChatId: string;
    sourceMessageId: string | null;
  },
): void {
  const now = Date.now();
  d(db)
    .insert(schema.runCard)
    .values({ ...rec, status: "creating", createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: schema.runCard.runId,
      set: { conversationId: rec.conversationId, updatedAt: now },
    })
    .run();
}

export function updateRunCard(
  db: Database,
  runId: string,
  patch: Partial<Omit<RunCardRecord, "runId" | "createdAt">>,
): void {
  const { streamingEnabled, degraded, ...rest } = patch;
  const asInt = (value: boolean | undefined): number | undefined =>
    value === undefined ? undefined : value ? 1 : 0;
  d(db)
    .update(schema.runCard)
    .set({
      ...rest,
      streamingEnabled: asInt(streamingEnabled),
      degraded: asInt(degraded),
      updatedAt: Date.now(),
    })
    .where(eq(schema.runCard.runId, runId))
    .run();
}

/** Cards for one chat that are still live (for /stop). */
export function listActiveRunCards(db: Database, larkChatId: string): RunCardRecord[] {
  return d(db)
    .select()
    .from(schema.runCard)
    .where(
      and(
        eq(schema.runCard.larkChatId, larkChatId),
        inArray(schema.runCard.status, [...RUN_CARD_ACTIVE_LIST]),
      ),
    )
    .all()
    .map(parseRunCard);
}

/** Any run card (live or terminal) carried by one Lark message. Used for
 *  post-completion feedback and undo-archive button callbacks. */
export function getRunCardByLarkMessage(db: Database, larkMessageId: string): RunCardRecord | null {
  const row = d(db)
    .select()
    .from(schema.runCard)
    .where(eq(schema.runCard.larkMessageId, larkMessageId))
    .get();
  return row ? parseRunCard(row) : null;
}

/** The active card carried by one Lark message (reaction-triggered stop). */
export function getActiveRunCardByLarkMessage(
  db: Database,
  larkMessageId: string,
): RunCardRecord | null {
  const card = getRunCardByLarkMessage(db, larkMessageId);
  return card && RUN_CARD_ACTIVE_STATUSES[card.status] === true ? card : null;
}

/** Non-terminal cards to re-drive after a bot restart. */
export function listNonTerminalRunCards(db: Database): RunCardRecord[] {
  return d(db)
    .select()
    .from(schema.runCard)
    .where(inArray(schema.runCard.status, [...RUN_CARD_ACTIVE_LIST]))
    .all()
    .map(parseRunCard);
}

/** ADR 0031 §8 dedup seam: does a card own this run's delivery for this
 * chat? Terminal cards count too — the card already showed the final
 * answer. `fallback_text` hands delivery back to `ahp-delivery` ONLY when
 * no card/fallback text was sent yet (`cardSendFailed === 1` or
 * `cardUpdateFailed === 0`). When `seal()` itself already sent the plain-text
 * fallback (`cardSendFailed === 0 && cardUpdateFailed === 1`), letting
 * `ahp-delivery` run too would flood every intermediate assistant turn as
 * duplicate plain-text messages. */
export function runCardOwnsDelivery(db: Database, runId: string, larkChatId: string): boolean {
  const row = d(db)
    .select()
    .from(schema.runCard)
    .where(and(eq(schema.runCard.runId, runId), eq(schema.runCard.larkChatId, larkChatId)))
    .get();
  if (!row) return false;
  if (row.status === "fallback_text") {
    return row.cardSendFailed === 0 && row.cardUpdateFailed === 1;
  }
  return true;
}

/** `run:<runId>:assistant:<ordinal>` → runId (assistantMessageId format). */
export function runIdFromMessageId(messageId: string): string | null {
  if (!messageId.startsWith("run:")) return null;
  const runId = messageId.split(":")[1];
  return runId && runId.length > 0 ? runId : null;
}

/** One bound chat with its conversation count — the heartbeat's payload for
 *  the backend's per-chat policy surface (ADR 0037: the bot owns the
 *  mapping, the backend only mirrors it for display). */
export interface BoundChatSummary {
  chatId: string;
  chatType: string | null;
  chatMode: string | null;
  conversations: number;
  /** Bound backend conversation IDs attached to this chat (newest first so
   *  surfaces can display the bound Lark chat name on every conversation). */
  conversationIds: string[];
  topicRootMessageId: string | null;
  /** Display name resolved from the OpenAPI (`chat-names.ts`); null until the
   *  background lookup lands, or when the app cannot read that chat. */
  chatName: string | null;
}

export function listBoundChats(
  db: Database,
  nameOf: (chatId: string) => string | null = () => null,
): BoundChatSummary[] {
  const rows = d(db)
    .select()
    .from(schema.conversationBinding)
    .orderBy(desc(schema.conversationBinding.createdAt))
    .all()
    .map(toConversationBinding);
  const byChat = new Map<string, BoundChatSummary>();
  for (const row of rows) {
    // Synthetic comment-line chat IDs (`comment:<token>:<id>`) are doc threads,
    // never IM chats — exclude them from heartbeats and `getChatInfo` lookups.
    if (isCommentChatId(row.larkChatId)) continue;
    const existing = byChat.get(row.larkChatId);
    if (existing) {
      existing.conversations += 1;
      if (!existing.conversationIds.includes(row.conversationId)) {
        existing.conversationIds.push(row.conversationId);
      }
      if (!existing.topicRootMessageId && row.topicRootMessageId) {
        existing.topicRootMessageId = row.topicRootMessageId;
      }
      continue;
    }
    byChat.set(row.larkChatId, {
      chatId: row.larkChatId,
      chatType: row.chatType ?? null,
      chatMode: row.chatMode ?? null,
      conversations: 1,
      conversationIds: [row.conversationId],
      topicRootMessageId: row.topicRootMessageId ?? null,
      chatName: nameOf(row.larkChatId),
    });
  }
  return [...byChat.values()].sort((a, b) => (a.chatId < b.chatId ? -1 : 1));
}

// ─── ADR 0067: DM access requests ───────────────────────────────────

export interface AccessRequestRow {
  openId: string;
  chatId: string;
  displayName: string;
  status: "pending" | "approved" | "denied";
  createdAt: number;
  decidedAt: number | null;
  decidedBy: string | null;
}

/** Record a stranger's DM. An already-decided request is NOT reopened: a denied
 *  person stays denied until the operator reconsiders, otherwise every message
 *  they send would ping the operator again (the bot would be a doorbell). */
export function recordAccessRequest(
  db: Database,
  input: { openId: string; chatId: string; displayName: string; now: number },
): { row: AccessRequestRow; created: boolean } {
  const existing = getAccessRequest(db, input.openId);
  if (existing) return { row: existing, created: false };
  d(db)
    .insert(schema.accessRequest)
    .values({
      openId: input.openId,
      chatId: input.chatId,
      displayName: input.displayName,
      status: "pending",
      createdAt: input.now,
    })
    .run();
  const row = getAccessRequest(db, input.openId);
  if (!row) throw new Error(`access request for ${input.openId} vanished after insert`);
  return { row, created: true };
}

export function getAccessRequest(db: Database, openId: string): AccessRequestRow | null {
  const row = d(db)
    .select()
    .from(schema.accessRequest)
    .where(eq(schema.accessRequest.openId, openId))
    .get();
  if (!row) return null;
  return {
    openId: row.openId,
    chatId: row.chatId,
    displayName: row.displayName,
    status: row.status === "approved" || row.status === "denied" ? row.status : "pending",
    createdAt: row.createdAt,
    decidedAt: row.decidedAt ?? null,
    decidedBy: row.decidedBy ?? null,
  };
}

/** Only a pending request can be decided; deciding twice would let a stale
 *  button undo a later decision. Returns false when nothing changed. */
export function decideAccessRequest(
  db: Database,
  input: { openId: string; approve: boolean; decidedBy: string; now: number },
): boolean {
  const existing = getAccessRequest(db, input.openId);
  if (existing?.status !== "pending") return false;
  d(db)
    .update(schema.accessRequest)
    .set({
      status: input.approve ? "approved" : "denied",
      decidedAt: input.now,
      decidedBy: input.decidedBy,
    })
    .where(eq(schema.accessRequest.openId, input.openId))
    .run();
  return true;
}

/** Whether `openId` was admitted through `/approve` (as opposed to being
 *  configured directly as an operator). Prevents transitive privilege
 *  escalation where a newly approved requester inherits owner approval rights. */
export function isApprovedAccessRequester(db: Database, openId: string): boolean {
  try {
    const row = getAccessRequest(db, openId);
    return row?.status === "approved";
  } catch {
    return false;
  }
}

// ─── workflow_card (ownership validation for workflow_human buttons) ─

export interface WorkflowCardRecord {
  larkMessageId: string;
  larkChatId: string;
  executionId: string;
  cardKitId: string | null;
  createdAt: number;
}

export function putWorkflowCard(
  db: Database,
  rec: {
    larkMessageId: string;
    larkChatId: string;
    executionId: string;
    cardKitId?: string | null;
  },
): void {
  d(db)
    .insert(schema.workflowCard)
    .values({
      larkMessageId: rec.larkMessageId,
      larkChatId: rec.larkChatId,
      executionId: rec.executionId,
      cardKitId: rec.cardKitId ?? null,
      createdAt: Date.now(),
    })
    .onConflictDoNothing()
    .run();
}

export function getWorkflowCardByLarkMessage(
  db: Database,
  larkMessageId: string,
): WorkflowCardRecord | null {
  const row = d(db)
    .select()
    .from(schema.workflowCard)
    .where(eq(schema.workflowCard.larkMessageId, larkMessageId))
    .get();
  if (!row) return null;
  return {
    larkMessageId: row.larkMessageId,
    larkChatId: row.larkChatId,
    executionId: row.executionId,
    cardKitId: row.cardKitId ?? null,
    createdAt: row.createdAt,
  };
}

// ─── proposal_card (ownership validation + Web/Lark sync for proposal cards) ─

export interface ProposalCardRecord {
  proposalId: string;
  larkMessageId: string;
  larkChatId: string;
  cardKitId: string | null;
  status: string;
  sequence: number;
  createdAt: number;
}

export function putProposalCard(
  db: Database,
  rec: {
    proposalId: string;
    larkMessageId: string;
    larkChatId: string;
    cardKitId?: string | null;
    status?: string;
    sequence?: number;
  },
): void {
  d(db)
    .insert(schema.proposalCard)
    .values({
      proposalId: rec.proposalId,
      larkMessageId: rec.larkMessageId,
      larkChatId: rec.larkChatId,
      cardKitId: rec.cardKitId ?? null,
      status: rec.status ?? "pending",
      sequence: rec.sequence ?? 1,
      createdAt: Date.now(),
    })
    .onConflictDoNothing()
    .run();
}

export function getProposalCardByProposalId(
  db: Database,
  proposalId: string,
): ProposalCardRecord | null {
  const row = d(db)
    .select()
    .from(schema.proposalCard)
    .where(eq(schema.proposalCard.proposalId, proposalId))
    .get();
  if (!row) return null;
  return {
    proposalId: row.proposalId,
    larkMessageId: row.larkMessageId,
    larkChatId: row.larkChatId,
    cardKitId: row.cardKitId ?? null,
    status: row.status,
    sequence: row.sequence,
    createdAt: row.createdAt,
  };
}

export function getProposalCardByLarkMessage(
  db: Database,
  larkMessageId: string,
): ProposalCardRecord | null {
  const row = d(db)
    .select()
    .from(schema.proposalCard)
    .where(eq(schema.proposalCard.larkMessageId, larkMessageId))
    .get();
  if (!row) return null;
  return {
    proposalId: row.proposalId,
    larkMessageId: row.larkMessageId,
    larkChatId: row.larkChatId,
    cardKitId: row.cardKitId ?? null,
    status: row.status,
    sequence: row.sequence,
    createdAt: row.createdAt,
  };
}

export function updateProposalCardState(
  db: Database,
  proposalId: string,
  patch: { status: string; sequence: number },
): void {
  d(db)
    .update(schema.proposalCard)
    .set({ status: patch.status, sequence: patch.sequence })
    .where(eq(schema.proposalCard.proposalId, proposalId))
    .run();
}
