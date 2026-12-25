import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HUB_PROTOCOL_VERSION,
  type HubWireFrame,
  NODE_PROTOCOL_VERSION,
  type NodeWireFrame,
  parseHubWireFrame,
  serializeHubWireFrame,
} from "@chengchenccc/message";
import {
  generateEd25519KeyPair,
  signHubTicket,
  signManagerHello,
  signNodeFrame,
} from "@chengchenccc/message/node";
import { resolveNodePaths } from "../node/config.js";
import { LinkClient, NodeDaemon } from "../node/daemon.js";
import { HubServer } from "./server.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "oma-hub-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

interface FakeManagerConn {
  ws: WebSocket;
  received: HubWireFrame[];
  send: (frame: HubWireFrame) => void;
  ready: Promise<Extract<HubWireFrame, { type: "hub.hello_ack" }>>;
  close: () => void;
}

function connectFakeManager(
  wsUrl: string,
  keyPair: ReturnType<typeof generateEd25519KeyPair>,
  opts?: { epoch?: number; onFrame?: (f: HubWireFrame, send: (out: HubWireFrame) => void) => void },
): FakeManagerConn {
  const received: HubWireFrame[] = [];
  const ready = Promise.withResolvers<Extract<HubWireFrame, { type: "hub.hello_ack" }>>();
  const ws = new WebSocket(`${wsUrl}/ws/manager`);
  const send = (frame: HubWireFrame) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(serializeHubWireFrame(frame));
  };

  ws.onmessage = (ev) => {
    const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
    const frame = parseHubWireFrame(raw);
    if (!frame) return;
    received.push(frame);
    if (frame.type === "hub.challenge") {
      const signed = signManagerHello(
        { challenge: frame.challenge, managerId: "mgr-test", epoch: opts?.epoch ?? 1 },
        keyPair,
      );
      send({
        type: "mgr.hello",
        protocolVersion: HUB_PROTOCOL_VERSION,
        managerId: "mgr-test",
        epoch: opts?.epoch ?? 1,
        ts: signed.ts,
        kid: signed.kid,
        sig: signed.sig,
      });
      return;
    }
    if (frame.type === "hub.hello_ack") {
      ready.resolve(frame);
      return;
    }
    opts?.onFrame?.(frame, send);
  };

  return {
    ws,
    received,
    send,
    ready: ready.promise,
    close: () => ws.close(1000, "test close"),
  };
}

describe("HubServer (ADR 0090 standalone Zero-DB relay)", () => {
  test("authenticates Manager via Ed25519 challenge-response and rejects wrong key", async () => {
    const goodKey = generateEd25519KeyPair("mgr-good");
    const badKey = generateEd25519KeyPair("mgr-good"); // same kid, wrong key material
    const hub = new HubServer({
      hubId: "hub-test",
      port: 0,
      managerPubKeys: [{ kid: goodKey.kid, pubKey: goodKey.pubKey }],
    });
    hub.start();
    try {
      const badMgr = connectFakeManager(hub.wsUrl, badKey);
      const badAck = await badMgr.ready;
      expect(badAck.accepted).toBe(false);
      expect(hub.isManagerConnected()).toBe(false);

      const goodMgr = connectFakeManager(hub.wsUrl, goodKey);
      const goodAck = await goodMgr.ready;
      expect(goodAck.accepted).toBe(true);
      expect(goodAck.hubId).toBe("hub-test");
      expect(hub.isManagerConnected()).toBe(true);

      const healthRes = await fetch(`${hub.url}/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toMatchObject({
        status: "ok",
        hubId: "hub-test",
        managerConnected: true,
        onlineNodes: 0,
      });
      goodMgr.close();
    } finally {
      hub.stop();
    }
  });

  test("splices PTY directly in Hub across Manager restart, tunnels HTTP, and reconciles online nodes", async () => {
    const root = makeTempDir();
    const mgrKey = generateEd25519KeyPair("mgr-1");
    const pubKeys = [{ kid: mgrKey.kid, pubKey: mgrKey.pubKey }];

    const hub = new HubServer({
      hubId: "hub-splice",
      port: 0,
      managerPubKeys: pubKeys,
      heartbeatIntervalMs: 5_000,
      pongTimeoutMs: 15_000,
    });
    hub.start();

    const daemon = new NodeDaemon({
      nodeId: "node_mac",
      name: "MacBook",
      roots: [root],
      paths: resolveNodePaths({ OMA_NODE_HOME: join(root, ".node") }),
      managerPubKeys: pubKeys,
    });

    const nodeAuthed = Promise.withResolvers<void>();
    const ptyOpened = Promise.withResolvers<void>();

    const mgr1 = connectFakeManager(hub.wsUrl, mgrKey, {
      epoch: 1,
      onFrame: (frame, send) => {
        if (frame.type === "hub.node_auth_req") {
          expect(frame.nodeId).toBe("node_mac");
          expect(frame.token).toBe("tok-secret");
          send({ type: "mgr.node_auth_res", reqId: frame.reqId, accepted: true });
        } else if (frame.type === "hub.node_online") {
          nodeAuthed.resolve();
        } else if (frame.type === "hub.node_frame" && frame.frame.type === "pty.opened") {
          ptyOpened.resolve();
        } else if (frame.type === "hub.http_req") {
          send({
            type: "mgr.http_res",
            reqId: frame.reqId,
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ echoedPath: frame.path, ok: true }),
          });
        }
      },
    });

    const link = new LinkClient({
      daemon,
      config: {
        hubUrl: hub.url,
        nodeId: "node_mac",
        nodeToken: "tok-secret",
        name: "MacBook",
        roots: [root],
        maxConcurrentRuns: 4,
        pairedAt: Date.now(),
        managerPubKeys: pubKeys,
      },
    });

    try {
      const ack1 = await mgr1.ready;
      expect(ack1.accepted).toBe(true);

      // 1. Tunnel HTTP request to Manager behind NAT.
      const httpRes = await fetch(`${hub.url}/api/demo?x=1`);
      expect(httpRes.status).toBe(200);
      expect(await httpRes.json()).toEqual({ echoedPath: "/api/demo?x=1", ok: true });

      // 2. Connect real NodeDaemon via LinkClient -> Manager approves via hub.node_auth_req.
      link.start();
      await nodeAuthed.promise;

      // 3. Manager sends a signed pty.open frame via Hub -> Node verifies Ed25519 signature & opens PTY.
      const signedPtyOpen: NodeWireFrame = signNodeFrame(
        {
          type: "pty.open",
          sessionId: "term_1",
          cwd: root,
          cols: 80,
          rows: 24,
          command: "/bin/sh",
        },
        { nodeId: "node_mac", keyPair: mgrKey },
      );
      mgr1.send({ type: "mgr.node_frame", nodeId: "node_mac", frame: signedPtyOpen });
      await ptyOpened.promise;

      // 4. Reject invalid ticket on /ws/coding/:id.
      const badTicketRes = await fetch(`${hub.url}/ws/coding/term_1?ticket=invalid.sig`);
      expect(badTicketRes.status).toBe(401);

      // 5. Connect browser client to Hub /ws/coding/term_1 with Manager-signed Ed25519 ticket.
      const ticket = signHubTicket(
        {
          kind: "pty",
          terminalId: "term_1",
          nodeId: "node_mac",
          sessionId: "term_1",
          exp: Date.now() + 60_000,
        },
        mgrKey,
      );
      const browserOutput: string[] = [];
      const sawMarkerDuringRestart = Promise.withResolvers<void>();
      const browserWs = new WebSocket(
        `${hub.wsUrl}/ws/coding/term_1?ticket=${encodeURIComponent(ticket)}`,
      );
      await new Promise<void>((resolve, reject) => {
        browserWs.onopen = () => resolve();
        browserWs.onerror = () => reject(new Error("browser WS failed"));
      });
      browserWs.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as { type?: string; data?: string };
        if (msg.type === "data" && msg.data) {
          browserOutput.push(msg.data);
          if (browserOutput.join("").includes("SURVIVED_MANAGER_RESTART")) {
            sawMarkerDuringRestart.resolve();
          }
        }
      };

      // 6. Disconnect Manager (simulate Manager restart!).
      mgr1.close();
      await new Promise((r) => setTimeout(r, 80));
      expect(hub.isManagerConnected()).toBe(false);

      // HTTP returns 503 Retry-After while Manager is down.
      const duringDown = await fetch(`${hub.url}/api/demo`);
      expect(duringDown.status).toBe(503);
      expect(duringDown.headers.get("retry-after")).toBe("2");

      // Spliced browser PTY STILL WORKS directly through Hub -> Node with Manager completely offline!
      browserWs.send(JSON.stringify({ type: "input", data: "echo SURVIVED_MANAGER_RESTART\n" }));
      await sawMarkerDuringRestart.promise;

      // 7. Manager reconnects (epoch 2) and reconciles the already-online node & active PTY binding.
      const mgr2 = connectFakeManager(hub.wsUrl, mgrKey, { epoch: 2 });
      const ack2 = await mgr2.ready;
      expect(ack2.accepted).toBe(true);
      expect(ack2.onlineNodes.map((n) => n.nodeId)).toEqual(["node_mac"]);
      expect(ack2.onlineNodes[0]?.hello?.protocolVersion).toBe(NODE_PROTOCOL_VERSION);
      expect(ack2.activePtySessions).toEqual([
        { terminalId: "term_1", nodeId: "node_mac", sessionId: "term_1", attachedClients: 1 },
      ]);

      browserWs.close();
      mgr2.close();
    } finally {
      link.stop();
      daemon.stop();
      hub.stop();
    }
  });

  test("tunnels /ws/ahp client sockets bidirectionally to Manager over /ws/manager", async () => {
    const mgrKey = generateEd25519KeyPair("mgr-ahp");
    const hub = new HubServer({
      hubId: "hub-ahp-test",
      port: 0,
      managerPubKeys: [{ kid: mgrKey.kid, pubKey: mgrKey.pubKey }],
    });
    hub.start();

    const mgr = connectFakeManager(hub.wsUrl, mgrKey, {
      onFrame: (frame, send) => {
        if (frame.type === "hub.ahp_frame") {
          send({
            type: "mgr.ahp_frame",
            connId: frame.connId,
            data: JSON.stringify({ pong: JSON.parse(frame.data) }),
          });
        }
      },
    });

    try {
      const ack = await mgr.ready;
      expect(ack.accepted).toBe(true);

      const ahpWs = new WebSocket(`${hub.wsUrl}/ws/ahp?ticket=t1`);
      const gotReply = Promise.withResolvers<unknown>();
      ahpWs.onopen = () => {
        ahpWs.send(JSON.stringify({ hello: "ahp" }));
      };
      ahpWs.onmessage = (ev) => {
        gotReply.resolve(JSON.parse(String(ev.data)));
      };
      expect(await gotReply.promise).toEqual({ pong: { hello: "ahp" } });
      ahpWs.close();
    } finally {
      mgr.close();
      hub.stop();
    }
  });
});
