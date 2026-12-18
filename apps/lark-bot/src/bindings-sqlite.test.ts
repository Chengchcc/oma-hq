import type { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
  chatHasConversations,
  confirmInbound,
  countPendingDeliveries,
  decideAccessRequest,
  ensureTopicRoot,
  findConversationByTopicKey,
  getAccessRequest,
  getCommentBinding,
  getConversationBinding,
  getMemberBinding,
  inboundExists,
  listBoundChats,
  listConversationBindings,
  newestConversationForChat,
  openBindings,
  pruneFlatChatBindings,
  putCommentBinding,
  putConversationBinding,
  putMemberBinding,
  rebindConversation,
  recordAccessRequest,
  rememberTopicKeys,
  replaceChatConversationBinding,
  reserveInbound,
  setTopicRoot,
  updateChatMode,
  upsertMessageDelivery,
} from "./bindings-sqlite.js";

const testDir = `/tmp/test-lark-bindings-${Date.now()}`;
let db: Database;

afterAll(() => {
  db?.close();
  // cleanup is best-effort
});

describe("bindings-sqlite", () => {
  test("openBindings creates tables", () => {
    db = openBindings("test-agent", testDir);
    const tables = db
      .query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as { name: string }[];
    const names = tables.map((t) => t.name);
    expect(names).toContain("conversation_binding");
    expect(names).toContain("topic_binding");
    expect(names).toContain("member_binding");
    expect(names).toContain("inbound_message");
    // ADR 0037 dropped the chat-keyed binding: one chat now holds one
    // conversation per topic, so a chat-keyed row (and its chat-level cursor)
    // has no meaning.
    expect(names).not.toContain("chat_binding");
  });

  test("conversation_binding CRUD", () => {
    putConversationBinding(db, {
      conversationId: "conv_test1",
      larkChatId: "oc_test1",
      chatType: "p2p",
      chatMode: null,
      createdAt: Date.now(),
    });
    const binding = getConversationBinding(db, "conv_test1");
    expect(binding).not.toBeNull();
    expect(binding!.larkChatId).toBe("oc_test1");
    expect(binding!.chatType).toBe("p2p");
  });

  test("listConversationBindings + chatHasConversations", () => {
    putConversationBinding(db, {
      conversationId: "conv_test2",
      larkChatId: "oc_test2",
      chatType: "group",
      chatMode: "topic",
      createdAt: Date.now(),
    });
    expect(listConversationBindings(db).length).toBeGreaterThanOrEqual(2);
    expect(chatHasConversations(db, "oc_test2")).toBe(true);
    expect(chatHasConversations(db, "oc_never_seen")).toBe(false);
  });

  test("updateChatMode records the chat mode once, for reply targeting", () => {
    updateChatMode(db, "conv_test1", "topic");
    expect(getConversationBinding(db, "conv_test1")!.chatMode).toBe("topic");
  });

  test("listBoundChats groups conversations per chat for the heartbeat mirror", () => {
    // A second conversation in oc_test2, with its topic root already known;
    // oc_test1 keeps a null root (p2p before the first answer).
    putConversationBinding(db, {
      conversationId: "conv_test3",
      larkChatId: "oc_test2",
      chatType: "group",
      chatMode: "topic",
      createdAt: Date.now(),
    });
    setTopicRoot(db, "conv_test3", "om_root_test3");

    const chats = listBoundChats(db);
    const oc2 = chats.find((c) => c.chatId === "oc_test2");
    expect(oc2).toBeDefined();
    expect(oc2!.conversations).toBe(2);
    expect(oc2!.chatMode).toBe("topic");
    expect(oc2!.topicRootMessageId).toBe("om_root_test3");
    const oc1 = chats.find((c) => c.chatId === "oc_test1");
    expect(oc1!.conversations).toBe(1);
    expect(oc1!.topicRootMessageId).toBeNull();
  });

  test("topic keys map many Lark objects to one conversation", () => {
    // A p2p reply chain: the first reply carries our message id as `root_id`
    // and only the second one gets a `thread_id` from Lark. Both keys must
    // resolve to the same conversation.
    rememberTopicKeys(db, "oc_test3", "conv_p2p_topic", ["om_card", "omt_chain"], 1);
    expect(findConversationByTopicKey(db, "oc_test3", "om_card")).toBe("conv_p2p_topic");
    expect(findConversationByTopicKey(db, "oc_test3", "omt_chain")).toBe("conv_p2p_topic");
    expect(findConversationByTopicKey(db, "oc_test3", "om_unknown")).toBeNull();
    // A key already owned by another conversation is not stolen.
    rememberTopicKeys(db, "oc_test3", "conv_other", ["om_card"], 2);
    expect(findConversationByTopicKey(db, "oc_test3", "om_card")).toBe("conv_p2p_topic");
  });

  test("newestConversationForChat picks the chat's latest topic", () => {
    // Control replies are chat-wide but must land in a topic the user is
    // actually in, not open one of their own.
    expect(newestConversationForChat(db, "oc_no_topics")).toBeNull();
    for (const [id, createdAt] of [
      ["conv_old_topic", 100],
      ["conv_new_topic", 900],
      ["conv_mid_topic", 500],
    ] as const) {
      putConversationBinding(db, {
        conversationId: id,
        larkChatId: "oc_multi_topic",
        chatType: "group",
        chatMode: "topic",
        createdAt,
      });
    }
    expect(newestConversationForChat(db, "oc_multi_topic")).toBe("conv_new_topic");
  });

  test("ensureTopicRoot derives a missing root from the topic keys", () => {
    // Legacy rows have no root. Without one the answer is posted top level,
    // which in a TOPIC chat opens a new topic — so the derivation must happen
    // and stick.
    putConversationBinding(db, {
      conversationId: "conv_legacy",
      larkChatId: "oc_legacy",
      chatType: "group",
      chatMode: "topic",
      createdAt: Date.now(),
    });
    expect(ensureTopicRoot(db, "oc_legacy", "conv_legacy")).toBeNull();
    // The message that opened the topic was recorded first, our own card after
    // it: the root is the oldest `om_` key.
    rememberTopicKeys(db, "oc_legacy", "conv_legacy", ["om_topic_root"], 1);
    rememberTopicKeys(db, "oc_legacy", "conv_legacy", ["omt_thread", "om_our_card"], 2);
    expect(ensureTopicRoot(db, "oc_legacy", "conv_legacy")).toBe("om_topic_root");
    // Persisted: the second call reads the column, not the keys.
    expect(getConversationBinding(db, "conv_legacy")!.topicRootMessageId).toBe("om_topic_root");
  });

  test("replaceChatConversationBinding keeps one conversation per flat chat", () => {
    const db2 = openBindings("test-agent", `${testDir}-replace`);
    putConversationBinding(db2, {
      conversationId: "conv_old_1",
      larkChatId: "oc_flat",
      chatType: "group",
      chatMode: "group",
      createdAt: 100,
    });
    putConversationBinding(db2, {
      conversationId: "conv_old_2",
      larkChatId: "oc_flat",
      chatType: "group",
      chatMode: "group",
      createdAt: 200,
    });
    putConversationBinding(db2, {
      conversationId: "conv_other_chat",
      larkChatId: "oc_other",
      chatType: "group",
      chatMode: "group",
      createdAt: 150,
    });
    rememberTopicKeys(db2, "oc_flat", "conv_old_1", ["om_old_key"], 100);
    rememberTopicKeys(db2, "oc_other", "conv_old_1", ["om_cross_chat_key"], 100);
    putCommentBinding(db2, {
      conversationId: "conv_old_1",
      fileToken: "file_token",
      fileType: "doc",
      commentId: "comment_1",
      createdAt: 100,
    });

    const replaced = replaceChatConversationBinding(db2, {
      conversationId: "conv_new",
      larkChatId: "oc_flat",
      chatType: "group",
      chatMode: "group",
      topicRootMessageId: null,
      createdAt: 300,
    });

    expect(replaced.sort()).toEqual(["conv_old_1", "conv_old_2"]);
    expect(
      listConversationBindings(db2)
        .filter((b) => b.larkChatId === "oc_flat")
        .map((b) => b.conversationId),
    ).toEqual(["conv_new"]);
    expect(newestConversationForChat(db2, "oc_flat")).toBe("conv_new");
    expect(findConversationByTopicKey(db2, "oc_flat", "om_old_key")).toBeNull();
    // Topic-key deletion is scoped to the replaced chat, and comment bindings are cleaned up.
    expect(findConversationByTopicKey(db2, "oc_other", "om_cross_chat_key")).toBe("conv_old_1");
    expect(getCommentBinding(db2, "conv_old_1")).toBeNull();
    // Another chat's binding is untouched.
    expect(getConversationBinding(db2, "conv_other_chat")?.larkChatId).toBe("oc_other");
    db2.close();
  });

  test("replaceChatConversationBinding rolls back the replacement when within throws", () => {
    const db3 = openBindings("test-agent", `${testDir}-replace-tx`);
    putConversationBinding(db3, {
      conversationId: "conv_old",
      larkChatId: "oc_flat_tx",
      chatType: "group",
      chatMode: "group",
      createdAt: 100,
    });

    expect(() =>
      replaceChatConversationBinding(
        db3,
        {
          conversationId: "conv_new",
          larkChatId: "oc_flat_tx",
          chatType: "group",
          chatMode: "group",
          topicRootMessageId: null,
          createdAt: 200,
        },
        () => {
          throw new Error("member binding write failed");
        },
      ),
    ).toThrow("member binding write failed");

    expect(getConversationBinding(db3, "conv_old")).not.toBeNull();
    expect(getConversationBinding(db3, "conv_new")).toBeNull();
    expect(newestConversationForChat(db3, "oc_flat_tx")).toBe("conv_old");
    db3.close();
  });

  test("pruneFlatChatBindings keeps the newest flat binding and leaves topic chats alone", () => {
    const db4 = openBindings("test-agent", `${testDir}-prune`);
    putConversationBinding(db4, {
      conversationId: "conv_legacy_old",
      larkChatId: "oc_legacy_flat",
      chatType: "group",
      chatMode: "group",
      // Flat chats get a topic root once their first card is sent.
      topicRootMessageId: "om_card_old",
      createdAt: 100,
    });
    putConversationBinding(db4, {
      conversationId: "conv_legacy_mid",
      larkChatId: "oc_legacy_flat",
      chatType: "group",
      chatMode: "group",
      topicRootMessageId: null,
      createdAt: 200,
    });
    putConversationBinding(db4, {
      conversationId: "conv_legacy_new",
      larkChatId: "oc_legacy_flat",
      chatType: "group",
      chatMode: "group",
      topicRootMessageId: "om_card_new",
      createdAt: 300,
    });
    rememberTopicKeys(db4, "oc_legacy_flat", "conv_legacy_old", ["om_card_old"], 100);
    // A p2p reply chain can carry a root and even an omt_ key, but p2p is still flat.
    putConversationBinding(db4, {
      conversationId: "conv_dm_old",
      larkChatId: "oc_legacy_dm",
      chatType: "p2p",
      chatMode: "p2p",
      topicRootMessageId: "om_dm_card_old",
      createdAt: 100,
    });
    putConversationBinding(db4, {
      conversationId: "conv_dm_new",
      larkChatId: "oc_legacy_dm",
      chatType: "p2p",
      chatMode: "p2p",
      topicRootMessageId: "om_dm_card_new",
      createdAt: 200,
    });
    rememberTopicKeys(db4, "oc_legacy_dm", "conv_dm_old", ["om_dm_card_old", "omt_dm_chain"], 100);
    // Topic chat and thread-mode group legitimately hold one conversation per topic.
    putConversationBinding(db4, {
      conversationId: "conv_topic_a",
      larkChatId: "oc_legacy_topic",
      chatType: "group",
      chatMode: "topic",
      topicRootMessageId: "om_topic_a",
      createdAt: 100,
    });
    putConversationBinding(db4, {
      conversationId: "conv_topic_b",
      larkChatId: "oc_legacy_topic",
      chatType: "group",
      chatMode: "topic",
      topicRootMessageId: "om_topic_b",
      createdAt: 200,
    });
    putConversationBinding(db4, {
      conversationId: "conv_thread_a",
      larkChatId: "oc_legacy_thread",
      chatType: "group",
      chatMode: "group",
      topicRootMessageId: "om_thread_a",
      createdAt: 100,
    });
    putConversationBinding(db4, {
      conversationId: "conv_thread_b",
      larkChatId: "oc_legacy_thread",
      chatType: "group",
      chatMode: "group",
      topicRootMessageId: "om_thread_b",
      createdAt: 200,
    });
    rememberTopicKeys(db4, "oc_legacy_thread", "conv_thread_a", ["omt_thread_a"], 100);
    rememberTopicKeys(db4, "oc_legacy_thread", "conv_thread_b", ["omt_thread_b"], 200);

    // Thread replyMode group whose topics only have om_ keys (no thread id yet):
    // replyMode is the same source inbound uses, so these are topic-routed.
    putConversationBinding(db4, {
      conversationId: "conv_thread_om_a",
      larkChatId: "oc_legacy_thread_om",
      chatType: "group",
      chatMode: "group",
      topicRootMessageId: "om_top_a",
      createdAt: 100,
    });
    putConversationBinding(db4, {
      conversationId: "conv_thread_om_b",
      larkChatId: "oc_legacy_thread_om",
      chatType: "group",
      chatMode: "group",
      topicRootMessageId: "om_top_b",
      createdAt: 200,
    });
    rememberTopicKeys(db4, "oc_legacy_thread_om", "conv_thread_om_a", ["om_top_a"], 100);
    rememberTopicKeys(db4, "oc_legacy_thread_om", "conv_thread_om_b", ["om_top_b"], 200);

    const removed = pruneFlatChatBindings(db4, {
      isThreadReplyMode: (chatId) => chatId === "oc_legacy_thread_om",
    });

    expect(removed.sort()).toEqual(["conv_dm_old", "conv_legacy_mid", "conv_legacy_old"]);
    expect(
      listConversationBindings(db4)
        .filter((b) => b.larkChatId === "oc_legacy_flat")
        .map((b) => b.conversationId),
    ).toEqual(["conv_legacy_new"]);
    expect(getConversationBinding(db4, "conv_legacy_old")).toBeNull();
    expect(getConversationBinding(db4, "conv_legacy_mid")).toBeNull();
    expect(findConversationByTopicKey(db4, "oc_legacy_flat", "om_card_old")).toBeNull();
    expect(
      listConversationBindings(db4)
        .filter((b) => b.larkChatId === "oc_legacy_dm")
        .map((b) => b.conversationId),
    ).toEqual(["conv_dm_new"]);
    expect(
      listConversationBindings(db4).filter((b) => b.larkChatId === "oc_legacy_topic"),
    ).toHaveLength(2);
    expect(
      listConversationBindings(db4).filter((b) => b.larkChatId === "oc_legacy_thread"),
    ).toHaveLength(2);
    expect(
      listConversationBindings(db4).filter((b) => b.larkChatId === "oc_legacy_thread_om"),
    ).toHaveLength(2);
    expect(getConversationBinding(db4, "conv_thread_om_a")).not.toBeNull();
    expect(findConversationByTopicKey(db4, "oc_legacy_thread_om", "om_top_a")).toBe(
      "conv_thread_om_a",
    );
    db4.close();
  });

  test("rebindConversation moves the binding AND its topic keys", () => {
    putConversationBinding(db, {
      conversationId: "conv_old",
      larkChatId: "oc_test4",
      chatType: "group",
      chatMode: "group",
      createdAt: Date.now(),
    });
    rememberTopicKeys(db, "oc_test4", "conv_old", ["omt_topic"], 1);
    expect(rebindConversation(db, "conv_old", "conv_new")).toBe(true);
    expect(getConversationBinding(db, "conv_old")).toBeNull();
    // The Lark topic must follow the fork, otherwise the next reply in that
    // topic would open a brand-new conversation.
    expect(findConversationByTopicKey(db, "oc_test4", "omt_topic")).toBe("conv_new");
    expect(rebindConversation(db, "conv_missing", "conv_x")).toBe(false);
  });

  test("member_binding", () => {
    putMemberBinding(db, "oc_test1", "ou_user1", "human:lark:ou_user1");
    const memberId = getMemberBinding(db, "oc_test1", "ou_user1");
    expect(memberId).toBe("human:lark:ou_user1");
  });

  test("inbound_message reserve→confirm flow", () => {
    // Should not exist yet
    expect(inboundExists(db, "evt_new", "om_new")).toBe(false);

    // Reserve
    reserveInbound(db, "evt_new", "om_new", "oc_test1");
    expect(inboundExists(db, "evt_new", "om_new")).toBe(true);

    // Confirm
    confirmInbound(db, "evt_new", "conv_test1", 5);
    const row = db
      .query("SELECT status, ledger_seq FROM inbound_message WHERE lark_event_id = ?")
      .get("evt_new") as { status: string; ledger_seq: number };
    expect(row.status).toBe("posted");
    expect(row.ledger_seq).toBe(5);
  });

  test("inboundExists returns true for duplicate event_id", () => {
    reserveInbound(db, "evt_dup", "om_dup1", "oc_test1");
    expect(inboundExists(db, "evt_dup", "om_other")).toBe(true); // event_id match
  });

  test("inboundExists returns true for duplicate message_id", () => {
    expect(inboundExists(db, "evt_other", "om_dup1")).toBe(true); // message_id match
  });
});

describe("countPendingDeliveries", () => {
  test("counts only non-terminal rows", () => {
    const db = openBindings("test-agent", `${testDir}-pending`);
    const rec = (messageId: string, lastState: string) => ({
      conversationId: "conv",
      messageId,
      larkChatId: "oc_1",
      lastState,
      lastSeq: 1,
      updatedAt: Date.now(),
    });
    // The intent is reserved before the send and confirmed after (ADR 0032):
    // "streaming" is the state a row sits in while the bot still owes a
    // delivery, which is exactly what the heartbeat reports as pending.
    upsertMessageDelivery(db, rec("msg:pending", "streaming"));
    upsertMessageDelivery(db, rec("msg:done", "done"));
    upsertMessageDelivery(db, rec("msg:error", "error"));
    expect(countPendingDeliveries(db)).toBe(1);

    upsertMessageDelivery(db, rec("msg:pending", "done"));
    expect(countPendingDeliveries(db)).toBe(0);
    db.close();
  });
});

describe("ADR 0067: access requests survive restarts and answer once", () => {
  test("record → pending; a repeat does not reopen or re-notify", () => {
    const db = openBindings("test-agent", `${testDir}-access`);
    const first = recordAccessRequest(db, {
      openId: "ou_a",
      chatId: "oc_1",
      displayName: "",
      now: 1,
    });
    expect(first.created).toBe(true);
    expect(first.row.status).toBe("pending");
    const again = recordAccessRequest(db, {
      openId: "ou_a",
      chatId: "oc_1",
      displayName: "",
      now: 2,
    });
    // Not created again: the operator hears about a person once per decision.
    expect(again.created).toBe(false);
    expect(again.row.createdAt).toBe(1);
    db.close();
  });

  test("decide is one-way: a second decision cannot undo the first", () => {
    const db = openBindings("test-agent", `${testDir}-access`);
    recordAccessRequest(db, { openId: "ou_b", chatId: "oc_1", displayName: "", now: 1 });
    expect(
      decideAccessRequest(db, { openId: "ou_b", approve: true, decidedBy: "ou_owner", now: 3 }),
    ).toBe(true);
    expect(getAccessRequest(db, "ou_b")).toMatchObject({
      status: "approved",
      decidedBy: "ou_owner",
      decidedAt: 3,
    });
    // A stale click must not flip an approved person back to denied.
    expect(
      decideAccessRequest(db, { openId: "ou_b", approve: false, decidedBy: "ou_owner", now: 4 }),
    ).toBe(false);
    expect(getAccessRequest(db, "ou_b")?.status).toBe("approved");
    db.close();
  });

  test("a denied person stays denied when they write again", () => {
    const db = openBindings("test-agent", `${testDir}-access`);
    recordAccessRequest(db, { openId: "ou_c", chatId: "oc_1", displayName: "", now: 1 });
    decideAccessRequest(db, { openId: "ou_c", approve: false, decidedBy: "ou_owner", now: 2 });
    const again = recordAccessRequest(db, {
      openId: "ou_c",
      chatId: "oc_1",
      displayName: "",
      now: 3,
    });
    // Otherwise the bot becomes a doorbell: every message pings the operator.
    expect(again.created).toBe(false);
    expect(again.row.status).toBe("denied");
    db.close();
  });
});
