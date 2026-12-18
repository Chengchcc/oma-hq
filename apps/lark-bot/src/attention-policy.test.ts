import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatState } from "@microsoft/agent-host-protocol";
import { deliverChatState } from "./ahp-delivery.js";
import {
  isDeliveryGateNote,
  isQuietHandoffTurn,
  shouldDeliverSettledTurn,
  shouldStartCrossSurfaceCard,
} from "./attention-policy.js";
import {
  getConversationNotifyMode,
  getMessageDelivery,
  insertRunCard,
  openBindings,
  setConversationNotifyMode,
  updateRunCard,
} from "./bindings-sqlite.js";
import { parseSlashCommand } from "./slash-commands.js";

function makeTurn(opts: {
  id: string;
  authorization?: string;
  state?: "complete" | "error" | "cancelled";
  parts: unknown[];
}): ChatState["turns"][number] {
  return {
    id: opts.id,
    startedAt: new Date(0).toISOString(),
    message: {
      text: "go",
      origin: { kind: "user" as never },
      ...(opts.authorization ? { _meta: { authorization: opts.authorization } } : {}),
    },
    responseParts: opts.parts as never,
    usage: undefined,
    state: (opts.state ?? "complete") as never,
  };
}

function makeState(turns: ChatState["turns"], activeTurn?: ChatState["activeTurn"]): ChatState {
  return {
    resource: "ahp-chat:/c1",
    title: "t",
    status: 1 as never,
    modifiedAt: new Date(0).toISOString(),
    turns,
    ...(activeTurn ? { activeTurn } : {}),
  } as ChatState;
}

describe("attention-policy (P0 + P1)", () => {
  let db: Database;
  let dir: string;
  const target = { conversationId: "c1", larkChatId: "oc_chat_1" };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lark-attn-"));
    db = openBindings("test-agent", dir);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("P0-A: coalesces multiple assistant parts of one run into 1 message and drops standalone ⚑ 核验 note", async () => {
    const sent: string[] = [];
    const turn = makeTurn({
      id: "run-multi",
      authorization: "result:writer",
      parts: [
        {
          kind: "markdown",
          id: "run-multi:text:0",
          content: "重拍回来了：萤火虫星云视觉已落位。",
          _meta: { messageId: "run:run-multi:assistant:5" },
        },
        {
          kind: "markdown",
          id: "run-multi:text:1",
          content: "文风契约也落库了（style/contract.md）。",
          _meta: { messageId: "run:run-multi:assistant:1" },
        },
        {
          kind: "markdown",
          id: "run-multi:text:2",
          content:
            "⚑ 核验：没有第二个成员核对过这份改动——本轮交付未经核验。（判据：只认「另一成员在其之后完成且未改文件」）",
          _meta: { messageId: "run:run-multi:assistant:0" },
        },
      ],
    });

    expect(isDeliveryGateNote("⚑ 核验：没有第二个成员核对过这份改动")).toBe(true);

    await deliverChatState(makeState([turn]), target, {
      db,
      notifyMode: "quiet",
      onSend: async (_chatId, text) => {
        sent.push(text);
      },
    });

    // Exactly ONE combined message, never 3 and never a standalone ⚑ 核验 ping.
    expect(sent).toEqual([
      "重拍回来了：萤火虫星云视觉已落位。\n\n文风契约也落库了（style/contract.md）。",
    ]);
    // All 3 sibling messageIds are recorded as done so reconnects never replay them.
    expect(getMessageDelivery(db, "c1", "run:run-multi:assistant:5", "oc_chat_1")?.lastState).toBe(
      "done",
    );
    expect(getMessageDelivery(db, "c1", "run:run-multi:assistant:1", "oc_chat_1")?.lastState).toBe(
      "done",
    );
    expect(getMessageDelivery(db, "c1", "run:run-multi:assistant:0", "oc_chat_1")?.lastState).toBe(
      "done",
    );

    // Re-running is a no-op.
    await deliverChatState(makeState([turn]), target, {
      db,
      notifyMode: "quiet",
      onSend: async (_chatId, text) => {
        sent.push(text);
      },
    });
    expect(sent).toHaveLength(1);
  });

  test("P0-B: result:* internal worker handoffs stay silent in both quiet and mirror modes", async () => {
    const handoffTurn = makeTurn({
      id: "run-handoff",
      authorization: "result:writer",
      parts: [
        {
          kind: "toolCall",
          toolCall: {
            toolCallId: "tc-1",
            toolName: "mcp__product-tools__agent_dispatch",
            status: "completed",
            success: true,
          },
        },
        {
          kind: "markdown",
          id: "run-handoff:text:0",
          content: "审稿已开跑（runId abc），审完回来汇总。",
          _meta: { messageId: "run:run-handoff:assistant:0" },
        },
      ],
    });

    expect(isQuietHandoffTurn(handoffTurn)).toBe(true);
    expect(
      shouldStartCrossSurfaceCard({
        turn: handoffTurn,
        notifyMode: "mirror",
      }),
    ).toBe(false);

    const sent: string[] = [];
    for (const mode of ["quiet", "mirror"] as const) {
      await deliverChatState(makeState([handoffTurn]), target, {
        db,
        notifyMode: mode,
        onSend: async (_chatId, text) => {
          sent.push(text);
        },
      });
    }
    expect(sent).toEqual([]);
    expect(
      getMessageDelivery(db, "c1", "run:run-handoff:assistant:0", "oc_chat_1")?.lastState,
    ).toBe("done");
  });

  test("P0-B regression: real production tool names (mcp__product-tools__dispatch, mcp__product_tools__dispatch, dispatch, steer_worker) suppress handoff spam", async () => {
    const realToolNames = [
      "mcp__product-tools__dispatch",
      "mcp__product_tools__dispatch",
      "dispatch",
      "mcp__product-tools__steer_worker",
    ];
    for (const [idx, toolName] of realToolNames.entries()) {
      const turn = makeTurn({
        id: `run-real-handoff-${idx}`,
        authorization: idx === 1 ? "handback:writer" : "result:writer",
        parts: [
          {
            kind: "toolCall",
            toolCall: {
              toolCallId: `tc-real-${idx}`,
              toolName,
              status: "completed",
            },
          },
          {
            kind: "markdown",
            id: `run-real-handoff-${idx}:text:0`,
            content: `派下一棒（${toolName}）`,
            _meta: { messageId: `run:run-real-handoff-${idx}:assistant:0` },
          },
        ],
      });
      expect(isQuietHandoffTurn(turn)).toBe(true);
      expect(shouldDeliverSettledTurn({ turn, notifyMode: "quiet", originatedInLark: false })).toBe(
        false,
      );
    }

    // Cancelled dispatch is NOT a successful handoff: notify human.
    const cancelledDispatch = makeTurn({
      id: "run-cancelled-dispatch",
      authorization: "result:writer",
      parts: [
        {
          kind: "toolCall",
          toolCall: {
            toolCallId: "tc-cancel",
            toolName: "mcp__product-tools__dispatch",
            status: "cancelled",
          },
        },
        {
          kind: "markdown",
          id: "run-cancelled-dispatch:text:0",
          content: "派单取消，需要你确认。",
          _meta: { messageId: "run:run-cancelled-dispatch:assistant:0" },
        },
      ],
    });
    expect(isQuietHandoffTurn(cancelledDispatch)).toBe(false);
    expect(
      shouldDeliverSettledTurn({
        turn: cancelledDispatch,
        notifyMode: "quiet",
        originatedInLark: false,
      }),
    ).toBe(true);

    // Safety-cap wrap-up (`result:cap:*`, no dispatch) still notifies human.
    const capTurn = makeTurn({
      id: "run-cap",
      authorization: "result:cap:writer",
      parts: [
        {
          kind: "markdown",
          id: "run-cap:text:0",
          content: "协作链达上限，请确认是否继续。",
          _meta: { messageId: "run:run-cap:assistant:0" },
        },
      ],
    });
    expect(isQuietHandoffTurn(capTurn)).toBe(false);
    expect(
      shouldDeliverSettledTurn({ turn: capTurn, notifyMode: "quiet", originatedInLark: false }),
    ).toBe(true);
  });

  test("P0-B: result:* turn that finishes without dispatching (final delivery) or asks user DOES notify Lark", async () => {
    const finalDeliveryTurn = makeTurn({
      id: "run-final",
      authorization: "result:reviewer",
      parts: [
        {
          kind: "markdown",
          id: "run-final:text:0",
          content: "第 1 章已定稿并通过审稿，请审阅。",
          _meta: { messageId: "run:run-final:assistant:0" },
        },
      ],
    });

    expect(isQuietHandoffTurn(finalDeliveryTurn)).toBe(false);
    expect(
      shouldDeliverSettledTurn({
        turn: finalDeliveryTurn,
        notifyMode: "quiet",
        originatedInLark: false,
      }),
    ).toBe(true);

    // A result:* turn with an unanswered ask_question surfaces a card immediately
    const askTurn = makeTurn({
      id: "run-ask",
      authorization: "result:writer",
      parts: [
        {
          kind: "inputRequest",
          request: { id: "run-ask:call", message: "ask" },
          response: null,
        },
      ],
    });
    expect(shouldStartCrossSurfaceCard({ turn: askTurn, notifyMode: "quiet" })).toBe(true);

    const sent: string[] = [];
    await deliverChatState(makeState([finalDeliveryTurn]), target, {
      db,
      notifyMode: "quiet",
      onSend: async (_chatId, text) => {
        sent.push(text);
      },
    });
    expect(sent).toEqual(["第 1 章已定稿并通过审稿，请审阅。"]);
  });

  test("P1: quiet mode suppresses Web-originated user turns, mirrors when toggled to mirror, and always delivers Lark-originated fallback", async () => {
    const webTurn = makeTurn({
      id: "run-web-1",
      authorization: "user",
      parts: [
        {
          kind: "markdown",
          id: "run-web-1:text:0",
          content: "好，先讨论不动文件。",
          _meta: { messageId: "run:run-web-1:assistant:0" },
        },
      ],
    });

    expect(shouldStartCrossSurfaceCard({ turn: webTurn, notifyMode: "quiet" })).toBe(false);
    expect(shouldStartCrossSurfaceCard({ turn: webTurn, notifyMode: "mirror" })).toBe(true);
    expect(shouldStartCrossSurfaceCard({ turn: webTurn, notifyMode: "off" })).toBe(false);
    expect(
      shouldDeliverSettledTurn({ turn: webTurn, notifyMode: "off", originatedInLark: true }),
    ).toBe(false);

    const sent: string[] = [];
    await deliverChatState(makeState([webTurn]), target, {
      db,
      notifyMode: "quiet",
      onSend: async (_chatId, text) => {
        sent.push(text);
      },
    });
    expect(sent).toEqual([]);

    // Another Web turn in mirror mode DOES deliver
    const webTurn2 = makeTurn({
      id: "run-web-2",
      authorization: "user",
      parts: [
        {
          kind: "markdown",
          id: "run-web-2:text:0",
          content: "镜像模式回复。",
          _meta: { messageId: "run:run-web-2:assistant:0" },
        },
      ],
    });
    await deliverChatState(makeState([webTurn2]), target, {
      db,
      notifyMode: "mirror",
      onSend: async (_chatId, text) => {
        sent.push(text);
      },
    });
    expect(sent).toEqual(["镜像模式回复。"]);

    // A Lark-originated run whose card fell back to text still delivers in quiet mode
    insertRunCard(db, {
      runId: "run-lark-fb",
      conversationId: "c1",
      larkChatId: "oc_chat_1",
      sourceMessageId: "om_1",
    });
    updateRunCard(db, "run-lark-fb", { status: "fallback_text" });
    const larkFallbackTurn = makeTurn({
      id: "run-lark-fb",
      authorization: "user",
      parts: [
        {
          kind: "markdown",
          id: "run-lark-fb:text:0",
          content: "飞书消息的兜底文本回复。",
          _meta: { messageId: "run:run-lark-fb:assistant:0" },
        },
      ],
    });
    await deliverChatState(makeState([larkFallbackTurn]), target, {
      db,
      notifyMode: "quiet",
      onSend: async (_chatId, text) => {
        sent.push(text);
      },
    });
    expect(sent).toEqual(["镜像模式回复。", "飞书消息的兜底文本回复。"]);
  });

  test("notifyMode persists in SQLite (defaults to quiet) and slash commands parse /quiet, /mirror, /notify, /bind --mirror", () => {
    expect(getConversationNotifyMode(db, "conv-new")).toBe("quiet");
    setConversationNotifyMode(db, "conv-new", "mirror");
    expect(getConversationNotifyMode(db, "conv-new")).toBe("mirror");
    setConversationNotifyMode(db, "conv-new", "quiet");
    expect(getConversationNotifyMode(db, "conv-new")).toBe("quiet");
    setConversationNotifyMode(db, "conv-new", "off");
    expect(getConversationNotifyMode(db, "conv-new")).toBe("off");

    expect(parseSlashCommand("/quiet")).toEqual({ kind: "notify_mode", mode: "quiet" });
    expect(parseSlashCommand("/mirror")).toEqual({ kind: "notify_mode", mode: "mirror" });
    expect(parseSlashCommand("/notify")).toEqual({ kind: "notify_mode", mode: null });
    expect(parseSlashCommand("/notify mirror")).toEqual({ kind: "notify_mode", mode: "mirror" });
    expect(parseSlashCommand("/notify quiet")).toEqual({ kind: "notify_mode", mode: "quiet" });
    expect(parseSlashCommand("/bind conv-123 --mirror")).toEqual({
      kind: "bind",
      conversationId: "conv-123",
      notifyMode: "mirror",
    });
    expect(parseSlashCommand("/bind conv-123")).toEqual({
      kind: "bind",
      conversationId: "conv-123",
    });
  });

  test("settled result:* final summaries deliver via onSendRunCard instead of plain text, and degrade cleanly on failure", async () => {
    const target = { conversationId: "c1", larkChatId: "oc_chat_1" };
    const cardSent: Array<{ chatId: string; runId: string; text: string }> = [];
    const plainSent: string[] = [];

    // 1. Happy path: settled result:* summary with multiple parts coalesces into one card, skipping plain text
    const resultTurn = makeTurn({
      id: "run-result-card",
      authorization: "result:writer",
      parts: [
        {
          kind: "markdown",
          id: "run-result-card:text:0",
          content: "第 58 章已通过审稿。",
          _meta: { messageId: "run:run-result-card:assistant:0" },
        },
        {
          kind: "markdown",
          id: "run-result-card:text:1",
          content: "核心指标均达标，可以推进第 59 章。",
          _meta: { messageId: "run:run-result-card:assistant:1" },
        },
      ],
    });
    await deliverChatState(makeState([resultTurn]), target, {
      db,
      notifyMode: "quiet",
      onSendRunCard: async (input) => {
        cardSent.push(input);
        return true;
      },
      onSend: async (_chatId, text) => {
        plainSent.push(text);
      },
    });
    expect(cardSent).toEqual([
      {
        chatId: "oc_chat_1",
        runId: "run-result-card",
        text: "第 58 章已通过审稿。\n\n核心指标均达标，可以推进第 59 章。",
      },
    ]);
    expect(plainSent).toEqual([]);
    expect(
      getMessageDelivery(db, "c1", "run:run-result-card:assistant:0", "oc_chat_1")?.lastState,
    ).toBe("done");
    expect(
      getMessageDelivery(db, "c1", "run:run-result-card:assistant:1", "oc_chat_1")?.lastState,
    ).toBe("done");

    // 2. Card send returns false -> cleanly falls back to plain text
    const fallbackTurn = makeTurn({
      id: "run-result-fallback",
      authorization: "result:writer",
      parts: [
        {
          kind: "markdown",
          id: "run-result-fallback:text:0",
          content: "卡片失败时的纯文本兜底。",
          _meta: { messageId: "run:run-result-fallback:assistant:0" },
        },
      ],
    });
    await deliverChatState(makeState([fallbackTurn]), target, {
      db,
      notifyMode: "quiet",
      onSendRunCard: async () => false,
      onSend: async (_chatId, text) => {
        plainSent.push(text);
      },
    });
    expect(plainSent).toEqual(["卡片失败时的纯文本兜底。"]);

    // 3. A run that already has a `fallback_text` run_card row skips onSendRunCard and sends plain text directly
    insertRunCard(db, {
      runId: "run-existing-fb",
      conversationId: "c1",
      larkChatId: "oc_chat_1",
      sourceMessageId: "om_2",
    });
    updateRunCard(db, "run-existing-fb", { status: "fallback_text" });
    let cardCalledForExisting = false;
    const existingFbTurn = makeTurn({
      id: "run-existing-fb",
      authorization: "user",
      parts: [
        {
          kind: "markdown",
          id: "run-existing-fb:text:0",
          content: "已有失败卡片记录，直接走文本。",
          _meta: { messageId: "run:run-existing-fb:assistant:0" },
        },
      ],
    });
    await deliverChatState(makeState([existingFbTurn]), target, {
      db,
      notifyMode: "quiet",
      onSendRunCard: async () => {
        cardCalledForExisting = true;
        return true;
      },
      onSend: async (_chatId, text) => {
        plainSent.push(text);
      },
    });
    expect(cardCalledForExisting).toBe(false);
    expect(plainSent).toEqual(["卡片失败时的纯文本兜底。", "已有失败卡片记录，直接走文本。"]);
  });
});
