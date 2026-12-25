import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import {
  type Ed25519PublicKeyEntry,
  HUB_PROTOCOL_VERSION,
  type HubWireFrame,
  NODE_DEFAULT_HEARTBEAT_MS,
  NODE_DEFAULT_METRICS_MS,
  NODE_DEFAULT_PONG_TIMEOUT_MS,
  NODE_PROTOCOL_VERSION,
  type NodeOnlineSnapshot,
  type NodeWireFrame,
  type PtyBindingSummary,
  parseHubWireFrame,
  parseNodeWireFrame,
  serializeHubWireFrame,
  serializeNodeWireFrame,
} from "@chengchenccc/message";
import { verifyHubTicket, verifyManagerHello } from "@chengchenccc/message/node";

/** ADR 0090: Standalone Zero-DB Hub server (`oma hub`).
 *
 *  Holds all external long-lived connections (`/ws/node`, `/ws/coding/:id`,
 *  `/ws/ahp`, `/api/*`) plus the outbound Manager control link (`/ws/manager`
 *  or local UDS). Carries zero SQLite, zero LLM keys, zero subprocesses, and
 *  only Manager Ed25519 public keys (verify-only, cannot mint tickets or sign
 *  executable Node commands). */

export interface HubServerOptions {
  hubId?: string;
  host?: string;
  port?: number;
  /** Optional local UDS socket path for same-box Manager control connections. */
  managerSocketPath?: string;
  /** Optional PID file path written when started. */
  pidPath?: string;
  /** Ed25519 public keys allowed to authenticate Manager and sign Hub tickets. */
  managerPubKeys: readonly Ed25519PublicKeyEntry[];
  /** Optional same-box/VPC HTTP upstream for `/api/*` fast-path proxy. */
  managerHttpUpstream?: string;
  heartbeatIntervalMs?: number;
  pongTimeoutMs?: number;
  metricsIntervalMs?: number;
  /** Bounded per-node frame buffer while Manager is restarting (bytes, default 1 MiB). */
  maxBufferBytesPerNode?: number;
  /** Max single wire frame size enforced at the Hub edge (bytes, default 256 KiB). */
  maxFrameBytes?: number;
}

interface RawSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

interface LiveManagerConn {
  id: string;
  managerId: string;
  epoch: number;
  socket: RawSocketLike;
  connectedAt: number;
  lastPingSeq: number;
  lastPingSentAt: number | null;
  lastPongAt: number;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
}

interface PendingManagerAuth {
  challenge: string;
  socket: RawSocketLike;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingNodeConn {
  connId: string;
  nodeId: string;
  token: string;
  socket: RawSocketLike;
  connectedAt: number;
  hello?: Extract<NodeWireFrame, { type: "node.hello" }>;
}

interface LiveHubNode {
  connId: string;
  nodeId: string;
  socket: RawSocketLike;
  connectedAt: number;
  authenticated: boolean;
  token: string;
  hello?: Extract<NodeWireFrame, { type: "node.hello" }>;
  lastPingSeq: number;
  lastPingSentAt: number | null;
  lastPongAt: number;
  rttMs: number | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
}

interface SplicedPtyClient {
  clientId: string;
  terminalId: string;
  nodeId: string;
  sessionId: string;
  socket: RawSocketLike;
}

interface PendingNodeAuth {
  reqId: string;
  connId: string;
  nodeId: string;
  socket: RawSocketLike;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingHttpTunnel {
  resolve: (res: Response) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveHttpStream {
  enqueue: (bytes: Uint8Array) => void;
  close: () => void;
  error: (err: Error) => void;
}

interface PendingSplice {
  transferId: string;
  fromNodeId: string;
  toNodeId: string;
  readKey: string;
  writeKey: string;
  signedWriteInitFrame: Extract<NodeWireFrame, { type: "artifact.put" }>;
  expectedSha256?: string;
  timer: ReturnType<typeof setTimeout>;
}

type WsRoleData =
  | { role: "manager"; connId: string }
  | { role: "node"; connId: string; nodeId: string; token: string }
  | { role: "pty"; clientId: string; terminalId: string; nodeId: string; sessionId: string }
  | { role: "ahp"; connId: string; query: string; headers: Record<string, string> };

const DEFAULT_MAX_BUFFER_BYTES = 1024 * 1024;
const GLOBAL_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const BUFFER_TTL_MS = 30_000;
const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;

export class HubServer {
  readonly hubId: string;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly managerSocketPath?: string;
  private readonly pidPath?: string;
  private readonly managerPubKeys: readonly Ed25519PublicKeyEntry[];
  private readonly managerHttpUpstream?: string;
  private readonly heartbeatIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly metricsIntervalMs: number;
  private readonly maxBufferBytesPerNode: number;
  private readonly maxFrameBytes: number;

  private server: ReturnType<typeof Bun.serve<WsRoleData>> | null = null;
  private udsServer: ReturnType<typeof Bun.listen> | null = null;

  private manager: LiveManagerConn | null = null;
  private readonly pendingManagers = new Map<string, PendingManagerAuth>();
  private readonly pendingNodes = new Map<string, PendingNodeConn>();
  private readonly nodes = new Map<string, LiveHubNode>();
  private readonly pendingNodeAuths = new Map<string, PendingNodeAuth>();
  private readonly ptyClients = new Map<string, SplicedPtyClient>();
  private readonly ahpClients = new Map<string, RawSocketLike>();
  private readonly pendingHttp = new Map<string, PendingHttpTunnel>();
  private readonly activeHttpStreams = new Map<string, ActiveHttpStream>();
  private readonly pendingSplices = new Map<string, PendingSplice>();
  private readonly spliceByReadKey = new Map<string, PendingSplice>();
  private readonly spliceByWriteKey = new Map<string, PendingSplice>();
  private readonly managerRestartBuffer = new Map<
    string,
    { bytes: number; frames: Array<{ ts: number; size: number; frame: NodeWireFrame }> }
  >();
  private totalRestartBufferBytes = 0;
  private readonly encoder = new TextEncoder();

  constructor(opts: HubServerOptions) {
    this.hubId = opts.hubId?.trim() || hostname();
    this.host = opts.host ?? "127.0.0.1";
    this.requestedPort = opts.port ?? 0;
    this.managerSocketPath = opts.managerSocketPath;
    this.pidPath = opts.pidPath;
    this.managerPubKeys = opts.managerPubKeys;
    this.managerHttpUpstream = opts.managerHttpUpstream?.trim().replace(/\/+$/, "") || undefined;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? NODE_DEFAULT_HEARTBEAT_MS;
    this.pongTimeoutMs = opts.pongTimeoutMs ?? NODE_DEFAULT_PONG_TIMEOUT_MS;
    this.metricsIntervalMs = opts.metricsIntervalMs ?? NODE_DEFAULT_METRICS_MS;
    this.maxBufferBytesPerNode = opts.maxBufferBytesPerNode ?? DEFAULT_MAX_BUFFER_BYTES;
    this.maxFrameBytes = opts.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  }

  get port(): number {
    return this.server?.port ?? this.requestedPort;
  }

  get url(): string {
    return `http://${this.host}:${this.port}`;
  }

  get wsUrl(): string {
    return `ws://${this.host}:${this.port}`;
  }

  isManagerConnected(): boolean {
    return this.manager !== null;
  }

  getHealthSnapshot() {
    let onlineNodes = 0;
    for (const n of this.nodes.values()) {
      if (n.authenticated) onlineNodes += 1;
    }
    return {
      status: "ok" as const,
      hubId: this.hubId,
      managerConnected: this.manager !== null,
      managerId: this.manager?.managerId ?? null,
      onlineNodes,
      activePtyClients: this.ptyClients.size,
      activeAhpClients: this.ahpClients.size,
    };
  }

  start(): void {
    if (this.server) return;

    this.server = Bun.serve<WsRoleData>({
      hostname: this.host,
      port: this.requestedPort,
      fetch: (req, server) => this.handleHttpFetch(req, server),
      websocket: {
        open: (ws) => this.handleWsOpen(ws),
        message: (ws, message) => this.handleWsMessage(ws, message),
        close: (ws, code, reason) => this.handleWsClose(ws, code, reason),
      },
    });

    if (this.managerSocketPath) {
      mkdirSync(dirname(this.managerSocketPath), { recursive: true, mode: 0o700 });
      if (existsSync(this.managerSocketPath)) {
        rmSync(this.managerSocketPath, { force: true });
      }
      const buffers = new WeakMap<object, string>();
      const connIds = new WeakMap<object, string>();
      const decoder = new TextDecoder();

      this.udsServer = Bun.listen({
        unix: this.managerSocketPath,
        socket: {
          open: (socket) => {
            const connId = `uds_mgr_${randomUUID().slice(0, 8)}`;
            buffers.set(socket, "");
            connIds.set(socket, connId);
            const sockLike: RawSocketLike = {
              send: (data) => {
                socket.write(`${data}\n`);
              },
              close: () => {
                socket.end();
              },
            };
            this.onManagerSocketOpen(connId, sockLike);
          },
          data: (socket, chunk) => {
            const connId = connIds.get(socket);
            if (!connId) return;
            let buf = (buffers.get(socket) ?? "") + decoder.decode(chunk, { stream: true });
            let nl = buf.indexOf("\n");
            while (nl >= 0) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (line) this.onManagerRawMessage(connId, line);
              nl = buf.indexOf("\n");
            }
            buffers.set(socket, buf);
          },
          close: (socket) => {
            const connId = connIds.get(socket);
            if (connId) this.onManagerSocketClose(connId);
            connIds.delete(socket);
            buffers.delete(socket);
          },
          error: (socket) => {
            const connId = connIds.get(socket);
            if (connId) this.onManagerSocketClose(connId);
            connIds.delete(socket);
            buffers.delete(socket);
          },
        },
      });
    }

    if (this.pidPath) {
      mkdirSync(dirname(this.pidPath), { recursive: true, mode: 0o700 });
      writeFileSync(this.pidPath, `${process.pid}\n`, { mode: 0o600 });
    }
  }

  stop(): void {
    for (const n of this.nodes.values()) {
      if (n.heartbeatTimer) clearInterval(n.heartbeatTimer);
      try {
        n.socket.close(1001, "hub shutting down");
      } catch {
        // ignore
      }
    }
    this.nodes.clear();

    for (const p of this.pendingManagers.values()) {
      clearTimeout(p.timer);
      try {
        p.socket.close(1001, "hub shutting down");
      } catch {
        // ignore
      }
    }
    this.pendingManagers.clear();
    for (const p of this.pendingNodes.values()) {
      try {
        p.socket.close(1001, "hub shutting down");
      } catch {
        // ignore
      }
    }
    this.pendingNodes.clear();

    for (const p of this.pendingNodeAuths.values()) {
      clearTimeout(p.timer);
    }
    this.pendingNodeAuths.clear();

    for (const c of this.ptyClients.values()) {
      try {
        c.socket.close(1001, "hub shutting down");
      } catch {
        // ignore
      }
    }
    this.ptyClients.clear();

    for (const s of this.ahpClients.values()) {
      try {
        s.close(1001, "hub shutting down");
      } catch {
        // ignore
      }
    }
    this.ahpClients.clear();

    for (const [id, p] of this.pendingHttp) {
      clearTimeout(p.timer);
      p.reject(new Error("Hub stopped"));
      this.pendingHttp.delete(id);
    }

    for (const s of this.pendingSplices.values()) {
      clearTimeout(s.timer);
    }
    this.pendingSplices.clear();
    this.spliceByReadKey.clear();
    this.spliceByWriteKey.clear();

    if (this.manager) {
      if (this.manager.heartbeatTimer) {
        clearInterval(this.manager.heartbeatTimer);
        this.manager.heartbeatTimer = null;
      }
      try {
        this.manager.socket.close(1001, "hub shutting down");
      } catch {
        // ignore
      }
      this.manager = null;
    }

    if (this.udsServer) {
      this.udsServer.stop(true);
      this.udsServer = null;
    }
    if (this.managerSocketPath && existsSync(this.managerSocketPath)) {
      rmSync(this.managerSocketPath, { force: true });
    }
    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }
    if (this.pidPath && existsSync(this.pidPath)) {
      rmSync(this.pidPath, { force: true });
    }
  }

  // ── HTTP & WS routing ──────────────────────────────────────────────────

  private async handleHttpFetch(
    req: Request,
    server: ReturnType<typeof Bun.serve<WsRoleData>>,
  ): Promise<Response | undefined> {
    const url = new URL(req.url);

    if (url.pathname === "/health" && req.method === "GET") {
      return Response.json(this.getHealthSnapshot());
    }

    // 1. Manager control-plane WS
    if (url.pathname === "/ws/manager") {
      const ok = server.upgrade(req, {
        data: { role: "manager", connId: `ws_mgr_${randomUUID().slice(0, 8)}` },
      });
      return ok ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
    }

    // 2. Node reverse WS
    if (url.pathname === "/ws/node") {
      const nodeId = url.searchParams.get("nodeId")?.trim() ?? "";
      const token = url.searchParams.get("token")?.trim() ?? "";
      if (!nodeId || !token) {
        return new Response("Missing nodeId or token", { status: 400 });
      }
      const ok = server.upgrade(req, {
        data: { role: "node", connId: `nconn_${randomUUID().slice(0, 8)}`, nodeId, token },
      });
      return ok ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
    }

    // 3. Browser PTY splice WS (verified locally via Manager Ed25519 public keys)
    const codingMatch = /^\/ws\/coding\/([^/]+)$/.exec(url.pathname);
    if (codingMatch?.[1]) {
      const terminalId = decodeURIComponent(codingMatch[1]);
      const ticket = url.searchParams.get("ticket")?.trim() ?? "";
      const verified = verifyHubTicket(ticket, this.managerPubKeys);
      if (!verified.ok) {
        return new Response(`Unauthorized PTY ticket: ${verified.reason}`, { status: 401 });
      }
      if (verified.payload.kind !== "pty") {
        return new Response("Invalid ticket kind", { status: 403 });
      }
      if (verified.payload.terminalId && verified.payload.terminalId !== terminalId) {
        return new Response("Ticket terminalId mismatch", { status: 403 });
      }
      const node = this.nodes.get(verified.payload.nodeId);
      if (!node?.authenticated) {
        return new Response(`Target node "${verified.payload.nodeId}" is offline`, { status: 503 });
      }
      const sessionId = verified.payload.sessionId ?? terminalId;
      const ok = server.upgrade(req, {
        data: {
          role: "pty",
          clientId: `ptyc_${randomUUID().slice(0, 8)}`,
          terminalId,
          nodeId: verified.payload.nodeId,
          sessionId,
        },
      });
      return ok ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
    }

    // 4. AHP live WS (tunneled to Manager)
    if (url.pathname === "/ws/ahp") {
      if (!this.manager) {
        return new Response("Manager offline", { status: 503, headers: { "retry-after": "2" } });
      }
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        if (k.toLowerCase() !== "host" && k.toLowerCase() !== "upgrade") headers[k] = v;
      });
      const ok = server.upgrade(req, {
        data: {
          role: "ahp",
          connId: `ahp_${randomUUID().slice(0, 8)}`,
          query: url.search,
          headers,
        },
      });
      return ok ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
    }

    // 5. All other HTTP routes (`/api/*`, etc.) -> Manager
    return this.forwardHttpToManager(req, url);
  }

  private async forwardHttpToManager(req: Request, url: URL): Promise<Response> {
    if (this.managerHttpUpstream) {
      try {
        const headers = new Headers(req.headers);
        headers.delete("host");
        const body =
          req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
        const upstreamRes = await fetch(`${this.managerHttpUpstream}${url.pathname}${url.search}`, {
          method: req.method,
          headers,
          redirect: "manual",
          ...(body !== undefined ? { body } : {}),
        });
        return new Response(upstreamRes.body, {
          status: upstreamRes.status,
          headers: upstreamRes.headers,
        });
      } catch {
        return new Response("Manager upstream unavailable", {
          status: 503,
          headers: { "retry-after": "2" },
        });
      }
    }

    if (!this.manager) {
      return new Response("Manager is temporarily offline", {
        status: 503,
        headers: { "retry-after": "2", "content-type": "text/plain" },
      });
    }

    const reqId = `http_${randomUUID().slice(0, 12)}`;
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      if (k.toLowerCase() !== "host") headers[k] = v;
    });
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.text();

    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingHttp.delete(reqId);
        reject(new Error("Manager HTTP tunnel timed out"));
      }, 30_000);
      timer.unref?.();
      this.pendingHttp.set(reqId, { resolve, reject, timer });
      const ok = this.sendToManager({
        type: "hub.http_req",
        reqId,
        method: req.method,
        path: `${url.pathname}${url.search}`,
        headers,
        ...(body !== undefined ? { body } : {}),
      });
      if (!ok) {
        clearTimeout(timer);
        this.pendingHttp.delete(reqId);
        resolve(
          new Response("Manager disconnected", {
            status: 503,
            headers: { "retry-after": "2" },
          }),
        );
      }
    }).catch(
      (err) =>
        new Response(err instanceof Error ? err.message : String(err), {
          status: 502,
          headers: { "content-type": "text/plain" },
        }),
    );
  }

  // ── WebSocket lifecycle dispatch ───────────────────────────────────────

  private handleWsOpen(ws: Bun.ServerWebSocket<WsRoleData>): void {
    const data = ws.data;
    const sockLike: RawSocketLike = {
      send: (d) => ws.send(d),
      close: (code, reason) => ws.close(code, reason),
    };

    if (data.role === "manager") {
      this.onManagerSocketOpen(data.connId, sockLike);
      return;
    }

    if (data.role === "node") {
      this.onNodeSocketOpen(data.connId, data.nodeId, data.token, sockLike);
      return;
    }

    if (data.role === "pty") {
      const client: SplicedPtyClient = {
        clientId: data.clientId,
        terminalId: data.terminalId,
        nodeId: data.nodeId,
        sessionId: data.sessionId,
        socket: sockLike,
      };
      this.ptyClients.set(data.clientId, client);
      // Immediately ask the target Node to replay from its 1 MiB SpoolBuffer.
      this.sendToNode(data.nodeId, { type: "pty.attach", sessionId: data.sessionId, lastSeq: 0 });
      return;
    }

    if (data.role === "ahp") {
      this.ahpClients.set(data.connId, sockLike);
      this.sendToManager({
        type: "hub.ahp_open",
        connId: data.connId,
        query: data.query,
        headers: data.headers,
      });
    }
  }

  private handleWsMessage(ws: Bun.ServerWebSocket<WsRoleData>, message: string | Buffer): void {
    const raw = typeof message === "string" ? message : message.toString("utf8");
    const data = ws.data;

    if (data.role === "manager") {
      this.onManagerRawMessage(data.connId, raw);
      return;
    }

    if (data.role === "node") {
      if (Buffer.byteLength(raw, "utf8") > this.maxFrameBytes) {
        try {
          ws.send(
            serializeNodeWireFrame({
              type: "node.error",
              code: "FRAME_TOO_LARGE",
              message: `Frame exceeds ${this.maxFrameBytes} bytes limit`,
            }),
          );
        } catch {
          // ignore
        }
        return;
      }
      this.onNodeRawMessage(data.connId, data.nodeId, raw);
      return;
    }

    if (data.role === "pty") {
      this.onPtyClientMessage(data, raw);
      return;
    }

    if (data.role === "ahp") {
      this.sendToManager({ type: "hub.ahp_frame", connId: data.connId, data: raw });
    }
  }

  private handleWsClose(ws: Bun.ServerWebSocket<WsRoleData>, code: number, reason: string): void {
    const data = ws.data;
    if (data.role === "manager") {
      this.onManagerSocketClose(data.connId);
      return;
    }
    if (data.role === "node") {
      this.onNodeSocketClose(data.connId, data.nodeId, reason || `code ${code}`);
      return;
    }
    if (data.role === "pty") {
      this.ptyClients.delete(data.clientId);
      return;
    }
    if (data.role === "ahp") {
      this.ahpClients.delete(data.connId);
      this.sendToManager({ type: "hub.ahp_close", connId: data.connId, code, reason });
    }
  }

  // ── Manager control channel ────────────────────────────────────────────

  private sendToManager(frame: HubWireFrame): boolean {
    if (!this.manager) return false;
    try {
      this.manager.socket.send(serializeHubWireFrame(frame));
      return true;
    } catch {
      return false;
    }
  }

  private onManagerSocketOpen(connId: string, socket: RawSocketLike): void {
    const challenge = randomBytes(32).toString("base64url");
    const timer = setTimeout(() => {
      const p = this.pendingManagers.get(connId);
      if (!p) return;
      this.pendingManagers.delete(connId);
      try {
        p.socket.close(4001, "manager auth timeout");
      } catch {
        // ignore
      }
    }, 15_000);
    timer.unref?.();
    this.pendingManagers.set(connId, { challenge, socket, timer });
    socket.send(
      serializeHubWireFrame({
        type: "hub.challenge",
        challenge,
        hubId: this.hubId,
        protocolVersion: HUB_PROTOCOL_VERSION,
      }),
    );
  }

  private onManagerRawMessage(connId: string, raw: string): void {
    const frame = parseHubWireFrame(raw);
    if (!frame) return;

    const pending = this.pendingManagers.get(connId);
    if (pending) {
      if (frame.type !== "mgr.hello") return;
      if (frame.protocolVersion !== HUB_PROTOCOL_VERSION) {
        clearTimeout(pending.timer);
        pending.socket.send(
          serializeHubWireFrame({
            type: "hub.hello_ack",
            accepted: false,
            hubId: this.hubId,
            protocolVersion: HUB_PROTOCOL_VERSION,
            onlineNodes: [],
            activePtySessions: [],
            reason: `Protocol mismatch (${frame.protocolVersion} != ${HUB_PROTOCOL_VERSION})`,
          }),
        );
        pending.socket.close(4001, "protocol mismatch");
        this.pendingManagers.delete(connId);
        return;
      }
      const verdict = verifyManagerHello(
        {
          challenge: pending.challenge,
          managerId: frame.managerId,
          epoch: frame.epoch,
          ts: frame.ts,
          kid: frame.kid,
          sig: frame.sig,
        },
        this.managerPubKeys,
      );
      if (!verdict.ok) {
        clearTimeout(pending.timer);
        pending.socket.send(
          serializeHubWireFrame({
            type: "hub.hello_ack",
            accepted: false,
            hubId: this.hubId,
            protocolVersion: HUB_PROTOCOL_VERSION,
            onlineNodes: [],
            activePtySessions: [],
            reason: verdict.reason,
          }),
        );
        pending.socket.close(4001, verdict.reason);
        this.pendingManagers.delete(connId);
        return;
      }
      clearTimeout(pending.timer);
      this.pendingManagers.delete(connId);

      // Replace previous Manager connection if any.
      if (this.manager && this.manager.id !== connId) {
        if (this.manager.heartbeatTimer) {
          clearInterval(this.manager.heartbeatTimer);
          this.manager.heartbeatTimer = null;
        }
        try {
          this.manager.socket.close(4000, "replaced by newer manager");
        } catch {
          // ignore
        }
      }
      const now = Date.now();
      const liveManager: LiveManagerConn = {
        id: connId,
        managerId: frame.managerId,
        epoch: frame.epoch,
        socket: pending.socket,
        connectedAt: now,
        lastPingSeq: 0,
        lastPingSentAt: null,
        lastPongAt: now,
        heartbeatTimer: null,
      };
      this.manager = liveManager;
      this.startManagerHeartbeat(liveManager);

      // Send current online snapshots so Manager can reconcile without killing Nodes or PTYs.
      const onlineNodes: NodeOnlineSnapshot[] = [];
      for (const n of this.nodes.values()) {
        if (!n.authenticated) continue;
        onlineNodes.push({
          nodeId: n.nodeId,
          connectedAt: n.connectedAt,
          rttMs: n.rttMs,
          ...(n.hello ? { hello: n.hello } : {}),
        });
      }
      const bindingMap = new Map<string, PtyBindingSummary>();
      for (const c of this.ptyClients.values()) {
        const key = `${c.nodeId}:${c.sessionId}`;
        const existing = bindingMap.get(key);
        if (existing) {
          existing.attachedClients += 1;
        } else {
          bindingMap.set(key, {
            terminalId: c.terminalId,
            nodeId: c.nodeId,
            sessionId: c.sessionId,
            attachedClients: 1,
          });
        }
      }

      this.sendToManager({
        type: "hub.hello_ack",
        accepted: true,
        hubId: this.hubId,
        protocolVersion: HUB_PROTOCOL_VERSION,
        onlineNodes,
        activePtySessions: [...bindingMap.values()],
      });

      // Flush bounded frames buffered during Manager restart (dropping expired TTL entries).
      const cutoff = Date.now() - BUFFER_TTL_MS;
      for (const [nodeId, entry] of this.managerRestartBuffer) {
        for (const item of entry.frames) {
          if (item.ts >= cutoff) {
            this.sendToManager({ type: "hub.node_frame", nodeId, frame: item.frame });
          }
        }
      }
      this.managerRestartBuffer.clear();
      this.totalRestartBufferBytes = 0;
      return;
    }

    if (!this.manager || this.manager.id !== connId) return;

    switch (frame.type) {
      case "mgr.pong": {
        if (this.manager.lastPingSentAt !== null && frame.seq === this.manager.lastPingSeq) {
          this.manager.lastPongAt = Date.now();
        }
        return;
      }
      case "mgr.node_auth_res": {
        const auth = this.pendingNodeAuths.get(frame.reqId);
        if (!auth) return;
        clearTimeout(auth.timer);
        this.pendingNodeAuths.delete(frame.reqId);
        const pendingNode = this.pendingNodes.get(auth.connId);
        if (!pendingNode || pendingNode.socket !== auth.socket) return;
        this.pendingNodes.delete(auth.connId);

        if (!frame.accepted) {
          try {
            pendingNode.socket.send(
              serializeNodeWireFrame({
                type: "node.hello_ack",
                accepted: false,
                protocolVersion: NODE_PROTOCOL_VERSION,
                reason: frame.reason || "unauthorized node",
                heartbeatMs: this.heartbeatIntervalMs,
                pongTimeoutMs: this.pongTimeoutMs,
                metricsMs: this.metricsIntervalMs,
              }),
            );
            pendingNode.socket.close(4001, frame.reason || "unauthorized node");
          } catch {
            // ignore
          }
          return;
        }

        // Only replace an existing authenticated node AFTER the new connection passes auth.
        const prev = this.nodes.get(auth.nodeId);
        if (prev && prev.connId !== pendingNode.connId) {
          this.cleanupNode(auth.nodeId, prev.connId);
          try {
            prev.socket.close(4000, "replaced by newer connection");
          } catch {
            // ignore
          }
        }

        const liveNode: LiveHubNode = {
          connId: pendingNode.connId,
          nodeId: pendingNode.nodeId,
          socket: pendingNode.socket,
          connectedAt: pendingNode.connectedAt,
          authenticated: true,
          token: pendingNode.token,
          hello: pendingNode.hello,
          lastPingSeq: 0,
          lastPingSentAt: null,
          lastPongAt: Date.now(),
          rttMs: null,
          heartbeatTimer: null,
        };
        this.nodes.set(auth.nodeId, liveNode);

        const hb = frame.heartbeatMs ?? this.heartbeatIntervalMs;
        const pt = frame.pongTimeoutMs ?? this.pongTimeoutMs;
        const mt = frame.metricsMs ?? this.metricsIntervalMs;
        this.startNodeHeartbeat(liveNode, hb, pt);
        this.sendToNode(auth.nodeId, {
          type: "node.hello_ack",
          accepted: true,
          protocolVersion: NODE_PROTOCOL_VERSION,
          heartbeatMs: hb,
          pongTimeoutMs: pt,
          metricsMs: mt,
        });
        this.sendToManager({
          type: "hub.node_online",
          nodeId: auth.nodeId,
          connectedAt: liveNode.connectedAt,
        });
        return;
      }
      case "mgr.node_frame": {
        this.sendToNode(frame.nodeId, frame.frame);
        return;
      }
      case "mgr.node_disconnect": {
        const node = this.nodes.get(frame.nodeId);
        if (!node) return;
        this.cleanupNode(frame.nodeId);
        try {
          node.socket.close(frame.code, frame.reason);
        } catch {
          // ignore
        }
        return;
      }
      case "mgr.http_res": {
        const p = this.pendingHttp.get(frame.reqId);
        if (p) {
          clearTimeout(p.timer);
          this.pendingHttp.delete(frame.reqId);
          p.resolve(new Response(frame.body, { status: frame.status, headers: frame.headers }));
        }
        return;
      }
      case "mgr.http_chunk": {
        const pending = this.pendingHttp.get(frame.reqId);
        if (pending && frame.status !== undefined) {
          clearTimeout(pending.timer);
          this.pendingHttp.delete(frame.reqId);
          const reqId = frame.reqId;
          const stream = new ReadableStream<Uint8Array>({
            start: (controller) => {
              this.activeHttpStreams.set(reqId, {
                enqueue: (bytes) => {
                  try {
                    controller.enqueue(bytes);
                  } catch {
                    // ignore
                  }
                },
                close: () => {
                  try {
                    controller.close();
                  } catch {
                    // ignore
                  }
                },
                error: (err) => {
                  try {
                    controller.error(err);
                  } catch {
                    // ignore
                  }
                },
              });
            },
            cancel: () => {
              this.activeHttpStreams.delete(reqId);
              this.sendToManager({ type: "hub.http_cancel", reqId });
            },
          });
          pending.resolve(new Response(stream, { status: frame.status, headers: frame.headers }));
          return;
        }
        const active = this.activeHttpStreams.get(frame.reqId);
        if (!active) return;
        if (frame.chunk) active.enqueue(this.encoder.encode(frame.chunk));
        if (frame.error) {
          this.activeHttpStreams.delete(frame.reqId);
          active.error(new Error(frame.error));
        } else if (frame.done) {
          this.activeHttpStreams.delete(frame.reqId);
          active.close();
        }
        return;
      }
      case "mgr.ahp_frame": {
        this.ahpClients.get(frame.connId)?.send(frame.data);
        return;
      }
      case "mgr.ahp_close": {
        const s = this.ahpClients.get(frame.connId);
        this.ahpClients.delete(frame.connId);
        s?.close(frame.code, frame.reason);
        return;
      }
      case "mgr.splice_transfer": {
        this.startSpliceTransfer(frame);
        return;
      }
      default:
        return;
    }
  }

  /** ADR 0090 Phase 4: splice an artifact directly `Node A -> Hub -> Node B` in memory so
   *  file bytes never transit the Manager control channel. Both ends verify Manager's Ed25519
   *  signatures, and Node B verifies `sha256` against the signed digest. */
  private startSpliceTransfer(frame: Extract<HubWireFrame, { type: "mgr.splice_transfer" }>): void {
    const fail = (error: string) => {
      this.sendToManager({
        type: "hub.splice_done",
        transferId: frame.transferId,
        ok: false,
        bytes: 0,
        error,
      });
    };
    const fromNode = this.nodes.get(frame.fromNodeId);
    if (!fromNode?.authenticated) {
      fail(`Source node "${frame.fromNodeId}" is offline`);
      return;
    }
    const toNode = this.nodes.get(frame.toNodeId);
    if (!toNode?.authenticated) {
      fail(`Target node "${frame.toNodeId}" is offline`);
      return;
    }
    if (
      frame.signedReadFrame.type !== "artifact.get" ||
      frame.signedWriteInitFrame.type !== "artifact.put"
    ) {
      fail("mgr.splice_transfer requires artifact.get read frame and artifact.put write frame");
      return;
    }
    const readKey = `${frame.fromNodeId}:${frame.signedReadFrame.reqId}`;
    const writeKey = `${frame.toNodeId}:${frame.signedWriteInitFrame.reqId}`;
    const timer = setTimeout(() => {
      this.finishSplice(frame.transferId, {
        ok: false,
        bytes: 0,
        error: "Hub splice transfer timed out",
      });
    }, 60_000);
    timer.unref?.();

    const splice: PendingSplice = {
      transferId: frame.transferId,
      fromNodeId: frame.fromNodeId,
      toNodeId: frame.toNodeId,
      readKey,
      writeKey,
      signedWriteInitFrame: frame.signedWriteInitFrame,
      expectedSha256: frame.expectedSha256,
      timer,
    };
    this.pendingSplices.set(frame.transferId, splice);
    this.spliceByReadKey.set(readKey, splice);
    this.spliceByWriteKey.set(writeKey, splice);

    if (!this.sendToNode(frame.fromNodeId, frame.signedReadFrame)) {
      this.finishSplice(frame.transferId, {
        ok: false,
        bytes: 0,
        error: `Failed to dispatch read frame to source node "${frame.fromNodeId}"`,
      });
    }
  }

  private finishSplice(
    transferId: string,
    result: { ok: boolean; bytes: number; sha256?: string; error?: string },
  ): void {
    const splice = this.pendingSplices.get(transferId);
    if (!splice) return;
    clearTimeout(splice.timer);
    this.pendingSplices.delete(transferId);
    this.spliceByReadKey.delete(splice.readKey);
    this.spliceByWriteKey.delete(splice.writeKey);
    this.sendToManager({
      type: "hub.splice_done",
      transferId,
      ok: result.ok,
      bytes: result.bytes,
      ...(result.sha256 ? { sha256: result.sha256 } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
  }

  private startManagerHeartbeat(conn: LiveManagerConn): void {
    if (conn.heartbeatTimer) clearInterval(conn.heartbeatTimer);
    conn.lastPongAt = Date.now();
    conn.heartbeatTimer = setInterval(() => {
      if (this.manager?.id !== conn.id) {
        if (conn.heartbeatTimer) clearInterval(conn.heartbeatTimer);
        conn.heartbeatTimer = null;
        return;
      }
      const now = Date.now();
      if (conn.lastPingSentAt !== null && now - conn.lastPongAt > this.pongTimeoutMs) {
        const sock = conn.socket;
        this.onManagerSocketClose(conn.id);
        try {
          sock.close(4008, "manager pong timeout");
        } catch {
          // ignore
        }
        return;
      }
      conn.lastPingSeq += 1;
      conn.lastPingSentAt = now;
      this.sendToManager({ type: "hub.ping", seq: conn.lastPingSeq, ts: now });
    }, this.heartbeatIntervalMs);
    conn.heartbeatTimer.unref?.();
  }

  private onManagerSocketClose(connId: string): void {
    const pending = this.pendingManagers.get(connId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingManagers.delete(connId);
    }
    if (this.manager?.id === connId) {
      if (this.manager.heartbeatTimer) {
        clearInterval(this.manager.heartbeatTimer);
        this.manager.heartbeatTimer = null;
      }
      this.manager = null;
      // Fail pending in-flight HTTP requests & SSE streams immediately so callers can retry.
      for (const [reqId, p] of this.pendingHttp) {
        clearTimeout(p.timer);
        this.pendingHttp.delete(reqId);
        p.resolve(
          new Response("Manager disconnected", {
            status: 503,
            headers: { "retry-after": "2" },
          }),
        );
      }
      for (const [reqId, s] of this.activeHttpStreams) {
        this.activeHttpStreams.delete(reqId);
        s.error(new Error("Manager disconnected"));
      }
      for (const [ahpId, s] of this.ahpClients) {
        this.ahpClients.delete(ahpId);
        try {
          s.close(1013, "manager restarting");
        } catch {
          // ignore
        }
      }
      // NOTE: Deliberately do NOT disconnect Nodes or spliced PTY clients!
      // Manager restarts cleanly while Node WS and PTY streams remain alive.
    }
  }

  // ── Node connections & Hub-side PTY splicing ───────────────────────────

  private sendToNode(nodeId: string, frame: NodeWireFrame): boolean {
    const node = this.nodes.get(nodeId);
    if (!node) return false;
    try {
      node.socket.send(serializeNodeWireFrame(frame));
      return true;
    } catch {
      return false;
    }
  }

  private onNodeSocketOpen(
    connId: string,
    nodeId: string,
    token: string,
    socket: RawSocketLike,
  ): void {
    if (!this.manager) {
      socket.close(1013, "manager unavailable");
      return;
    }
    // Keep unauthenticated sockets isolated in pendingNodes so an unauthenticated client
    // cannot evict an online node by guessing its nodeId.
    this.pendingNodes.set(connId, {
      connId,
      nodeId,
      token,
      socket,
      connectedAt: Date.now(),
    });
  }

  private startNodeHeartbeat(node: LiveHubNode, hbMs: number, pongTimeoutMs: number): void {
    if (node.heartbeatTimer) clearInterval(node.heartbeatTimer);
    node.lastPongAt = Date.now();
    node.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      if (node.lastPingSentAt !== null && now - node.lastPongAt > pongTimeoutMs) {
        const sock = node.socket;
        this.onNodeSocketClose(node.connId, node.nodeId, "pong timeout");
        try {
          sock.close(4008, "pong timeout");
        } catch {
          // ignore
        }
        return;
      }
      node.lastPingSeq += 1;
      node.lastPingSentAt = now;
      this.sendToNode(node.nodeId, { type: "node.ping", seq: node.lastPingSeq, ts: now });
    }, hbMs);
    node.heartbeatTimer.unref?.();
  }

  private onNodeRawMessage(connId: string, nodeId: string, raw: string): void {
    const frame = parseNodeWireFrame(raw);
    if (!frame) return;

    const pending = this.pendingNodes.get(connId);
    if (pending) {
      if (frame.type !== "node.hello") return;
      if (frame.protocolVersion !== NODE_PROTOCOL_VERSION) {
        try {
          pending.socket.send(
            serializeNodeWireFrame({
              type: "node.hello_ack",
              accepted: false,
              protocolVersion: NODE_PROTOCOL_VERSION,
              reason: `Incompatible protocolVersion ${frame.protocolVersion}`,
              heartbeatMs: this.heartbeatIntervalMs,
              pongTimeoutMs: this.pongTimeoutMs,
              metricsMs: this.metricsIntervalMs,
            }),
          );
          pending.socket.close(4001, "protocol mismatch");
        } catch {
          // ignore
        }
        this.pendingNodes.delete(connId);
        return;
      }
      pending.hello = frame;
      const reqId = `nauth_${randomUUID().slice(0, 10)}`;
      const timer = setTimeout(() => {
        this.pendingNodeAuths.delete(reqId);
        const stillPending = this.pendingNodes.get(connId);
        if (stillPending && stillPending.socket === pending.socket) {
          this.pendingNodes.delete(connId);
          try {
            stillPending.socket.close(1013, "manager auth timeout");
          } catch {
            // ignore
          }
        }
      }, 10_000);
      timer.unref?.();
      this.pendingNodeAuths.set(reqId, { reqId, connId, nodeId, socket: pending.socket, timer });
      this.sendToManager({
        type: "hub.node_auth_req",
        reqId,
        nodeId,
        token: pending.token,
        hello: frame,
      });
      return;
    }

    const node = this.nodes.get(nodeId);
    if (!node || node.connId !== connId || !node.authenticated) return;

    // Handle pong locally in Hub.
    if (frame.type === "node.pong") {
      if (node.lastPingSentAt !== null && frame.seq === node.lastPingSeq) {
        const now = Date.now();
        node.rttMs = Math.max(0, now - node.lastPingSentAt);
        node.lastPongAt = now;
      }
      return;
    }

    // Intercept Hub-spliced artifact transfer responses so file bytes never hit Manager.
    if (frame.type === "artifact.get_res") {
      const splice = this.spliceByReadKey.get(`${nodeId}:${frame.reqId}`);
      if (splice) {
        if (!frame.ok || typeof frame.contentBase64 !== "string") {
          this.finishSplice(splice.transferId, {
            ok: false,
            bytes: 0,
            error: frame.error || "Source node failed to read artifact",
          });
          return;
        }
        if (
          splice.expectedSha256 &&
          (!frame.sha256 || frame.sha256.toLowerCase() !== splice.expectedSha256.toLowerCase())
        ) {
          this.finishSplice(splice.transferId, {
            ok: false,
            bytes: 0,
            error: `Source artifact sha256 mismatch (expected ${splice.expectedSha256}, got ${frame.sha256 ?? "missing"})`,
          });
          return;
        }
        this.sendToManager({
          type: "hub.splice_progress",
          transferId: splice.transferId,
          bytes: frame.bytes ?? 0,
        });
        // Preserve signedWriteInitFrame intact — only attach contentBase64 (excluded from Ed25519
        // preimage when signedWriteInitFrame.sha256 is set; Node B verifies sha256(bytes)).
        const writeFrame: Extract<NodeWireFrame, { type: "artifact.put" }> = {
          ...splice.signedWriteInitFrame,
          contentBase64: frame.contentBase64,
        };
        if (!this.sendToNode(splice.toNodeId, writeFrame)) {
          this.finishSplice(splice.transferId, {
            ok: false,
            bytes: 0,
            error: `Target node "${splice.toNodeId}" disconnected during splice`,
          });
        }
        return;
      }
    } else if (frame.type === "artifact.put_res") {
      const splice = this.spliceByWriteKey.get(`${nodeId}:${frame.reqId}`);
      if (splice) {
        this.finishSplice(splice.transferId, {
          ok: frame.ok,
          bytes: frame.bytes ?? 0,
          sha256: frame.sha256,
          error: frame.error,
        });
        return;
      }
    }

    // Direct Hub-memory PTY splice: push PTY output straight to attached browser clients
    // without bouncing through Manager (survives Manager restarts!). Emits both Coding Web
    // `{ t: "o" | "s" }` keys and legacy `{ type: "data" | "exit" }` keys for full compatibility.
    if (frame.type === "pty.data") {
      for (const c of this.ptyClients.values()) {
        if (c.nodeId === nodeId && c.sessionId === frame.sessionId) {
          try {
            c.socket.send(
              JSON.stringify({
                t: "o",
                d: frame.data,
                type: "data",
                data: frame.data,
                seq: frame.seq,
              }),
            );
          } catch {
            // ignore
          }
        }
      }
    } else if (frame.type === "pty.opened" && frame.snapshot) {
      for (const c of this.ptyClients.values()) {
        if (c.nodeId === nodeId && c.sessionId === frame.sessionId) {
          try {
            c.socket.send(
              JSON.stringify({
                t: "o",
                d: frame.snapshot,
                type: "data",
                data: frame.snapshot,
                seq: frame.seq,
              }),
            );
          } catch {
            // ignore
          }
        }
      }
    } else if (frame.type === "pty.exit") {
      for (const c of this.ptyClients.values()) {
        if (c.nodeId === nodeId && c.sessionId === frame.sessionId) {
          try {
            c.socket.send(
              JSON.stringify({
                t: "s",
                status: "exited",
                exitCode: frame.code,
                type: "exit",
                code: frame.code,
                signal: frame.signal,
              }),
            );
          } catch {
            // ignore
          }
        }
      }
    }

    // Forward to Manager (or buffer boundedly while Manager is restarting).
    if (this.manager) {
      this.sendToManager({ type: "hub.node_frame", nodeId, frame });
    } else if (frame.type === "acp.stdout" || frame.type === "acp.exit") {
      this.bufferForManagerRestart(nodeId, frame);
    }
  }

  private bufferForManagerRestart(nodeId: string, frame: NodeWireFrame): void {
    const now = Date.now();
    const size = Buffer.byteLength(serializeNodeWireFrame(frame), "utf8");
    const entry = this.managerRestartBuffer.get(nodeId) ?? { bytes: 0, frames: [] };
    if (
      entry.bytes + size > this.maxBufferBytesPerNode ||
      this.totalRestartBufferBytes + size > GLOBAL_MAX_BUFFER_BYTES
    ) {
      return;
    }
    entry.bytes += size;
    this.totalRestartBufferBytes += size;
    entry.frames.push({ ts: now, size, frame });
    this.managerRestartBuffer.set(nodeId, entry);
  }

  private onPtyClientMessage(client: Extract<WsRoleData, { role: "pty" }>, raw: string): void {
    try {
      const parsed = JSON.parse(raw) as {
        t?: string;
        d?: string;
        type?: string;
        data?: string;
        cols?: number;
        rows?: number;
      };
      if (
        (parsed.type === "resize" || parsed.t === "r") &&
        typeof parsed.cols === "number" &&
        typeof parsed.rows === "number"
      ) {
        this.sendToNode(client.nodeId, {
          type: "pty.resize",
          sessionId: client.sessionId,
          cols: Math.min(500, Math.max(2, Math.floor(parsed.cols))),
          rows: Math.min(300, Math.max(2, Math.floor(parsed.rows))),
        });
        return;
      }
      if (parsed.t === "i" && typeof parsed.d === "string") {
        this.sendToNode(client.nodeId, {
          type: "pty.data",
          sessionId: client.sessionId,
          data: parsed.d,
        });
        return;
      }
      if (parsed.type === "input" && typeof parsed.data === "string") {
        this.sendToNode(client.nodeId, {
          type: "pty.data",
          sessionId: client.sessionId,
          data: parsed.data,
        });
        return;
      }
    } catch {
      // treat raw non-JSON text as terminal keystrokes
    }
    this.sendToNode(client.nodeId, {
      type: "pty.data",
      sessionId: client.sessionId,
      data: raw,
    });
  }

  private cleanupNode(nodeId: string, expectedConnId?: string): void {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    if (expectedConnId && node.connId !== expectedConnId) return;
    if (node.heartbeatTimer) {
      clearInterval(node.heartbeatTimer);
      node.heartbeatTimer = null;
    }
    this.nodes.delete(nodeId);
  }

  private onNodeSocketClose(connId: string, nodeId: string, reason: string): void {
    if (this.pendingNodes.delete(connId)) {
      return;
    }
    const node = this.nodes.get(nodeId);
    if (!node || node.connId !== connId) return;
    const wasAuthed = node.authenticated;
    this.cleanupNode(nodeId, connId);
    if (wasAuthed) {
      // Abort any in-flight splice transfers touching this disconnected node.
      for (const s of [...this.pendingSplices.values()]) {
        if (s.fromNodeId === nodeId || s.toNodeId === nodeId) {
          this.finishSplice(s.transferId, {
            ok: false,
            bytes: 0,
            error: `Node "${nodeId}" disconnected during splice (${reason})`,
          });
        }
      }
      this.sendToManager({
        type: "hub.node_offline",
        nodeId,
        ts: Date.now(),
        reason,
      });
    }
  }
}
