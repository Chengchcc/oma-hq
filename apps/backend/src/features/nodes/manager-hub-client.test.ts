import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HUB_PROTOCOL_VERSION,
  type HubWireFrame,
  NODE_PROTOCOL_VERSION,
  parseHubWireFrame,
  serializeHubWireFrame,
} from "@chengchenccc/message";
import { verifyManagerHello, verifyNodeFrame } from "@chengchenccc/message/node";
import { openDb } from "../../infra/sqlite/db.js";
import { createNodeGateway } from "./gateway.js";
import { startManagerHubClient } from "./manager-hub-client.js";
import { loadOrCreateManagerKeys } from "./manager-keys.js";
import { createNodeService } from "./service.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "oma-mgr-hub-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("ManagerHubClient (ADR 0090 outbound control link)", () => {
  test("authenticates over UDS, reconciles online nodes, signs acp.spawn, and handles tunneled HTTP", async () => {
    const dir = makeTempDir();
    const sockPath = join(dir, "manager.sock");
    const keys = loadOrCreateManagerKeys(dir);
    // Re-loading from the same dataDir returns the exact persisted keypair.
    expect(loadOrCreateManagerKeys(dir).activeKeyPair().kid).toBe(keys.activeKeyPair().kid);

    const db = openDb(":memory:");
    const nodeSvc = createNodeService(db, { managerPubKeys: () => keys.publicKeys() });
    const nodeGateway = createNodeGateway(nodeSvc, { managerKeyPair: keys.activeKeyPair() });

    const { token } = nodeSvc.createPairingToken({
      label: "remote-mac",
      hubPublicUrl: "https://hub.example.com",
    });
    const paired = nodeSvc.pairNode({ token, name: "Remote Mac", os: "darwin", arch: "arm64" });

    const hubReceived: HubWireFrame[] = [];
    const managerConnected = Promise.withResolvers<void>();
    const acpFrameReceived =
      Promise.withResolvers<Extract<HubWireFrame, { type: "mgr.node_frame" }>>();
    const httpResReceived =
      Promise.withResolvers<Extract<HubWireFrame, { type: "mgr.http_res" }>>();
    const authResReceived =
      Promise.withResolvers<Extract<HubWireFrame, { type: "mgr.node_auth_res" }>>();

    const hubRef: { send: ((f: HubWireFrame) => void) | null } = { send: null };
    const challenge = "test-uds-challenge-bytes";

    const udsServer = Bun.listen({
      unix: sockPath,
      socket: {
        open(socket) {
          hubRef.send = (f) => {
            socket.write(`${serializeHubWireFrame(f)}\n`);
          };
          hubRef.send({
            type: "hub.challenge",
            challenge,
            hubId: "hub-uds-1",
            protocolVersion: HUB_PROTOCOL_VERSION,
          });
        },
        data(_socket, chunk) {
          const lines = new TextDecoder().decode(chunk).split("\n").filter(Boolean);
          for (const line of lines) {
            const frame = parseHubWireFrame(line);
            if (!frame) continue;
            hubReceived.push(frame);
            if (frame.type === "mgr.hello") {
              const verdict = verifyManagerHello(
                {
                  challenge,
                  managerId: frame.managerId,
                  epoch: frame.epoch,
                  ts: frame.ts,
                  kid: frame.kid,
                  sig: frame.sig,
                },
                keys.publicKeys(),
              );
              expect(verdict).toEqual({ ok: true });
              // Reconcile an already-online node on hello_ack.
              hubRef.send?.({
                type: "hub.hello_ack",
                accepted: true,
                hubId: "hub-uds-1",
                protocolVersion: HUB_PROTOCOL_VERSION,
                onlineNodes: [
                  {
                    nodeId: paired.nodeId,
                    connectedAt: Date.now() - 5_000,
                    rttMs: 12,
                    hello: {
                      type: "node.hello",
                      protocolVersion: NODE_PROTOCOL_VERSION,
                      nodeId: paired.nodeId,
                      name: "Remote Mac",
                      hostname: "mac.local",
                      os: "darwin",
                      arch: "arm64",
                      version: "0.2.0",
                      capabilities: ["acp", "pty"],
                      harnesses: [],
                      roots: ["/Users/me/code"],
                      maxConcurrentRuns: 4,
                    },
                  },
                ],
                activePtySessions: [],
              });
              managerConnected.resolve();
            } else if (frame.type === "mgr.node_frame" && frame.frame.type === "acp.spawn") {
              acpFrameReceived.resolve(frame);
            } else if (frame.type === "mgr.http_res") {
              httpResReceived.resolve(frame);
            } else if (frame.type === "mgr.node_auth_res") {
              authResReceived.resolve(frame);
            }
          }
        },
      },
    });

    const client = startManagerHubClient({
      socketPath: sockPath,
      keyPair: keys.activeKeyPair(),
      nodeSvc,
      nodeGateway,
      handleHttpRequest: async (req) => {
        const u = new URL(req.url);
        return Response.json({ handled: u.pathname });
      },
      reconnectBaseMs: 50,
    });

    try {
      await managerConnected.promise;
      await new Promise((r) => setTimeout(r, 30));

      expect(client.isConnected()).toBe(true);
      expect(client.hubId()).toBe("hub-uds-1");
      // Node reconciled from hub.hello_ack must immediately be online in NodeGateway.
      expect(nodeGateway.isNodeOnline(paired.nodeId)).toBe(true);

      // 1. Spawning ACP through NodeGateway sends a validly signed acp.spawn over Hub.
      const transport = nodeGateway.spawnAcp(paired.nodeId, {
        harnessKey: "oma",
        argv: ["oma", "--mode", "acp"],
        cwd: "/Users/me/code",
      });
      const forwardedAcp = await acpFrameReceived.promise;
      expect(forwardedAcp.nodeId).toBe(paired.nodeId);
      if (forwardedAcp.frame.type === "acp.spawn") {
        expect(
          verifyNodeFrame(forwardedAcp.frame, {
            expectedNodeId: paired.nodeId,
            pubKeys: keys.publicKeys(),
          }),
        ).toEqual({ ok: true });
      }
      transport.kill();

      // 2. Hub forwards a node auth request -> Manager validates against SQLite nodeSvc.
      hubRef.send?.({
        type: "hub.node_auth_req",
        reqId: "auth-1",
        nodeId: paired.nodeId,
        token: paired.nodeToken,
      });
      const authRes = await authResReceived.promise;
      expect(authRes.accepted).toBe(true);

      // 3. Hub tunnels an HTTP request -> Manager runs handleHttpRequest and replies mgr.http_res.
      hubRef.send?.({
        type: "hub.http_req",
        reqId: "http-1",
        method: "GET",
        path: "/api/nodes",
        headers: {},
      });
      const httpRes = await httpResReceived.promise;
      expect(httpRes.status).toBe(200);
      expect(JSON.parse(httpRes.body)).toEqual({ handled: "/api/nodes" });
    } finally {
      client.stop();
      nodeGateway.dispose();
      udsServer.stop(true);
    }
  });

  test("bridges /ws/ahp frames bidirectionally over /ws/manager and closes on invalid ticket", async () => {
    const dir = makeTempDir();
    const sockPath = join(dir, "ahp-manager.sock");
    const keys = loadOrCreateManagerKeys(dir);
    const db = openDb(":memory:");
    const nodeSvc = createNodeService(db, { managerPubKeys: () => keys.publicKeys() });
    const nodeGateway = createNodeGateway(nodeSvc, { managerKeyPair: keys.activeKeyPair() });

    const managerConnected = Promise.withResolvers<void>();
    const ahpOut = Promise.withResolvers<Extract<HubWireFrame, { type: "mgr.ahp_frame" }>>();
    const ahpClosed = Promise.withResolvers<Extract<HubWireFrame, { type: "mgr.ahp_close" }>>();
    const hubRef: { send: ((f: HubWireFrame) => void) | null } = { send: null };
    const challenge = "ahp-test-challenge";

    const udsServer = Bun.listen({
      unix: sockPath,
      socket: {
        open(socket) {
          hubRef.send = (f) => {
            socket.write(`${serializeHubWireFrame(f)}\n`);
          };
          hubRef.send({
            type: "hub.challenge",
            challenge,
            hubId: "hub-ahp",
            protocolVersion: HUB_PROTOCOL_VERSION,
          });
        },
        data(_socket, chunk) {
          for (const line of new TextDecoder().decode(chunk).split("\n").filter(Boolean)) {
            const frame = parseHubWireFrame(line);
            if (!frame) continue;
            if (frame.type === "mgr.hello") {
              hubRef.send?.({
                type: "hub.hello_ack",
                accepted: true,
                hubId: "hub-ahp",
                protocolVersion: HUB_PROTOCOL_VERSION,
                onlineNodes: [],
                activePtySessions: [],
              });
              managerConnected.resolve();
            } else if (frame.type === "mgr.ahp_frame") {
              ahpOut.resolve(frame);
            } else if (frame.type === "mgr.ahp_close") {
              ahpClosed.resolve(frame);
            }
          }
        },
      },
    });

    const closedIds: string[] = [];
    const client = startManagerHubClient({
      socketPath: sockPath,
      keyPair: keys.activeKeyPair(),
      nodeSvc,
      nodeGateway,
      openAhpTunnel: (query, send) => {
        const ticket = new URLSearchParams(query.replace(/^\?/, "")).get("ticket");
        if (ticket !== "good-ticket") return null;
        return {
          handle(raw) {
            send(JSON.stringify({ echo: JSON.parse(raw) }));
          },
          close() {
            closedIds.push("closed");
          },
        };
      },
      reconnectBaseMs: 50,
    });

    try {
      await managerConnected.promise;
      await new Promise((r) => setTimeout(r, 30));

      // Bad ticket closes immediately with 4001.
      hubRef.send?.({ type: "hub.ahp_open", connId: "c-bad", query: "?ticket=wrong", headers: {} });
      const badClose = await ahpClosed.promise;
      expect(badClose.connId).toBe("c-bad");
      expect(badClose.code).toBe(4001);

      // Good ticket accepts frames and relays outbound AHP messages.
      hubRef.send?.({
        type: "hub.ahp_open",
        connId: "c-good",
        query: "?ticket=good-ticket",
        headers: {},
      });
      hubRef.send?.({
        type: "hub.ahp_frame",
        connId: "c-good",
        data: JSON.stringify({ op: "subscribe" }),
      });
      const reply = await ahpOut.promise;
      expect(reply.connId).toBe("c-good");
      expect(JSON.parse(reply.data)).toEqual({ echo: { op: "subscribe" } });

      hubRef.send?.({ type: "hub.ahp_close", connId: "c-good" });
      await new Promise((r) => setTimeout(r, 30));
      expect(closedIds).toEqual(["closed"]);
    } finally {
      client.stop();
      nodeGateway.dispose();
      udsServer.stop(true);
    }
  });
});
