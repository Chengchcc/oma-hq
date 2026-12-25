import type {
  Ed25519PublicKeyEntry,
  NodeCapability,
  NodeHarnessInfo,
  NodeHostKind,
  NodeOs,
  NodeProblem,
  NodeSysMetrics,
} from "@chengchenccc/message";

export const LOCAL_NODE_ID = "local" as const;

export interface NodeRecord {
  nodeId: string;
  name: string;
  kind: NodeHostKind;
  hostname: string;
  os: NodeOs;
  arch: string;
  version: string;
  capabilities: NodeCapability[];
  harnesses: NodeHarnessInfo[];
  roots: string[];
  maxConcurrentRuns: number;
  status: "online" | "offline";
  lastSeenAt: number | null;
  revokedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface NodeMetricsPoint {
  ts: number;
  cpuPct: number;
  memPct: number;
  memUsedMb: number;
  memTotalMb: number;
  diskFreeGb: number;
  diskPct: number;
  activeAcp: number;
  activePty: number;
}

export interface NodeLiveSnapshot {
  connected: boolean;
  rttMs: number | null;
  activeAcp: number;
  activePty: number;
  metrics: NodeSysMetrics | null;
  problems: NodeProblem[];
}

export interface NodeWithLive extends NodeRecord {
  live: NodeLiveSnapshot;
}

export interface CreatePairingTokenResult {
  tokenId: string;
  token: string;
  label: string;
  expiresAt: number;
  command: string;
}

export interface PairNodeInput {
  token: string;
  name: string;
  hostname?: string;
  os?: NodeOs;
  arch?: string;
  version?: string;
  roots?: string[];
  harnesses?: NodeHarnessInfo[];
  capabilities?: NodeCapability[];
  maxConcurrentRuns?: number;
}

export interface PairNodeResult {
  nodeId: string;
  nodeToken: string;
  name: string;
  /** ADR 0090 D2: Manager Ed25519 public keys pinned by the Node on pair. */
  managerPubKeys?: Ed25519PublicKeyEntry[];
}

export interface NodeLinkEvent {
  nodeId: string;
  kind: "interrupted" | "resumed";
  ts: number;
  reason?: string;
}
