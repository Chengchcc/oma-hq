import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { parseNodeRootSpec } from "@chengchenccc/message";
import { and, desc, eq, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { resourceDelivery } from "../../infra/db/schema.js";
import { HttpError } from "../../infra/errors.js";
import type { NodeGateway } from "../nodes/gateway.js";
import {
  type ArtifactContent,
  type ArtifactDeliverInput,
  type ArtifactListFilter,
  type ArtifactMeta,
  type ArtifactRef,
  type ArtifactUploadInput,
  type ArtifactVerification,
  artifactUrl,
  parseArtifactUrl,
  type ResourceDeliveryRecord,
  splitPath,
} from "./domain.js";
import type { ArtifactPort } from "./ports.js";

export type ArtifactSpliceTransferFn = (input: {
  fromNodeId: string;
  toNodeId: string;
  sourcePath: string;
  destPath: string;
  expectedSha256?: string;
  force?: boolean;
}) => Promise<{ ok: boolean; bytes: number; sha256?: string; error?: string }>;

export interface ArtifactServiceOptions {
  db?: Database;
  nodeGateway?: NodeGateway;
  /** Optional 3-process Hub splice transfer (`Node A -> Hub -> Node B`, ADR 0090 Phase 4). */
  spliceTransfer?: ArtifactSpliceTransferFn;
  /** ADR 0089 D9: allowed local root specs (`path[:ro|:rw]`) enforced on `toNode === "local"`
   *  delivery writes so `POST /api/artifacts/deliver` cannot write arbitrary host files. */
  getLocalAllowedRoots?: () => readonly string[];
  idGen?: () => string;
}

function canonicalizeLocalPath(target: string): string {
  const abs = resolve(target);
  try {
    return realpathSync(abs);
  } catch {
    const trailing: string[] = [];
    let cur = abs;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      const base = cur.slice(parent.endsWith(sep) ? parent.length : parent.length + 1);
      trailing.unshift(base);
      cur = parent;
      if (existsSync(cur)) {
        try {
          return join(realpathSync(cur), ...trailing);
        } catch {
          return join(cur, ...trailing);
        }
      }
    }
  }
}

function assertLocalWriteAllowed(destPath: string, roots: readonly string[]): void {
  if (roots.length === 0) {
    throw new HttpError("Local artifact delivery denied: no allowed local roots configured", 403);
  }
  const target = canonicalizeLocalPath(destPath);
  let bestMatch: { baseLen: number; mode: "ro" | "rw" } | null = null;
  for (const raw of roots) {
    const spec = parseNodeRootSpec(raw);
    if (!spec.path) continue;
    const base = canonicalizeLocalPath(spec.path);
    const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
    if (target === base || target.startsWith(prefix)) {
      if (!bestMatch || base.length > bestMatch.baseLen) {
        bestMatch = { baseLen: base.length, mode: spec.mode };
      }
    }
  }
  if (!bestMatch) {
    throw new HttpError(
      `Local artifact delivery denied: "${destPath}" is outside allowed local roots`,
      403,
    );
  }
  if (bestMatch.mode === "ro") {
    throw new HttpError(
      `Local artifact delivery denied: "${destPath}" is inside a read-only (:ro) root`,
      403,
    );
  }
}

export interface ArtifactService {
  upload(input: ArtifactUploadInput): Promise<ArtifactMeta>;
  download(url: string): Promise<ArtifactContent>;
  list(filter?: string | ArtifactListFilter): Promise<ArtifactMeta[]>;
  getMeta(url: string): Promise<ArtifactMeta | null>;
  delete(url: string): Promise<boolean>;
  exists(url: string): Promise<boolean>;
  verify(url: string): Promise<ArtifactVerification | null>;
  backfill(): Promise<number>;
  /** Delete artifacts older than `days`, sidecars included. 0 (or less) keeps
   *  everything: these are the user's own files, so age alone never deletes. */
  purgeOlderThan(days: number): Promise<number>;
  /** ADR 0089 Phase C: explicitly deliver an artifact to a target node path (idempotent on
   *  `(resource, targetNode, destPath, sha256)` unless `force=true`). */
  deliver(input: ArtifactDeliverInput): Promise<ResourceDeliveryRecord>;
  /** List cross-node delivery audit records (`resource_delivery` table). */
  listDeliveries(filter?: {
    resource?: string;
    targetNode?: string;
    limit?: number;
  }): Promise<ResourceDeliveryRecord[]>;
}

function toDeliveryRecord(row: typeof resourceDelivery.$inferSelect): ResourceDeliveryRecord {
  return {
    id: row.id,
    resource: row.resource,
    sourceNode: row.sourceNode,
    targetNode: row.targetNode,
    destPath: row.destPath,
    status: row.status as ResourceDeliveryRecord["status"],
    bytes: row.bytes,
    sha256: row.sha256 ?? null,
    actor: row.actor ?? null,
    error: row.error ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function createArtifactService(
  port: ArtifactPort,
  opts?: ArtifactServiceOptions,
): ArtifactService {
  const deliveryDb = opts?.db
    ? drizzle(opts.db, { schema: { resourceDelivery }, casing: "snake_case" })
    : null;
  const genId = opts?.idGen ?? (() => `del_${randomUUID().slice(0, 12)}`);

  async function lookupMeta(url: string): Promise<ArtifactMeta | null> {
    if (port.getMeta) return port.getMeta(url);
    const all = await port.list();
    return all.find((a) => a.url === url) ?? null;
  }

  return {
    async upload(input) {
      const [folder, filename] = splitPath(`${input.folder}/${input.filename}`);
      const ref: ArtifactRef = { folder, filename };
      return port.put({ ...input, folder: ref.folder, filename: ref.filename });
    },
    async download(url) {
      const ref = parseArtifactUrl(url);
      const canonical = artifactUrl(ref);
      const meta = await lookupMeta(canonical);
      if (meta?.nodeId && meta.nodeId !== "local") {
        const gw = opts?.nodeGateway;
        if (!gw || !gw.isNodeOnline(meta.nodeId)) {
          throw new HttpError(
            `artifact host node "${meta.nodeId}" is offline; retry when node reconnects`,
            503,
          );
        }
        const remotePath = meta.nodePath;
        if (!remotePath) {
          throw new HttpError(
            `remote artifact ${canonical} on node "${meta.nodeId}" has no recorded nodePath`,
            404,
          );
        }
        const res = await gw.artifactGet(meta.nodeId, remotePath);
        if (!res.ok || typeof res.contentBase64 !== "string") {
          throw new HttpError(res.error || `failed to fetch remote artifact: ${canonical}`, 502);
        }
        const buf = Buffer.from(res.contentBase64, "base64");
        const content = meta.encoding === "base64" ? res.contentBase64 : buf.toString("utf8");
        return {
          content,
          encoding: meta.encoding,
          mimeType: meta.mimeType,
          size: res.bytes ?? buf.byteLength,
        };
      }

      const rec = await port.get(ref);
      if (!rec) {
        // Helpful recovery hint when an agent drops a file extension (e.g. `.md`).
        let suggestion = "";
        try {
          const siblings = await port.list(ref.folder);
          const prefix = `${ref.filename}.`;
          const matches = siblings.filter((m) => m.filename.startsWith(prefix));
          if (matches.length === 1) {
            suggestion = ` (did you mean ${matches[0]!.url}?)`;
          } else if (matches.length > 1) {
            suggestion = ` (did you mean one of: ${matches
              .slice(0, 3)
              .map((m) => m.url)
              .join(", ")}?)`;
          }
        } catch {
          /* best-effort hint only */
        }
        throw new HttpError(`artifact not found: ${url}${suggestion}`, 404);
      }
      return {
        content: rec.content,
        encoding: rec.encoding,
        mimeType: rec.mimeType,
        size: rec.size,
      };
    },
    async list(filter) {
      return port.list(filter);
    },
    async getMeta(url) {
      parseArtifactUrl(url);
      return lookupMeta(url);
    },
    async delete(url) {
      return port.delete(url);
    },
    async exists(url) {
      return port.exists(url);
    },
    async verify(url) {
      return port.verify(url);
    },
    async backfill() {
      return (await port.backfill?.()) ?? 0;
    },
    async purgeOlderThan(days) {
      if (!(days > 0)) return 0;
      const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
      let removed = 0;
      for (const meta of await port.list()) {
        if (meta.updatedAt >= cutoff) continue;
        if (await port.delete(meta.url)) removed += 1;
      }
      return removed;
    },
    async deliver(input) {
      const ref = parseArtifactUrl(input.artifactUrl);
      const canonical = artifactUrl(ref);
      const toNode = input.toNode.trim();
      const destPath = input.destPath.trim();
      if (!toNode || !destPath) {
        throw new HttpError("toNode and destPath are required", 400);
      }
      const meta = await lookupMeta(canonical);
      if (!meta) {
        throw new HttpError(`artifact not found: ${canonical}`, 404);
      }
      const sourceNode = meta.nodeId ?? "local";
      const force = Boolean(input.force);

      // Idempotency: reuse a completed delivery with matching (resource, targetNode, destPath, sha256).
      if (deliveryDb && !force && meta.sha256) {
        const existing = await deliveryDb
          .select()
          .from(resourceDelivery)
          .where(
            and(
              eq(resourceDelivery.resource, canonical),
              eq(resourceDelivery.targetNode, toNode),
              eq(resourceDelivery.destPath, destPath),
              eq(resourceDelivery.sha256, meta.sha256),
              eq(resourceDelivery.status, "completed"),
            ),
          )
          .orderBy(desc(resourceDelivery.updatedAt))
          .limit(1);
        if (existing[0]) {
          return { ...toDeliveryRecord(existing[0]), reused: true };
        }
      }

      const now = Date.now();
      const deliveryId = genId();
      if (deliveryDb) {
        await deliveryDb.insert(resourceDelivery).values({
          id: deliveryId,
          resource: canonical,
          sourceNode,
          targetNode: toNode,
          destPath,
          status: "pending",
          bytes: 0,
          sha256: meta.sha256 ?? null,
          actor: input.actor ?? null,
          error: null,
          createdAt: now,
          updatedAt: now,
        });
      }

      const markFailed = async (errMsg: string) => {
        if (deliveryDb) {
          await deliveryDb
            .update(resourceDelivery)
            .set({ status: "failed", error: errMsg, updatedAt: Date.now() })
            .where(eq(resourceDelivery.id, deliveryId));
        }
      };

      const markCompleted = async (bytes: number, sha256: string | null) => {
        const ts = Date.now();
        if (deliveryDb) {
          await deliveryDb
            .update(resourceDelivery)
            .set({ status: "completed", bytes, sha256, error: null, updatedAt: ts })
            .where(eq(resourceDelivery.id, deliveryId));
        }
        return {
          id: deliveryId,
          resource: canonical,
          sourceNode,
          targetNode: toNode,
          destPath,
          status: "completed" as const,
          bytes,
          sha256,
          actor: input.actor ?? null,
          error: null,
          createdAt: now,
          updatedAt: ts,
        };
      };

      const gw = opts?.nodeGateway;
      try {
        // Remote -> Remote: prefer zero-Manager-hop Hub splice when available.
        if (sourceNode !== "local" && toNode !== "local") {
          if (!gw || !gw.isNodeOnline(sourceNode)) {
            const msg = `source node "${sourceNode}" is offline`;
            await markFailed(msg);
            throw new HttpError(msg, 503);
          }
          if (!gw.isNodeOnline(toNode)) {
            const msg = `target node "${toNode}" is offline`;
            await markFailed(msg);
            throw new HttpError(msg, 503);
          }
          const sourcePath = meta.nodePath;
          if (!sourcePath) {
            const msg = `remote artifact ${canonical} has no recorded nodePath`;
            await markFailed(msg);
            throw new HttpError(msg, 404);
          }
          if (opts?.spliceTransfer && meta.sha256) {
            const sp = await opts.spliceTransfer({
              fromNodeId: sourceNode,
              toNodeId: toNode,
              sourcePath,
              destPath,
              expectedSha256: meta.sha256,
              force,
            });
            if (!sp.ok) {
              const msg = sp.error || "Hub splice transfer failed";
              await markFailed(msg);
              const status = msg.toLowerCase().includes("already exists") ? 409 : 502;
              throw new HttpError(msg, status);
            }
            return markCompleted(sp.bytes, sp.sha256 ?? meta.sha256 ?? null);
          }
          // Embedded single-process fallback: read via gateway then put to target.
          const readRes = await gw.artifactGet(sourceNode, sourcePath);
          if (!readRes.ok || typeof readRes.contentBase64 !== "string") {
            const msg = readRes.error || `failed to read artifact from node "${sourceNode}"`;
            await markFailed(msg);
            throw new HttpError(msg, 502);
          }
          const sha = readRes.sha256 ?? meta.sha256;
          const putRes = await gw.artifactPut(toNode, {
            path: destPath,
            contentBase64: readRes.contentBase64,
            sha256: sha,
            force,
          });
          if (!putRes.ok) {
            const msg = putRes.error || `failed to write artifact to node "${toNode}"`;
            await markFailed(msg);
            throw new HttpError(msg, putRes.conflict ? 409 : 502);
          }
          return markCompleted(putRes.bytes ?? readRes.bytes ?? 0, putRes.sha256 ?? sha ?? null);
        }

        // Local -> Remote
        if (sourceNode === "local" && toNode !== "local") {
          if (!gw || !gw.isNodeOnline(toNode)) {
            const msg = `target node "${toNode}" is offline`;
            await markFailed(msg);
            throw new HttpError(msg, 503);
          }
          const rec = await port.get(ref);
          if (!rec) {
            const msg = `artifact bytes not found locally: ${canonical}`;
            await markFailed(msg);
            throw new HttpError(msg, 404);
          }
          const buf =
            rec.encoding === "base64"
              ? Buffer.from(rec.content, "base64")
              : Buffer.from(rec.content, "utf8");
          const sha = rec.sha256 ?? createHash("sha256").update(buf).digest("hex");
          const putRes = await gw.artifactPut(toNode, {
            path: destPath,
            contentBase64: buf.toString("base64"),
            sha256: sha,
            force,
          });
          if (!putRes.ok) {
            const msg = putRes.error || `failed to write artifact to node "${toNode}"`;
            await markFailed(msg);
            throw new HttpError(msg, putRes.conflict ? 409 : 502);
          }
          return markCompleted(putRes.bytes ?? buf.byteLength, putRes.sha256 ?? sha);
        }

        // Remote -> Local OR Local -> Local: strictly enforce local :rw roots before touching host disk.
        assertLocalWriteAllowed(destPath, opts?.getLocalAllowedRoots?.() ?? []);
        let buf: Buffer;
        let sha: string;
        if (sourceNode !== "local") {
          if (!gw || !gw.isNodeOnline(sourceNode)) {
            const msg = `source node "${sourceNode}" is offline`;
            await markFailed(msg);
            throw new HttpError(msg, 503);
          }
          if (!meta.nodePath) {
            const msg = `remote artifact ${canonical} has no recorded nodePath`;
            await markFailed(msg);
            throw new HttpError(msg, 404);
          }
          const readRes = await gw.artifactGet(sourceNode, meta.nodePath);
          if (!readRes.ok || typeof readRes.contentBase64 !== "string") {
            const msg = readRes.error || `failed to read artifact from node "${sourceNode}"`;
            await markFailed(msg);
            throw new HttpError(msg, 502);
          }
          buf = Buffer.from(readRes.contentBase64, "base64");
          sha = createHash("sha256").update(buf).digest("hex");
          if (meta.sha256 && meta.sha256.toLowerCase() !== sha) {
            const msg = `artifact sha256 mismatch (expected ${meta.sha256}, actual ${sha})`;
            await markFailed(msg);
            throw new HttpError(msg, 502);
          }
        } else {
          const rec = await port.get(ref);
          if (!rec) {
            const msg = `artifact bytes not found locally: ${canonical}`;
            await markFailed(msg);
            throw new HttpError(msg, 404);
          }
          buf =
            rec.encoding === "base64"
              ? Buffer.from(rec.content, "base64")
              : Buffer.from(rec.content, "utf8");
          sha = rec.sha256 ?? createHash("sha256").update(buf).digest("hex");
        }

        if (existsSync(destPath) && !force) {
          const existingSha = createHash("sha256").update(readFileSync(destPath)).digest("hex");
          if (existingSha !== sha) {
            const msg = `destination file already exists with different content: ${destPath}`;
            await markFailed(msg);
            throw new HttpError(msg, 409);
          }
          return markCompleted(buf.byteLength, sha);
        }
        mkdirSync(dirname(destPath), { recursive: true });
        writeFileSync(destPath, buf);
        return markCompleted(buf.byteLength, sha);
      } catch (err) {
        if (!(err instanceof HttpError)) {
          const msg = err instanceof Error ? err.message : String(err);
          await markFailed(msg);
          throw new HttpError(msg, 502);
        }
        throw err;
      }
    },
    async listDeliveries(filter) {
      if (!deliveryDb) return [];
      const conds: SQL[] = [];
      if (filter?.resource) conds.push(eq(resourceDelivery.resource, filter.resource));
      if (filter?.targetNode) conds.push(eq(resourceDelivery.targetNode, filter.targetNode));
      const limit = Math.max(1, Math.min(200, filter?.limit ?? 50));
      const rows =
        conds.length > 0
          ? await deliveryDb
              .select()
              .from(resourceDelivery)
              .where(and(...conds))
              .orderBy(desc(resourceDelivery.createdAt))
              .limit(limit)
          : await deliveryDb
              .select()
              .from(resourceDelivery)
              .orderBy(desc(resourceDelivery.createdAt))
              .limit(limit);
      return rows.map(toDeliveryRecord);
    },
  };
}

export { artifactUrl };
