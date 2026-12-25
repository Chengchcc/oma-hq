import { parseResourceUri } from "@chengchenccc/api-contract";
import type { EntityLabels } from "../../infra/entity-labels.js";
import { HttpError } from "../../infra/errors.js";
/** Artifact domain model: single-file artifacts addressed by
 *  `artifacts://[@<hubId>/]<folder>/<filename>` URLs, stored under backend dataDir. */

export interface ArtifactRef {
  folder: string;
  filename: string;
  hubId?: string;
}

export interface ArtifactSource {
  runId?: string;
  conversationId?: string;
  requirementId?: string;
  workflowExecutionId?: string;
  agentId?: string;
  projectId?: string;
}

export interface ArtifactListFilter {
  folder?: string;
  requirementId?: string;
  conversationId?: string;
  workflowExecutionId?: string;
  agentId?: string;
  projectId?: string;
  runId?: string;
}

export interface ArtifactUploadInput {
  folder: string;
  filename: string;
  content: string;
  /** utf8 = text; base64 = binary. Default utf8. */
  encoding?: "utf8" | "base64";
  /** Optional run/requirement/conversation/workflow provenance (ADR 0082 D1). */
  source?: ArtifactSource;
  /** ADR 0089 Phase C: execution node holding this artifact's bytes (default `"local"`). */
  nodeId?: string;
  /** ADR 0089 Phase C: path on the remote node when `nodeId !== "local"`. */
  nodePath?: string;
}

export interface ArtifactMeta {
  url: string;
  folder: string;
  filename: string;
  size: number;
  mimeType: string;
  encoding: "utf8" | "base64";
  updatedAt: number;
  /** Content ledger: sha256 of the bytes on disk. Absent for artifacts
   *  uploaded before the ledger existed — "nothing recorded" is a different
   *  fact from "mismatch", so it stays optional. */
  sha256?: string;
  source?: ArtifactSource;
  /** Human-readable display names for the provenance links (ADR 0082 D5). */
  labels?: EntityLabels;
  /** ADR 0089 Phase C: execution node holding this artifact's bytes (default `"local"`). */
  nodeId?: string;
  /** ADR 0089 Phase C: path on the remote node when `nodeId !== "local"`. */
  nodePath?: string;
}

export interface ArtifactDeliverInput {
  artifactUrl: string;
  toNode: string;
  destPath: string;
  force?: boolean;
  actor?: string;
}

export interface ResourceDeliveryRecord {
  id: string;
  resource: string;
  sourceNode: string;
  targetNode: string;
  destPath: string;
  status: "pending" | "completed" | "failed";
  bytes: number;
  sha256: string | null;
  actor: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  reused?: boolean;
}

/** Re-reading an artifact and comparing it with its ledger entry. `expected`
 *  is undefined when nothing was recorded; `ok` is then false, never a
 *  silent pass. */
export interface ArtifactVerification {
  ok: boolean;
  expected?: string;
  actual: string;
}

export interface ArtifactContent {
  content: string;
  encoding: "utf8" | "base64";
  mimeType: string;
  size: number;
}

/** Parse `artifacts://[@<hubId>/]<folder>/<filename>` into a safe ref. Throws on
 *  malformed URLs / path escapes. */
export function parseArtifactUrl(url: string): ArtifactRef {
  const parsed = parseResourceUri(url.trim());
  if (!parsed || parsed.kind !== "artifact") {
    throw new HttpError(`invalid artifact URL: ${url}`, 400);
  }
  return {
    folder: parsed.folder,
    filename: parsed.filename,
    ...(parsed.hubId ? { hubId: parsed.hubId } : {}),
  };
}

/** Split a `folder/filename` path, rejecting `../` / absolute / drive prefixes. */
export function splitPath(path: string): [string, string] {
  const normalized = path.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new HttpError(`unsafe artifact path: ${path}`, 400);
  }
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length < 2) throw new Error(`artifact path must be folder/filename: ${path}`);
  const filename = parts.pop()!;
  const folder = parts.join("/");
  for (const p of parts) {
    if (p === ".." || p === "." || p.startsWith("/") || /^[a-zA-Z]:/.test(p)) {
      throw new HttpError(`unsafe artifact folder segment: ${p}`, 400);
    }
  }
  if (filename === ".." || filename === "." || filename.includes("/") || filename === "*") {
    throw new HttpError(`unsafe artifact filename: ${filename}`, 400);
  }
  return [folder, filename];
}

export function artifactUrl(ref: ArtifactRef): string {
  return `artifacts://${ref.folder}/${ref.filename}`;
}
