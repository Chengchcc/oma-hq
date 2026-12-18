import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatState } from "@microsoft/agent-host-protocol";
import {
  getDefaultP2pChatId,
  getDefaultP2pChatIdForOwners,
  openBindings,
  putConversationBinding,
  putMemberBinding,
} from "./bindings-sqlite.js";
import {
  type AttentionProposalItem,
  closeStaleEphemeralWatchers,
  hasNewCompletedProposalTool,
  syncUnboundConversationsToP2p,
} from "./p2p-fallback.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("p2p fallback for unbound Web and workflow conversations", () => {
  let db: Database;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "p2p-fallback-"));
    db = openBindings("default", dir);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("getDefaultP2pChatId returns newest p2p chat and ignores group bindings", () => {
    expect(getDefaultP2pChatId(db)).toBeNull();

    putConversationBinding(db, {
      conversationId: "conv-group",
      larkChatId: "oc_group_1",
      chatType: "group",
      chatMode: "group",
      createdAt: 3_000,
    });
    expect(getDefaultP2pChatId(db)).toBeNull();

    putConversationBinding(db, {
      conversationId: "conv-p2p-old",
      larkChatId: "oc_p2p_old",
      chatType: "p2p",
      chatMode: "p2p",
      createdAt: 1_000,
    });
    putConversationBinding(db, {
      conversationId: "conv-p2p-new",
      larkChatId: "oc_p2p_new",
      chatType: "p2p",
      chatMode: "p2p",
      createdAt: 2_000,
    });
    expect(getDefaultP2pChatId(db)).toBe("oc_p2p_new");
  });

  test("getDefaultP2pChatIdForOwners ignores a newer p2p binding from a non-owner and returns null without owners", () => {
    putConversationBinding(db, {
      conversationId: "conv-owner",
      larkChatId: "oc_owner_dm",
      chatType: "p2p",
      chatMode: "p2p",
      createdAt: 1_000,
    });
    putMemberBinding(db, "oc_owner_dm", "ou_owner", "human:lark:ou_owner");
    putConversationBinding(db, {
      conversationId: "conv-stranger",
      larkChatId: "oc_stranger_dm",
      chatType: "p2p",
      chatMode: "p2p",
      createdAt: 2_000,
    });
    putMemberBinding(db, "oc_stranger_dm", "ou_stranger", "human:lark:ou_stranger");
    // p2p conversation with no member_binding never qualifies.
    putConversationBinding(db, {
      conversationId: "conv-orphan",
      larkChatId: "oc_orphan_dm",
      chatType: "p2p",
      chatMode: "p2p",
      createdAt: 3_000,
    });

    expect(getDefaultP2pChatId(db)).toBe("oc_orphan_dm");
    expect(getDefaultP2pChatIdForOwners(db, ["ou_owner"])).toBe("oc_owner_dm");
    expect(getDefaultP2pChatIdForOwners(db, ["ou_stranger"])).toBe("oc_stranger_dm");
    expect(getDefaultP2pChatIdForOwners(db, [])).toBeNull();
    expect(getDefaultP2pChatIdForOwners(db, ["*"])).toBeNull();
  });

  test("returns no-op when agent has no bound P2P chat", async () => {
    let fetched = 0;
    const result = await syncUnboundConversationsToP2p({
      backendUrl: "http://127.0.0.1:4100",
      backendAuthToken: "tok",
      selfAgentId: "default",
      isFrontDesk: true,
      getDefaultP2pChatId: () => null,
      isConversationBound: () => false,
      hasRunCard: () => false,
      ensureP2pWatcher: () => {},
      startRunCard: () => {},
      fetchImpl: (async () => {
        fetched += 1;
        return jsonResponse({});
      }) as typeof fetch,
    });

    expect(result).toEqual({
      p2pChatId: null,
      attentionCardsStarted: 0,
      unboundWatchersEnsured: 0,
      proposalsSent: 0,
      proposalsUpdated: 0,
      ephemeralConversationIds: [],
      ephemeralDesiredComplete: false,
    });
    expect(fetched).toBe(0);
  });

  test("never reports complete desired watchers when backend fails or no owner P2P recipient exists", async () => {
    const baseDeps = {
      backendUrl: "http://127.0.0.1:4100",
      backendAuthToken: null,
      selfAgentId: "default",
      isFrontDesk: true,
      isConversationBound: () => false,
      hasRunCard: () => false,
      ensureP2pWatcher: () => {
        throw new Error("must not open watchers on failure");
      },
      startRunCard: () => {},
      reconcileProposalCard: async () => "noop" as const,
    };
    const failingFetch = (async () => {
      throw new Error("backend down");
    }) as typeof fetch;

    const noRecipientFailure = await syncUnboundConversationsToP2p({
      ...baseDeps,
      getDefaultP2pChatId: () => null,
      fetchImpl: failingFetch,
    });
    expect(noRecipientFailure.ephemeralDesiredComplete).toBe(false);
    expect(noRecipientFailure.ephemeralConversationIds).toEqual([]);

    const recipientFailure = await syncUnboundConversationsToP2p({
      ...baseDeps,
      getDefaultP2pChatId: () => "oc_p2p_default",
      fetchImpl: failingFetch,
    });
    expect(recipientFailure.ephemeralDesiredComplete).toBe(false);

    const okFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/attention")) return jsonResponse({});
      return jsonResponse([]);
    }) as typeof fetch;
    const noRecipientOk = await syncUnboundConversationsToP2p({
      ...baseDeps,
      getDefaultP2pChatId: () => null,
      fetchImpl: okFetch,
    });
    expect(noRecipientOk.ephemeralDesiredComplete).toBe(false);
  });

  test("routes unbound awaitingYou approvals (self + workflow:* for front desk) and recent unbound Web chats to default P2P", async () => {
    const watched: Array<{ cid: string; chatId: string }> = [];
    const cards: Array<{ rid: string; cid: string; chatId: string }> = [];
    const bound = new Set(["conv-bound-group", "conv-bound-web"]);
    const cardedRuns = new Set(["run-already-carded"]);

    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/attention")) {
        return jsonResponse({
          awaitingYou: [
            // Unbound ops-health-check approval owned by default -> route to P2P
            {
              actionId: "act-1",
              runId: "run-ops-1",
              kind: "approval",
              conversationId: "c2929a03fe7d3ebb98f7a6a9c5",
              agentId: "default",
              runStatus: "waiting",
            },
            // Unbound legacy workflow:* worker approval -> caught by front desk
            {
              actionId: "act-2",
              runId: "run-wf-worker",
              kind: "approval",
              conversationId: "workflow:exec1:node1",
              agentId: "novel-continuity",
              runStatus: "waiting",
            },
            // Unbound hash-ID workflow child (origin=workflow) -> caught by front desk
            {
              actionId: "act-2b",
              runId: "run-wf-hash",
              kind: "ask",
              conversationId: "a1b2c3d4e5f6a1b2c3d4e5f6a1",
              agentId: "novel-continuity",
              origin: "workflow",
              parentConversationId: "conv-host",
              runStatus: "waiting",
            },
            // Unbound non-workflow approval owned by another agent -> NOT ours
            {
              actionId: "act-3",
              runId: "run-other-agent",
              kind: "approval",
              conversationId: "conv-other-agent",
              agentId: "code-reviewer",
              runStatus: "waiting",
            },
            // Already explicitly bound to a group chat -> leave for group watcher
            {
              actionId: "act-4",
              runId: "run-bound",
              kind: "approval",
              conversationId: "conv-bound-group",
              agentId: "default",
              runStatus: "waiting",
            },
            // Already has a run card -> ensure watcher but do not double-start card
            {
              actionId: "act-5",
              runId: "run-already-carded",
              kind: "ask",
              conversationId: "conv-has-card",
              agentId: "default",
              runStatus: "waiting",
            },
          ],
        });
      }
      if (url.includes("/api/conversations?")) {
        return jsonResponse([
          {
            conversationId: "conv-web-1",
            agentId: "default",
            parentConversationId: null,
            origin: "user",
          },
          {
            conversationId: "conv-child",
            agentId: "default",
            parentConversationId: "conv-web-1",
            origin: "user",
          },
          {
            conversationId: "conv-eval",
            agentId: "default",
            parentConversationId: null,
            origin: "eval",
          },
          {
            conversationId: "workflow:cron1:inspect",
            agentId: "default",
            parentConversationId: null,
            origin: "workflow",
          },
          {
            conversationId: "conv-bound-web",
            agentId: "default",
            parentConversationId: null,
            origin: "user",
          },
        ]);
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    const result = await syncUnboundConversationsToP2p({
      backendUrl: "http://127.0.0.1:4100",
      backendAuthToken: "tok",
      selfAgentId: "default",
      isFrontDesk: true,
      getDefaultP2pChatId: () => "oc_p2p_default",
      isConversationBound: (cid) => bound.has(cid),
      hasRunCard: (rid) => cardedRuns.has(rid),
      ensureP2pWatcher: (cid, chatId) => watched.push({ cid, chatId }),
      startRunCard: (rid, cid, chatId) => cards.push({ rid, cid, chatId }),
      fetchImpl: mockFetch,
    });

    expect(result).toEqual({
      p2pChatId: "oc_p2p_default",
      attentionCardsStarted: 3,
      unboundWatchersEnsured: 5,
      proposalsSent: 0,
      proposalsUpdated: 0,
      ephemeralConversationIds: [
        "c2929a03fe7d3ebb98f7a6a9c5",
        "workflow:exec1:node1",
        "a1b2c3d4e5f6a1b2c3d4e5f6a1",
        "conv-has-card",
        "conv-web-1",
      ],
      ephemeralDesiredComplete: true,
    });
    expect(watched).toEqual([
      { cid: "c2929a03fe7d3ebb98f7a6a9c5", chatId: "oc_p2p_default" },
      { cid: "workflow:exec1:node1", chatId: "oc_p2p_default" },
      { cid: "a1b2c3d4e5f6a1b2c3d4e5f6a1", chatId: "oc_p2p_default" },
      { cid: "conv-has-card", chatId: "oc_p2p_default" },
      { cid: "conv-web-1", chatId: "oc_p2p_default" },
    ]);
    expect(cards).toEqual([
      { rid: "run-ops-1", cid: "c2929a03fe7d3ebb98f7a6a9c5", chatId: "oc_p2p_default" },
      { rid: "run-wf-worker", cid: "workflow:exec1:node1", chatId: "oc_p2p_default" },
      { rid: "run-wf-hash", cid: "a1b2c3d4e5f6a1b2c3d4e5f6a1", chatId: "oc_p2p_default" },
    ]);
  });

  test("non-front-desk bots do not hijack workflow:* approvals of other agents and cap ephemeral watchers at 10", async () => {
    const watched: string[] = [];
    const cards: string[] = [];
    const manyConvs = Array.from({ length: 15 }, (_, idx) => ({
      conversationId: `conv-web-${idx}`,
      agentId: "worker-a",
      parentConversationId: null,
      origin: "user",
    }));

    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/attention")) {
        return jsonResponse({
          awaitingYou: [
            {
              actionId: "act-wf",
              runId: "run-wf-other",
              kind: "approval",
              conversationId: "workflow:exec2:node1",
              agentId: "worker-b",
              runStatus: "waiting",
            },
          ],
        });
      }
      return jsonResponse(manyConvs);
    }) as typeof fetch;

    const result = await syncUnboundConversationsToP2p({
      backendUrl: "http://127.0.0.1:4100",
      backendAuthToken: null,
      selfAgentId: "worker-a",
      isFrontDesk: false,
      getDefaultP2pChatId: () => "oc_p2p_worker",
      isConversationBound: () => false,
      hasRunCard: () => false,
      ensureP2pWatcher: (cid) => watched.push(cid),
      startRunCard: (rid) => cards.push(rid),
      fetchImpl: mockFetch,
    });

    expect(result.attentionCardsStarted).toBe(0);
    expect(cards).toEqual([]);
    expect(watched).toHaveLength(10);
    expect(watched[0]).toBe("conv-web-0");
    expect(watched[9]).toBe("conv-web-9");
  });

  test("selects unbound sessions by lastActivityAt (fallback createdAt), skips off sessions, and closes watchers outside the desired set", async () => {
    const watched: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/attention")) {
        return jsonResponse({
          awaitingYou: [
            {
              actionId: "act-muted",
              runId: "run-muted",
              kind: "approval",
              conversationId: "conv-muted",
              agentId: "default",
              runStatus: "waiting",
            },
          ],
        });
      }
      return jsonResponse([
        {
          conversationId: "conv-old-created",
          agentId: "default",
          parentConversationId: null,
          origin: "user",
          createdAt: 9_000,
          lastActivityAt: 1_000,
        },
        {
          conversationId: "conv-active-old",
          agentId: "default",
          parentConversationId: null,
          origin: "user",
          createdAt: 100,
          lastActivityAt: 8_000,
        },
        {
          conversationId: "conv-created-only",
          agentId: "default",
          parentConversationId: null,
          origin: "user",
          createdAt: 5_000,
          lastActivityAt: null,
        },
        {
          conversationId: "conv-newest",
          agentId: "default",
          parentConversationId: null,
          origin: "user",
          createdAt: 100,
          lastActivityAt: 9_500,
        },
        {
          conversationId: "conv-muted",
          agentId: "default",
          parentConversationId: null,
          origin: "user",
          createdAt: 1,
          lastActivityAt: 9_999,
        },
      ]);
    }) as typeof fetch;

    const result = await syncUnboundConversationsToP2p({
      backendUrl: "http://127.0.0.1:4100",
      backendAuthToken: null,
      selfAgentId: "default",
      isFrontDesk: true,
      getDefaultP2pChatId: () => "oc_p2p_default",
      getConversationNotifyMode: (cid) => (cid === "conv-muted" ? "off" : "quiet"),
      isConversationBound: () => false,
      hasRunCard: () => false,
      ensureP2pWatcher: (cid) => watched.push(cid),
      startRunCard: () => {},
      fetchImpl: mockFetch,
    });

    expect(watched).toEqual([
      "conv-newest",
      "conv-active-old",
      "conv-created-only",
      "conv-old-created",
    ]);
    expect(result.ephemeralConversationIds).toEqual(watched);
    expect(result.ephemeralDesiredComplete).toBe(true);
    expect(result.attentionCardsStarted).toBe(0);

    const activeEphemeral = new Set(["conv-newest", "conv-stale", "conv-muted"]);
    const closed: string[] = [];
    const closedCount = closeStaleEphemeralWatchers(
      activeEphemeral,
      new Set(result.ephemeralConversationIds),
      (cid) => {
        closed.push(cid);
        activeEphemeral.delete(cid);
      },
    );
    expect(closedCount).toBe(2);
    expect(closed).toEqual(["conv-stale", "conv-muted"]);
    expect(activeEphemeral.has("conv-newest")).toBe(true);
  });

  test("unified attention sync routes pendingProposals (bound group + unbound P2P) and reconciles recentProposalDecisions", async () => {
    const reconciled: Array<{ id: string; status: string; targetChatId: string | null }> = [];
    const boundChats = new Map([["conv-group-1", "oc_group_1"]]);

    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/attention")) {
        return jsonResponse({
          awaitingYou: [],
          pendingProposals: [
            // Bound group chat proposal -> goes to bound group chat
            {
              id: "prop-group",
              kind: "agent_config",
              targetId: "writer",
              payload: { name: "Writer" },
              status: "pending",
              conversationId: "conv-group-1",
              agentId: "default",
              createdAt: 100,
              resolvedAt: null,
              resolutionSummary: null,
            },
            // Unbound Web proposal of self -> falls back to default P2P
            {
              id: "prop-web-self",
              kind: "project_update",
              targetId: "proj-1",
              payload: { name: "Novel" },
              status: "pending",
              conversationId: "conv-unbound-web",
              agentId: "default",
              createdAt: 200,
              resolvedAt: null,
              resolutionSummary: null,
            },
            // Unbound proposal of ANOTHER agent -> ignored
            {
              id: "prop-other-agent",
              kind: "agent_config",
              targetId: "coder",
              payload: {},
              status: "pending",
              conversationId: "conv-other",
              agentId: "reviewer",
              createdAt: 300,
              resolvedAt: null,
              resolutionSummary: null,
            },
          ],
          recentProposalDecisions: [
            {
              id: "prop-decided-web",
              kind: "agent_config",
              targetId: "writer",
              payload: { name: "Writer" },
              status: "adopted",
              conversationId: "conv-group-1",
              agentId: "default",
              createdAt: 50,
              resolvedAt: 90,
              resolutionSummary: "saved",
            },
          ],
        });
      }
      return jsonResponse([]);
    }) as typeof fetch;

    const result = await syncUnboundConversationsToP2p({
      backendUrl: "http://127.0.0.1:4100",
      backendAuthToken: "tok",
      selfAgentId: "default",
      isFrontDesk: true,
      getDefaultP2pChatId: () => "oc_p2p_default",
      isConversationBound: (cid) => boundChats.has(cid),
      getBoundChatId: (cid) => boundChats.get(cid) ?? null,
      hasRunCard: () => false,
      ensureP2pWatcher: () => {},
      startRunCard: () => {},
      reconcileProposalCard: async (proposal: AttentionProposalItem, targetChatId) => {
        reconciled.push({ id: proposal.id, status: proposal.status, targetChatId });
        return targetChatId ? "sent" : "updated";
      },
      fetchImpl: mockFetch,
    });

    expect(result.proposalsSent).toBe(2);
    expect(result.proposalsUpdated).toBe(1);
    expect(reconciled).toEqual([
      { id: "prop-group", status: "pending", targetChatId: "oc_group_1" },
      { id: "prop-web-self", status: "pending", targetChatId: "oc_p2p_default" },
      { id: "prop-decided-web", status: "adopted", targetChatId: null },
    ]);
  });

  test("hasNewCompletedProposalTool triggers once per completed proposal tool and stays silent on ordinary tools", () => {
    const seen = new Set<string>();
    const makeChat = (parts: unknown[]): ChatState =>
      ({
        turns: [],
        activeTurn: {
          id: "run-1",
          startedAt: new Date(0).toISOString(),
          message: { text: "go", origin: { kind: "user" as never } },
          state: "running",
          responseParts: parts,
        },
      }) as unknown as ChatState;

    // Ordinary completed tool -> false
    expect(
      hasNewCompletedProposalTool(
        makeChat([
          {
            kind: "toolCall",
            toolCall: { toolCallId: "tc-1", toolName: "bash", status: "completed" },
          },
        ]),
        seen,
      ),
    ).toBe(false);

    // Running proposal tool (not yet completed) -> false
    expect(
      hasNewCompletedProposalTool(
        makeChat([
          {
            kind: "toolCall",
            toolCall: {
              toolCallId: "tc-2",
              toolName: "mcp__agent-config__agent_write",
              status: "running",
            },
          },
        ]),
        seen,
      ),
    ).toBe(false);

    // Completed proposal tool -> true once, then false on replay
    const completedChat = makeChat([
      {
        kind: "toolCall",
        toolCall: {
          toolCallId: "tc-2",
          toolName: "mcp__agent-config__agent_write",
          status: "completed",
        },
      },
    ]);
    expect(hasNewCompletedProposalTool(completedChat, seen)).toBe(true);
    expect(hasNewCompletedProposalTool(completedChat, seen)).toBe(false);

    // Project proposal tool -> also triggers
    expect(
      hasNewCompletedProposalTool(
        makeChat([
          {
            kind: "toolCall",
            toolCall: {
              toolCallId: "tc-3",
              toolName: "mcp__product-tools__project_propose",
              status: "completed",
            },
          },
        ]),
        seen,
      ),
    ).toBe(true);
  });
});
