export const NODE_PROTOCOL_VERSION = 1 as const;

/** ADR 0090 D5: unified application-level heartbeat & timeout defaults. */
export const NODE_DEFAULT_HEARTBEAT_MS = 15_000;
export const NODE_DEFAULT_PONG_TIMEOUT_MS = 30_000;
export const NODE_DEFAULT_METRICS_MS = 15_000;

export const NODE_CAPABILITIES = ["acp", "pty", "sysmon", "mcp_tunnel", "skill_sync"] as const;
export type NodeCapability = (typeof NODE_CAPABILITIES)[number];

export type NodeHostKind = "local" | "remote";
export type NodeOs = "linux" | "darwin" | "win32";

export interface NodeHarnessInfo {
  key: string;
  command: string;
  available: boolean;
  version?: string;
}

export interface NodeManagedProcessInfo {
  pid: number;
  kind: "acp" | "pty";
  label: string;
  sessionId: string;
  rssMb: number;
  cpuPct: number;
  uptimeSec: number;
}

export type NodeProblemCode =
  | "low_disk"
  | "high_mem"
  | "high_load"
  | "pty_orphaned"
  | "harness_missing";

export interface NodeProblem {
  code: NodeProblemCode;
  severity: "warn" | "error";
  message: string;
}

export interface NodeSysMetrics {
  ts: number;
  cpuCount: number;
  load1: number;
  load5: number;
  load15: number;
  cpuPct: number;
  memTotalMb: number;
  memUsedMb: number;
  memPct: number;
  diskFreeGb: number;
  diskTotalGb: number;
  diskPct: number;
  batteryPct?: number | null;
  batteryCharging?: boolean | null;
  activeAcp: number;
  activePty: number;
  managedProcesses: NodeManagedProcessInfo[];
  problems: NodeProblem[];
}

export interface NodeCommandSignature {
  kid: string;
  nodeId: string;
  ts: number;
  nonce: string;
  sig: string;
}

export type NodeRootMode = "ro" | "rw";

export interface NodeRootSpec {
  path: string;
  mode: NodeRootMode;
}

/** Parse a root specification string (`/Users/me/code`, `/srv/docs:ro`, `/Users/me/code:rw`). */
export function parseNodeRootSpec(raw: string): NodeRootSpec {
  const trimmed = raw.trim();
  if (trimmed.endsWith(":ro")) {
    return { path: trimmed.slice(0, -3), mode: "ro" };
  }
  if (trimmed.endsWith(":rw")) {
    return { path: trimmed.slice(0, -3), mode: "rw" };
  }
  return { path: trimmed, mode: "rw" };
}

export function formatNodeRootSpec(spec: NodeRootSpec): string {
  return spec.mode === "ro" ? `${spec.path}:ro` : spec.path;
}

export interface SkillSyncFile {
  /** POSIX relative path inside the synced skill bundle root. */
  relativePath: string;
  content: string;
  encoding?: "utf8" | "base64";
}

/** High-risk Node frames that require Manager Ed25519 signature when managerPubKeys are configured (ADR 0090 D2). */
export const SIGNED_NODE_FRAME_TYPES = new Set([
  "acp.spawn",
  "pty.open",
  "git.inspect",
  "skill.sync",
  "workspace.status",
  "workspace.diff",
  "workspace.remove",
  "artifact.put",
  "artifact.get",
  "artifact.list",
  "artifact.delete",
] as const);

export interface NodeArtifactEntry {
  name: string;
  path: string;
  size: number;
  isDir: boolean;
  updatedAt: number;
}

export interface NodePtySessionSummary {
  sessionId: string;
  pid: number;
  cwd: string;
  title?: string;
  cols: number;
  rows: number;
  createdAt: number;
  alive: boolean;
  latestSeq: number;
}

export type NodeWireFrame =
  | {
      type: "node.hello";
      protocolVersion: number;
      nodeId: string;
      name: string;
      hostname: string;
      os: NodeOs;
      arch: string;
      version: string;
      capabilities: NodeCapability[];
      harnesses: NodeHarnessInfo[];
      roots: string[];
      maxConcurrentRuns: number;
    }
  | {
      type: "node.hello_ack";
      accepted: boolean;
      protocolVersion: number;
      reason?: string;
      heartbeatMs: number;
      pongTimeoutMs?: number;
      metricsMs: number;
    }
  | { type: "node.ping"; seq: number; ts: number }
  | { type: "node.pong"; seq: number; ts: number }
  | { type: "node.metrics"; metrics: NodeSysMetrics }
  | {
      type: "rpc.resume";
      streams: Array<{ streamId: string; lastSeq: number }>;
    }
  | {
      type: "acp.spawn";
      streamId: string;
      harnessKey: string;
      argv: string[];
      cwd: string;
      env?: Record<string, string>;
      label?: string;
      /** Optional product-tools manifest synced to `<cwd>/.oma/product-tools.json` for remote oma runs. */
      productToolsManifest?: unknown[];
      /** ADR 0089 D3: optional node-scoped MCP servers (stdio/sse) materialized into `<cwd>/.mcp.json`. */
      mcpServers?: Record<string, Record<string, unknown>>;
      /** ADR 0090 D2: optional Manager Ed25519 signature verified end-to-end by the Node. */
      sig?: NodeCommandSignature;
    }
  | { type: "acp.spawned"; streamId: string; pid: number }
  | { type: "acp.stdin"; streamId: string; line: string }
  | { type: "acp.stdout"; streamId: string; line: string; seq?: number }
  | { type: "acp.stderr"; streamId: string; chunk: string }
  | { type: "acp.kill"; streamId: string; signal?: "SIGTERM" | "SIGKILL" }
  | {
      type: "acp.exit";
      streamId: string;
      code: number | null;
      signal?: string | null;
      error?: string;
    }
  | {
      type: "pty.open";
      sessionId: string;
      cwd: string;
      cols: number;
      rows: number;
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      title?: string;
      /** ADR 0090 D2: optional Manager Ed25519 signature verified end-to-end by the Node. */
      sig?: NodeCommandSignature;
    }
  | {
      type: "pty.opened";
      sessionId: string;
      pid: number;
      seq: number;
      snapshot?: string;
    }
  | { type: "pty.attach"; sessionId: string; lastSeq?: number }
  | { type: "pty.data"; sessionId: string; data: string; seq?: number }
  | { type: "pty.resize"; sessionId: string; cols: number; rows: number }
  | { type: "pty.kill"; sessionId: string }
  | { type: "pty.exit"; sessionId: string; code: number | null; signal?: string | null }
  | { type: "pty.list"; reqId: string }
  | { type: "pty.list_res"; reqId: string; sessions: NodePtySessionSummary[] }
  | { type: "git.inspect"; reqId: string; cwd: string; sig?: NodeCommandSignature }
  | {
      type: "skill.sync";
      reqId: string;
      bundleId: string;
      contentHash: string;
      files: SkillSyncFile[];
      /** Default true: clear staging directory before writing. Set false for subsequent chunks. */
      reset?: boolean;
      /** Default true: write `.sync-complete` marker. Set false for non-final chunks. */
      commit?: boolean;
      /** ADR 0090 D2: optional Manager Ed25519 signature verified end-to-end by the Node. */
      sig?: NodeCommandSignature;
    }
  | {
      type: "skill.sync_res";
      reqId: string;
      bundleId: string;
      rootPath?: string;
      skipped?: boolean;
      error?: string;
    }
  | {
      type: "workspace.status";
      reqId: string;
      cwd: string;
      baseRef?: string;
      sig?: NodeCommandSignature;
    }
  | {
      type: "workspace.status_res";
      reqId: string;
      exists: boolean;
      isGitRepo: boolean;
      branch?: string;
      ahead?: number;
      behind?: number;
      dirtyFiles?: string[];
      error?: string;
    }
  | {
      type: "workspace.diff";
      reqId: string;
      cwd: string;
      baseRef?: string;
      sig?: NodeCommandSignature;
    }
  | {
      type: "workspace.diff_res";
      reqId: string;
      diff?: string;
      truncated?: boolean;
      error?: string;
    }
  | {
      type: "workspace.remove";
      reqId: string;
      cwd: string;
      sig?: NodeCommandSignature;
    }
  | {
      type: "workspace.remove_res";
      reqId: string;
      removed: boolean;
      error?: string;
    }
  | {
      type: "artifact.put";
      reqId: string;
      path: string;
      /** Base64-encoded file bytes. May be omitted when Manager signs a Hub-spliced write frame that binds `sha256`. */
      contentBase64?: string;
      /** Lowercase hex SHA-256 digest of the raw bytes. When present, Node verifies exact digest match. */
      sha256?: string;
      /** Overwrite an existing file with different content (default false -> conflict). */
      force?: boolean;
      sig?: NodeCommandSignature;
    }
  | {
      type: "artifact.put_res";
      reqId: string;
      ok: boolean;
      path?: string;
      bytes?: number;
      sha256?: string;
      conflict?: boolean;
      error?: string;
    }
  | {
      type: "artifact.get";
      reqId: string;
      path: string;
      sig?: NodeCommandSignature;
    }
  | {
      type: "artifact.get_res";
      reqId: string;
      ok: boolean;
      path?: string;
      contentBase64?: string;
      bytes?: number;
      sha256?: string;
      error?: string;
    }
  | {
      type: "artifact.list";
      reqId: string;
      dir: string;
      sig?: NodeCommandSignature;
    }
  | {
      type: "artifact.list_res";
      reqId: string;
      ok: boolean;
      entries?: NodeArtifactEntry[];
      error?: string;
    }
  | {
      type: "artifact.delete";
      reqId: string;
      path: string;
      sig?: NodeCommandSignature;
    }
  | {
      type: "artifact.delete_res";
      reqId: string;
      ok: boolean;
      deleted: boolean;
      error?: string;
    }
  | {
      type: "git.inspect_res";
      reqId: string;
      isGitRepo: boolean;
      branch?: string;
      dirtyFiles?: string[];
      diff?: string;
      truncated?: boolean;
      error?: string;
    }
  | {
      type: "mcp.http_req";
      reqId: string;
      method: string;
      path: string;
      headers: Record<string, string>;
      body?: string;
    }
  | {
      type: "mcp.http_res";
      reqId: string;
      status: number;
      headers: Record<string, string>;
      body: string;
      error?: string;
    }
  | {
      type: "mcp.http_chunk";
      reqId: string;
      status?: number;
      headers?: Record<string, string>;
      chunk?: string;
      done?: boolean;
      error?: string;
    }
  | {
      type: "mcp.http_cancel";
      reqId: string;
    }
  | {
      type: "node.error";
      streamId?: string;
      sessionId?: string;
      code: string;
      message: string;
    };

const VALID_FRAME_TYPES = new Set<NodeWireFrame["type"]>([
  "node.hello",
  "node.hello_ack",
  "node.ping",
  "node.pong",
  "node.metrics",
  "rpc.resume",
  "acp.spawn",
  "acp.spawned",
  "acp.stdin",
  "acp.stdout",
  "acp.stderr",
  "acp.kill",
  "acp.exit",
  "pty.open",
  "pty.opened",
  "pty.attach",
  "pty.data",
  "pty.resize",
  "pty.kill",
  "pty.exit",
  "pty.list",
  "pty.list_res",
  "git.inspect",
  "git.inspect_res",
  "skill.sync",
  "skill.sync_res",
  "workspace.status",
  "workspace.status_res",
  "workspace.diff",
  "workspace.diff_res",
  "workspace.remove",
  "workspace.remove_res",
  "artifact.put",
  "artifact.put_res",
  "artifact.get",
  "artifact.get_res",
  "artifact.list",
  "artifact.list_res",
  "artifact.delete",
  "artifact.delete_res",
  "mcp.http_req",
  "mcp.http_res",
  "mcp.http_chunk",
  "mcp.http_cancel",
  "node.error",
]);

export function serializeNodeWireFrame(frame: NodeWireFrame): string {
  return JSON.stringify(frame);
}

export function parseNodeWireFrame(raw: string): NodeWireFrame | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const type = (parsed as { type?: unknown }).type;
    if (typeof type !== "string" || !VALID_FRAME_TYPES.has(type as NodeWireFrame["type"])) {
      return null;
    }
    return parsed as NodeWireFrame;
  } catch {
    return null;
  }
}

export interface SpoolChunk {
  seq: number;
  data: string;
  bytes: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Bounded byte-capped ring buffer for PTY/ACP terminal replay across
 * client reconnects and Hub restarts. Sequence numbers are monotonic 1..N.
 */
export class SpoolBuffer {
  private readonly maxBytes: number;
  private readonly chunks: SpoolChunk[] = [];
  private totalBytes = 0;
  private seq = 0;
  private oldestDroppedSeq = 0;

  constructor(maxBytes = 1024 * 1024) {
    this.maxBytes = Math.max(64, maxBytes);
  }

  append(data: string): number {
    this.seq += 1;
    if (!data) return this.seq;

    let slice = data;
    const encoded = textEncoder.encode(slice);
    let bytes = encoded.byteLength;
    if (bytes > this.maxBytes) {
      // Keep the tail that fits within maxBytes.
      slice = textDecoder.decode(encoded.subarray(encoded.byteLength - this.maxBytes));
      bytes = textEncoder.encode(slice).byteLength;
      if (this.chunks.length > 0) {
        const last = this.chunks[this.chunks.length - 1];
        if (last) this.oldestDroppedSeq = Math.max(this.oldestDroppedSeq, last.seq);
      }
      this.chunks.length = 0;
      this.totalBytes = 0;
    }
    this.chunks.push({ seq: this.seq, data: slice, bytes });
    this.totalBytes += bytes;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const removed = this.chunks.shift();
      if (!removed) break;
      this.totalBytes -= removed.bytes;
      this.oldestDroppedSeq = Math.max(this.oldestDroppedSeq, removed.seq);
    }
    return this.seq;
  }

  latestSeq(): number {
    return this.seq;
  }

  byteLength(): number {
    return this.totalBytes;
  }

  since(lastSeq: number): { truncated: boolean; chunks: Array<{ seq: number; data: string }> } {
    const truncated = lastSeq < this.oldestDroppedSeq;
    const result: Array<{ seq: number; data: string }> = [];
    for (const chunk of this.chunks) {
      if (chunk.seq > lastSeq) {
        result.push({ seq: chunk.seq, data: chunk.data });
      }
    }
    return { truncated, chunks: result };
  }

  snapshot(): string {
    return this.chunks.map((c) => c.data).join("");
  }

  clear(): void {
    this.chunks.length = 0;
    this.totalBytes = 0;
    this.oldestDroppedSeq = this.seq;
  }
}
