import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { api, setupTestApp, type TestApp } from "../../testing/app-harness.js";
import { opsRoutes } from "./http.js";

let harness: TestApp;

beforeAll(async () => {
  harness = await setupTestApp();
});

afterAll(() => harness.dispose());

describe("runtime-ops routes", () => {
  test("system-metrics reports live process numbers", async () => {
    const res = await api(harness, "GET", "/api/ops/system-metrics");
    expect(res.status).toBe(200);
    const m = (await res.json()) as {
      uptimeSec: number;
      rssMb: number;
      heapMb: number;
      dbSizeBytes: number | null;
      subprocesses: unknown[];
    };
    expect(m.uptimeSec).toBeGreaterThanOrEqual(0);
    expect(m.rssMb).toBeGreaterThan(0);
    expect(m.heapMb).toBeGreaterThan(0);
    expect(Array.isArray(m.subprocesses)).toBe(true);
  });

  test("lark heartbeat ingest → surfaces → agent runtime projection", async () => {
    const beat = await api(harness, "POST", "/api/internal/surfaces/lark/heartbeat", {
      agentId: "a1",
      status: "healthy",
      payload: { msgs: 3, errors: 0 },
      lastError: "older failure kept for audit",
    });
    expect(beat.status).toBe(200);
    expect(await beat.json()).toEqual({ ok: true });

    const surfaces = await api(harness, "GET", "/api/ops/surfaces");
    const rows = (await surfaces.json()) as Array<{
      agentId: string;
      agentName: string;
      surface: string;
      status: string;
      lastError: string | null;
      counters: Record<string, number>;
    }>;
    const lark = rows.find((r) => r.agentId === "a1");
    expect(lark).toBeDefined();
    expect(lark!.surface).toBe("lark");
    expect(lark!.status).toBe("healthy");
    expect(lark!.lastError).toBe("older failure kept for audit");
    // Only numeric payload fields become counters.
    expect(lark!.counters).toEqual({ msgs: 3, errors: 0 });

    const runtime = await api(harness, "GET", "/api/ops/agents/a1/runtime");
    const rt = (await runtime.json()) as {
      agentId: string;
      agentName: string;
      surfaces: Record<string, { status: string; counters: Record<string, number> }>;
    };
    expect(rt.agentName).toBe("a1"); // falls back to agentId when unknown
    expect(rt.surfaces.lark!.status).toBe("healthy");
    expect(rt.surfaces.lark!.counters.msgs).toBe(3);
  });

  test("heartbeat without payload/lastError defaults cleanly", async () => {
    await api(harness, "POST", "/api/internal/surfaces/lark/heartbeat", {
      agentId: "a2",
      status: "down",
    });
    const runtime = await api(harness, "GET", "/api/ops/agents/a2/runtime");
    const rt = (await runtime.json()) as {
      surfaces: Record<
        string,
        { status: string; lastError: string | null; counters: Record<string, number> }
      >;
    };
    expect(rt.surfaces.lark!.status).toBe("down");
    expect(rt.surfaces.lark!.lastError).toBeNull();
    expect(rt.surfaces.lark!.counters).toEqual({});
  });

  test("unknown agent has an empty surface map", async () => {
    const res = await api(harness, "GET", "/api/ops/agents/ghost/runtime");
    expect(await res.json()).toEqual({ agentId: "ghost", agentName: "ghost", surfaces: {} });
  });

  test("telemetry summary and per-run events endpoints answer", async () => {
    const summary = await api(harness, "GET", "/api/telemetry/summary");
    expect(summary.status).toBe(200);
    const s = (await summary.json()) as { runs: number; since: number };
    expect(s.runs).toBe(0);
    expect(typeof s.since).toBe("number");

    const filtered = await api(
      harness,
      "GET",
      "/api/telemetry/summary?since=1000&agentId=a1&modelId=m1&status=completed&skill=s1&scope=all",
    );
    expect(filtered.status).toBe(200);

    const events = await api(harness, "GET", "/api/agent-runs/no-such-run/telemetry");
    expect(events.status).toBe(200);
    expect(await events.json()).toEqual({ events: [] });

    const missingTrace = await api(harness, "GET", "/api/agent-runs/no-such-run/trace");
    expect(missingTrace.status).toBe(404);

    const digest = await api(harness, "GET", "/api/telemetry/digest?since=1000&scope=all");
    expect(digest.status).toBe(200);
    const d = (await digest.json()) as { healthy: boolean; items: unknown[] };
    expect(typeof d.healthy).toBe("boolean");
    expect(Array.isArray(d.items)).toBe(true);

    const diag = await api(harness, "POST", "/api/agent-runs/no-such-run/diagnose", {
      useAi: false,
    });
    expect(diag.status).toBe(404);
  });

  test("ERA span and era-stats endpoints return 404 for unknown IDs and 200 for aggregates", async () => {
    const missingRun = await api(harness, "GET", "/api/agent-runs/no-such-run/spans");
    expect(missingRun.status).toBe(404);

    const missingWf = await api(harness, "GET", "/api/workflow-executions/no-such-exec/spans");
    expect(missingWf.status).toBe(404);

    const stats = await api(harness, "GET", "/api/ops/era-stats?scope=all&since=1000");
    expect(stats.status).toBe(200);
    const body = (await stats.json()) as {
      personas: unknown[];
      skills: unknown[];
      workflows: unknown[];
      coverage: {
        runs: number;
        runsWithPersonaVersion: number;
        skillLoads: number;
        skillSpans: number;
      };
    };
    expect(Array.isArray(body.personas)).toBeTrue();
    expect(Array.isArray(body.skills)).toBeTrue();
    expect(Array.isArray(body.workflows)).toBeTrue();
    expect(typeof body.coverage.runs).toBe("number");
  });

  test("structured payload fields ride through (lark bound chats)", async () => {
    await api(harness, "POST", "/api/internal/surfaces/lark/heartbeat", {
      agentId: "a3",
      status: "healthy",
      payload: {
        pendingDeliveries: 0,
        chats: [
          {
            chatId: "oc_x",
            chatType: "group",
            chatMode: "topic",
            conversations: 2,
            topicRootMessageId: "om_r",
          },
        ],
      },
    });
    const runtime = await api(harness, "GET", "/api/ops/agents/a3/runtime");
    const rt = (await runtime.json()) as {
      surfaces: Record<string, { counters: Record<string, number>; chats?: unknown[] }>;
    };
    const lark = rt.surfaces.lark!;
    // The bound-chat mirror is stored verbatim for the console; the array
    // must not leak into the numeric counters.
    expect(lark.chats).toEqual([
      {
        chatId: "oc_x",
        chatType: "group",
        chatMode: "topic",
        conversations: 2,
        topicRootMessageId: "om_r",
      },
    ]);
    expect(lark.counters.chats).toBeUndefined();
    expect(lark.counters.pendingDeliveries).toBe(0);
  });

  test("drain endpoints enter, report, and cancel drain mode cleanly", async () => {
    const initial = await api(harness, "GET", "/api/ops/drain");
    expect(initial.status).toBe(200);
    const s0 = (await initial.json()) as {
      draining: boolean;
      readyForRestart: boolean;
      inflightCount: number;
      reason?: string;
    };
    expect(s0.draining).toBe(false);
    expect(s0.readyForRestart).toBe(true);

    const entered = await api(harness, "POST", "/api/ops/drain", { reason: "graceful-test" });
    expect(entered.status).toBe(200);
    const s1 = (await entered.json()) as typeof s0;
    expect(s1.draining).toBe(true);
    expect(s1.reason).toBe("graceful-test");
    expect(s1.readyForRestart).toBe(true);

    const cancelled = await api(harness, "DELETE", "/api/ops/drain");
    expect(cancelled.status).toBe(200);
    const s2 = (await cancelled.json()) as typeof s0;
    expect(s2.draining).toBe(false);
    expect(s2.reason).toBeUndefined();
  });

  test("opsRoutes defaults to NOOP_DRAIN when no drain controller is provided", async () => {
    const app = opsRoutes({} as never);
    const g = await app.handle(new Request("http://test/api/ops/drain"));
    expect(g.status).toBe(200);
    expect(await g.json()).toMatchObject({ draining: false, readyForRestart: true });

    const p = await app.handle(
      new Request("http://test/api/ops/drain", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "noop" }),
      }),
    );
    expect(p.status).toBe(200);
    expect(await p.json()).toMatchObject({ draining: false, readyForRestart: true });

    const d = await app.handle(new Request("http://test/api/ops/drain", { method: "DELETE" }));
    expect(d.status).toBe(200);
    expect(await d.json()).toMatchObject({ draining: false, readyForRestart: true });
  });
});
