import { describe, expect, test } from "bun:test";
import {
  NODE_PROTOCOL_VERSION,
  type NodeSysMetrics,
  type NodeWireFrame,
  parseNodeWireFrame,
  serializeNodeWireFrame,
} from "@chengchenccc/message";
import { createApp } from "../../app.js";
import { openDb } from "../../infra/sqlite/db.js";
import { setupTestApp, TOKEN } from "../../testing/app-harness.js";
import { LOCAL_NODE_ID } from "./domain.js";
import { createNodeGateway, type NodeSocketLike } from "./gateway.js";
import { createNodeService } from "./service.js";

function sampleMetrics(overrides: Partial<NodeSysMetrics> = {}): NodeSysMetrics {
  return {
    ts: Date.now(),
    cpuCount: 8,
    load1: 1.5,
    load5: 1.2,
    load15: 0.9,
    cpuPct: 18.8,
    memTotalMb: 16384,
    memUsedMb: 8192,
    memPct: 50,
    diskFreeGb: 120.5,
    diskTotalGb: 512,
    diskPct: 76.5,
    batteryPct: 88,
    batteryCharging: true,
    activeAcp: 1,
    activePty: 2,
    managedProcesses: [
      {
        pid: 4242,
        kind: "acp",
        label: "claude",
        sessionId: "acp_1",
        rssMb: 128,
        cpuPct: 12.5,
        uptimeSec: 40,
      },
    ],
    problems: [],
    ...overrides,
  };
}

describe("NodeService + NodeGateway", () => {
  test("manages local node, one-time pairing tokens, auth, update, revoke, and delete", () => {
    const db = openDb(":memory:");
    const svc = createNodeService(db);

    const local = svc.ensureLocalNode();
    expect(local.nodeId).toBe(LOCAL_NODE_ID);
    expect(local.kind).toBe("local");
    expect(local.status).toBe("online");

    const pairTok = svc.createPairingToken({
      label: "Alice MacBook",
      hubPublicUrl: "https://hub.example.com/",
    });
    expect(pairTok.command).toContain("oma link pair --hub https://hub.example.com");
    expect(pairTok.command).toContain(pairTok.token);

    const paired = svc.pairNode({
      token: pairTok.token,
      name: "Alice MacBook",
      hostname: "alice-mbp.local",
      os: "darwin",
      arch: "arm64",
      roots: ["/Users/alice/code"],
      harnesses: [{ key: "claude", command: "claude", available: true }],
    });
    expect(paired.nodeId).toMatch(/^node_/);
    expect(paired.nodeToken).toMatch(/^omnt_/);

    // Replay of the same one-time pairing token must fail.
    expect(() => svc.pairNode({ token: pairTok.token, name: "Replay" })).toThrow(/already used/i);

    // Token auth succeeds before revoke, fails with wrong token.
    expect(svc.authenticateNode(paired.nodeId, paired.nodeToken)?.nodeId).toBe(paired.nodeId);
    expect(svc.authenticateNode(paired.nodeId, "wrong-token")).toBeNull();

    const renamed = svc.updateNode(paired.nodeId, { name: "Mac Studio", maxConcurrentRuns: 6 });
    expect(renamed.name).toBe("Mac Studio");
    expect(renamed.maxConcurrentRuns).toBe(6);

    // Local node cannot be revoked or deleted.
    expect(() => svc.revokeNode(LOCAL_NODE_ID)).toThrow();
    expect(() => svc.deleteNode(LOCAL_NODE_ID)).toThrow();

    svc.revokeNode(paired.nodeId);
    expect(svc.authenticateNode(paired.nodeId, paired.nodeToken)).toBeNull();

    svc.deleteNode(paired.nodeId);
    expect(svc.getNode(paired.nodeId)).toBeNull();
  });

  test("handles reverse WS hello, metrics ring buffer, fleet aggregation, ACP relay, and PTY relay", async () => {
    const db = openDb(":memory:");
    const svc = createNodeService(db);
    svc.ensureLocalNode();
    const gw = createNodeGateway(svc);

    const tok = svc.createPairingToken({
      label: "Remote Box",
      hubPublicUrl: "http://127.0.0.1:3000",
    });
    const paired = svc.pairNode({
      token: tok.token,
      name: "Remote Box",
      os: "darwin",
      arch: "arm64",
    });

    const sentToNode: NodeWireFrame[] = [];
    let closedReason: string | undefined;
    const fakeSocket: NodeSocketLike = {
      send(raw) {
        const parsed = parseNodeWireFrame(raw);
        if (parsed) sentToNode.push(parsed);
      },
      close(_code, reason) {
        closedReason = reason;
      },
    };

    const linkEvents: string[] = [];
    gw.onLinkEvent((ev) => linkEvents.push(`${ev.nodeId}:${ev.kind}`));

    gw.handleSocketOpen(paired.nodeId, fakeSocket);
    gw.handleSocketMessage(
      paired.nodeId,
      serializeNodeWireFrame({
        type: "node.hello",
        protocolVersion: NODE_PROTOCOL_VERSION,
        nodeId: paired.nodeId,
        name: "Remote Box",
        hostname: "remote.local",
        os: "darwin",
        arch: "arm64",
        version: "0.2.0",
        capabilities: ["acp", "pty", "sysmon"],
        harnesses: [{ key: "claude", command: "claude", available: true }],
        roots: ["/Users/dev/code"],
        maxConcurrentRuns: 4,
      }),
    );

    expect(gw.isNodeOnline(paired.nodeId)).toBe(true);
    expect(sentToNode.some((f) => f.type === "node.hello_ack" && f.accepted)).toBe(true);

    // Push node metrics and verify fleet aggregation.
    gw.handleSocketMessage(
      paired.nodeId,
      serializeNodeWireFrame({
        type: "node.metrics",
        metrics: sampleMetrics({
          problems: [{ code: "low_disk", severity: "warn", message: "1.5 GB free" }],
        }),
      }),
    );
    expect(gw.getMetricsHistory(paired.nodeId).length).toBe(1);
    const fleet = gw.getFleetMetrics();
    expect(fleet.onlineNodes).toBe(2);
    expect(fleet.problems.some((p) => p.nodeId === paired.nodeId && p.code === "low_disk")).toBe(
      true,
    );
    expect(fleet.managedProcesses.some((p) => p.pid === 4242)).toBe(true);

    // Spawn remote ACP transport and verify acp.spawn frame + clean exit on acp.exit.
    const transport = gw.spawnAcp(paired.nodeId, {
      harnessKey: "claude",
      argv: ["claude", "--mode", "acp"],
      cwd: "/Users/dev/code",
      env: { TEST_ENV: "1" },
    });
    const spawnFrame = sentToNode.find((f) => f.type === "acp.spawn");
    expect(spawnFrame?.type).toBe("acp.spawn");
    if (spawnFrame?.type === "acp.spawn") {
      gw.handleSocketMessage(
        paired.nodeId,
        serializeNodeWireFrame({
          type: "acp.stdout",
          streamId: spawnFrame.streamId,
          line: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }),
        }),
      );
      gw.handleSocketMessage(
        paired.nodeId,
        serializeNodeWireFrame({
          type: "acp.exit",
          streamId: spawnFrame.streamId,
          code: 0,
        }),
      );
    }
    expect(await transport.exit).toBe(0);

    // Remote PTY open -> data -> exit.
    const ptyOut: string[] = [];
    let ptyExitCode: number | null = -1;
    gw.openRemotePty(
      paired.nodeId,
      { sessionId: "pty-remote-1", cwd: "/Users/dev/code", cols: 100, rows: 30 },
      {
        onData: (d) => ptyOut.push(d),
        onExit: (code) => {
          ptyExitCode = code;
        },
      },
    );
    gw.writeRemotePty(paired.nodeId, "pty-remote-1", "ls\n");
    gw.resizeRemotePty(paired.nodeId, "pty-remote-1", 120, 40);
    gw.handleSocketMessage(
      paired.nodeId,
      serializeNodeWireFrame({
        type: "pty.data",
        sessionId: "pty-remote-1",
        data: "README.md\n",
        seq: 1,
      }),
    );
    gw.handleSocketMessage(
      paired.nodeId,
      serializeNodeWireFrame({ type: "pty.exit", sessionId: "pty-remote-1", code: 0 }),
    );
    expect(ptyOut.join("")).toBe("README.md\n");
    expect(ptyExitCode).toBe(0);

    // Disconnect marks node offline and emits interrupted link event.
    gw.disconnectNode(paired.nodeId, "test disconnect");
    expect(gw.isNodeOnline(paired.nodeId)).toBe(false);
    expect(closedReason).toBe("test disconnect");
    expect(linkEvents).toContain(`${paired.nodeId}:resumed`);
    expect(linkEvents).toContain(`${paired.nodeId}:interrupted`);

    // Offline node refuses spawn with node_offline error.
    expect(() =>
      gw.spawnAcp(paired.nodeId, { harnessKey: "claude", argv: ["claude"], cwd: "/tmp" }),
    ).toThrow(/offline/i);
    gw.dispose();
  });

  test("rejects incompatible protocolVersion in node.hello", () => {
    const db = openDb(":memory:");
    const svc = createNodeService(db);
    const gw = createNodeGateway(svc);
    const tok = svc.createPairingToken({ hubPublicUrl: "http://127.0.0.1:3000" });
    const paired = svc.pairNode({ token: tok.token, name: "Old Node" });

    const sent: NodeWireFrame[] = [];
    let closed = false;
    const sock: NodeSocketLike = {
      send(raw) {
        const f = parseNodeWireFrame(raw);
        if (f) sent.push(f);
      },
      close() {
        closed = true;
      },
    };
    gw.handleSocketOpen(paired.nodeId, sock);
    gw.handleSocketMessage(
      paired.nodeId,
      serializeNodeWireFrame({
        type: "node.hello",
        protocolVersion: 999,
        nodeId: paired.nodeId,
        name: "Old Node",
        hostname: "old",
        os: "linux",
        arch: "x64",
        version: "0.0.1",
        capabilities: ["acp"],
        harnesses: [],
        roots: [],
        maxConcurrentRuns: 1,
      }),
    );
    expect(sent.some((f) => f.type === "node.hello_ack" && f.accepted === false)).toBe(true);
    expect(closed).toBe(true);
  });
});

describe("nodeRoutes HTTP surface", () => {
  test("lists local node, mints pairing token, pairs unauthenticated, updates, revokes, and deletes", async () => {
    const harness = await setupTestApp();
    try {
      const headers = { "x-auth-token": TOKEN, "content-type": "application/json" };
      const listRes = await harness.app.handle(
        new Request("http://localhost/api/nodes", { headers }),
      );
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { nodes: Array<{ nodeId: string }> };
      expect(listJson.nodes.some((n) => n.nodeId === LOCAL_NODE_ID)).toBe(true);

      // Mint pairing token (requires auth token).
      const mintRes = await harness.app.handle(
        new Request("http://localhost/api/nodes/pairing-tokens", {
          method: "POST",
          headers,
          body: JSON.stringify({ label: "Test Laptop" }),
        }),
      );
      expect(mintRes.status).toBe(200);
      const minted = (await mintRes.json()) as { token: string; command: string };
      expect(minted.token).toMatch(/^omnp_/);

      // Pair WITHOUT x-auth-token (self-authenticated by one-time token).
      const pairRes = await harness.app.handle(
        new Request("http://localhost/api/nodes/pair", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            token: minted.token,
            name: "Test Laptop",
            hostname: "mbp",
            os: "darwin",
            arch: "arm64",
            roots: ["/tmp"],
          }),
        }),
      );
      expect(pairRes.status).toBe(200);
      const paired = (await pairRes.json()) as { nodeId: string; nodeToken: string };
      expect(paired.nodeId).toMatch(/^node_/);

      // GET detail & metrics.
      const detailRes = await harness.app.handle(
        new Request(`http://localhost/api/nodes/${paired.nodeId}`, { headers }),
      );
      expect(detailRes.status).toBe(200);

      const metricsRes = await harness.app.handle(
        new Request(`http://localhost/api/nodes/${paired.nodeId}/metrics`, { headers }),
      );
      expect(metricsRes.status).toBe(200);

      // PATCH update.
      const patchRes = await harness.app.handle(
        new Request(`http://localhost/api/nodes/${paired.nodeId}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ name: "Renamed Laptop", maxConcurrentRuns: 2 }),
        }),
      );
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as { node: { name: string } };
      expect(patched.node.name).toBe("Renamed Laptop");

      // Revoke & Delete.
      const revokeRes = await harness.app.handle(
        new Request(`http://localhost/api/nodes/${paired.nodeId}/revoke`, {
          method: "POST",
          headers,
        }),
      );
      expect(revokeRes.status).toBe(200);

      const delRes = await harness.app.handle(
        new Request(`http://localhost/api/nodes/${paired.nodeId}`, {
          method: "DELETE",
          headers,
        }),
      );
      expect(delRes.status).toBe(200);

      const missingRes = await harness.app.handle(
        new Request(`http://localhost/api/nodes/${paired.nodeId}`, { headers }),
      );
      expect(missingRes.status).toBe(404);
    } finally {
      await harness.dispose();
    }
  });
});

describe("NodeGateway MCP reverse tunnel", () => {
  test("forwards mcp.http_req to Hub loopback upstream and replies with mcp.http_res", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        const body = await req.text();
        return new Response(JSON.stringify({ ok: true, path: url.pathname, body }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const db = openDb(":memory:");
    const svc = createNodeService(db);
    const gw = createNodeGateway(svc, { mcpUpstreamUrl: `http://127.0.0.1:${upstream.port}` });
    const { token } = svc.createPairingToken({
      label: "mcp-test",
      hubPublicUrl: "http://127.0.0.1:3000",
    });
    const paired = svc.pairNode({
      token,
      name: "MCP Node",
      hostname: "mac",
      os: "darwin",
      arch: "arm64",
    });
    const sent: string[] = [];
    const sock = {
      send(data: string) {
        sent.push(data);
      },
      close() {},
    };
    try {
      gw.handleSocketOpen(paired.nodeId, sock);
      gw.handleSocketMessage(
        paired.nodeId,
        JSON.stringify({
          type: "mcp.http_req",
          reqId: "req-1",
          method: "POST",
          path: "/mcp",
          headers: { "content-type": "application/json" },
          body: '{"ping":1}',
        }),
      );
      await new Promise((r) => setTimeout(r, 150));
      const parsed = sent.map((s) => JSON.parse(s) as Record<string, unknown>);
      const res = parsed.find((f) => f.type === "mcp.http_res" && f.reqId === "req-1");
      expect(res).toBeDefined();
      expect(res?.status).toBe(200);
      expect(String(res?.body)).toContain('"ok":true');
      expect(String(res?.body)).toContain('"/mcp"');
    } finally {
      gw.dispose();
      upstream.stop(true);
    }
  });

  test("streams text/event-stream responses via mcp.http_chunk frames", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response("event: endpoint\ndata: /messages?sessionId=abc\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    });
    const db = openDb(":memory:");
    const svc = createNodeService(db);
    const gw = createNodeGateway(svc, { mcpUpstreamUrl: `http://127.0.0.1:${upstream.port}` });
    const { token } = svc.createPairingToken({
      label: "sse-test",
      hubPublicUrl: "http://127.0.0.1:3000",
    });
    const paired = svc.pairNode({
      token,
      name: "SSE Node",
      hostname: "mac",
      os: "darwin",
      arch: "arm64",
    });
    const sent: string[] = [];
    const sock = {
      send(data: string) {
        sent.push(data);
      },
      close() {},
    };
    try {
      gw.handleSocketOpen(paired.nodeId, sock);
      gw.handleSocketMessage(
        paired.nodeId,
        JSON.stringify({
          type: "mcp.http_req",
          reqId: "sse-1",
          method: "GET",
          path: "/sse",
          headers: { accept: "text/event-stream" },
        }),
      );
      await new Promise((r) => setTimeout(r, 150));
      const chunks = sent
        .map((s) => JSON.parse(s) as Record<string, unknown>)
        .filter((f) => f.type === "mcp.http_chunk" && f.reqId === "sse-1");
      expect(chunks.length).toBeGreaterThanOrEqual(2);
      expect(chunks[0]?.status).toBe(200);
      expect(chunks.some((c) => String(c.chunk ?? "").includes("/messages?sessionId=abc"))).toBe(
        true,
      );
      expect(chunks.some((c) => c.done === true)).toBe(true);
    } finally {
      gw.dispose();
      upstream.stop(true);
    }
  });
});

// Keep createApp import referenced for type parity
void createApp;
