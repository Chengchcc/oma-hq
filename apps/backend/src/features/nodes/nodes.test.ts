import { describe, expect, test } from "bun:test";
import {
  NODE_PROTOCOL_VERSION,
  type NodeSysMetrics,
  type NodeWireFrame,
  parseNodeWireFrame,
  serializeNodeWireFrame,
} from "@chengchenccc/message";
import { generateEd25519KeyPair, verifyNodeFrame } from "@chengchenccc/message/node";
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

  test("closes half-open node connection on pong timeout and marks node offline", async () => {
    const db = openDb(":memory:");
    const svc = createNodeService(db);
    const gw = createNodeGateway(svc, { heartbeatIntervalMs: 25, pongTimeoutMs: 60 });
    const { token } = svc.createPairingToken({
      label: "pong-timeout",
      hubPublicUrl: "http://127.0.0.1:3000",
    });
    const paired = svc.pairNode({ token, name: "Silent Box", os: "linux", arch: "x64" });

    let closeCode: number | undefined;
    let closeReason: string | undefined;
    const events: string[] = [];
    gw.onLinkEvent((ev) => {
      if (ev.nodeId === paired.nodeId) events.push(`${ev.kind}:${ev.reason ?? ""}`);
    });
    const sock: NodeSocketLike = {
      send() {
        // intentionally ignore node.ping -> never reply node.pong
      },
      close(code, reason) {
        closeCode = code;
        closeReason = reason;
      },
    };
    try {
      gw.handleSocketOpen(paired.nodeId, sock);
      expect(gw.isNodeOnline(paired.nodeId)).toBe(true);
      await new Promise((r) => setTimeout(r, 150));
      expect(gw.isNodeOnline(paired.nodeId)).toBe(false);
      expect(closeCode).toBe(4008);
      expect(closeReason).toBe("pong timeout");
      expect(events.some((e) => e.startsWith("interrupted:pong timeout"))).toBe(true);
    } finally {
      gw.dispose();
    }
  });

  test("sends rpc.resume on reconnect and deduplicates replayed acp.stdout frames", async () => {
    const db = openDb(":memory:");
    const svc = createNodeService(db);
    const gw = createNodeGateway(svc, { reconnectGraceMs: 5_000 });
    const { token } = svc.createPairingToken({
      label: "resume-box",
      hubPublicUrl: "http://127.0.0.1:3000",
    });
    const paired = svc.pairNode({ token, name: "Resume Box", os: "darwin", arch: "arm64" });

    const sent1: NodeWireFrame[] = [];
    const sock1: NodeSocketLike = {
      send(raw) {
        const parsed = parseNodeWireFrame(raw);
        if (parsed) sent1.push(parsed);
      },
      close() {},
    };
    const sent2: NodeWireFrame[] = [];
    const sock2: NodeSocketLike = {
      send(raw) {
        const parsed = parseNodeWireFrame(raw);
        if (parsed) sent2.push(parsed);
      },
      close() {},
    };

    try {
      gw.handleSocketOpen(paired.nodeId, sock1);
      const transport = gw.spawnAcp(paired.nodeId, {
        harnessKey: "oma",
        argv: ["oma", "--mode", "acp"],
        cwd: "/tmp",
      });
      const spawnFrame = sent1.find((f) => f.type === "acp.spawn");
      expect(spawnFrame?.type).toBe("acp.spawn");
      const streamId = spawnFrame?.type === "acp.spawn" ? spawnFrame.streamId : "";

      const received: unknown[] = [];
      const reader = transport.stream.readable.getReader();
      const pump = (async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          received.push(value);
        }
      })();

      // Line 1 delivered before transient disconnect.
      gw.handleSocketMessage(
        paired.nodeId,
        serializeNodeWireFrame({
          type: "acp.stdout",
          streamId,
          seq: 1,
          line: JSON.stringify({ jsonrpc: "2.0", method: "m1" }),
        }),
      );

      // Transient disconnect -> reconnect with new socket -> send node.hello.
      gw.handleSocketClose(paired.nodeId, sock1, "wifi drop");
      gw.handleSocketOpen(paired.nodeId, sock2);
      gw.handleSocketMessage(
        paired.nodeId,
        serializeNodeWireFrame({
          type: "node.hello",
          protocolVersion: NODE_PROTOCOL_VERSION,
          nodeId: paired.nodeId,
          name: "Resume Box",
          hostname: "mac",
          os: "darwin",
          arch: "arm64",
          version: "0.2.0",
          capabilities: ["acp"],
          harnesses: [],
          roots: [],
          maxConcurrentRuns: 4,
        }),
      );

      const resumeFrame = sent2.find((f) => f.type === "rpc.resume");
      expect(resumeFrame).toEqual({
        type: "rpc.resume",
        streams: [{ streamId, lastSeq: 1 }],
      });

      // Duplicate seq 1 must be ignored; seq 2 delivered; exit resolves transport.
      gw.handleSocketMessage(
        paired.nodeId,
        serializeNodeWireFrame({
          type: "acp.stdout",
          streamId,
          seq: 1,
          line: JSON.stringify({ jsonrpc: "2.0", method: "m1" }),
        }),
      );
      gw.handleSocketMessage(
        paired.nodeId,
        serializeNodeWireFrame({
          type: "acp.stdout",
          streamId,
          seq: 2,
          line: JSON.stringify({ jsonrpc: "2.0", method: "m2" }),
        }),
      );
      gw.handleSocketMessage(
        paired.nodeId,
        serializeNodeWireFrame({ type: "acp.exit", streamId, code: 0 }),
      );

      const code = await transport.exit;
      await pump;
      expect(code).toBe(0);
      expect(received).toEqual([
        { jsonrpc: "2.0", method: "m1" },
        { jsonrpc: "2.0", method: "m2" },
      ]);
    } finally {
      gw.dispose();
    }
  });

  test("HTTP endpoints expose Manager public keys and mint signed Ed25519 PTY tickets", async () => {
    const app = await setupTestApp();
    try {
      const pkRes = await app.app.handle(
        new Request("http://localhost/api/nodes/public-keys", {
          headers: { "x-auth-token": TOKEN },
        }),
      );
      expect(pkRes.status).toBe(200);
      const pkBody = (await pkRes.json()) as {
        publicKeys: Array<{ kid: string; pubKey: string }>;
      };
      expect(pkBody.publicKeys.length).toBeGreaterThanOrEqual(1);

      const ticketRes = await app.app.handle(
        new Request("http://localhost/api/nodes/local/pty-ticket", {
          method: "POST",
          headers: { "x-auth-token": TOKEN, "content-type": "application/json" },
          body: JSON.stringify({ terminalId: "term_demo", sessionId: "term_demo" }),
        }),
      );
      expect(ticketRes.status).toBe(200);
      const ticketBody = (await ticketRes.json()) as { ticket: string; expiresInMs: number };
      expect(ticketBody.ticket).toContain(".");
      expect(ticketBody.expiresInMs).toBe(60_000);
    } finally {
      await app.dispose();
    }
  });

  test("signs acp.spawn, pty.open, and git.inspect with Manager Ed25519 key and returns managerPubKeys on pair", async () => {
    const db = openDb(":memory:");
    const kp = generateEd25519KeyPair("mgr-test");
    const pubKeys = [{ kid: kp.kid, pubKey: kp.pubKey }];
    const svc = createNodeService(db, { managerPubKeys: () => pubKeys });
    const gw = createNodeGateway(svc, { managerKeyPair: kp });

    const { token } = svc.createPairingToken({
      label: "signed-box",
      hubPublicUrl: "http://127.0.0.1:3000",
    });
    const paired = svc.pairNode({ token, name: "Signed Box", os: "darwin", arch: "arm64" });
    expect(paired.managerPubKeys).toEqual(pubKeys);
    expect(svc.getManagerPublicKeys()).toEqual(pubKeys);

    const sent: NodeWireFrame[] = [];
    const sock: NodeSocketLike = {
      send(raw) {
        const parsed = parseNodeWireFrame(raw);
        if (parsed) sent.push(parsed);
      },
      close() {},
    };
    try {
      gw.handleSocketOpen(paired.nodeId, sock);
      const transport = gw.spawnAcp(paired.nodeId, {
        harnessKey: "oma",
        argv: ["oma", "--mode", "acp"],
        cwd: "/tmp",
      });
      gw.openRemotePty(
        paired.nodeId,
        { sessionId: "pty-signed", cwd: "/tmp", cols: 80, rows: 24 },
        { onData() {}, onExit() {} },
      );
      const gitPromise = gw.inspectRemoteGit(paired.nodeId, "/tmp", 1_000).catch(() => null);

      const acpFrame = sent.find((f) => f.type === "acp.spawn");
      const ptyFrame = sent.find((f) => f.type === "pty.open");
      const gitFrame = sent.find((f) => f.type === "git.inspect");
      expect(acpFrame?.type).toBe("acp.spawn");
      expect(ptyFrame?.type).toBe("pty.open");
      expect(gitFrame?.type).toBe("git.inspect");

      if (acpFrame?.type === "acp.spawn") {
        expect(verifyNodeFrame(acpFrame, { expectedNodeId: paired.nodeId, pubKeys })).toEqual({
          ok: true,
        });
      }
      if (ptyFrame?.type === "pty.open") {
        expect(verifyNodeFrame(ptyFrame, { expectedNodeId: paired.nodeId, pubKeys })).toEqual({
          ok: true,
        });
      }
      if (gitFrame?.type === "git.inspect") {
        expect(verifyNodeFrame(gitFrame, { expectedNodeId: paired.nodeId, pubKeys })).toEqual({
          ok: true,
        });
      }
      transport.kill();
      gw.dispose();
      await gitPromise;
    } finally {
      gw.dispose();
    }
  });
});

// Keep createApp import referenced for type parity
void createApp;
