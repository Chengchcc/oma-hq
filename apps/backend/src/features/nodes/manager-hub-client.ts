import { existsSync } from "node:fs";
import { hostname } from "node:os";
import {
  type Ed25519KeyPair,
  HUB_PROTOCOL_VERSION,
  type HubWireFrame,
  NODE_DEFAULT_HEARTBEAT_MS,
  NODE_DEFAULT_METRICS_MS,
  NODE_DEFAULT_PONG_TIMEOUT_MS,
  type NodeWireFrame,
  parseHubWireFrame,
  parseNodeWireFrame,
  serializeHubWireFrame,
  serializeNodeWireFrame,
} from "@chengchenccc/message";
import { signManagerHello } from "@chengchenccc/message/node";
import type { NodeGateway, NodeSocketLike } from "./gateway.js";
import type { NodeService } from "./service.js";

/** ADR 0090 D4: Outbound control-plane client from Manager (`apps/backend`)
 *  to standalone `oma hub` over either local UDS (`~/.oma/hub/manager.sock`)
 *  or WSS (`wss://<hub>/ws/manager`, NAT-traversing).
 *
 *  Bridges remote Nodes held by Hub into Manager's `NodeGateway` as virtual
 *  `NodeSocketLike` instances so signing, `rpc.resume`, metrics, ACP/PTY relay,
 *  and MCP reverse tunneling work identically in embedded and 3-process modes. */

export interface ManagerHubClientOptions {
  /** Either `ws(s)://<hub>/ws/manager` or a local Unix socket path (takes precedence if `socketPath` set). */
  hubWsUrl?: string;
  socketPath?: string;
  managerId?: string;
  keyPair: Pick<Ed25519KeyPair, "kid" | "privKey">;
  nodeSvc: NodeService;
  nodeGateway: NodeGateway;
  /** Optional local Elysia/Fetch handler for tunneled `/api/*` requests when Manager is behind NAT. */
  handleHttpRequest?: (req: Request) => Promise<Response> | Response;
  /** ADR 0090 Phase 3: open an AHP live stream bridged over `/ws/manager` (`hub.ahp_*`). */
  openAhpTunnel?: (
    query: string,
    send: (frame: string) => void,
  ) => { handle(frame: string): void; close(): void } | null;
  onStatusChange?: (connected: boolean, hubId?: string, detail?: string) => void;
  reconnectBaseMs?: number;
}

export interface ManagerHubClient {
  isConnected(): boolean;
  hubId(): string | null;
  stop(): void;
}

interface TransportHandle {
  send(raw: string): void;
  close(): void;
}

export function startManagerHubClient(opts: ManagerHubClientOptions): ManagerHubClient {
  const managerId = opts.managerId?.trim() || `mgr_${hostname()}`;
  const reconnectBaseMs = opts.reconnectBaseMs ?? 1_000;

  let stopped = false;
  let connected = false;
  let currentHubId: string | null = null;
  let epoch = Date.now();
  let backoffMs = reconnectBaseMs;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let transport: TransportHandle | null = null;

  /** Virtual `NodeSocketLike` per node currently attached via Hub. */
  const virtualSockets = new Map<string, NodeSocketLike>();
  const activeHttpStreams = new Map<string, AbortController>();
  const ahpTunnels = new Map<string, { handle(frame: string): void; close(): void }>();

  const sendFrame = (frame: HubWireFrame): boolean => {
    if (!transport) return false;
    try {
      transport.send(serializeHubWireFrame(frame));
      return true;
    } catch {
      return false;
    }
  };

  const attachVirtualNode = (
    nodeId: string,
    hello?: Extract<NodeWireFrame, { type: "node.hello" }>,
  ): void => {
    const existing = virtualSockets.get(nodeId);
    if (existing) {
      opts.nodeGateway.handleSocketClose(nodeId, existing, "replaced via hub");
    }
    const vSock: NodeSocketLike = {
      send(raw: string) {
        const parsed = parseNodeWireFrame(raw);
        if (!parsed) return;
        // Hub handles node.ping/node.pong and initial node.hello_ack locally.
        if (parsed.type === "node.ping" || parsed.type === "node.hello_ack") return;
        sendFrame({ type: "mgr.node_frame", nodeId, frame: parsed });
      },
      close(code = 4002, reason = "closed by manager") {
        sendFrame({ type: "mgr.node_disconnect", nodeId, code, reason });
      },
    };
    virtualSockets.set(nodeId, vSock);
    opts.nodeGateway.handleSocketOpen(nodeId, vSock);
    if (hello) {
      opts.nodeGateway.handleSocketMessage(nodeId, serializeNodeWireFrame(hello));
    }
  };

  const detachVirtualNode = (nodeId: string, reason?: string): void => {
    const vSock = virtualSockets.get(nodeId);
    if (!vSock) return;
    virtualSockets.delete(nodeId);
    opts.nodeGateway.handleSocketClose(nodeId, vSock, reason);
  };

  const detachAllVirtualNodes = (reason: string): void => {
    for (const [nodeId, vSock] of [...virtualSockets.entries()]) {
      virtualSockets.delete(nodeId);
      opts.nodeGateway.handleSocketClose(nodeId, vSock, reason);
    }
  };

  const handleHubFrame = (frame: HubWireFrame): void => {
    switch (frame.type) {
      case "hub.challenge": {
        epoch = Math.max(epoch + 1, Date.now());
        const signed = signManagerHello(
          { challenge: frame.challenge, managerId, epoch },
          opts.keyPair,
        );
        sendFrame({
          type: "mgr.hello",
          protocolVersion: HUB_PROTOCOL_VERSION,
          managerId,
          epoch,
          ts: signed.ts,
          kid: signed.kid,
          sig: signed.sig,
        });
        return;
      }
      case "hub.hello_ack": {
        if (!frame.accepted) {
          opts.onStatusChange?.(false, undefined, frame.reason || "rejected by hub");
          transport?.close();
          return;
        }
        connected = true;
        currentHubId = frame.hubId;
        backoffMs = reconnectBaseMs;
        // Reconcile every node that stayed online on Hub across Manager restarts.
        for (const snap of frame.onlineNodes) {
          attachVirtualNode(snap.nodeId, snap.hello);
        }
        opts.onStatusChange?.(true, frame.hubId, `reconciled ${frame.onlineNodes.length} node(s)`);
        return;
      }
      case "hub.ping": {
        sendFrame({ type: "mgr.pong", seq: frame.seq, ts: Date.now() });
        return;
      }
      case "hub.node_auth_req": {
        const authed = opts.nodeSvc.authenticateNode(frame.nodeId, frame.token);
        if (!authed) {
          sendFrame({
            type: "mgr.node_auth_res",
            reqId: frame.reqId,
            accepted: false,
            reason: "unauthorized node",
          });
          return;
        }
        if (frame.hello) {
          opts.nodeSvc.markOnline(frame.nodeId, {
            name: frame.hello.name,
            hostname: frame.hello.hostname,
            os: frame.hello.os,
            arch: frame.hello.arch,
            version: frame.hello.version,
            capabilities: frame.hello.capabilities,
            harnesses: frame.hello.harnesses,
            roots: frame.hello.roots,
            maxConcurrentRuns: frame.hello.maxConcurrentRuns,
          });
        }
        sendFrame({
          type: "mgr.node_auth_res",
          reqId: frame.reqId,
          accepted: true,
          heartbeatMs: NODE_DEFAULT_HEARTBEAT_MS,
          pongTimeoutMs: NODE_DEFAULT_PONG_TIMEOUT_MS,
          metricsMs: NODE_DEFAULT_METRICS_MS,
        });
        // Pre-attach virtual socket so Manager is immediately ready for node frames.
        attachVirtualNode(frame.nodeId, frame.hello);
        return;
      }
      case "hub.node_online": {
        if (!virtualSockets.has(frame.nodeId)) {
          attachVirtualNode(frame.nodeId);
        }
        return;
      }
      case "hub.node_offline": {
        detachVirtualNode(frame.nodeId, frame.reason || "hub reported offline");
        return;
      }
      case "hub.node_frame": {
        if (!virtualSockets.has(frame.nodeId)) {
          attachVirtualNode(frame.nodeId);
        }
        opts.nodeGateway.handleSocketMessage(frame.nodeId, serializeNodeWireFrame(frame.frame));
        return;
      }
      case "hub.http_cancel": {
        const ctrl = activeHttpStreams.get(frame.reqId);
        if (ctrl) {
          activeHttpStreams.delete(frame.reqId);
          ctrl.abort();
        }
        return;
      }
      case "hub.http_req": {
        if (!opts.handleHttpRequest) {
          sendFrame({
            type: "mgr.http_res",
            reqId: frame.reqId,
            status: 501,
            headers: { "content-type": "text/plain" },
            body: "Manager HTTP tunnel handler is not configured",
          });
          return;
        }
        const ctrl = new AbortController();
        activeHttpStreams.set(frame.reqId, ctrl);
        void (async () => {
          try {
            const url = `http://manager.local${frame.path.startsWith("/") ? frame.path : `/${frame.path}`}`;
            const req = new Request(url, {
              method: frame.method,
              headers: frame.headers,
              ...(frame.body !== undefined && frame.method !== "GET" && frame.method !== "HEAD"
                ? { body: frame.body }
                : {}),
            });
            const res = await opts.handleHttpRequest!(req);
            const resHeaders: Record<string, string> = {};
            res.headers.forEach((v, k) => {
              if (k.toLowerCase() !== "transfer-encoding") resHeaders[k] = v;
            });
            const isSse = (res.headers.get("content-type") ?? "")
              .toLowerCase()
              .includes("text/event-stream");
            if (isSse && res.body) {
              sendFrame({
                type: "mgr.http_chunk",
                reqId: frame.reqId,
                status: res.status,
                headers: resHeaders,
              });
              const reader = res.body.getReader();
              const decoder = new TextDecoder();
              try {
                while (!ctrl.signal.aborted) {
                  const { value, done } = await reader.read();
                  if (done) break;
                  const text = decoder.decode(value, { stream: true });
                  if (text) sendFrame({ type: "mgr.http_chunk", reqId: frame.reqId, chunk: text });
                }
                const tail = decoder.decode();
                if (tail) sendFrame({ type: "mgr.http_chunk", reqId: frame.reqId, chunk: tail });
                sendFrame({ type: "mgr.http_chunk", reqId: frame.reqId, done: true });
              } finally {
                reader.releaseLock();
              }
            } else {
              const resBody = await res.text();
              sendFrame({
                type: "mgr.http_res",
                reqId: frame.reqId,
                status: res.status,
                headers: resHeaders,
                body: resBody,
              });
            }
          } catch (err) {
            sendFrame({
              type: "mgr.http_res",
              reqId: frame.reqId,
              status: 500,
              headers: { "content-type": "text/plain" },
              body: err instanceof Error ? err.message : String(err),
            });
          } finally {
            activeHttpStreams.delete(frame.reqId);
          }
        })();
        return;
      }
      case "hub.ahp_open": {
        if (!opts.openAhpTunnel) {
          sendFrame({
            type: "mgr.ahp_close",
            connId: frame.connId,
            code: 4001,
            reason: "AHP tunnel not configured",
          });
          return;
        }
        const conn = opts.openAhpTunnel(frame.query, (data) => {
          sendFrame({ type: "mgr.ahp_frame", connId: frame.connId, data });
        });
        if (!conn) {
          sendFrame({
            type: "mgr.ahp_close",
            connId: frame.connId,
            code: 4001,
            reason: "invalid ticket",
          });
          return;
        }
        ahpTunnels.set(frame.connId, conn);
        return;
      }
      case "hub.ahp_frame": {
        ahpTunnels.get(frame.connId)?.handle(frame.data);
        return;
      }
      case "hub.ahp_close": {
        const conn = ahpTunnels.get(frame.connId);
        if (conn) {
          ahpTunnels.delete(frame.connId);
          conn.close();
        }
        return;
      }
      default:
        return;
    }
  };

  const scheduleReconnect = () => {
    if (stopped || retryTimer) return;
    const delay = backoffMs;
    backoffMs = Math.min(30_000, backoffMs * 2);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
    retryTimer.unref?.();
  };

  const handleDisconnect = (reason: string) => {
    const wasConnected = connected;
    connected = false;
    transport = null;
    for (const [id, conn] of ahpTunnels) {
      ahpTunnels.delete(id);
      conn.close();
    }
    detachAllVirtualNodes(reason);
    if (wasConnected) opts.onStatusChange?.(false, currentHubId ?? undefined, reason);
    scheduleReconnect();
  };

  const connect = () => {
    if (stopped) return;
    if (opts.socketPath) {
      if (!existsSync(opts.socketPath)) {
        scheduleReconnect();
        return;
      }
      let buf = "";
      const decoder = new TextDecoder();
      Bun.connect({
        unix: opts.socketPath,
        socket: {
          open(socket) {
            if (stopped) {
              socket.end();
              return;
            }
            transport = {
              send: (d) => {
                socket.write(`${d}\n`);
              },
              close: () => {
                socket.end();
              },
            };
          },
          data(_socket, chunk) {
            buf += decoder.decode(chunk, { stream: true });
            let nl = buf.indexOf("\n");
            while (nl >= 0) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              const parsed = line ? parseHubWireFrame(line) : null;
              if (parsed) handleHubFrame(parsed);
              nl = buf.indexOf("\n");
            }
          },
          close() {
            handleDisconnect("hub_uds_closed");
          },
          error() {
            handleDisconnect("hub_uds_error");
          },
        },
      }).catch(() => {
        scheduleReconnect();
      });
      return;
    }

    if (!opts.hubWsUrl) return;
    const ws = new WebSocket(opts.hubWsUrl);
    transport = {
      send: (d) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(d);
      },
      close: () => {
        try {
          ws.close(1000, "manager stop");
        } catch {
          // ignore
        }
      },
    };
    ws.onmessage = (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
      const parsed = parseHubWireFrame(raw);
      if (parsed) handleHubFrame(parsed);
    };
    ws.onclose = (ev) => {
      handleDisconnect(`hub_ws_closed (${ev.code})`);
    };
    ws.onerror = () => {
      // onclose handles reconnect
    };
  };

  connect();

  return {
    isConnected: () => connected,
    hubId: () => currentHubId,
    stop() {
      stopped = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      for (const ctrl of activeHttpStreams.values()) ctrl.abort();
      activeHttpStreams.clear();
      for (const [id, conn] of ahpTunnels) {
        ahpTunnels.delete(id);
        conn.close();
      }
      detachAllVirtualNodes("manager stopping");
      transport?.close();
      transport = null;
      connected = false;
    },
  };
}
