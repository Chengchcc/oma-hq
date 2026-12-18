import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findConversationByTopicKey,
  getConversationBinding,
  getConversationNotifyMode,
  newestConversationForChat,
  openBindings,
  putConversationBinding,
  rememberTopicKeys,
  setConversationNotifyMode,
} from "./bindings-sqlite.js";
import type { LarkMessageEvent } from "./event-parser.js";
import { ingest } from "./ingest.js";
import { parseSlashCommand, SLASH_HELP_TEXT, stripLeadingMentions } from "./slash-commands.js";

const tmpRoots: string[] = [];
const makeDb = () => {
  const root = mkdtempSync(join(tmpdir(), "lark-slash-"));
  tmpRoots.push(root);
  return openBindings("agent-slash", root);
};

const originalFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = originalFetch;
  for (const d of tmpRoots) rmSync(d, { recursive: true, force: true });
});

function mockFetch(responses: Array<{ body: unknown; status?: number }>) {
  let i = 0;
  const seen: Array<{ url: string; method: string; body: string | null }> = [];
  globalThis.fetch = (async (url: string | URL | Request, opts?: RequestInit) => {
    seen.push({
      url: String(url),
      method: opts?.method ?? "GET",
      body: typeof opts?.body === "string" ? opts.body : null,
    });
    const r = responses[i++] ?? { body: {} };
    return new Response(JSON.stringify(r.body), {
      status: r.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return seen;
}

const AGENT_CFG = {
  body: {
    id: "agent-slash",
    name: "TestBot",
    lark: { enabled: true, allowedSenders: ["ou_user"], groupPolicy: "open", requireMention: true },
  },
};

const dmEvent = (over: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
  type: "im.message.receive_v1",
  event_id: "evt_1",
  timestamp: "1700000000000",
  id: "evt_1",
  message_id: "om_1",
  create_time: "1700000000000",
  chat_id: "oc_dm",
  chat_type: "p2p",
  message_type: "text",
  sender_id: "ou_user",
  sender_type: "user",
  content: "/new",
  ...over,
});

describe("parseSlashCommand & stripLeadingMentions", () => {
  test("parses /new, /new <prompt>, /clear, /compact, /stop, /run, /help", () => {
    expect(parseSlashCommand("/new")).toEqual({ kind: "new" });
    expect(parseSlashCommand("/clear")).toEqual({ kind: "new" });
    expect(parseSlashCommand("/new 帮我排查 auth")).toEqual({
      kind: "new",
      initialPrompt: "帮我排查 auth",
    });
    expect(parseSlashCommand("/compact")).toEqual({ kind: "compact" });
    expect(parseSlashCommand("/stop")).toEqual({ kind: "stop" });
    expect(parseSlashCommand("/run")).toEqual({ kind: "run_list" });
    expect(parseSlashCommand("/run deploy-prod fix")).toEqual({
      kind: "run",
      workflowId: "deploy-prod",
      prompt: "fix",
    });
    expect(parseSlashCommand("/help")).toEqual({ kind: "help" });
    expect(parseSlashCommand("hello /new")).toBeNull();
    expect(parseSlashCommand("/unknown")).toBeNull();
  });

  test("strips leading Feishu @mention keys and display names in group chats", () => {
    const mentions = [{ key: "@_user_1", name: "TestBot" }];
    expect(stripLeadingMentions("@_user_1 /new", mentions)).toBe("/new");
    expect(stripLeadingMentions("@TestBot  /compact", mentions)).toBe("/compact");
    expect(parseSlashCommand("@TestBot /new 总结一下", mentions)).toEqual({
      kind: "new",
      initialPrompt: "总结一下",
    });
    // Without matching mentions, literal @text is NOT stripped.
    expect(parseSlashCommand("@TestBot /new", [])).toBeNull();
  });

  test("parses /bind with plain ID, chats:// URI, full Web URL, or bare usage", () => {
    expect(parseSlashCommand("/bind")).toEqual({ kind: "bind", conversationId: null });
    expect(parseSlashCommand("/bind conv_web_42")).toEqual({
      kind: "bind",
      conversationId: "conv_web_42",
    });
    expect(parseSlashCommand("/bind chats://conv_web_42")).toEqual({
      kind: "bind",
      conversationId: "conv_web_42",
    });
    expect(
      parseSlashCommand("/bind https://console.local:3001/chat/conv_web_42?foo=1#bottom"),
    ).toEqual({
      kind: "bind",
      conversationId: "conv_web_42",
    });
    expect(
      parseSlashCommand("@TestBot /bind conv_web_42", [{ key: "@_user_1", name: "TestBot" }]),
    ).toEqual({
      kind: "bind",
      conversationId: "conv_web_42",
    });
    expect(parseSlashCommand("/bind bad id with spaces")).toEqual({
      kind: "bind",
      conversationId: "bad",
    });
    expect(parseSlashCommand("/bind ???")).toEqual({ kind: "bind", conversationId: null });
  });

  test("parses /unbind with or without a conversation id", () => {
    expect(parseSlashCommand("/unbind")).toEqual({ kind: "unbind", conversationId: null });
    expect(parseSlashCommand("/unbind conv_web_42")).toEqual({
      kind: "unbind",
      conversationId: "conv_web_42",
    });
    expect(parseSlashCommand("/unbind https://console.local:3001/chat/conv_web_42?x=1")).toEqual({
      kind: "unbind",
      conversationId: "conv_web_42",
    });
    expect(parseSlashCommand("/unbind ???")).toEqual({
      kind: "unbind",
      conversationId: null,
      invalidArgument: true,
    });
    expect(SLASH_HELP_TEXT).toContain("/unbind");
  });
});

describe("ingest slash commands", () => {
  test("DM /new opens a fresh conversation and routes subsequent messages there", async () => {
    const db = makeDb();
    putConversationBinding(db, {
      conversationId: "conv-old",
      larkChatId: "oc_dm",
      chatType: "p2p",
      chatMode: "p2p",
      topicRootMessageId: null,
      createdAt: 1000,
    });

    const replies: string[] = [];
    const bound: string[] = [];
    mockFetch([AGENT_CFG, { body: { conversationId: "conv-new" } }]);

    const res = await ingest(dmEvent({ event_id: "e_new", message_id: "m_new", content: "/new" }), {
      db,
      selfAgentId: "agent-slash",
      selfAgentName: "TestBot",
      botDisplayName: "TestBot",
      backendUrl: "http://localhost",
      backendAuthToken: null,
      profile: "test",
      onNewBinding: (cid) => bound.push(cid),
      onCommandReply: async (_chat, text) => {
        replies.push(text);
      },
    });

    expect(res.action).toBe("consumed");
    expect(res.conversationId).toBe("conv-new");
    expect(bound).toEqual(["conv-new"]);
    expect(replies).toEqual(["已开启新的对话。"]);
    expect(newestConversationForChat(db, "oc_dm")).toBe("conv-new");
  });

  test("DM /new <prompt> creates a fresh conversation and posts the prompt immediately", async () => {
    const db = makeDb();
    const seen = mockFetch([
      AGENT_CFG,
      { body: { conversationId: "conv-fresh" } },
      { body: { seq: 1, triggeredRuns: [{ agentId: "agent-slash", runId: "run-fresh" }] } },
    ]);
    const triggered: Array<{ runId: string; convId: string }> = [];

    const res = await ingest(
      dmEvent({ event_id: "e_newp", message_id: "m_newp", content: "/new 看看日志" }),
      {
        db,
        selfAgentId: "agent-slash",
        selfAgentName: "TestBot",
        botDisplayName: "TestBot",
        backendUrl: "http://localhost",
        backendAuthToken: null,
        profile: "test",
        onTriggeredRun: (runId, convId) => triggered.push({ runId, convId }),
      },
    );

    expect(res.action).toBe("consumed");
    expect(res.conversationId).toBe("conv-fresh");
    expect(res.triggered).toBe(true);
    expect(triggered).toEqual([{ runId: "run-fresh", convId: "conv-fresh" }]);
    const postCall = seen.find((r) => r.url.includes("/conversations/conv-fresh/messages"));
    expect(postCall?.body).toContain("看看日志");
  });

  test("group @Bot /new inside a topic rebinds the topic to the new conversation", async () => {
    const db = makeDb();
    putConversationBinding(db, {
      conversationId: "conv-topic-old",
      larkChatId: "oc_grp",
      chatType: "group",
      chatMode: "topic",
      topicRootMessageId: "om_root",
      createdAt: 1000,
    });
    rememberTopicKeys(db, "oc_grp", "conv-topic-old", ["omt_1", "om_root"], 1000);

    const rebinds: Array<{ oldId: string; newId: string }> = [];
    const replies: string[] = [];
    mockFetch([AGENT_CFG, { body: { conversationId: "conv-topic-new" } }]);

    const res = await ingest(
      dmEvent({
        event_id: "e_gnew",
        message_id: "m_gnew",
        chat_id: "oc_grp",
        chat_type: "group",
        thread_id: "omt_1",
        root_id: "om_root",
        mentions: [{ id: "ou_bot", key: "@_user_1", name: "TestBot" }],
        content: "@TestBot /clear",
      }),
      {
        db,
        selfAgentId: "agent-slash",
        selfAgentName: "TestBot",
        botDisplayName: "TestBot",
        backendUrl: "http://localhost",
        backendAuthToken: null,
        profile: "test",
        onRebindBinding: (oldId, newId) => rebinds.push({ oldId, newId }),
        onCommandReply: async (_chat, text) => {
          replies.push(text);
        },
      },
    );

    expect(res.action).toBe("consumed");
    expect(rebinds).toEqual([{ oldId: "conv-topic-old", newId: "conv-topic-new" }]);
    expect(findConversationByTopicKey(db, "oc_grp", "omt_1")).toBe("conv-topic-new");
    expect(replies).toEqual(["已开启新的对话。"]);
  });

  test("/compact posts to /compact and surfaces 501 guidance cleanly; /help prints guide", async () => {
    const db = makeDb();
    putConversationBinding(db, {
      conversationId: "conv-c1",
      larkChatId: "oc_dm",
      chatType: "p2p",
      chatMode: "p2p",
      topicRootMessageId: null,
      createdAt: 1000,
    });

    const replies: string[] = [];
    mockFetch([
      AGENT_CFG,
      { status: 501, body: { error: "not configured" } },
      AGENT_CFG,
      { status: 200, body: { ok: true } },
      AGENT_CFG,
    ]);

    const ctx = {
      db,
      selfAgentId: "agent-slash",
      selfAgentName: "TestBot",
      botDisplayName: "TestBot",
      backendUrl: "http://localhost",
      backendAuthToken: null,
      profile: "test",
      onCommandReply: async (_chat: string, text: string) => {
        replies.push(text);
      },
    };

    await ingest(dmEvent({ event_id: "e_c1", message_id: "m_c1", content: "/compact" }), ctx);
    await ingest(dmEvent({ event_id: "e_c2", message_id: "m_c2", content: "/compact" }), ctx);
    await ingest(dmEvent({ event_id: "e_h1", message_id: "m_h1", content: "/help" }), ctx);

    expect(replies[0]).toContain("BACKEND_SUMMARY_MODEL");
    expect(replies[1]).toContain("已压缩");
    expect(replies[2]).toBe(SLASH_HELP_TEXT);
  });

  test("group /bind in default direct mode binds flat and routes top-level messages to the bound conversation", async () => {
    const db = makeDb();
    const replies: Array<{ chatId: string; text: string; convId?: string }> = [];
    const bindings: Array<{ convId: string; chatId: string; skip?: boolean }> = [];
    const seen = mockFetch([
      AGENT_CFG,
      { body: { conversationId: "conv_web_novel", agentId: "agent-slash", title: "小说总控" } },
      // Follow-up top-level message in the same plain group (no thread_id / root_id)
      AGENT_CFG,
      { body: { seq: 12, triggeredRuns: [] } },
    ]);

    const ctx = {
      db,
      selfAgentId: "agent-slash",
      selfAgentName: "TestBot",
      botDisplayName: "TestBot",
      backendUrl: "http://localhost",
      backendAuthToken: null,
      profile: "test",
      onNewBinding: (convId: string, chatId: string, opts?: { skipInitialHistory?: boolean }) => {
        bindings.push({ convId, chatId, skip: opts?.skipInitialHistory });
      },
      onCommandReply: async (chatId: string, text: string, convId?: string) => {
        replies.push({ chatId, text, convId });
      },
    };

    const bindRes = await ingest(
      dmEvent({
        event_id: "e_bind_1",
        message_id: "om_bind_root",
        chat_id: "oc_group_novel",
        chat_type: "group",
        content: "@_user_1 /bind conv_web_novel",
        mentions: [{ key: "@_user_1", name: "TestBot" }],
      }),
      ctx,
    );

    expect(bindRes.action).toBe("consumed");
    expect(bindRes.conversationId).toBe("conv_web_novel");
    expect(bindings).toEqual([{ convId: "conv_web_novel", chatId: "oc_group_novel", skip: true }]);
    expect(replies[0]?.convId).toBe("conv_web_novel");
    expect(replies[0]?.text).toContain("小说总控");
    expect(getConversationBinding(db, "conv_web_novel")?.topicRootMessageId).toBeNull();

    // Subsequent top-level message in the group stays in conv_web_novel (no new conversation spawned)
    const followRes = await ingest(
      dmEvent({
        event_id: "e_bind_follow",
        message_id: "om_follow_1",
        chat_id: "oc_group_novel",
        chat_type: "group",
        content: "@_user_1 帮我把第一章细纲发出来",
        mentions: [{ key: "@_user_1", name: "TestBot" }],
      }),
      ctx,
    );

    expect(followRes.conversationId).toBe("conv_web_novel");
    expect(seen.some((r) => r.url.includes("/api/conversations/conv_web_novel/messages"))).toBe(
      true,
    );
  });

  test("group /bind in thread replyMode roots a topic and keeps topic replies bound", async () => {
    const db = makeDb();
    const THREAD_CFG = {
      body: {
        lark: {
          allowedSenders: ["*"],
          groupPolicy: "open",
          requireMention: true,
          replyMode: "thread",
          groups: [],
        },
      },
    };
    const seen = mockFetch([
      THREAD_CFG,
      { body: { conversationId: "conv_web_thread", agentId: "agent-slash", title: "话题绑定" } },
      THREAD_CFG,
      { body: { seq: 5, triggeredRuns: [] } },
      // A separate top-level message in thread mode opens a distinct conversation
      THREAD_CFG,
      { body: { conversationId: "conv_separate_topic" } },
      { body: { seq: 1, triggeredRuns: [] } },
    ]);

    const ctx = {
      db,
      selfAgentId: "agent-slash",
      selfAgentName: "TestBot",
      botDisplayName: "TestBot",
      backendUrl: "http://localhost",
      backendAuthToken: null,
      profile: "test",
    };

    const bindRes = await ingest(
      dmEvent({
        event_id: "e_bind_t1",
        message_id: "om_bind_troot",
        chat_id: "oc_group_thread",
        chat_type: "group",
        content: "@_user_1 /bind conv_web_thread",
        mentions: [{ key: "@_user_1", name: "TestBot" }],
      }),
      ctx,
    );

    expect(bindRes.conversationId).toBe("conv_web_thread");
    expect(getConversationBinding(db, "conv_web_thread")?.topicRootMessageId).toBe("om_bind_troot");
    expect(findConversationByTopicKey(db, "oc_group_thread", "om_bind_troot")).toBe(
      "conv_web_thread",
    );

    const inThread = await ingest(
      dmEvent({
        event_id: "e_bind_t2",
        message_id: "om_follow_t1",
        root_id: "om_bind_troot",
        thread_id: "omt_thread_1",
        chat_id: "oc_group_thread",
        chat_type: "group",
        content: "@_user_1 继续这个话题",
        mentions: [{ key: "@_user_1", name: "TestBot" }],
      }),
      ctx,
    );
    expect(inThread.conversationId).toBe("conv_web_thread");

    const topLevel = await ingest(
      dmEvent({
        event_id: "e_bind_t3",
        message_id: "om_top_other",
        chat_id: "oc_group_thread",
        chat_type: "group",
        content: "@_user_1 开启另一个话题",
        mentions: [{ key: "@_user_1", name: "TestBot" }],
      }),
      ctx,
    );
    expect(topLevel.conversationId).toBe("conv_separate_topic");
    expect(seen.some((r) => r.url.includes("/api/conversations/conv_web_thread/messages"))).toBe(
      true,
    );
  });

  test("/bind rejects missing conversation (404), mismatched agentId, and moves across chats cleanly", async () => {
    const db = makeDb();
    const replies: string[] = [];
    const forgotten: string[] = [];
    const bindings: Array<{ convId: string; chatId: string; skip?: boolean }> = [];

    // Pre-existing binding on chat A
    putConversationBinding(db, {
      conversationId: "conv_move",
      larkChatId: "oc_group_old",
      chatType: "group",
      chatMode: "group",
      topicRootMessageId: "om_old_root",
      createdAt: 1000,
    });
    // Pre-existing topic in chat B pointing to another conversation
    rememberTopicKeys(db, "oc_group_new", "conv_other", ["omt_topic_b"], 900);

    mockFetch([
      // 1) 404
      AGENT_CFG,
      { status: 404, body: { error: "Not found" } },
      // 2) wrong agent
      AGENT_CFG,
      { body: { conversationId: "conv_worker", agentId: "other-agent", title: "Worker" } },
      // 3) move from oc_group_old -> oc_group_new inside existing topic omt_topic_b
      AGENT_CFG,
      { body: { conversationId: "conv_move", agentId: "agent-slash", title: "改绑测试" } },
    ]);

    const ctx = {
      db,
      selfAgentId: "agent-slash",
      selfAgentName: "TestBot",
      botDisplayName: "TestBot",
      backendUrl: "http://localhost",
      backendAuthToken: null,
      profile: "test",
      onForgetBinding: (id: string) => forgotten.push(id),
      onNewBinding: (convId: string, chatId: string, opts?: { skipInitialHistory?: boolean }) =>
        bindings.push({ convId, chatId, skip: opts?.skipInitialHistory }),
      onCommandReply: async (_c: string, text: string) => {
        replies.push(text);
      },
    };

    await ingest(dmEvent({ event_id: "e_404", message_id: "m_404", content: "/bind nope" }), ctx);
    await ingest(
      dmEvent({ event_id: "e_wrong", message_id: "m_wrong", content: "/bind conv_worker" }),
      ctx,
    );
    await ingest(
      dmEvent({
        event_id: "e_move",
        message_id: "om_move_msg",
        root_id: "om_topic_b_root",
        thread_id: "omt_topic_b",
        chat_id: "oc_group_new",
        chat_type: "group",
        content: "@_user_1 /bind conv_move",
        mentions: [{ key: "@_user_1", name: "TestBot" }],
      }),
      ctx,
    );

    expect(replies[0]).toContain("未找到会话");
    expect(replies[1]).toContain("不匹配");
    expect(replies[2]).toContain("改绑");
    expect(forgotten).toEqual(["conv_move"]);
    expect(getConversationBinding(db, "conv_move")?.larkChatId).toBe("oc_group_new");
    // Existing topic key omt_topic_b was overwritten to point at conv_move
    expect(findConversationByTopicKey(db, "oc_group_new", "omt_topic_b")).toBe("conv_move");
    expect(bindings).toEqual([{ convId: "conv_move", chatId: "oc_group_new", skip: true }]);
  });

  test("/unbind detaches the chat's latest session and mutes it; /bind clears the mute", async () => {
    const db = makeDb();
    putConversationBinding(db, {
      conversationId: "conv_unbind",
      larkChatId: "oc_dm",
      chatType: "p2p",
      chatMode: "p2p",
      topicRootMessageId: null,
      createdAt: 1000,
    });
    setConversationNotifyMode(db, "conv_unbind", "mirror");
    const forgotten: string[] = [];
    const replies: string[] = [];
    const ctx = {
      db,
      selfAgentId: "agent-slash",
      selfAgentName: "TestBot",
      botDisplayName: "TestBot",
      backendUrl: "http://localhost",
      backendAuthToken: null,
      profile: "test",
      onForgetBinding: (id: string) => forgotten.push(id),
      onCommandReply: async (_chat: string, text: string) => {
        replies.push(text);
      },
    };

    mockFetch([AGENT_CFG]);
    const unbindRes = await ingest(
      dmEvent({ event_id: "e_unbind", message_id: "m_unbind", content: "/unbind" }),
      ctx,
    );

    expect(unbindRes.action).toBe("consumed");
    expect(unbindRes.conversationId).toBe("conv_unbind");
    expect(forgotten).toEqual(["conv_unbind"]);
    expect(getConversationBinding(db, "conv_unbind")).toBeNull();
    expect(getConversationNotifyMode(db, "conv_unbind")).toBe("off");
    expect(replies[0]).toContain("已解绑");

    mockFetch([
      AGENT_CFG,
      { body: { conversationId: "conv_unbind", agentId: "agent-slash", title: "解绑测试" } },
    ]);
    const bindRes = await ingest(
      dmEvent({ event_id: "e_rebind", message_id: "m_rebind", content: "/bind conv_unbind" }),
      ctx,
    );

    expect(bindRes.action).toBe("consumed");
    expect(getConversationBinding(db, "conv_unbind")?.larkChatId).toBe("oc_dm");
    expect(getConversationNotifyMode(db, "conv_unbind")).toBe("quiet");
  });

  test("/unbind with invalid arguments replies with usage and leaves bindings untouched", async () => {
    const db = makeDb();
    putConversationBinding(db, {
      conversationId: "conv_invalid_arg",
      larkChatId: "oc_dm",
      chatType: "p2p",
      chatMode: "p2p",
      topicRootMessageId: null,
      createdAt: 1000,
    });
    setConversationNotifyMode(db, "conv_invalid_arg", "mirror");
    const forgotten: string[] = [];
    const replies: string[] = [];
    mockFetch([AGENT_CFG]);
    const res = await ingest(
      dmEvent({ event_id: "e_bad_unbind", message_id: "m_bad_unbind", content: "/unbind ???" }),
      {
        db,
        selfAgentId: "agent-slash",
        selfAgentName: "TestBot",
        botDisplayName: "TestBot",
        backendUrl: "http://localhost",
        backendAuthToken: null,
        profile: "test",
        onForgetBinding: (id: string) => forgotten.push(id),
        onCommandReply: async (_chat: string, text: string) => {
          replies.push(text);
        },
      },
    );

    expect(res.action).toBe("consumed");
    expect(replies[0]).toContain("参数无效");
    expect(forgotten).toEqual([]);
    expect(getConversationBinding(db, "conv_invalid_arg")).not.toBeNull();
    expect(getConversationNotifyMode(db, "conv_invalid_arg")).toBe("mirror");
  });

  test("/unbind <id> mutes an unbound session and rejects a session bound to another chat", async () => {
    const db = makeDb();
    putConversationBinding(db, {
      conversationId: "conv_other_chat",
      larkChatId: "oc_other",
      chatType: "group",
      chatMode: "group",
      topicRootMessageId: null,
      createdAt: 1000,
    });
    const forgotten: string[] = [];
    const replies: string[] = [];
    mockFetch([AGENT_CFG, AGENT_CFG]);
    const ctx = {
      db,
      selfAgentId: "agent-slash",
      selfAgentName: "TestBot",
      botDisplayName: "TestBot",
      backendUrl: "http://localhost",
      backendAuthToken: null,
      profile: "test",
      onForgetBinding: (id: string) => forgotten.push(id),
      onCommandReply: async (_chat: string, text: string) => {
        replies.push(text);
      },
    };

    const muteRes = await ingest(
      dmEvent({
        event_id: "e_mute_unbound",
        message_id: "m_mute_unbound",
        content: "/unbind conv_unbound_only",
      }),
      ctx,
    );
    expect(muteRes.conversationId).toBe("conv_unbound_only");
    expect(getConversationNotifyMode(db, "conv_unbound_only")).toBe("off");
    expect(forgotten).toEqual(["conv_unbound_only"]);
    expect(replies[0]).toContain("未绑定");
    expect(replies[0]).toContain("静音");

    const crossRes = await ingest(
      dmEvent({
        event_id: "e_cross_unbind",
        message_id: "m_cross_unbind",
        content: "/unbind conv_other_chat",
      }),
      ctx,
    );
    expect(crossRes.action).toBe("consumed");
    expect(getConversationBinding(db, "conv_other_chat")).not.toBeNull();
    expect(getConversationNotifyMode(db, "conv_other_chat")).toBe("quiet");
    expect(replies[1]).toContain("其他飞书对话");
  });

  test("/notify reports off as muted instead of mirror", async () => {
    const db = makeDb();
    putConversationBinding(db, {
      conversationId: "conv_off_notify",
      larkChatId: "oc_dm",
      chatType: "p2p",
      chatMode: "p2p",
      topicRootMessageId: null,
      createdAt: 1000,
    });
    setConversationNotifyMode(db, "conv_off_notify", "off");
    const replies: string[] = [];
    mockFetch([AGENT_CFG]);
    const res = await ingest(
      dmEvent({ event_id: "e_notify_off", message_id: "m_notify_off", content: "/notify" }),
      {
        db,
        selfAgentId: "agent-slash",
        selfAgentName: "TestBot",
        botDisplayName: "TestBot",
        backendUrl: "http://localhost",
        backendAuthToken: null,
        profile: "test",
        onCommandReply: async (_chat: string, text: string) => {
          replies.push(text);
        },
      },
    );

    expect(res.action).toBe("consumed");
    expect(replies[0]).toContain("off");
    expect(replies[0]).toContain("静音");
    expect(replies[0]).not.toContain("镜像模式");
  });
});
