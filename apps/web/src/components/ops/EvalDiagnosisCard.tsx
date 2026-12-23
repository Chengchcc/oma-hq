"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Loader2,
  Play,
  SlidersHorizontal,
  Sparkles,
  Wand2,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { evalKeys } from "@/features/ops/eval-queries";
import {
  type AutoTuneResponse,
  api,
  type EvalDiagnosisResponse,
  type EvalKnobRecipeRow,
  type EvalRunRow,
} from "@/lib/api";
import { t } from "@/lib/i18n";

type AutoTuneGoal = "balanced" | "pass_rate" | "cost" | "latency";

const GOAL_LABEL_KEYS: Record<AutoTuneGoal, string> = {
  balanced: "Balanced",
  pass_rate: "Prioritize pass rate",
  cost: "Prioritize lower cost",
  latency: "Prioritize lower latency",
};

const VERDICT_META: Record<
  EvalDiagnosisResponse["verdict"],
  { labelKey: string; toneClass: string }
> = {
  adopt: {
    labelKey: "Ready to adopt",
    toneClass: "border-(--ok)/40 bg-(--ok)/12 text-(--ok)",
  },
  healthy: {
    labelKey: "Healthy baseline",
    toneClass: "border-(--ok)/40 bg-(--ok)/12 text-(--ok)",
  },
  tune: {
    labelKey: "Tuning recommended",
    toneClass: "border-(--primary)/40 bg-(--primary)/12 text-(--primary)",
  },
  fix_suite: {
    labelKey: "Review eval cases",
    toneClass: "border-amber-500/40 bg-amber-500/12 text-amber-300",
  },
};

export function EvalDiagnosisCard({
  run,
  isRunningExperiment,
  onQuickRunRecipe,
  onTuneRecipe,
}: {
  run: EvalRunRow;
  isRunningExperiment: boolean;
  onQuickRunRecipe: (recipe: EvalKnobRecipeRow) => void;
  onTuneRecipe: (recipe: EvalKnobRecipeRow) => void;
}) {
  const queryClient = useQueryClient();
  const [diagnosisState, setDiagnosisState] = useState<{
    evalRunId: string;
    data: EvalDiagnosisResponse;
  } | null>(null);
  const [autoTuneGoal, setAutoTuneGoal] = useState<AutoTuneGoal>("balanced");
  const [autoTuneState, setAutoTuneState] = useState<{
    evalRunId: string;
    data: AutoTuneResponse;
  } | null>(null);

  const diagnosis = diagnosisState?.evalRunId === run.evalRunId ? diagnosisState.data : null;
  const autoTune = autoTuneState?.evalRunId === run.evalRunId ? autoTuneState.data : null;

  const diagnoseMutation = useMutation({
    mutationFn: (useAi: boolean) => api.diagnoseEvalRun(run.evalRunId, { useAi }),
    onSuccess: (data) => setDiagnosisState({ evalRunId: run.evalRunId, data }),
    onError: (err) =>
      toast.error(err instanceof Error ? err.message : t("Failed to run diagnosis")),
  });

  // Auto-load zero-cost heuristic failure attribution when opening a completed run with failures.
  useEffect(() => {
    if (run.status !== "completed") return;
    if (!run.summary || run.summary.passedTrials >= run.summary.totalTrials) return;
    if (diagnosisState?.evalRunId === run.evalRunId) return;
    let cancelled = false;
    api
      .diagnoseEvalRun(run.evalRunId, { useAi: false })
      .then((data) => {
        if (!cancelled) setDiagnosisState({ evalRunId: run.evalRunId, data });
      })
      .catch(() => {
        // Non-fatal: user can still click AI diagnose manually.
      });
    return () => {
      cancelled = true;
    };
  }, [run.evalRunId, run.status, run.summary, diagnosisState?.evalRunId]);

  const autoTuneMutation = useMutation({
    mutationFn: () =>
      api.autoTuneEvalRun(run.evalRunId, {
        goal: autoTuneGoal,
        maxCandidates: 2,
        maxTotalCostUsd: 0.3,
        autoPropose: true,
        useAi: true,
      }),
    onSuccess: (data) => {
      setAutoTuneState({ evalRunId: run.evalRunId, data });
      void queryClient.invalidateQueries({ queryKey: evalKeys.all });
      if (data.status === "proposed") {
        toast.success(t("Verified winning candidate and created a pending proposal"));
      } else if (data.status === "winner_found") {
        toast.success(t("Found a winning tuning candidate"));
      } else {
        toast.info(
          t("No candidate beat the baseline — blocked automatically to prevent regression"),
        );
      }
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : t("Auto-Tune failed")),
  });

  const verdictMeta = diagnosis ? VERDICT_META[diagnosis.verdict] : null;

  return (
    <div className="rounded-xl border border-(--primary)/25 bg-(--canvas-soft)/45 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Sparkles className="size-4 text-(--primary)" />
          <span className="text-xs font-medium text-(--ink-strong)">
            {t("AI Diagnosis & Knob Recommendations")}
          </span>
          {diagnosis && verdictMeta && (
            <span
              className={`rounded-full border px-2 py-0.5 font-mono text-[10px] ${verdictMeta.toneClass}`}
            >
              {t(verdictMeta.labelKey)}
            </span>
          )}
          {diagnosis && (
            <span className="rounded-full border border-(--hairline) bg-(--panel) px-2 py-0.5 font-mono text-[10px] text-(--mute)">
              {diagnosis.source === "ai"
                ? `AI · ${diagnosis.advisorModel?.split("/").pop() ?? "advisor"}`
                : t("Heuristic")}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Select
            value={autoTuneGoal}
            onValueChange={(v) => {
              if (v === "balanced" || v === "pass_rate" || v === "cost" || v === "latency") {
                setAutoTuneGoal(v);
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="h-8 w-[144px] text-xs"
              aria-label={t("Auto-Tune goal")}
            >
              <SelectValue render={(v) => t(GOAL_LABEL_KEYS[v as AutoTuneGoal] ?? "Balanced")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="balanced">{t("Balanced")}</SelectItem>
              <SelectItem value="pass_rate">{t("Prioritize pass rate")}</SelectItem>
              <SelectItem value="cost">{t("Prioritize lower cost")}</SelectItem>
              <SelectItem value="latency">{t("Prioritize lower latency")}</SelectItem>
            </SelectContent>
          </Select>
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={autoTuneMutation.isPending || isRunningExperiment || run.status === "running"}
            onClick={() => autoTuneMutation.mutate()}
          >
            {autoTuneMutation.isPending ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Wand2 className="size-3.5" />
            )}
            {autoTuneMutation.isPending ? t("Auto-tuning…") : t("AI Auto-Tune & Propose")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={diagnoseMutation.isPending || run.status === "running"}
            onClick={() => diagnoseMutation.mutate(true)}
          >
            {diagnoseMutation.isPending ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Sparkles className="size-3.5" />
            )}
            {diagnosis ? t("Re-diagnose with AI") : t("AI diagnose & recommend")}
          </Button>
        </div>
      </div>

      {!diagnosis && !diagnoseMutation.isPending && (
        <p className="mt-2 text-xs text-(--mute)">
          {t(
            "Let AI inspect failed graders, latency, actual model_ref, and live SOUL.md to propose 1-click isolated tuning recipes.",
          )}
        </p>
      )}

      {diagnoseMutation.isPending && (
        <p className="mt-2 text-xs text-(--mute)">
          {t("Analyzing failed cases and synthesizing tuning recipes…")}
        </p>
      )}

      {diagnosis && (
        <div className="mt-3 space-y-3">
          <p className="text-xs leading-relaxed text-(--ink)">{diagnosis.summary}</p>

          {diagnosis.findings.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {diagnosis.findings.map((f, idx) => (
                <div
                  key={idx}
                  title={f.detail}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] ${
                    f.severity === "high"
                      ? "border-(--err)/35 bg-(--err)/10 text-(--err)"
                      : "border-amber-500/35 bg-amber-500/10 text-amber-300"
                  }`}
                >
                  <AlertTriangle className="size-3 shrink-0" />
                  <span className="font-medium">{f.pattern}</span>
                  {f.caseIds.length > 0 && (
                    <span className="font-mono text-[10px] opacity-80">
                      ({f.caseIds.slice(0, 4).join(", ")})
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}

          {diagnosis.recipes.length > 0 ? (
            <div className="grid gap-2.5 lg:grid-cols-2">
              {diagnosis.recipes.map((recipe) => (
                <div
                  key={recipe.id}
                  className="flex flex-col justify-between gap-2.5 rounded-xl border border-(--hairline) bg-(--panel) p-3.5"
                >
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="text-xs font-medium text-(--ink-strong)">
                        {recipe.title}
                      </span>
                      <span className="rounded border border-(--hairline) px-1.5 py-0.5 font-mono text-[9px] text-(--mute)">
                        {recipe.scope === "failed" ? t("Failed cases") : t("All cases")}
                      </span>
                    </div>
                    <p className="text-[11px] leading-relaxed text-(--mute)">{recipe.rationale}</p>
                    <p className="text-[11px] text-(--ok)">{recipe.expectedImpact}</p>
                    <div className="flex flex-wrap gap-1 pt-0.5 font-mono text-[10px]">
                      {recipe.modelOverride && (
                        <span className="rounded-full border border-(--primary)/30 bg-(--primary)/10 px-2 py-0.5 text-(--primary)">
                          {t("Model")}: {recipe.modelOverride}
                        </span>
                      )}
                      {recipe.reasoningEffort && (
                        <span className="rounded-full border border-(--hairline) px-2 py-0.5 text-(--ink)">
                          {t("Reasoning")}: {recipe.reasoningEffort}
                        </span>
                      )}
                      {recipe.promptOverride && (
                        <span className="rounded-full border border-(--primary)/30 bg-(--primary)/10 px-2 py-0.5 text-(--primary)">
                          Prompt / SOUL
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 border-t border-(--hairline)/60 pt-2.5">
                    <Button
                      type="button"
                      size="sm"
                      disabled={isRunningExperiment}
                      onClick={() => onQuickRunRecipe(recipe)}
                    >
                      <Play className="size-3.5" />
                      {t("Run recipe")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => onTuneRecipe(recipe)}
                    >
                      <SlidersHorizontal className="size-3.5" />
                      {t("Edit in workbench")}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="flex items-center gap-1.5 text-xs text-(--ok)">
              <CheckCircle2 className="size-3.5" />
              <span>{t("No further knob changes needed for this run.")}</span>
            </div>
          )}
        </div>
      )}

      {autoTuneMutation.isPending && (
        <p className="mt-3 text-xs text-(--mute)">
          {t(
            "AI is running candidate recipes in the sandbox (budget cap $0.30), diffing against baseline, and verifying zero regression…",
          )}
        </p>
      )}

      {autoTune && (
        <div className="mt-3 space-y-2.5 rounded-xl border border-(--hairline) bg-(--panel) p-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-(--ink-strong)">
              {t("Auto-Tune result ({goal} · spent ${cost})", {
                goal: t(GOAL_LABEL_KEYS[autoTune.goal as AutoTuneGoal] ?? autoTune.goal),
                cost: autoTune.totalSpentUsd.toFixed(4),
              })}
            </span>
            {autoTune.proposalId && (
              <div className="flex items-center gap-1.5">
                <Link
                  href="/requirements?tab=proposals"
                  className={buttonVariants({ size: "sm", variant: "default" })}
                >
                  {t("Review proposal")}
                  <ArrowUpRight className="size-3.5" />
                </Link>
                {autoTune.targetAgentId && (
                  <Link
                    href={`/team/${autoTune.targetAgentId}/edit`}
                    className={buttonVariants({ size: "sm", variant: "outline" })}
                  >
                    {t("Inspect member config")}
                  </Link>
                )}
              </div>
            )}
          </div>
          {autoTune.trials.length === 0 ? (
            <p className="text-(--mute)">
              {t("No stronger candidate knobs found: {summary}", {
                summary: autoTune.diagnosisSummary,
              })}
            </p>
          ) : (
            <div className="space-y-1.5">
              {autoTune.trials.map((tr) => (
                <div
                  key={tr.evalRunId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--hairline)/80 bg-(--canvas-soft)/60 px-3 py-2"
                >
                  <div>
                    <span className="font-medium text-(--ink-strong)">{tr.recipe.title}</span>
                    {!tr.qualified && tr.rejectReason && (
                      <span className="ml-2 text-[11px] text-(--mute)">
                        {t("(Rejected: {reason})", { reason: tr.rejectReason })}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 font-mono text-[10px]">
                    <span className={tr.qualified ? "text-(--ok)" : "text-(--mute)"}>
                      {t("Pass rate")} {Math.round(tr.passRate * 100)}% (
                      {tr.deltaPassRate >= 0 ? "+" : ""}
                      {Math.round(tr.deltaPassRate * 100)}%)
                    </span>
                    {tr.deltaP95DurationMs !== null && (
                      <span className="text-(--mute)">
                        P95 {tr.deltaP95DurationMs >= 0 ? "+" : ""}
                        {Math.round(tr.deltaP95DurationMs)}ms
                      </span>
                    )}
                    <span className="text-(--mute)">
                      {t("Cost")} {tr.deltaCostUsd >= 0 ? "+" : ""}${tr.deltaCostUsd.toFixed(4)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
