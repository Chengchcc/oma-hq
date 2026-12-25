import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import type { SkillSyncFile } from "@chengchenccc/message";
import type { NodeGateway } from "./gateway.js";

/** ADR 0089 D6: collect a Hub skill root directory into content-hashed chunks
 *  (each chunk <= 180 KiB, safely under Hub's 256 KiB single-frame limit) and
 *  materialize them on a remote execution Node via signed `skill.sync` frames. */

const SKIP_DIRS = new Set([".git", "node_modules", ".DS_Store"]);
const MAX_CHUNK_BYTES = 180 * 1024;
const MAX_FILE_BYTES = 160 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;

export interface CollectedSkillBundle {
  readonly bundleId: string;
  readonly contentHash: string;
  readonly chunks: readonly SkillSyncFile[][];
}

function isLikelyText(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return false;
  }
  return true;
}

export function collectSkillBundle(skillRoot: string): CollectedSkillBundle | null {
  if (!skillRoot || !existsSync(skillRoot)) return null;
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(resolve(skillRoot));
  } catch {
    return null;
  }

  const files: SkillSyncFile[] = [];
  let totalBytes = 0;

  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        // Resolve symlink only if it stays inside canonicalRoot.
        try {
          const target = realpathSync(full);
          if (target !== canonicalRoot && !target.startsWith(`${canonicalRoot}${sep}`)) continue;
          stat = lstatSync(target);
        } catch {
          continue;
        }
      }
      if (stat.isDirectory()) {
        walk(full);
        continue;
      }
      if (!stat.isFile()) continue;
      if (stat.size > MAX_FILE_BYTES) continue;
      if (totalBytes + stat.size > MAX_TOTAL_BYTES) continue;

      const buf = readFileSync(full);
      totalBytes += buf.byteLength;
      const rel = relative(canonicalRoot, full).split(sep).join("/");
      const text = isLikelyText(buf);
      files.push({
        relativePath: rel,
        content: text ? buf.toString("utf8") : buf.toString("base64"),
        encoding: text ? "utf8" : "base64",
      });
    }
  };

  walk(canonicalRoot);
  if (files.length === 0) return null;
  // Codepoint sort makes bundle hashes 100% locale-independent across OSes.
  files.sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
  );

  const hash = createHash("sha256");
  for (const f of files) {
    hash.update(f.relativePath);
    hash.update("\0");
    hash.update(f.encoding ?? "utf8");
    hash.update("\0");
    hash.update(f.content);
    hash.update("\0");
  }
  const contentHash = hash.digest("hex").slice(0, 16);
  const pathHash = createHash("sha256").update(canonicalRoot).digest("hex").slice(0, 6);
  const bundleId = `${basename(canonicalRoot)}_${pathHash}`;

  const chunks: SkillSyncFile[][] = [];
  let current: SkillSyncFile[] = [];
  let currentBytes = 0;
  for (const f of files) {
    const approxBytes =
      Buffer.byteLength(f.relativePath, "utf8") + Buffer.byteLength(f.content, "utf8") + 64;
    if (current.length > 0 && currentBytes + approxBytes > MAX_CHUNK_BYTES) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(f);
    currentBytes += approxBytes;
  }
  if (current.length > 0) chunks.push(current);

  return { bundleId, contentHash, chunks };
}

/** Sync a run's Hub skillRoots onto a remote Node and return the Node-local materialized paths. */
export async function syncSkillRootsToNode(
  gateway: Pick<NodeGateway, "syncSkillBundle">,
  nodeId: string,
  skillRoots: readonly string[],
): Promise<string[]> {
  const remoteRoots: string[] = [];
  for (const root of skillRoots) {
    const bundle = collectSkillBundle(root);
    if (!bundle) continue;
    let materializedRoot = "";
    for (let i = 0; i < bundle.chunks.length; i += 1) {
      const res = await gateway.syncSkillBundle(nodeId, {
        bundleId: bundle.bundleId,
        contentHash: bundle.contentHash,
        files: bundle.chunks[i]!,
        reset: i === 0,
        commit: i === bundle.chunks.length - 1,
      });
      materializedRoot = res.rootPath;
      // On chunk 0 cache hit, the full bundle is already materialized on the Node.
      if (i === 0 && res.skipped) break;
    }
    if (materializedRoot) remoteRoots.push(materializedRoot);
  }
  return remoteRoots;
}
