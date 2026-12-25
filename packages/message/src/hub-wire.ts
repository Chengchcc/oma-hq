import type { NodeCommandSignature, NodeWireFrame } from "./node-wire.js";

/** ADR 0090: Hub ↔ Manager control-plane protocol types and browser-safe helpers.
 *  Node/Bun Ed25519 sign/verify functions live in `@chengchenccc/message/node`
 *  so the root `@chengchenccc/message` barrel stays 100% browser-safe for Next.js. */

export const HUB_PROTOCOL_VERSION = 1 as const;
export const DEFAULT_SIGNATURE_MAX_SKEW_MS = 60_000;
export const DEFAULT_TICKET_TTL_MS = 60_000;

export interface Ed25519PublicKeyEntry {
  kid: string;
  /** Base64url-encoded SPKI DER public key. */
  pubKey: string;
}

export interface Ed25519KeyPair extends Ed25519PublicKeyEntry {
  /** Base64url-encoded PKCS8 DER private key. */
  privKey: string;
  createdAt: number;
}

/** Deterministic sorted-key JSON serialization (drops undefined object values). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** Bounded time-window replay guard for nonces on signed Node commands. */
export class NonceReplayGuard {
  private readonly seen = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(opts?: { ttlMs?: number; maxEntries?: number }) {
    this.ttlMs = opts?.ttlMs ?? DEFAULT_SIGNATURE_MAX_SKEW_MS * 2;
    this.maxEntries = opts?.maxEntries ?? 10_000;
  }

  /** Returns false if the nonce was already seen within the window; otherwise records it and returns true. */
  accept(nonce: string, nowMs = Date.now()): boolean {
    if (!nonce) return false;
    this.prune(nowMs);
    if (this.seen.has(nonce)) return false;
    if (this.seen.size >= this.maxEntries) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.set(nonce, nowMs);
    return true;
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.ttlMs;
    for (const [k, ts] of this.seen) {
      if (ts < cutoff) this.seen.delete(k);
      else break;
    }
  }
}

export type SignableNodeFrame = Extract<
  NodeWireFrame,
  {
    type:
      | "acp.spawn"
      | "pty.open"
      | "git.inspect"
      | "skill.sync"
      | "workspace.status"
      | "workspace.diff"
      | "workspace.remove"
      | "artifact.put"
      | "artifact.get"
      | "artifact.list"
      | "artifact.delete";
  }
>;

export interface HubTicketPayload {
  kid: string;
  kind: "pty" | "artifact_stream";
  nodeId: string;
  terminalId?: string;
  sessionId?: string;
  exp: number;
  nonce: string;
}

export interface NodeOnlineSnapshot {
  nodeId: string;
  connectedAt: number;
  rttMs: number | null;
  hello?: Extract<NodeWireFrame, { type: "node.hello" }>;
}

export interface PtyBindingSummary {
  terminalId: string;
  nodeId: string;
  sessionId: string;
  attachedClients: number;
}

export type HubWireFrame =
  | {
      type: "hub.challenge";
      challenge: string;
      hubId: string;
      protocolVersion: number;
    }
  | {
      type: "mgr.hello";
      protocolVersion: number;
      managerId: string;
      epoch: number;
      ts: number;
      kid: string;
      sig: string;
    }
  | {
      type: "hub.hello_ack";
      accepted: boolean;
      hubId: string;
      protocolVersion: number;
      onlineNodes: NodeOnlineSnapshot[];
      activePtySessions: PtyBindingSummary[];
      reason?: string;
    }
  | { type: "hub.ping"; seq: number; ts: number }
  | { type: "mgr.pong"; seq: number; ts: number }
  | {
      type: "hub.node_auth_req";
      reqId: string;
      nodeId: string;
      token: string;
      hello?: Extract<NodeWireFrame, { type: "node.hello" }>;
    }
  | {
      type: "mgr.node_auth_res";
      reqId: string;
      accepted: boolean;
      reason?: string;
      heartbeatMs?: number;
      pongTimeoutMs?: number;
      metricsMs?: number;
    }
  | { type: "hub.node_online"; nodeId: string; connectedAt: number }
  | { type: "hub.node_offline"; nodeId: string; ts: number; reason?: string }
  | { type: "mgr.node_disconnect"; nodeId: string; code: number; reason: string }
  | { type: "hub.node_frame"; nodeId: string; frame: NodeWireFrame }
  | { type: "mgr.node_frame"; nodeId: string; frame: NodeWireFrame }
  | {
      type: "hub.http_req";
      reqId: string;
      method: string;
      path: string;
      headers: Record<string, string>;
      body?: string;
    }
  | {
      type: "mgr.http_res";
      reqId: string;
      status: number;
      headers: Record<string, string>;
      body: string;
    }
  | {
      type: "mgr.http_chunk";
      reqId: string;
      status?: number;
      headers?: Record<string, string>;
      chunk?: string;
      done?: boolean;
      error?: string;
    }
  | { type: "hub.http_cancel"; reqId: string }
  | { type: "hub.ahp_open"; connId: string; query: string; headers: Record<string, string> }
  | { type: "hub.ahp_frame"; connId: string; data: string }
  | { type: "hub.ahp_close"; connId: string; code?: number; reason?: string }
  | { type: "mgr.ahp_frame"; connId: string; data: string }
  | { type: "mgr.ahp_close"; connId: string; code?: number; reason?: string }
  | {
      type: "mgr.splice_transfer";
      transferId: string;
      fromNodeId: string;
      toNodeId: string;
      signedReadFrame: NodeWireFrame;
      signedWriteInitFrame: NodeWireFrame;
      expectedSha256?: string;
    }
  | { type: "hub.splice_progress"; transferId: string; bytes: number }
  | {
      type: "hub.splice_done";
      transferId: string;
      ok: boolean;
      bytes: number;
      sha256?: string;
      error?: string;
    };

const VALID_HUB_FRAME_TYPES = new Set<HubWireFrame["type"]>([
  "hub.challenge",
  "mgr.hello",
  "hub.hello_ack",
  "hub.ping",
  "mgr.pong",
  "hub.node_auth_req",
  "mgr.node_auth_res",
  "hub.node_online",
  "hub.node_offline",
  "mgr.node_disconnect",
  "hub.node_frame",
  "mgr.node_frame",
  "hub.http_req",
  "mgr.http_res",
  "mgr.http_chunk",
  "hub.http_cancel",
  "hub.ahp_open",
  "hub.ahp_frame",
  "hub.ahp_close",
  "mgr.ahp_frame",
  "mgr.ahp_close",
  "mgr.splice_transfer",
  "hub.splice_progress",
  "hub.splice_done",
]);

export function serializeHubWireFrame(frame: HubWireFrame): string {
  return JSON.stringify(frame);
}

export function parseHubWireFrame(raw: string): HubWireFrame | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const type = (parsed as { type?: unknown }).type;
    if (typeof type !== "string" || !VALID_HUB_FRAME_TYPES.has(type as HubWireFrame["type"])) {
      return null;
    }
    return parsed as HubWireFrame;
  } catch {
    return null;
  }
}

export type { NodeCommandSignature };
