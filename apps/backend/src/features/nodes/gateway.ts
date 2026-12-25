import { randomUUID } from "node:crypto";
import * as acp from "@agentclientprotocol/sdk";
import {
  type Ed25519KeyPair,
  NODE_DEFAULT_HEARTBEAT_MS,
  NODE_DEFAULT_METRICS_MS,
  NODE_DEFAULT_PONG_TIMEOUT_MS,
  NODE_PROTOCOL_VERSION,
  type NodeArtifactEntry,
  type NodeManagedProcessInfo,
  type NodeProblem,
  type NodeSysMetrics,
  type NodeWireFrame,
  parseNodeWireFrame,
  type SignableNodeFrame,
  type SkillSyncFile,
  serializeNodeWireFrame,
} from "@chengchenccc/message";
import { signNodeFrame } from "@chengchenccc/message/node";
import { AcpClientError, type AcpTransport } from "../agent-run/acp/transport.js";
import {
  LOCAL_NODE_ID,
  type NodeLinkEvent,
  type NodeLiveSnapshot,
  type NodeMetricsPoint,
  type NodeWithLive,
} from "./domain.js";
import { collectLocalHostMetrics, type NodeService } from "./service.js";

const METRICS_RING_MAX_POINTS = 24 * 60; // 24h at 1-minute resolution
const DEFAULT_HEARTBEAT_INTERVAL_MS = NODE_DEFAULT_HEARTBEAT_MS;
const DEFAULT_PONG_TIMEOUT_MS = NODE_DEFAULT_PONG_TIMEOUT_MS;
const DEFAULT_METRICS_INTERVAL_MS = NODE_DEFAULT_METRICS_MS;
const DEFAULT_RECONNECT_GRACE_MS = 90_000;

export interface NodeSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

interface ActiveAcpRelay {
  streamId: string;
  nodeId: string;
  lastStdoutSeq: number;
  pushStdout: (line: string) => void;
  resolveExit: (code: number | null) => void;
  closeStdout: () => void;
  exited: boolean;
}

export interface RemotePtyCallbacks {
  onOpened?: (info: { pid: number; seq: number; snapshot?: string }) => void;
  onData: (data: string, seq?: number) => void;
  onExit: (code: number | null, signal: string | null) => void;
}

export interface RemoteWorkspaceStatusResult {
  exists: boolean;
  isGitRepo: boolean;
  branch?: string;
  ahead?: number;
  behind?: number;
  dirtyFiles?: string[];
  error?: string;
}

export interface RemoteWorkspaceDiffResult {
  diff: string;
  truncated: boolean;
  error?: string;
}

export interface RemoteGitInspectResult {
  isGitRepo: boolean;
  branch?: string;
  dirtyFiles?: string[];
  diff?: string;
  truncated?: boolean;
  error?: string;
}

interface LiveNodeConnection {
  nodeId: string;
  socket: NodeSocketLike;
  connectedAt: number;
  lastPingSeq: number;
  lastPingSentAt: number | null;
  lastPongAt: number;
  rttMs: number | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
}

export interface NodeGateway {
  handleSocketOpen(nodeId: string, socket: NodeSocketLike): void;
  handleSocketMessage(nodeId: string, raw: string): void;
  handleSocketClose(nodeId: string, socket: NodeSocketLike, reason?: string): void;
  disconnectNode(nodeId: string, reason?: string, code?: number): void;
  isNodeOnline(nodeId: string): boolean;
  /** True only when an actual WS or UDS socket is attached for `nodeId` (including `"local"`). */
  hasLiveConnection(nodeId: string): boolean;
  getNodeLive(nodeId: string): NodeLiveSnapshot;
  listNodesWithLive(): NodeWithLive[];
  getMetricsHistory(nodeId: string): NodeMetricsPoint[];
  getFleetMetrics(): {
    onlineNodes: number;
    totalNodes: number;
    totalCpuCores: number;
    totalMemMb: number;
    usedMemMb: number;
    activeAcp: number;
    activePty: number;
    problems: Array<NodeProblem & { nodeId: string; nodeName: string }>;
    managedProcesses: Array<NodeManagedProcessInfo & { nodeId: string; nodeName: string }>;
    nodes: Array<{
      nodeId: string;
      name: string;
      kind: "local" | "remote";
      os: string;
      status: "online" | "offline";
      rttMs: number | null;
      metrics: NodeSysMetrics | null;
    }>;
  };
  onLinkEvent(listener: (ev: NodeLinkEvent) => void): () => void;
  spawnAcp(
    nodeId: string,
    opts: {
      harnessKey: string;
      argv: readonly string[];
      cwd: string;
      env?: Readonly<Record<string, string | undefined>>;
      label?: string;
      productToolsManifest?: readonly unknown[];
      /** ADR 0089 D3: node-scoped MCP servers materialized into remote `<cwd>/.mcp.json`. */
      mcpServers?: Readonly<Record<string, Record<string, unknown>>>;
    },
  ): AcpTransport;
  /** ADR 0089 D6: push one content-hashed skill bundle chunk to a remote Node. */
  syncSkillBundle(
    nodeId: string,
    input: {
      bundleId: string;
      contentHash: string;
      files: readonly SkillSyncFile[];
      reset?: boolean;
      commit?: boolean;
    },
    timeoutMs?: number,
  ): Promise<{ rootPath: string; skipped: boolean }>;
  openRemotePty(
    nodeId: string,
    opts: {
      sessionId: string;
      cwd: string;
      cols: number;
      rows: number;
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      title?: string;
    },
    callbacks: RemotePtyCallbacks,
  ): void;
  writeRemotePty(nodeId: string, sessionId: string, data: string): void;
  resizeRemotePty(nodeId: string, sessionId: string, cols: number, rows: number): void;
  killRemotePty(nodeId: string, sessionId: string): void;
  inspectRemoteGit(
    nodeId: string,
    cwd: string,
    timeoutMs?: number,
  ): Promise<RemoteGitInspectResult>;
  workspaceStatus(
    nodeId: string,
    cwd: string,
    baseRef?: string,
    timeoutMs?: number,
  ): Promise<RemoteWorkspaceStatusResult>;
  workspaceDiff(
    nodeId: string,
    cwd: string,
    baseRef?: string,
    timeoutMs?: number,
  ): Promise<RemoteWorkspaceDiffResult>;
  workspaceRemove(
    nodeId: string,
    cwd: string,
    timeoutMs?: number,
  ): Promise<{ removed: boolean; error?: string }>;
  artifactPut(
    nodeId: string,
    input: { path: string; contentBase64: string; sha256?: string; force?: boolean },
    timeoutMs?: number,
  ): Promise<{
    ok: boolean;
    path?: string;
    bytes?: number;
    sha256?: string;
    conflict?: boolean;
    error?: string;
  }>;
  artifactGet(
    nodeId: string,
    path: string,
    timeoutMs?: number,
  ): Promise<{
    ok: boolean;
    path?: string;
    contentBase64?: string;
    bytes?: number;
    sha256?: string;
    error?: string;
  }>;
  artifactList(
    nodeId: string,
    dir: string,
    timeoutMs?: number,
  ): Promise<{ ok: boolean; entries?: NodeArtifactEntry[]; error?: string }>;
  artifactDelete(
    nodeId: string,
    path: string,
    timeoutMs?: number,
  ): Promise<{ ok: boolean; deleted: boolean; error?: string }>;
  dispose(): void;
}

export interface NodeGatewayOptions {
  /** Local Hub product-tools MCP base URL (e.g. http://127.0.0.1:3005) tunneled to remote Nodes. */
  mcpUpstreamUrl?: string;
  /** ADR 0090 D2: Manager Ed25519 signing keypair for high-risk executable node frames. */
  managerKeyPair?: Pick<Ed25519KeyPair, "kid" | "privKey">;
  /** Override heartbeat interval (ms). Defaults to NODE_DEFAULT_HEARTBEAT_MS (15s). */
  heartbeatIntervalMs?: number;
  /** Override pong timeout (ms). Defaults to NODE_DEFAULT_PONG_TIMEOUT_MS (30s). */
  pongTimeoutMs?: number;
  /** Override metrics interval (ms). Defaults to NODE_DEFAULT_METRICS_MS (15s). */
  metricsIntervalMs?: number;
  /** Override reconnect grace window (ms) for active ACP relays. Defaults to 90s. */
  reconnectGraceMs?: number;
}

export function createNodeGateway(service: NodeService, opts?: NodeGatewayOptions): NodeGateway {
  const managerKeyPair = opts?.managerKeyPair;
  const maybeSign = <T extends SignableNodeFrame>(nodeId: string, frame: T): T =>
    managerKeyPair ? signNodeFrame(frame, { nodeId, keyPair: managerKeyPair }) : frame;
  const heartbeatIntervalMs = opts?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const pongTimeoutMs = opts?.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
  const metricsIntervalMs = opts?.metricsIntervalMs ?? DEFAULT_METRICS_INTERVAL_MS;
  const reconnectGraceMs = opts?.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS;
  const connections = new Map<string, LiveNodeConnection>();
  const latestMetrics = new Map<string, NodeSysMetrics>();
  const metricsHistory = new Map<string, NodeMetricsPoint[]>();
  const acpRelays = new Map<string, ActiveAcpRelay>();
  const activeMcpStreams = new Map<string, AbortController>();
  const ptyCallbacks = new Map<string, RemotePtyCallbacks>();
  const linkListeners = new Set<(ev: NodeLinkEvent) => void>();
  const graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingGitInspects = new Map<
    string,
    {
      nodeId: string;
      resolve: (res: RemoteGitInspectResult) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const pendingSkillSyncs = new Map<
    string,
    {
      nodeId: string;
      resolve: (res: { rootPath: string; skipped: boolean }) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const pendingWorkspaceRpcs = new Map<
    string,
    {
      nodeId: string;
      resolve: (res: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  function emitLink(ev: NodeLinkEvent): void {
    for (const fn of linkListeners) {
      try {
        fn(ev);
      } catch {
        // ignore listener errors
      }
    }
  }

  function recordMetrics(nodeId: string, metrics: NodeSysMetrics): void {
    latestMetrics.set(nodeId, metrics);
    const history = metricsHistory.get(nodeId) ?? [];
    const last = history[history.length - 1];
    // Downsample to 1 point per minute in the 24h ring buffer.
    if (!last || metrics.ts - last.ts >= 55_000) {
      history.push({
        ts: metrics.ts,
        cpuPct: metrics.cpuPct,
        memPct: metrics.memPct,
        memUsedMb: metrics.memUsedMb,
        memTotalMb: metrics.memTotalMb,
        diskFreeGb: metrics.diskFreeGb,
        diskPct: metrics.diskPct,
        activeAcp: metrics.activeAcp,
        activePty: metrics.activePty,
      });
      if (history.length > METRICS_RING_MAX_POINTS) {
        history.splice(0, history.length - METRICS_RING_MAX_POINTS);
      }
      metricsHistory.set(nodeId, history);
    }
  }

  function sendFrame(nodeId: string, frame: NodeWireFrame): boolean {
    const conn = connections.get(nodeId);
    if (!conn) return false;
    try {
      conn.socket.send(serializeNodeWireFrame(frame));
      return true;
    } catch {
      return false;
    }
  }

  function handleSocketOpen(nodeId: string, socket: NodeSocketLike): void {
    const pendingGrace = graceTimers.get(nodeId);
    if (pendingGrace) {
      clearTimeout(pendingGrace);
      graceTimers.delete(nodeId);
    }
    const prev = connections.get(nodeId);
    if (prev && prev.socket !== socket) {
      clearInterval(prev.heartbeatTimer ?? undefined);
      try {
        prev.socket.close(4000, "replaced by newer connection");
      } catch {
        // ignore
      }
    }

    const now = Date.now();
    const conn: LiveNodeConnection = {
      nodeId,
      socket,
      connectedAt: now,
      lastPingSeq: 0,
      lastPingSentAt: null,
      lastPongAt: now,
      rttMs: null,
      heartbeatTimer: null,
    };
    conn.heartbeatTimer = setInterval(() => {
      const tickNow = Date.now();
      // ADR 0090 D5: close half-open links when matching pong stops arriving.
      if (conn.lastPingSentAt !== null && tickNow - conn.lastPongAt > pongTimeoutMs) {
        handleSocketClose(nodeId, socket, "pong timeout", false);
        try {
          socket.close(4008, "pong timeout");
        } catch {
          // ignore
        }
        return;
      }
      conn.lastPingSeq += 1;
      conn.lastPingSentAt = tickNow;
      sendFrame(nodeId, { type: "node.ping", seq: conn.lastPingSeq, ts: tickNow });
    }, heartbeatIntervalMs);
    conn.heartbeatTimer.unref?.();

    connections.set(nodeId, conn);
    emitLink({ nodeId, kind: "resumed", ts: Date.now() });
  }

  function handleSocketMessage(nodeId: string, raw: string): void {
    const frame = parseNodeWireFrame(raw);
    if (!frame) return;
    const conn = connections.get(nodeId);

    switch (frame.type) {
      case "node.hello": {
        if (frame.protocolVersion !== NODE_PROTOCOL_VERSION) {
          sendFrame(nodeId, {
            type: "node.hello_ack",
            accepted: false,
            protocolVersion: NODE_PROTOCOL_VERSION,
            reason: `Incompatible protocolVersion ${frame.protocolVersion} (hub expects ${NODE_PROTOCOL_VERSION})`,
            heartbeatMs: heartbeatIntervalMs,
            pongTimeoutMs,
            metricsMs: metricsIntervalMs,
          });
          disconnectNode(nodeId, "protocol mismatch");
          return;
        }
        service.markOnline(nodeId, {
          name: frame.name,
          hostname: frame.hostname,
          os: frame.os,
          arch: frame.arch,
          version: frame.version,
          capabilities: frame.capabilities,
          harnesses: frame.harnesses,
          roots: frame.roots,
          maxConcurrentRuns: frame.maxConcurrentRuns,
        });
        sendFrame(nodeId, {
          type: "node.hello_ack",
          accepted: true,
          protocolVersion: NODE_PROTOCOL_VERSION,
          heartbeatMs: heartbeatIntervalMs,
          pongTimeoutMs,
          metricsMs: metricsIntervalMs,
        });
        // ADR 0090 D5: replay missed ACP stdout lines after a transient reconnect.
        const activeStreams = [...acpRelays.values()]
          .filter((r) => r.nodeId === nodeId && !r.exited)
          .map((r) => ({ streamId: r.streamId, lastSeq: r.lastStdoutSeq }));
        if (activeStreams.length > 0) {
          sendFrame(nodeId, { type: "rpc.resume", streams: activeStreams });
        }
        return;
      }
      case "node.pong": {
        if (conn && conn.lastPingSentAt !== null && frame.seq === conn.lastPingSeq) {
          const pongNow = Date.now();
          conn.rttMs = Math.max(0, pongNow - conn.lastPingSentAt);
          conn.lastPongAt = pongNow;
        }
        service.touchLastSeen(nodeId);
        return;
      }
      case "node.metrics": {
        recordMetrics(nodeId, frame.metrics);
        service.touchLastSeen(nodeId);
        return;
      }
      case "mcp.http_cancel": {
        const ctrl = activeMcpStreams.get(frame.reqId);
        if (ctrl) {
          activeMcpStreams.delete(frame.reqId);
          ctrl.abort();
        }
        return;
      }
      case "mcp.http_req": {
        const upstreamBase = opts?.mcpUpstreamUrl?.trim();
        if (!upstreamBase) {
          sendFrame(nodeId, {
            type: "mcp.http_res",
            reqId: frame.reqId,
            status: 503,
            headers: { "content-type": "text/plain" },
            body: "Hub MCP upstream is not configured",
          });
          return;
        }
        const ctrl = new AbortController();
        activeMcpStreams.set(frame.reqId, ctrl);
        void (async () => {
          try {
            const upstreamOrigin = new URL(upstreamBase).origin;
            const targetUrl = new URL(
              frame.path.startsWith("/") ? frame.path : `/${frame.path}`,
              upstreamBase,
            );
            const allowedPath =
              targetUrl.pathname === "/sse" ||
              targetUrl.pathname === "/mcp" ||
              targetUrl.pathname === "/messages" ||
              targetUrl.pathname.startsWith("/messages/");
            if (targetUrl.origin !== upstreamOrigin || !allowedPath) {
              sendFrame(nodeId, {
                type: "mcp.http_res",
                reqId: frame.reqId,
                status: 403,
                headers: { "content-type": "text/plain" },
                body: "Forbidden MCP tunnel target",
              });
              return;
            }
            const res = await fetch(targetUrl.toString(), {
              method: frame.method,
              headers: frame.headers,
              redirect: "manual",
              signal: ctrl.signal,
              ...(frame.body !== undefined && frame.method !== "GET" && frame.method !== "HEAD"
                ? { body: frame.body }
                : {}),
            });
            const resHeaders: Record<string, string> = {};
            res.headers.forEach((v, k) => {
              if (k.toLowerCase() !== "transfer-encoding") resHeaders[k] = v;
            });
            const isSse = (res.headers.get("content-type") ?? "")
              .toLowerCase()
              .includes("text/event-stream");
            if (isSse && res.body) {
              sendFrame(nodeId, {
                type: "mcp.http_chunk",
                reqId: frame.reqId,
                status: res.status,
                headers: resHeaders,
              });
              const reader = res.body.getReader();
              const decoder = new TextDecoder();
              try {
                while (true) {
                  const { value, done } = await reader.read();
                  if (done) break;
                  const text = decoder.decode(value, { stream: true });
                  if (text) {
                    sendFrame(nodeId, {
                      type: "mcp.http_chunk",
                      reqId: frame.reqId,
                      chunk: text,
                    });
                  }
                }
                const tail = decoder.decode();
                if (tail) {
                  sendFrame(nodeId, { type: "mcp.http_chunk", reqId: frame.reqId, chunk: tail });
                }
                sendFrame(nodeId, { type: "mcp.http_chunk", reqId: frame.reqId, done: true });
              } finally {
                reader.releaseLock();
              }
            } else {
              const resBody = await res.text();
              sendFrame(nodeId, {
                type: "mcp.http_res",
                reqId: frame.reqId,
                status: res.status,
                headers: resHeaders,
                body: resBody,
              });
            }
          } catch (err) {
            if (!ctrl.signal.aborted) {
              sendFrame(nodeId, {
                type: "mcp.http_res",
                reqId: frame.reqId,
                status: 502,
                headers: { "content-type": "text/plain" },
                body: err instanceof Error ? err.message : String(err),
                error: err instanceof Error ? err.message : String(err),
              });
            }
          } finally {
            activeMcpStreams.delete(frame.reqId);
          }
        })();
        return;
      }
      case "acp.stdout": {
        const relay = acpRelays.get(frame.streamId);
        if (relay && !relay.exited) {
          if (typeof frame.seq === "number") {
            if (frame.seq <= relay.lastStdoutSeq) return;
            relay.lastStdoutSeq = frame.seq;
          }
          relay.pushStdout(frame.line);
        }
        return;
      }
      case "acp.exit": {
        const relay = acpRelays.get(frame.streamId);
        if (relay && !relay.exited) {
          relay.exited = true;
          acpRelays.delete(frame.streamId);
          relay.closeStdout();
          relay.resolveExit(frame.code);
        }
        return;
      }
      case "pty.opened": {
        ptyCallbacks.get(frame.sessionId)?.onOpened?.({
          pid: frame.pid,
          seq: frame.seq,
          snapshot: frame.snapshot,
        });
        return;
      }
      case "pty.data": {
        ptyCallbacks.get(frame.sessionId)?.onData(frame.data, frame.seq);
        return;
      }
      case "pty.exit": {
        const cb = ptyCallbacks.get(frame.sessionId);
        ptyCallbacks.delete(frame.sessionId);
        cb?.onExit(frame.code, frame.signal ?? null);
        return;
      }
      case "git.inspect_res": {
        const pending = pendingGitInspects.get(frame.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingGitInspects.delete(frame.reqId);
          pending.resolve({
            isGitRepo: frame.isGitRepo,
            branch: frame.branch,
            dirtyFiles: frame.dirtyFiles,
            diff: frame.diff,
            truncated: frame.truncated,
            error: frame.error,
          });
        }
        return;
      }
      case "skill.sync_res": {
        const pending = pendingSkillSyncs.get(frame.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingSkillSyncs.delete(frame.reqId);
          if (frame.error || !frame.rootPath) {
            pending.reject(new Error(frame.error || "skill.sync failed on remote node"));
          } else {
            pending.resolve({ rootPath: frame.rootPath, skipped: Boolean(frame.skipped) });
          }
        }
        return;
      }
      case "workspace.status_res": {
        const pending = pendingWorkspaceRpcs.get(frame.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingWorkspaceRpcs.delete(frame.reqId);
          pending.resolve({
            exists: frame.exists,
            isGitRepo: frame.isGitRepo,
            branch: frame.branch,
            ahead: frame.ahead,
            behind: frame.behind,
            dirtyFiles: frame.dirtyFiles,
            error: frame.error,
          } satisfies RemoteWorkspaceStatusResult);
        }
        return;
      }
      case "workspace.diff_res": {
        const pending = pendingWorkspaceRpcs.get(frame.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingWorkspaceRpcs.delete(frame.reqId);
          if (frame.error) {
            pending.reject(new Error(frame.error));
          } else {
            pending.resolve({
              diff: frame.diff ?? "",
              truncated: Boolean(frame.truncated),
            } satisfies RemoteWorkspaceDiffResult);
          }
        }
        return;
      }
      case "workspace.remove_res": {
        const pending = pendingWorkspaceRpcs.get(frame.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingWorkspaceRpcs.delete(frame.reqId);
          pending.resolve({ removed: frame.removed, error: frame.error });
        }
        return;
      }
      case "artifact.put_res": {
        const pending = pendingWorkspaceRpcs.get(frame.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingWorkspaceRpcs.delete(frame.reqId);
          pending.resolve({
            ok: frame.ok,
            path: frame.path,
            bytes: frame.bytes,
            sha256: frame.sha256,
            conflict: frame.conflict,
            error: frame.error,
          });
        }
        return;
      }
      case "artifact.get_res": {
        const pending = pendingWorkspaceRpcs.get(frame.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingWorkspaceRpcs.delete(frame.reqId);
          pending.resolve({
            ok: frame.ok,
            path: frame.path,
            contentBase64: frame.contentBase64,
            bytes: frame.bytes,
            sha256: frame.sha256,
            error: frame.error,
          });
        }
        return;
      }
      case "artifact.list_res": {
        const pending = pendingWorkspaceRpcs.get(frame.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingWorkspaceRpcs.delete(frame.reqId);
          pending.resolve({ ok: frame.ok, entries: frame.entries, error: frame.error });
        }
        return;
      }
      case "artifact.delete_res": {
        const pending = pendingWorkspaceRpcs.get(frame.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingWorkspaceRpcs.delete(frame.reqId);
          pending.resolve({ ok: frame.ok, deleted: frame.deleted, error: frame.error });
        }
        return;
      }
      case "node.error": {
        if (frame.sessionId) {
          ptyCallbacks.get(frame.sessionId)?.onData(`\r\n[node error] ${frame.message}\r\n`, 0);
        }
        return;
      }
      default:
        return;
    }
  }

  function terminateRelaysForNode(nodeId: string): void {
    for (const [streamId, relay] of [...acpRelays.entries()]) {
      if (relay.nodeId !== nodeId) continue;
      relay.exited = true;
      acpRelays.delete(streamId);
      relay.closeStdout();
      relay.resolveExit(null);
    }
    for (const [reqId, pending] of [...pendingGitInspects.entries()]) {
      if (pending.nodeId !== nodeId) continue;
      clearTimeout(pending.timer);
      pendingGitInspects.delete(reqId);
      pending.reject(new Error(`Target node "${nodeId}" disconnected`));
    }
    for (const [reqId, pending] of [...pendingSkillSyncs.entries()]) {
      if (pending.nodeId !== nodeId) continue;
      clearTimeout(pending.timer);
      pendingSkillSyncs.delete(reqId);
      pending.reject(new Error(`Target node "${nodeId}" disconnected`));
    }
    for (const [reqId, pending] of [...pendingWorkspaceRpcs.entries()]) {
      if (pending.nodeId !== nodeId) continue;
      clearTimeout(pending.timer);
      pendingWorkspaceRpcs.delete(reqId);
      pending.reject(new Error(`Target node "${nodeId}" disconnected`));
    }
  }

  function handleSocketClose(
    nodeId: string,
    socket: NodeSocketLike,
    reason?: string,
    terminateImmediately = false,
  ): void {
    const conn = connections.get(nodeId);
    if (!conn || conn.socket !== socket) return;
    if (conn.heartbeatTimer) {
      clearInterval(conn.heartbeatTimer);
      conn.heartbeatTimer = null;
    }
    connections.delete(nodeId);
    service.markOffline(nodeId);
    emitLink({ nodeId, kind: "interrupted", ts: Date.now(), reason });

    if (terminateImmediately) {
      const existingGrace = graceTimers.get(nodeId);
      if (existingGrace) {
        clearTimeout(existingGrace);
        graceTimers.delete(nodeId);
      }
      terminateRelaysForNode(nodeId);
      return;
    }

    // Transient Wi-Fi/NAT drop: hold active ACP relays for reconnectGraceMs
    // so short reconnects resume instead of failing in-flight turns immediately.
    const hasRelays = [...acpRelays.values()].some((r) => r.nodeId === nodeId);
    if (hasRelays && !graceTimers.has(nodeId)) {
      const timer = setTimeout(() => {
        graceTimers.delete(nodeId);
        if (!connections.has(nodeId)) {
          terminateRelaysForNode(nodeId);
        }
      }, reconnectGraceMs);
      timer.unref?.();
      graceTimers.set(nodeId, timer);
    }
  }

  function disconnectNode(nodeId: string, reason = "revoked", code = 4001): void {
    const conn = connections.get(nodeId);
    if (!conn) return;
    handleSocketClose(nodeId, conn.socket, reason, true);
    try {
      conn.socket.close(code, reason);
    } catch {
      // ignore
    }
  }

  function isNodeOnline(nodeId: string): boolean {
    if (nodeId === LOCAL_NODE_ID) return true;
    return connections.has(nodeId);
  }

  function hasLiveConnection(nodeId: string): boolean {
    return connections.has(nodeId);
  }

  function countActiveForNode(nodeId: string): { acp: number; pty: number } {
    let acpCount = 0;
    for (const r of acpRelays.values()) {
      if (r.nodeId === nodeId) acpCount += 1;
    }
    const latest = latestMetrics.get(nodeId);
    return {
      acp: Math.max(acpCount, latest?.activeAcp ?? 0),
      pty: latest?.activePty ?? 0,
    };
  }

  function getNodeLive(nodeId: string): NodeLiveSnapshot {
    if (nodeId === LOCAL_NODE_ID) {
      const m = latestMetrics.get(LOCAL_NODE_ID) ?? collectLocalHostMetrics(0, 0);
      return {
        connected: true,
        rttMs: 0,
        activeAcp: m.activeAcp,
        activePty: m.activePty,
        metrics: m,
        problems: m.problems,
      };
    }
    const conn = connections.get(nodeId);
    const metrics = latestMetrics.get(nodeId) ?? null;
    const counts = countActiveForNode(nodeId);
    return {
      connected: Boolean(conn),
      rttMs: conn?.rttMs ?? null,
      activeAcp: counts.acp,
      activePty: counts.pty,
      metrics,
      problems: metrics?.problems ?? [],
    };
  }

  function listNodesWithLive(): NodeWithLive[] {
    const records = service.listNodes();
    return records.map((rec) => {
      const live = getNodeLive(rec.nodeId);
      return {
        ...rec,
        status: live.connected ? "online" : "offline",
        live,
      };
    });
  }

  function getMetricsHistory(nodeId: string): NodeMetricsPoint[] {
    return metricsHistory.get(nodeId) ?? [];
  }

  function getFleetMetrics() {
    const list = listNodesWithLive();
    let onlineNodes = 0;
    let totalCpuCores = 0;
    let totalMemMb = 0;
    let usedMemMb = 0;
    let activeAcp = 0;
    let activePty = 0;
    const problems: Array<NodeProblem & { nodeId: string; nodeName: string }> = [];
    const managedProcesses: Array<NodeManagedProcessInfo & { nodeId: string; nodeName: string }> =
      [];

    for (const n of list) {
      if (n.status === "online") onlineNodes += 1;
      const m = n.live.metrics;
      if (m) {
        totalCpuCores += m.cpuCount;
        totalMemMb += m.memTotalMb;
        usedMemMb += m.memUsedMb;
        activeAcp += n.live.activeAcp;
        activePty += n.live.activePty;
        for (const p of m.problems) {
          problems.push({ ...p, nodeId: n.nodeId, nodeName: n.name });
        }
        for (const proc of m.managedProcesses) {
          managedProcesses.push({ ...proc, nodeId: n.nodeId, nodeName: n.name });
        }
      }
    }

    return {
      onlineNodes,
      totalNodes: list.length,
      totalCpuCores,
      totalMemMb,
      usedMemMb,
      activeAcp,
      activePty,
      problems,
      managedProcesses,
      nodes: list.map((n) => ({
        nodeId: n.nodeId,
        name: n.name,
        kind: n.kind,
        os: n.os,
        status: n.status,
        rttMs: n.live.rttMs,
        metrics: n.live.metrics,
      })),
    };
  }

  function spawnAcp(
    nodeId: string,
    opts: {
      harnessKey: string;
      argv: readonly string[];
      cwd: string;
      env?: Readonly<Record<string, string | undefined>>;
      label?: string;
      productToolsManifest?: readonly unknown[];
      mcpServers?: Readonly<Record<string, Record<string, unknown>>>;
    },
  ): AcpTransport {
    if (!connections.has(nodeId)) {
      throw new AcpClientError("node_offline", `Target execution node "${nodeId}" is offline`);
    }

    const streamId = `acp_${randomUUID().slice(0, 12)}`;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const exitDeferred = Promise.withResolvers<number | null>();

    let stdoutController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        stdoutController = controller;
      },
      cancel() {
        sendFrame(nodeId, { type: "acp.kill", streamId, signal: "SIGTERM" });
      },
    });

    let stdinBuf = "";
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        stdinBuf += decoder.decode(chunk, { stream: true });
        let nl = stdinBuf.indexOf("\n");
        while (nl >= 0) {
          const line = stdinBuf.slice(0, nl);
          stdinBuf = stdinBuf.slice(nl + 1);
          if (line.length > 0) {
            sendFrame(nodeId, { type: "acp.stdin", streamId, line });
          }
          nl = stdinBuf.indexOf("\n");
        }
      },
      close() {
        const tail = (stdinBuf + decoder.decode()).trim();
        if (tail.length > 0) {
          sendFrame(nodeId, { type: "acp.stdin", streamId, line: tail });
        }
      },
    });

    const relay: ActiveAcpRelay = {
      streamId,
      nodeId,
      lastStdoutSeq: 0,
      exited: false,
      pushStdout(line: string) {
        try {
          stdoutController?.enqueue(encoder.encode(`${line}\n`));
        } catch {
          // stream already closed
        }
      },
      closeStdout() {
        try {
          stdoutController?.close();
        } catch {
          // already closed
        }
      },
      resolveExit(code: number | null) {
        exitDeferred.resolve(code);
      },
    };
    acpRelays.set(streamId, relay);

    const cleanEnv: Record<string, string> = {};
    if (opts.env) {
      for (const [k, v] of Object.entries(opts.env)) {
        if (v !== undefined) cleanEnv[k] = v;
      }
    }

    const ok = sendFrame(
      nodeId,
      maybeSign(nodeId, {
        type: "acp.spawn",
        streamId,
        harnessKey: opts.harnessKey,
        argv: [...opts.argv],
        cwd: opts.cwd,
        ...(Object.keys(cleanEnv).length > 0 ? { env: cleanEnv } : {}),
        ...(opts.label ? { label: opts.label } : {}),
        ...(opts.productToolsManifest && opts.productToolsManifest.length > 0
          ? { productToolsManifest: [...opts.productToolsManifest] }
          : {}),
        ...(opts.mcpServers && Object.keys(opts.mcpServers).length > 0
          ? { mcpServers: { ...opts.mcpServers } }
          : {}),
      }),
    );

    if (!ok) {
      acpRelays.delete(streamId);
      relay.closeStdout();
      throw new AcpClientError("node_offline", `Failed to send acp.spawn to node "${nodeId}"`);
    }

    const stream = acp.ndJsonStream(writable, readable);
    return {
      stream,
      exit: exitDeferred.promise,
      kill() {
        sendFrame(nodeId, { type: "acp.kill", streamId, signal: "SIGTERM" });
      },
      forceKill() {
        sendFrame(nodeId, { type: "acp.kill", streamId, signal: "SIGKILL" });
      },
    };
  }

  function openRemotePty(
    nodeId: string,
    opts: {
      sessionId: string;
      cwd: string;
      cols: number;
      rows: number;
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      title?: string;
    },
    callbacks: RemotePtyCallbacks,
  ): void {
    if (!connections.has(nodeId)) {
      throw new Error(`Target node "${nodeId}" is offline`);
    }
    ptyCallbacks.set(opts.sessionId, callbacks);
    sendFrame(nodeId, maybeSign(nodeId, { type: "pty.open", ...opts }));
  }

  function writeRemotePty(nodeId: string, sessionId: string, data: string): void {
    sendFrame(nodeId, { type: "pty.data", sessionId, data });
  }

  function resizeRemotePty(nodeId: string, sessionId: string, cols: number, rows: number): void {
    sendFrame(nodeId, { type: "pty.resize", sessionId, cols, rows });
  }

  function killRemotePty(nodeId: string, sessionId: string): void {
    ptyCallbacks.delete(sessionId);
    sendFrame(nodeId, { type: "pty.kill", sessionId });
  }

  function inspectRemoteGit(
    nodeId: string,
    cwd: string,
    timeoutMs = 10_000,
  ): Promise<RemoteGitInspectResult> {
    if (!connections.has(nodeId)) {
      return Promise.reject(new Error(`Target node "${nodeId}" is offline`));
    }
    const reqId = `git_${randomUUID().slice(0, 12)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingGitInspects.delete(reqId);
        reject(new Error(`Remote git inspect timed out on node "${nodeId}"`));
      }, timeoutMs);
      timer.unref?.();
      pendingGitInspects.set(reqId, { nodeId, resolve, reject, timer });
      const ok = sendFrame(nodeId, maybeSign(nodeId, { type: "git.inspect", reqId, cwd }));
      if (!ok) {
        clearTimeout(timer);
        pendingGitInspects.delete(reqId);
        reject(new Error(`Failed to send git.inspect to node "${nodeId}"`));
      }
    });
  }

  function syncSkillBundle(
    nodeId: string,
    input: {
      bundleId: string;
      contentHash: string;
      files: readonly SkillSyncFile[];
      reset?: boolean;
      commit?: boolean;
    },
    timeoutMs = 15_000,
  ): Promise<{ rootPath: string; skipped: boolean }> {
    if (!connections.has(nodeId)) {
      return Promise.reject(new Error(`Target node "${nodeId}" is offline`));
    }
    const reqId = `sksync_${randomUUID().slice(0, 12)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingSkillSyncs.delete(reqId);
        reject(new Error(`Remote skill.sync timed out on node "${nodeId}"`));
      }, timeoutMs);
      timer.unref?.();
      pendingSkillSyncs.set(reqId, { nodeId, resolve, reject, timer });
      const ok = sendFrame(
        nodeId,
        maybeSign(nodeId, {
          type: "skill.sync",
          reqId,
          bundleId: input.bundleId,
          contentHash: input.contentHash,
          files: [...input.files],
          ...(input.reset !== undefined ? { reset: input.reset } : {}),
          ...(input.commit !== undefined ? { commit: input.commit } : {}),
        }),
      );
      if (!ok) {
        clearTimeout(timer);
        pendingSkillSyncs.delete(reqId);
        reject(new Error(`Failed to send skill.sync to node "${nodeId}"`));
      }
    });
  }

  function callWorkspaceRpc<T>(
    nodeId: string,
    frame: Extract<
      NodeWireFrame,
      {
        type:
          | "workspace.status"
          | "workspace.diff"
          | "workspace.remove"
          | "artifact.put"
          | "artifact.get"
          | "artifact.list"
          | "artifact.delete";
      }
    >,
    timeoutMs: number,
  ): Promise<T> {
    if (!connections.has(nodeId)) {
      return Promise.reject(new Error(`Target node "${nodeId}" is offline`));
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingWorkspaceRpcs.delete(frame.reqId);
        reject(new Error(`Remote ${frame.type} timed out on node "${nodeId}"`));
      }, timeoutMs);
      timer.unref?.();
      pendingWorkspaceRpcs.set(frame.reqId, {
        nodeId,
        resolve: resolve as (res: unknown) => void,
        reject,
        timer,
      });
      const ok = sendFrame(nodeId, maybeSign(nodeId, frame));
      if (!ok) {
        clearTimeout(timer);
        pendingWorkspaceRpcs.delete(frame.reqId);
        reject(new Error(`Failed to send ${frame.type} to node "${nodeId}"`));
      }
    });
  }

  function workspaceStatus(
    nodeId: string,
    cwd: string,
    baseRef?: string,
    timeoutMs = 10_000,
  ): Promise<RemoteWorkspaceStatusResult> {
    const reqId = `ws_st_${randomUUID().slice(0, 12)}`;
    return callWorkspaceRpc<RemoteWorkspaceStatusResult>(
      nodeId,
      { type: "workspace.status", reqId, cwd, ...(baseRef ? { baseRef } : {}) },
      timeoutMs,
    );
  }

  function workspaceDiff(
    nodeId: string,
    cwd: string,
    baseRef?: string,
    timeoutMs = 10_000,
  ): Promise<RemoteWorkspaceDiffResult> {
    const reqId = `ws_df_${randomUUID().slice(0, 12)}`;
    return callWorkspaceRpc<RemoteWorkspaceDiffResult>(
      nodeId,
      { type: "workspace.diff", reqId, cwd, ...(baseRef ? { baseRef } : {}) },
      timeoutMs,
    );
  }

  function workspaceRemove(
    nodeId: string,
    cwd: string,
    timeoutMs = 10_000,
  ): Promise<{ removed: boolean; error?: string }> {
    const reqId = `ws_rm_${randomUUID().slice(0, 12)}`;
    return callWorkspaceRpc<{ removed: boolean; error?: string }>(
      nodeId,
      { type: "workspace.remove", reqId, cwd },
      timeoutMs,
    );
  }

  function artifactPut(
    nodeId: string,
    input: { path: string; contentBase64: string; sha256?: string; force?: boolean },
    timeoutMs = 30_000,
  ) {
    const reqId = `art_put_${randomUUID().slice(0, 12)}`;
    return callWorkspaceRpc<{
      ok: boolean;
      path?: string;
      bytes?: number;
      sha256?: string;
      conflict?: boolean;
      error?: string;
    }>(
      nodeId,
      {
        type: "artifact.put",
        reqId,
        path: input.path,
        contentBase64: input.contentBase64,
        ...(input.sha256 ? { sha256: input.sha256 } : {}),
        ...(input.force !== undefined ? { force: input.force } : {}),
      },
      timeoutMs,
    );
  }

  function artifactGet(nodeId: string, path: string, timeoutMs = 30_000) {
    const reqId = `art_get_${randomUUID().slice(0, 12)}`;
    return callWorkspaceRpc<{
      ok: boolean;
      path?: string;
      contentBase64?: string;
      bytes?: number;
      sha256?: string;
      error?: string;
    }>(nodeId, { type: "artifact.get", reqId, path }, timeoutMs);
  }

  function artifactList(nodeId: string, dir: string, timeoutMs = 15_000) {
    const reqId = `art_ls_${randomUUID().slice(0, 12)}`;
    return callWorkspaceRpc<{ ok: boolean; entries?: NodeArtifactEntry[]; error?: string }>(
      nodeId,
      { type: "artifact.list", reqId, dir },
      timeoutMs,
    );
  }

  function artifactDelete(nodeId: string, path: string, timeoutMs = 15_000) {
    const reqId = `art_del_${randomUUID().slice(0, 12)}`;
    return callWorkspaceRpc<{ ok: boolean; deleted: boolean; error?: string }>(
      nodeId,
      { type: "artifact.delete", reqId, path },
      timeoutMs,
    );
  }

  function dispose(): void {
    for (const [nodeId] of [...connections.entries()]) {
      disconnectNode(nodeId, "hub shutting down");
    }
  }

  return {
    handleSocketOpen,
    handleSocketMessage,
    handleSocketClose,
    disconnectNode,
    isNodeOnline,
    hasLiveConnection,
    getNodeLive,
    listNodesWithLive,
    getMetricsHistory,
    getFleetMetrics,
    onLinkEvent(listener) {
      linkListeners.add(listener);
      return () => linkListeners.delete(listener);
    },
    spawnAcp,
    syncSkillBundle,
    openRemotePty,
    writeRemotePty,
    resizeRemotePty,
    killRemotePty,
    inspectRemoteGit,
    workspaceStatus,
    workspaceDiff,
    workspaceRemove,
    artifactPut,
    artifactGet,
    artifactList,
    artifactDelete,
    dispose,
  };
}
