import type { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { arch, cpus, freemem, hostname, loadavg, platform, totalmem } from "node:os";
import {
  type Ed25519PublicKeyEntry,
  NODE_CAPABILITIES,
  type NodeCapability,
  type NodeHarnessInfo,
  type NodeHostKind,
  type NodeOs,
  type NodeSysMetrics,
} from "@chengchenccc/message";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../infra/db/schema.js";
import { node, nodePairingToken } from "../../infra/db/schema.js";
import { ConflictError, NotFoundError, ValidationError } from "../../infra/domain-errors.js";
import { HttpError } from "../../infra/errors.js";
import {
  type CreatePairingTokenResult,
  LOCAL_NODE_ID,
  type NodeRecord,
  type PairNodeInput,
  type PairNodeResult,
} from "./domain.js";

const PAIRING_TTL_MS = 15 * 60 * 1000;

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function parseJsonArray<T>(raw: string): T[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

function detectLocalOs(): NodeOs {
  const p = platform();
  if (p === "darwin") return "darwin";
  if (p === "win32") return "win32";
  return "linux";
}

function probeLocalHarnesses(): NodeHarnessInfo[] {
  const keys = ["claude", "codex", "omp", "pi", "opencode", "oma"];
  return keys.map((key) => ({
    key,
    command: key,
    available: Boolean(Bun.which(key)),
  }));
}

export function collectLocalHostMetrics(activeAcp: number, activePty: number): NodeSysMetrics {
  const now = Date.now();
  const cpuCount = Math.max(1, cpus().length);
  const [l1 = 0, l5 = 0, l15 = 0] = loadavg();
  const load1 = Math.round(l1 * 100) / 100;
  const load5 = Math.round(l5 * 100) / 100;
  const load15 = Math.round(l15 * 100) / 100;
  const cpuPct = Math.min(100, Math.round((load1 / cpuCount) * 1000) / 10);
  const memTotalMb = Math.max(1, Math.round(totalmem() / (1024 * 1024)));
  const memFreeMb = Math.round(freemem() / (1024 * 1024));
  const memUsedMb = Math.max(0, memTotalMb - memFreeMb);
  const memPct = Math.min(100, Math.round((memUsedMb / memTotalMb) * 1000) / 10);

  return {
    ts: now,
    cpuCount,
    load1,
    load5,
    load15,
    cpuPct,
    memTotalMb,
    memUsedMb,
    memPct,
    diskFreeGb: 0,
    diskTotalGb: 0,
    diskPct: 0,
    batteryPct: null,
    batteryCharging: null,
    activeAcp,
    activePty,
    managedProcesses: [],
    problems:
      memPct > 90
        ? [
            {
              code: "high_mem",
              severity: memPct > 96 ? "error" : "warn",
              message: `Local hub memory pressure: ${memUsedMb}/${memTotalMb} MB (${memPct}%)`,
            },
          ]
        : [],
  };
}

function rowToRecord(row: typeof node.$inferSelect): NodeRecord {
  return {
    nodeId: row.nodeId,
    name: row.name,
    kind: (row.kind === "local" ? "local" : "remote") as NodeHostKind,
    hostname: row.hostname,
    os: (row.os === "darwin" || row.os === "win32" ? row.os : "linux") as NodeOs,
    arch: row.arch,
    version: row.version,
    capabilities: parseJsonArray<NodeCapability>(row.capabilitiesJson),
    harnesses: parseJsonArray<NodeHarnessInfo>(row.harnessesJson),
    roots: parseJsonArray<string>(row.rootsJson),
    maxConcurrentRuns: row.maxConcurrentRuns,
    status: row.status === "online" ? "online" : "offline",
    lastSeenAt: row.lastSeenAt ?? null,
    revokedAt: row.revokedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export interface NodeService {
  ensureLocalNode(): NodeRecord;
  listNodes(): NodeRecord[];
  getNode(nodeId: string): NodeRecord | null;
  createPairingToken(opts: { label?: string; hubPublicUrl: string }): CreatePairingTokenResult;
  pairNode(input: PairNodeInput): PairNodeResult;
  authenticateNode(nodeId: string, rawToken: string): NodeRecord | null;
  markOnline(
    nodeId: string,
    hello: {
      name?: string;
      hostname?: string;
      os?: NodeOs;
      arch?: string;
      version?: string;
      capabilities?: NodeCapability[];
      harnesses?: NodeHarnessInfo[];
      roots?: string[];
      maxConcurrentRuns?: number;
    },
  ): NodeRecord | null;
  markOffline(nodeId: string): void;
  touchLastSeen(nodeId: string): void;
  updateNode(
    nodeId: string,
    patch: { name?: string; roots?: string[]; maxConcurrentRuns?: number },
  ): NodeRecord;
  revokeNode(nodeId: string): NodeRecord;
  deleteNode(nodeId: string): void;
  getManagerPublicKeys(): Ed25519PublicKeyEntry[];
}

export interface NodeServiceOptions {
  managerPubKeys?: () => Ed25519PublicKeyEntry[];
}

export function createNodeService(rawDb: Database, opts?: NodeServiceOptions): NodeService {
  const db = drizzle(rawDb, { schema, casing: "snake_case" });
  function ensureLocalNode(): NodeRecord {
    const now = Date.now();
    const existing = db.select().from(node).where(eq(node.nodeId, LOCAL_NODE_ID)).get();
    const harnesses = probeLocalHarnesses();
    if (!existing) {
      db.insert(node)
        .values({
          nodeId: LOCAL_NODE_ID,
          name: `Local Hub (${hostname()})`,
          kind: "local",
          hostname: hostname(),
          os: detectLocalOs(),
          arch: arch(),
          version: "builtin",
          tokenHash: null,
          capabilitiesJson: JSON.stringify([...NODE_CAPABILITIES]),
          harnessesJson: JSON.stringify(harnesses),
          rootsJson: "[]",
          maxConcurrentRuns: 8,
          status: "online",
          lastSeenAt: now,
          revokedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    } else {
      db.update(node)
        .set({
          hostname: hostname(),
          os: detectLocalOs(),
          arch: arch(),
          harnessesJson: JSON.stringify(harnesses),
          status: "online",
          lastSeenAt: now,
          updatedAt: now,
        })
        .where(eq(node.nodeId, LOCAL_NODE_ID))
        .run();
    }
    const row = db.select().from(node).where(eq(node.nodeId, LOCAL_NODE_ID)).get()!;
    return rowToRecord(row);
  }

  function listNodes(): NodeRecord[] {
    const rows = db.select().from(node).all();
    return rows.map(rowToRecord).sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "local" ? -1 : 1;
      return b.createdAt - a.createdAt;
    });
  }

  function getNode(nodeId: string): NodeRecord | null {
    const row = db.select().from(node).where(eq(node.nodeId, nodeId)).get();
    return row ? rowToRecord(row) : null;
  }

  function createPairingToken(opts: {
    label?: string;
    hubPublicUrl: string;
  }): CreatePairingTokenResult {
    const now = Date.now();
    const tokenId = `pair_${randomUUID().slice(0, 12)}`;
    const rawToken = `omnp_${randomBytes(24).toString("base64url")}`;
    const expiresAt = now + PAIRING_TTL_MS;
    const label = (opts.label ?? "").trim();

    db.insert(nodePairingToken)
      .values({
        tokenId,
        tokenHash: sha256Hex(rawToken),
        label,
        expiresAt,
        usedAt: null,
        usedByNodeId: null,
        createdAt: now,
      })
      .run();

    const hubUrl = opts.hubPublicUrl.replace(/\/+$/, "");
    const nameFlag = label ? ` --name "${label.replace(/"/g, '\\"')}"` : "";
    const command = `oma link pair --hub ${hubUrl} --token ${rawToken}${nameFlag} --root ~/code`;

    return { tokenId, token: rawToken, label, expiresAt, command };
  }

  function pairNode(input: PairNodeInput): PairNodeResult {
    const rawToken = input.token?.trim();
    if (!rawToken) throw new ValidationError("Pairing token is required");
    const hash = sha256Hex(rawToken);
    const tokRow = db
      .select()
      .from(nodePairingToken)
      .where(eq(nodePairingToken.tokenHash, hash))
      .get();

    const now = Date.now();
    if (!tokRow) throw new HttpError("Invalid pairing token", 401);
    if (tokRow.usedAt !== null) throw new ConflictError("Pairing token already used");
    if (tokRow.expiresAt < now) throw new HttpError("Pairing token expired", 401);
    const nodeId = `node_${randomUUID().slice(0, 12)}`;
    const nodeToken = `omnt_${randomBytes(32).toString("base64url")}`;
    const name = input.name?.trim() || tokRow.label || input.hostname || nodeId;

    db.insert(node)
      .values({
        nodeId,
        name,
        kind: "remote",
        hostname: input.hostname ?? "",
        os: input.os ?? "linux",
        arch: input.arch ?? "x64",
        version: input.version ?? "",
        tokenHash: sha256Hex(nodeToken),
        capabilitiesJson: JSON.stringify(input.capabilities ?? [...NODE_CAPABILITIES]),
        harnessesJson: JSON.stringify(input.harnesses ?? []),
        rootsJson: JSON.stringify(input.roots ?? []),
        maxConcurrentRuns: Math.max(1, input.maxConcurrentRuns ?? 4),
        status: "offline",
        lastSeenAt: null,
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    db.update(nodePairingToken)
      .set({ usedAt: now, usedByNodeId: nodeId })
      .where(eq(nodePairingToken.tokenId, tokRow.tokenId))
      .run();

    const managerPubKeys = opts?.managerPubKeys?.() ?? [];
    return {
      nodeId,
      nodeToken,
      name,
      ...(managerPubKeys.length > 0 ? { managerPubKeys } : {}),
    };
  }

  function authenticateNode(nodeId: string, rawToken: string): NodeRecord | null {
    if (!nodeId || !rawToken) return null;
    const row = db.select().from(node).where(eq(node.nodeId, nodeId)).get();
    if (!row || row.revokedAt !== null || !row.tokenHash) return null;
    if (sha256Hex(rawToken) !== row.tokenHash) return null;
    return rowToRecord(row);
  }

  function markOnline(
    nodeId: string,
    hello: {
      name?: string;
      hostname?: string;
      os?: NodeOs;
      arch?: string;
      version?: string;
      capabilities?: NodeCapability[];
      harnesses?: NodeHarnessInfo[];
      roots?: string[];
      maxConcurrentRuns?: number;
    },
  ): NodeRecord | null {
    const existing = db.select().from(node).where(eq(node.nodeId, nodeId)).get();
    if (!existing) return null;
    const now = Date.now();
    db.update(node)
      .set({
        ...(hello.name ? { name: hello.name } : {}),
        ...(hello.hostname !== undefined ? { hostname: hello.hostname } : {}),
        ...(hello.os ? { os: hello.os } : {}),
        ...(hello.arch ? { arch: hello.arch } : {}),
        ...(hello.version !== undefined ? { version: hello.version } : {}),
        ...(hello.capabilities ? { capabilitiesJson: JSON.stringify(hello.capabilities) } : {}),
        ...(hello.harnesses ? { harnessesJson: JSON.stringify(hello.harnesses) } : {}),
        ...(hello.roots ? { rootsJson: JSON.stringify(hello.roots) } : {}),
        ...(typeof hello.maxConcurrentRuns === "number" && hello.maxConcurrentRuns > 0
          ? { maxConcurrentRuns: Math.floor(hello.maxConcurrentRuns) }
          : {}),
        status: "online",
        lastSeenAt: now,
        updatedAt: now,
      })
      .where(eq(node.nodeId, nodeId))
      .run();
    const updated = db.select().from(node).where(eq(node.nodeId, nodeId)).get();
    return updated ? rowToRecord(updated) : null;
  }

  function markOffline(nodeId: string): void {
    if (nodeId === LOCAL_NODE_ID) return;
    const now = Date.now();
    db.update(node).set({ status: "offline", updatedAt: now }).where(eq(node.nodeId, nodeId)).run();
  }

  function touchLastSeen(nodeId: string): void {
    const now = Date.now();
    db.update(node).set({ lastSeenAt: now, updatedAt: now }).where(eq(node.nodeId, nodeId)).run();
  }

  function updateNode(
    nodeId: string,
    patch: { name?: string; roots?: string[]; maxConcurrentRuns?: number },
  ): NodeRecord {
    const existing = db.select().from(node).where(eq(node.nodeId, nodeId)).get();
    if (!existing) throw new NotFoundError("Node", nodeId);
    const now = Date.now();
    db.update(node)
      .set({
        ...(patch.name?.trim() ? { name: patch.name.trim() } : {}),
        ...(patch.roots ? { rootsJson: JSON.stringify(patch.roots) } : {}),
        ...(typeof patch.maxConcurrentRuns === "number" && patch.maxConcurrentRuns > 0
          ? { maxConcurrentRuns: Math.floor(patch.maxConcurrentRuns) }
          : {}),
        updatedAt: now,
      })
      .where(eq(node.nodeId, nodeId))
      .run();
    const row = db.select().from(node).where(eq(node.nodeId, nodeId)).get()!;
    return rowToRecord(row);
  }

  function revokeNode(nodeId: string): NodeRecord {
    if (nodeId === LOCAL_NODE_ID) {
      throw new ValidationError("Cannot revoke the built-in local node");
    }
    const existing = db.select().from(node).where(eq(node.nodeId, nodeId)).get();
    if (!existing) throw new NotFoundError("Node", nodeId);
    const now = Date.now();
    db.update(node)
      .set({ revokedAt: now, tokenHash: null, status: "offline", updatedAt: now })
      .where(eq(node.nodeId, nodeId))
      .run();
    const row = db.select().from(node).where(eq(node.nodeId, nodeId)).get()!;
    return rowToRecord(row);
  }

  function deleteNode(nodeId: string): void {
    if (nodeId === LOCAL_NODE_ID) {
      throw new ValidationError("Cannot delete the built-in local node");
    }
    const existing = db.select().from(node).where(eq(node.nodeId, nodeId)).get();
    if (!existing) throw new NotFoundError("Node", nodeId);
    db.delete(node).where(eq(node.nodeId, nodeId)).run();
  }

  return {
    ensureLocalNode,
    listNodes,
    getNode,
    createPairingToken,
    pairNode,
    authenticateNode,
    markOnline,
    markOffline,
    touchLastSeen,
    updateNode,
    revokeNode,
    deleteNode,
    getManagerPublicKeys() {
      return opts?.managerPubKeys?.() ?? [];
    },
  };
}
