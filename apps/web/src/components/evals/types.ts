import type { EvalTargetKind } from "@/features/ops/eval-form";
import type { EvalRunRow, EvalSuiteRow } from "@/lib/api";
import type { StatusLook } from "@/lib/status";

export type EvalWorkspaceMode = "golden-sets" | "dimension";
export type DimensionTab = "runs" | "diff" | "coverage";

export interface InlineTraceSelection {
  readonly key: string;
  readonly label: string;
  readonly runId?: string | null;
  readonly workflowExecutionId?: string | null;
  readonly workflowId?: string | null;
}

export interface ActualModelRefLike {
  readonly backendKind: string;
  readonly modelId: string;
  readonly harnessModel?: string;
  readonly reasoningEffort?: string;
}

export interface EraVersionEntry {
  version: string;
  count: number;
  successRate: number | null;
  toolErrorRate: number | null;
  feedbackUp: number;
  feedbackDown: number;
  p95DurationMs: number | null;
  evalRun: EvalRunRow | null;
}

export interface AssetCoverageRow {
  ref: string;
  name: string;
  subtitle?: string;
  eraVersion: string | null;
  eraCount: number;
  eraSuccessRate: number | null;
  eraToolErrorRate: number | null;
  eraFeedbackUp: number;
  eraFeedbackDown: number;
  eraP95DurationMs: number | null;
  eraVersions: EraVersionEntry[];
  eraNote?: string;
  suites: EvalSuiteRow[];
  totalCases: number;
  latestRun: EvalRunRow | null;
  isEvalStale: boolean;
}

export const KIND_LABELS: Record<EvalTargetKind, string> = {
  agent: "Persona",
  skill: "Skill",
  workflow: "Workflow",
};

export const GRADER_LABELS: Record<string, string> = {
  skill_activated: "Skill activation",
  tool_called: "Tool called",
  tool_forbidden: "Tool forbidden",
  workflow_outcome: "Workflow outcome",
  output_match: "Output match",
  command_check: "Command check",
  llm_judge: "LLM judge",
  artifact_produced: "Artifact produced",
};

export const SKILL_MODE_LABELS: Record<string, string> = {
  with_skill: "With Skill",
  without_skill: "Without Skill (Bare)",
  natural: "Natural Trigger",
};

export function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined) return "—";
  return `${Math.round(v * 100)}%`;
}

export function fmtPassSummary(run: EvalRunRow | null | undefined): string {
  const s = run?.summary;
  if (!s) return "—";
  const base = `${s.passedTrials}/${s.totalTrials} (${fmtPct(s.passRate)})`;
  if (run && run.trials > 1) {
    return `${base} · pass^${run.trials} ${fmtPct(s.passPowK)}`;
  }
  return base;
}

export function formatActualModelRef(ref: ActualModelRefLike | null | undefined): string {
  if (!ref) return "";
  const primary = ref.harnessModel || ref.modelId;
  return ref.reasoningEffort ? `${primary} (${ref.reasoningEffort})` : primary;
}

export function detectModelDrift(
  run: EvalRunRow,
  actual: ActualModelRefLike | null | undefined,
): { requested: string; actual: string } | null {
  if (!actual) return null;
  const reqModel = run.modelRef?.trim() || null;
  const reqEffort = run.reasoningEffort?.trim() || null;
  if (!reqModel && !reqEffort) return null;
  const actModel = actual.harnessModel || actual.modelId;
  const actEffort = actual.reasoningEffort || null;
  const modelMismatch =
    reqModel !== null && actModel !== reqModel && !actModel.endsWith(`/${reqModel}`);
  const effortMismatch = reqEffort !== null && actEffort !== reqEffort;
  if (!modelMismatch && !effortMismatch) return null;
  return {
    requested: [reqModel ?? "default", reqEffort ? `(${reqEffort})` : ""].filter(Boolean).join(" "),
    actual: formatActualModelRef(actual),
  };
}

export function datasetKindOf(suite: EvalSuiteRow): "conversation" | "workflow" {
  const explicit = (suite as { datasetKind?: "conversation" | "workflow" }).datasetKind;
  if (explicit) return explicit;
  return suite.target?.kind === "workflow" ? "workflow" : "conversation";
}

export function isSuiteCompatibleWith(suite: EvalSuiteRow, targetKind: EvalTargetKind): boolean {
  if (suite.target) return suite.target.kind === targetKind;
  const dk = datasetKindOf(suite);
  return targetKind === "workflow" ? dk === "workflow" : dk === "conversation";
}

export function runStatusBadge(status: string): StatusLook {
  switch (status) {
    case "completed":
      return { label: "completed", shape: "●", tone: "ok" };
    case "running":
      return { label: "running", shape: "●", tone: "live" };
    case "budget_stopped":
      return { label: "budget stopped", shape: "◐", tone: "warn" };
    case "cancelled":
      return { label: "cancelled", shape: "○", tone: "muted" };
    default:
      return { label: status, shape: "✕", tone: "err" };
  }
}

export function diffChangeBadge(change: string): StatusLook {
  switch (change) {
    case "regressed":
      return { label: "regressed", shape: "✕", tone: "err" };
    case "improved":
      return { label: "improved", shape: "▲", tone: "ok" };
    case "unchanged_pass":
      return { label: "pass", shape: "●", tone: "ok" };
    case "unchanged_fail":
      return { label: "still failing", shape: "○", tone: "warn" };
    default:
      return { label: change, shape: "·", tone: "muted" };
  }
}
