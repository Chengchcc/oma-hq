"use client";

import { AlertTriangle, ArrowUpRight, CheckCircle2, GitCompare } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { EvalRunVisualSummary } from "@/components/ops/EvalCharts";
import { EvalDiagnosisCard } from "@/components/ops/EvalDiagnosisCard";
import { PanelCell, PanelRow, PanelTable, StatusBadge } from "@/components/ops/kit";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { targetDomainHref } from "@/features/ops/eval-form";
import type { EvalKnobRecipeRow, EvalRunDetail, EvalRunRow, EvalSuiteRow } from "@/lib/api";
import { formatDurationMs } from "@/lib/duration";
import { t } from "@/lib/i18n";
import { ArtifactPreviewStrip } from "./ArtifactPreviewStrip";
import { InlineEvalTracePanel } from "./InlineEvalTracePanel";
import {
  type ActualModelRefLike,
  detectModelDrift,
  fmtPassSummary,
  fmtPct,
  formatActualModelRef,
  type InlineTraceSelection,
  SKILL_MODE_LABELS,
} from "./types";

export function ExperimentDetailSheet({
  open,
  detail,
  allSuites,
  inspectedTrace,
  isRunningExperiment,
  renderAdoptButtons,
  onClose,
  onSelectTrace,
  hasPrevious,
  onCompareWithPrevious,
  onRerunAndDiff,
  onQuickRunRecipe,
  onTuneRecipe,
}: {
  open: boolean;
  detail: EvalRunDetail | undefined;
  allSuites: readonly EvalSuiteRow[];
  inspectedTrace: InlineTraceSelection | null;
  isRunningExperiment: boolean;
  renderAdoptButtons: (run: EvalRunRow, regressions?: number) => ReactNode;
  onClose: () => void;
  onSelectTrace: (trace: InlineTraceSelection | null) => void;
  hasPrevious?: boolean;
  onCompareWithPrevious?: (run: EvalRunRow) => void;
  onRerunAndDiff: (run: EvalRunRow) => void;
  onQuickRunRecipe: (run: EvalRunRow, recipe: EvalKnobRecipeRow) => void;
  onTuneRecipe: (run: EvalRunRow, recipe: EvalKnobRecipeRow) => void;
}) {
  const suite = detail ? allSuites.find((s) => s.id === detail.run.suiteId) : undefined;
  const skillMode = detail?.run.skillMode ?? null;

  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent
        side="right"
        className="flex w-[min(1200px,96vw)] max-w-none flex-col overflow-hidden p-0"
      >
        <SheetHeader className="border-b border-(--hairline) pr-12">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <SheetTitle className="text-base">
                  {detail?.run.label || detail?.run.suiteId || t("Case results")}
                </SheetTitle>
                {skillMode && (
                  <Badge
                    variant={skillMode === "without_skill" ? "outline" : "secondary"}
                    className="font-mono text-[10px]"
                  >
                    {t(SKILL_MODE_LABELS[skillMode] ?? skillMode)}
                  </Badge>
                )}
              </div>
              <SheetDescription className="font-mono text-[11px]">
                {detail
                  ? `${detail.run.evalRunId.slice(0, 12)}${
                      detail.run.summary?.targetVersion
                        ? ` · v:${detail.run.summary.targetVersion.slice(0, 10)}`
                        : ""
                    } · ${fmtPassSummary(detail.run)}${
                      detail.run.summary?.cacheHitRate != null
                        ? ` · cache ${fmtPct(detail.run.summary.cacheHitRate)}`
                        : ""
                    }`
                  : t("Loading…")}
              </SheetDescription>
            </div>
            {detail && (
              <div className="flex flex-wrap items-center gap-2">
                {renderAdoptButtons(detail.run)}
                {hasPrevious && onCompareWithPrevious && detail.run.status !== "running" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onCompareWithPrevious(detail.run)}
                  >
                    <GitCompare className="size-3.5" />
                    {t("Compare")}
                  </Button>
                )}
                {detail.run.status !== "running" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    disabled={isRunningExperiment}
                    onClick={() => onRerunAndDiff(detail.run)}
                  >
                    <GitCompare className="size-3.5" />
                    {t("Re-run & Diff")}
                  </Button>
                )}
                <Link
                  href={targetDomainHref(detail.run.targetKind, detail.run.targetRef)}
                  className={buttonVariants({ variant: "outline", size: "sm" })}
                >
                  {t("Edit target")}
                  <ArrowUpRight className="size-3.5" />
                </Link>
              </div>
            )}
          </div>
        </SheetHeader>

        {detail && (
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            {(() => {
              const uniqueRefs = new Map<string, ActualModelRefLike>();
              for (const cr of detail.results) {
                if (!cr.actualModelRef) continue;
                const key = JSON.stringify(cr.actualModelRef);
                if (!uniqueRefs.has(key)) uniqueRefs.set(key, cr.actualModelRef);
              }
              if (uniqueRefs.size === 0) return null;
              const refs = [...uniqueRefs.values()];
              const drift = refs
                .map((ref) => detectModelDrift(detail.run, ref))
                .find((d) => d !== null);
              return (
                <div
                  className={`flex flex-wrap items-center gap-2 rounded-xl border px-3.5 py-2 font-mono text-[11px] ${
                    drift
                      ? "border-amber-500/40 bg-amber-500/10 text-amber-200"
                      : "border-(--hairline) bg-(--canvas-soft)/45 text-(--mute)"
                  }`}
                >
                  {drift ? (
                    <>
                      <AlertTriangle className="size-3.5 shrink-0 text-amber-400" />
                      <span className="font-semibold text-amber-300">
                        {t("Model config drift detected")}
                      </span>
                      <span>
                        {t("Requested {requested}, executed {actual}", {
                          requested: drift.requested,
                          actual: drift.actual,
                        })}
                      </span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="size-3.5 shrink-0 text-(--ok)" />
                      <span className="text-(--ink-strong)">{t("Executed model")}:</span>
                      {refs.map((ref, idx) => (
                        <span
                          key={idx}
                          className="rounded-md border border-(--hairline) bg-(--panel) px-2 py-0.5 text-(--ink)"
                        >
                          {formatActualModelRef(ref)}
                        </span>
                      ))}
                    </>
                  )}
                </div>
              );
            })()}

            <EvalDiagnosisCard
              run={detail.run}
              isRunningExperiment={isRunningExperiment}
              onQuickRunRecipe={(recipe) => onQuickRunRecipe(detail.run, recipe)}
              onTuneRecipe={(recipe) => onTuneRecipe(detail.run, recipe)}
            />

            <EvalRunVisualSummary detail={detail} expectedCases={suite?.cases.length} />

            {detail.run.promptOverride && (
              <details className="rounded-xl border border-(--primary)/25 bg-(--canvas-soft)/40 px-3.5 py-2.5 text-xs">
                <summary className="cursor-pointer font-mono text-[11px] text-(--primary)">
                  {detail.run.targetKind === "skill"
                    ? t("View experimental SKILL.md override")
                    : t("View experimental Prompt / SOUL override")}
                </summary>
                <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-(--ink)">
                  {detail.run.promptOverride}
                </pre>
              </details>
            )}

            <PanelTable
              label={t("Case trials")}
              columns={[
                t("Case"),
                t("Result"),
                t("Output & Artifacts"),
                t("Graders"),
                t("Duration"),
                t("Trace"),
              ]}
            >
              {detail.results.map((cr) => {
                const caseDrift = detectModelDrift(detail.run, cr.actualModelRef);
                const caseMeta = suite?.cases.find((c) => c.id === cr.caseId);
                const inputPreview = caseMeta
                  ? typeof caseMeta.input === "string"
                    ? caseMeta.input
                    : JSON.stringify(caseMeta.input)
                  : "";
                return (
                  <PanelRow key={cr.resultId}>
                    <PanelCell label={t("Case")} className="font-mono text-(--ink-strong)">
                      <div>
                        {cr.caseId}
                        {detail.run.trials > 1 ? ` #${cr.trialIndex + 1}` : ""}
                      </div>
                      {caseMeta?.name && caseMeta.name !== cr.caseId && (
                        <small className="block max-w-[220px] truncate font-sans text-[11px] font-normal text-(--mute)">
                          {caseMeta.name}
                        </small>
                      )}
                      {inputPreview && (
                        <small
                          title={inputPreview}
                          className="mt-0.5 block max-w-[220px] truncate font-sans text-[10px] font-normal text-(--faint)"
                        >
                          {t("Input")}: {inputPreview}
                        </small>
                      )}
                      {cr.actualModelRef && (
                        <small
                          className={`block text-[10px] ${
                            caseDrift ? "text-amber-400" : "text-(--faint)"
                          }`}
                        >
                          {formatActualModelRef(cr.actualModelRef)}
                        </small>
                      )}
                    </PanelCell>
                    <PanelCell label={t("Result")} className="whitespace-nowrap">
                      <StatusBadge
                        look={
                          cr.passed
                            ? { label: "passed", shape: "●", tone: "ok" }
                            : { label: "failed", shape: "✕", tone: "err" }
                        }
                      />
                    </PanelCell>
                    <PanelCell label={t("Output & Artifacts")}>
                      <div className="space-y-1.5 text-xs">
                        {cr.outputText ? (
                          <details className="rounded-lg border border-(--hairline) bg-(--canvas-soft)/35 px-2.5 py-1.5">
                            <summary className="cursor-pointer line-clamp-2 text-[11px] leading-snug text-(--ink)">
                              {cr.outputText}
                            </summary>
                            <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-words font-sans text-[11px] leading-relaxed text-(--ink)">
                              {cr.outputText}
                            </pre>
                          </details>
                        ) : cr.artifacts.length === 0 ? (
                          <span className="text-(--faint)">—</span>
                        ) : null}
                        <ArtifactPreviewStrip artifacts={cr.artifacts} />
                      </div>
                    </PanelCell>
                    <PanelCell label={t("Graders")}>
                      <div className="space-y-1 font-mono text-[11px]">
                        {cr.graderResults.map((g, gi) => (
                          <div key={gi} className={g.passed ? "text-(--mute)" : "text-(--err)"}>
                            {g.passed ? "✓" : "✕"} [{g.label}] {g.reason}
                          </div>
                        ))}
                      </div>
                    </PanelCell>
                    <PanelCell
                      label={t("Duration")}
                      className="whitespace-nowrap font-mono tabular-nums"
                    >
                      {cr.activeDurationMs != null ? formatDurationMs(cr.activeDurationMs) : "—"}
                      {" · "}${cr.costUsd.toFixed(4)}
                    </PanelCell>
                    <PanelCell label={t("Trace")} className="whitespace-nowrap">
                      {cr.workflowExecutionId || cr.runId ? (
                        <Button
                          type="button"
                          size="xs"
                          variant={inspectedTrace?.key === cr.resultId ? "default" : "outline"}
                          onClick={() =>
                            onSelectTrace(
                              inspectedTrace?.key === cr.resultId
                                ? null
                                : {
                                    key: cr.resultId,
                                    label: caseMeta?.name || cr.caseId,
                                    runId: cr.runId,
                                    workflowExecutionId: cr.workflowExecutionId,
                                    workflowId:
                                      detail.run.targetKind === "workflow"
                                        ? detail.run.targetRef
                                        : null,
                                  },
                            )
                          }
                        >
                          {inspectedTrace?.key === cr.resultId ? t("Hide trace") : t("View trace")}
                        </Button>
                      ) : (
                        <span className="text-(--faint)">—</span>
                      )}
                    </PanelCell>
                  </PanelRow>
                );
              })}
            </PanelTable>

            {inspectedTrace && (
              <InlineEvalTracePanel trace={inspectedTrace} onClose={() => onSelectTrace(null)} />
            )}
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
