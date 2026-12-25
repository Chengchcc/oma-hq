import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve, sep } from "node:path";
import type { Ed25519PublicKeyEntry } from "@chengchenccc/message";

export interface NodePaths {
  dir: string;
  socketPath: string;
  pidPath: string;
  logPath: string;
  linkConfigPath: string;
}

export interface NodeLinkConfig {
  hubUrl: string;
  nodeId: string;
  nodeToken: string;
  name: string;
  roots: string[];
  maxConcurrentRuns: number;
  pairedAt: number;
  /** ADR 0090 D2: Manager Ed25519 public keys pinned at pair time to verify executable frames. */
  managerPubKeys?: Ed25519PublicKeyEntry[];
}

export function resolveNodePaths(env: NodeJS.ProcessEnv = process.env): NodePaths {
  const base =
    env.OMA_NODE_HOME?.trim() || join(env.OMA_HOME?.trim() || join(homedir(), ".oma"), "node");
  return {
    dir: base,
    socketPath: join(base, "node.sock"),
    pidPath: join(base, "node.pid"),
    logPath: join(base, "node.log"),
    linkConfigPath: join(base, "link.json"),
  };
}

export function ensureNodeDir(paths: NodePaths): void {
  if (!existsSync(paths.dir)) {
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  }
}

export function loadLinkConfig(paths: NodePaths): NodeLinkConfig | null {
  if (!existsSync(paths.linkConfigPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(paths.linkConfigPath, "utf8")) as Partial<NodeLinkConfig>;
    if (!raw.hubUrl || !raw.nodeId || !raw.nodeToken) return null;
    return {
      hubUrl: raw.hubUrl,
      nodeId: raw.nodeId,
      nodeToken: raw.nodeToken,
      name: raw.name || hostname(),
      roots: Array.isArray(raw.roots) ? raw.roots : [],
      maxConcurrentRuns:
        typeof raw.maxConcurrentRuns === "number" && raw.maxConcurrentRuns > 0
          ? raw.maxConcurrentRuns
          : 4,
      pairedAt: typeof raw.pairedAt === "number" ? raw.pairedAt : Date.now(),
      ...(Array.isArray(raw.managerPubKeys)
        ? {
            managerPubKeys: raw.managerPubKeys.filter((k): k is Ed25519PublicKeyEntry =>
              Boolean(k && typeof k.kid === "string" && typeof k.pubKey === "string"),
            ),
          }
        : {}),
    };
  } catch {
    return null;
  }
}

export function saveLinkConfig(paths: NodePaths, config: NodeLinkConfig): void {
  ensureNodeDir(paths);
  writeFileSync(paths.linkConfigPath, `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o600,
  });
}

export function clearLinkConfig(paths: NodePaths): void {
  if (existsSync(paths.linkConfigPath)) {
    rmSync(paths.linkConfigPath, { force: true });
  }
}

function canonicalizePath(target: string): string {
  const abs = resolve(target);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Check whether `cwd` is allowed by the Node's configured `roots` allowlist.
 * Empty `roots` allows any existing directory (explicit opt-out / local mode).
 */
export function isPathAllowed(cwd: string, roots: readonly string[]): boolean {
  if (roots.length === 0) return true;
  const target = canonicalizePath(cwd);
  for (const root of roots) {
    if (!root.trim()) continue;
    const base = canonicalizePath(root);
    if (target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)) {
      return true;
    }
  }
  return false;
}

export function normalizeHubWsUrl(hubUrl: string, nodeId: string, token: string): string {
  const trimmed = hubUrl.trim().replace(/\/+$/, "");
  const wsBase = trimmed.startsWith("https://")
    ? `wss://${trimmed.slice("https://".length)}`
    : trimmed.startsWith("http://")
      ? `ws://${trimmed.slice("http://".length)}`
      : trimmed;
  const url = new URL(`${wsBase}/ws/node`);
  url.searchParams.set("nodeId", nodeId);
  url.searchParams.set("token", token);
  return url.toString();
}
