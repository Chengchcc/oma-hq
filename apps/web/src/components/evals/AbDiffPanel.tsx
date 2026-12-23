"use client";

import { ArrowUpRight, GitCompare } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { EvalDiffVisualSummary } from "@/components/ops/EvalCharts";
import { PanelCell, PanelRow, PanelTable, StatusBadge } from "@/components/ops/kit";
import { Button, buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { targetDomainEditHref } from "@/features/ops/eval-form";
import type { EvalRunDiff, EvalRunRow } from "@/lib/api";
import { t } from "@/lib/i18n";
import { ArtifactPreviewStrip } from "./ArtifactPreviewStrip";
import { InlineEvalTracePanel } from "./InlineEvalTracePanel";
import { diffChangeBadge, fmtPct, type InlineTraceSelection, SKILL_MODE_LABELS } from "./types";

function formatRunOption(r: EvalRunRow): string {
  const modeSuffix = r.skillMode ? ` · ${t(SKILL_MODE_LABELS[r.skillMode] ?? r.skillMode)}` : "";
  return `${r.label || r.suiteId}${modeSuffix} (${r.evalRunId.slice(0, 8)})`;
}

export function AbDiffPanel({
  runs,
  baselineId,
  candidateId,
  diff,
  diffFilter,
  diffTrace,
  renderAdoptButtons,
  onBaselineChange,
  onCandidateChange,
  onSwap,
  onDiffFilterChange,
  onSelectTrace,
}: {
  runs: readonly EvalRunRow[];
  baselineId: string;
  candidateId: string;
  diff: EvalRunDiff | undefined;
  diffFilter: "changed" | "all";
  diffTrace: InlineTraceSelection | null;
  renderAdoptButtons: (run: EvalRunRow, regressions?: number) => ReactNode;
  onBaselineChange: (id: string) => void;
  onCandidateChange: (id: string) => void;
  onSwap: () => void;
  onDiffFilterChange: (next: "changed" | "all") => void;
  onSelectTrace: (trace: InlineTraceSelection | null) => void;
}) {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3 rounded-[12px] border border-(--hairline) bg-(--panel) p-4">
        <GitCompare className="size-4 text-(--primary)" />
        <span className="font-mono text-[10px] uppercase text-(--mute)">{t("Baseline")}</span>
        <Select value={baselineId} onValueChange={(v) => onBaselineChange(v ?? "")}>
          <SelectTrigger size="sm" aria-label={t("Baseline")}>
            <SelectValue
              render={(v) => {
                const found = runs.find((r) => r.evalRunId === v);
                return found ? formatRunOption(found) : t("Select baseline run");
              }}
            />
          </SelectTrigger>
          <SelectContent>
            {runs.map((r) => (
              <SelectItem key={r.evalRunId} value={r.evalRunId}>
                {formatRunOption(r)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={!baselineId || !candidateId}
          onClick={onSwap}
        >
          ⇄ {t("Swap")}
        </Button>
        <span className="font-mono text-[10px] uppercase text-(--mute)">{t("Candidate")}</span>
        <Select value={candidateId} onValueChange={(v) => onCandidateChange(v ?? "")}>
          <SelectTrigger size="sm" aria-label={t("Candidate")}>
            <SelectValue
              render={(v) => {
                const found = runs.find((r) => r.evalRunId === v);
                return found ? formatRunOption(found) : t("Select candidate run");
              }}
            />
          </SelectTrigger>
          <SelectContent>
            {runs.map((r) => (
              <SelectItem key={r.evalRunId} value={r.evalRunId}>
                {formatRunOption(r)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {diff ? (
        (() => {
          const changedCases = diff.cases.filter(
            (c) => c.change !== "unchanged_pass" && c.change !== "unchanged_fail",
          );
          const effectiveFilter =
            diffFilter === "changed" && changedCases.length > 0 ? "changed" : "all";
          const visibleDiffCases = effectiveFilter === "changed" ? changedCases : diff.cases;
          const verdictTone =
            diff.regressions > 0
              ? "border-(--err)/45 bg-(--err)/10"
              : diff.improvements > 0
                ? "border-(--ok)/45 bg-(--ok)/10"
                : "border-amber-500/35 bg-amber-500/8";
          const verdictBadgeClass =
            diff.regressions > 0
              ? "bg-(--err) text-white"
              : diff.improvements > 0
                ? "bg-(--ok) text-black"
                : "bg-amber-500/25 text-amber-200";
          const verdictLabel =
            diff.regressions > 0
              ? t("Hold · Regressions")
              : diff.improvements > 0
                ? t("Recommended to adopt")
                : t("No pass-rate change");
          const wfIdForDiff =
            diff.candidate.targetKind === "workflow" ? diff.candidate.targetRef : null;
          return (
            <div className="space-y-4">
              <div
                className={`flex flex-wrap items-center justify-between gap-3 rounded-[12px] border px-4 py-3 ${verdictTone}`}
              >
                <div className="flex flex-wrap items-center gap-2.5">
                  <span
                    className={`shrink-0 whitespace-nowrap rounded-full px-2.5 py-0.5 font-mono text-[11px] font-semibold ${verdictBadgeClass}`}
                  >
                    {verdictLabel}
                  </span>
                  <p className="text-xs text-(--ink-strong)">
                    {diff.regressions > 0
                      ? t(
                          "Regressions detected ({count}). Inspect the failing traces or revert the change in its owning page.",
                          { count: diff.regressions },
                        )
                      : diff.improvements > 0
                        ? t(
                            "Candidate improved {count} case(s) with zero regressions. Review and apply the update on the target page.",
                            { count: diff.improvements },
                          )
                        : t("No pass-rate regressions between baseline and candidate.")}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {renderAdoptButtons(diff.candidate, diff.regressions)}
                  <Link
                    href={targetDomainEditHref(diff.candidate.targetKind, diff.candidate.targetRef)}
                    className={buttonVariants({ variant: "outline", size: "sm" })}
                  >
                    {t("Open target")}
                    <ArrowUpRight className="size-3.5" />
                  </Link>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <div className="rounded-[12px] border border-(--hairline) bg-(--panel) px-4 py-3">
                  <div className="font-mono text-[10px] uppercase text-(--faint)">
                    {t("Pass rate delta")}
                  </div>
                  <div
                    className={`mt-1 font-mono text-lg font-semibold ${
                      diff.deltaPassRate < 0
                        ? "text-(--err)"
                        : diff.deltaPassRate > 0
                          ? "text-(--ok)"
                          : "text-(--ink-strong)"
                    }`}
                  >
                    {diff.deltaPassRate >= 0 ? "+" : ""}
                    {Math.round(diff.deltaPassRate * 100)}%
                  </div>
                </div>
                <div className="rounded-[12px] border border-(--hairline) bg-(--panel) px-4 py-3">
                  <div className="font-mono text-[10px] uppercase text-(--faint)">
                    {t("Regressions / Improvements")}
                  </div>
                  <div className="mt-1 font-mono text-lg font-semibold">
                    <span className="text-(--err)">-{diff.regressions}</span>
                    {" / "}
                    <span className="text-(--ok)">+{diff.improvements}</span>
                  </div>
                </div>
                <div className="rounded-[12px] border border-(--hairline) bg-(--panel) px-4 py-3">
                  <div className="font-mono text-[10px] uppercase text-(--faint)">
                    {t("P95 latency delta")}
                  </div>
                  <div className="mt-1 font-mono text-lg font-semibold text-(--ink-strong)">
                    {diff.deltaP95DurationMs !== null
                      ? `${diff.deltaP95DurationMs >= 0 ? "+" : ""}${diff.deltaP95DurationMs}ms`
                      : "—"}
                  </div>
                </div>
                <div className="rounded-[12px] border border-(--hairline) bg-(--panel) px-4 py-3">
                  <div className="font-mono text-[10px] uppercase text-(--faint)">
                    {t("Cost delta")}
                  </div>
                  <div className="mt-1 font-mono text-lg font-semibold text-(--ink-strong)">
                    {diff.deltaCostUsd >= 0 ? "+" : ""}${diff.deltaCostUsd.toFixed(4)}
                  </div>
                </div>
              </div>

              <EvalDiffVisualSummary diff={diff} />

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant={effectiveFilter === "changed" ? "default" : "outline"}
                    disabled={changedCases.length === 0}
                    onClick={() => onDiffFilterChange("changed")}
                  >
                    {t("Changed only ({n})", { n: changedCases.length })}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant={effectiveFilter === "all" ? "default" : "outline"}
                    onClick={() => onDiffFilterChange("all")}
                  >
                    {t("All cases ({n})", { n: diff.cases.length })}
                  </Button>
                </div>
                {changedCases.length === 0 && (
                  <span className="font-mono text-[11px] text-(--mute)">
                    {t("All cases had identical pass/fail results.")}
                  </span>
                )}
              </div>

              <PanelTable
                label={t("Case-by-case diff")}
                columns={[
                  t("Case"),
                  t("Change"),
                  t("Baseline output"),
                  t("Candidate output"),
                  t("Traces"),
                ]}
              >
                {visibleDiffCases.map((c) => {
                  const baseKey = `base:${c.caseId}`;
                  const candKey = `cand:${c.caseId}`;
                  const hasBaseTrace = Boolean(c.baselineWorkflowExecutionId || c.baselineRunId);
                  const hasCandTrace = Boolean(c.candidateWorkflowExecutionId || c.candidateRunId);
                  return (
                    <PanelRow key={c.caseId}>
                      <PanelCell label={t("Case")} className="font-mono text-(--ink-strong)">
                        <div>{c.caseId}</div>
                        <small className="block font-mono text-[10px] text-(--mute) tabular-nums">
                          {fmtPct(c.baselinePassRate)} → {fmtPct(c.candidatePassRate)}
                        </small>
                      </PanelCell>
                      <PanelCell label={t("Change")} className="whitespace-nowrap">
                        <StatusBadge look={diffChangeBadge(c.change)} />
                      </PanelCell>
                      <PanelCell label={t("Baseline output")}>
                        <div className="space-y-1.5 text-xs">
                          {c.baselineOutputPreview ? (
                            <p className="line-clamp-3 whitespace-pre-wrap break-words text-[11px] leading-snug text-(--mute)">
                              {c.baselineOutputPreview}
                            </p>
                          ) : c.baselineArtifacts.length === 0 ? (
                            <span className="text-(--faint)">—</span>
                          ) : null}
                          <ArtifactPreviewStrip artifacts={c.baselineArtifacts} compact />
                        </div>
                      </PanelCell>
                      <PanelCell label={t("Candidate output")}>
                        <div className="space-y-1.5 text-xs">
                          {c.candidateOutputPreview ? (
                            <p className="line-clamp-3 whitespace-pre-wrap break-words text-[11px] leading-snug text-(--ink)">
                              {c.candidateOutputPreview}
                            </p>
                          ) : c.candidateArtifacts.length === 0 ? (
                            <span className="text-(--faint)">—</span>
                          ) : null}
                          <ArtifactPreviewStrip artifacts={c.candidateArtifacts} compact />
                        </div>
                      </PanelCell>
                      <PanelCell label={t("Traces")} className="whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          {hasBaseTrace && (
                            <Button
                              type="button"
                              size="xs"
                              variant={diffTrace?.key === baseKey ? "default" : "outline"}
                              onClick={() =>
                                onSelectTrace(
                                  diffTrace?.key === baseKey
                                    ? null
                                    : {
                                        key: baseKey,
                                        label: `${c.caseId} · ${t("Baseline")}`,
                                        runId: c.baselineRunId,
                                        workflowExecutionId: c.baselineWorkflowExecutionId,
                                        workflowId: wfIdForDiff,
                                      },
                                )
                              }
                            >
                              {t("Base")}
                            </Button>
                          )}
                          {hasCandTrace && (
                            <Button
                              type="button"
                              size="xs"
                              variant={diffTrace?.key === candKey ? "default" : "outline"}
                              onClick={() =>
                                onSelectTrace(
                                  diffTrace?.key === candKey
                                    ? null
                                    : {
                                        key: candKey,
                                        label: `${c.caseId} · ${t("Candidate")}`,
                                        runId: c.candidateRunId,
                                        workflowExecutionId: c.candidateWorkflowExecutionId,
                                        workflowId: wfIdForDiff,
                                      },
                                )
                              }
                            >
                              {t("Cand")}
                            </Button>
                          )}
                          {!hasBaseTrace && !hasCandTrace && (
                            <span className="text-(--faint)">—</span>
                          )}
                        </div>
                      </PanelCell>
                    </PanelRow>
                  );
                })}
              </PanelTable>

              {diffTrace && (
                <InlineEvalTracePanel trace={diffTrace} onClose={() => onSelectTrace(null)} />
              )}
            </div>
          );
        })()
      ) : (
        <EmptyState
          icon={GitCompare}
          title={t("Select two experiments to compare")}
          description={t(
            "Choose a baseline and a candidate eval run above to inspect regressions, output & artifact diffs, latency deltas, and cost changes.",
          )}
        />
      )}
    </div>
  );
}
