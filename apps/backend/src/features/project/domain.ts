import type { ProjectDeliveryMode } from "../../infra/db/schema.js";

export type { ProjectDeliveryMode };

export interface ProjectRow {
  projectId: string;
  name: string;
  repoUrl: string | null;
  defaultBranch: string | null;
  deliveryMode: ProjectDeliveryMode;
  /** ADR 0089 D2: execution node owning this project ("local" or remote nodeId). */
  nodeId: string;
  /** ADR 0089 D2: optional path on the target node inside its allowed roots. */
  localPath: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateProjectInput {
  name: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  deliveryMode?: ProjectDeliveryMode;
  nodeId?: string;
  localPath?: string | null;
}

export interface UpdateProjectInput {
  name?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  deliveryMode?: ProjectDeliveryMode;
  nodeId?: string;
  localPath?: string | null;
}
