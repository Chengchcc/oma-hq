"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  FlaskConical,
  Loader2,
  Play,
  Plus,
} from "lucide-react";
import Link from "next/link";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { createEvalHref } from "@/features/ops/eval-form";
import { evalKeys, evalRunsQuery, useEvalSuites } from "@/features/ops/eval-queries";
import {
  extractAgentProposalKnobs,
  extractAutoTuneGateEvidence,
  proposalGateLabel,
  selectProposalGateRuns,
} from "@/features/proposals/eval-gate";
import { api } from "@/lib/api";
import { t } from "@/lib/i18n";

/** Regression guard mounted on `agent_config` proposals (in ProposalsView and AgentEditorSheet)
 *  so single-conversation Rewind knobs or PA edits can be verified against the member's Eval
 *  Suite before adopting them into production. */
export function AgentProposalEvalGate({
  proposalId,
  agentId,
  agentName,
  payload,
}: {
  proposalId: string;
  agentId: string;
  agentName: string;
  payload: unknown;
}) {
  const queryClient = useQueryClient();
  const suitesQuery = useEvalSuites();
  const matchingSuites = (suitesQuery.data?.suites ?? []).filter(
    (s) => s.target?.kind === "agent" && s.target?.ref === agentId,
  );
  const primary = matchingSuites[0] ?? null;

  const runsQuery = useQuery({
    ...evalRunsQuery({ suiteId: primary?.id, limit: 20 }),
    enabled: Boolean(primary),
  });

  const runMutation = useMutation({
    mutationFn: () => {
      if (!primary) throw new Error("No linked eval suite");
      const knobs = extractAgentProposalKnobs(payload);
      return api.startEvalRun(primary.id, {
        label: proposalGateLabel(proposalId),
        proposalId,
        ...knobs,
      });
    },
    onSuccess: () => {
      toast.success(t("Regression gate started"));
      void queryClient.invalidateQueries({ queryKey: evalKeys.all });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : t("Failed to start eval")),
  });

  if (suitesQuery.isLoading) return null;

  if (!primary) {
    const createHref = createEvalHref({ kind: "agent", ref: agentId, name: agentName });
    return (
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-(--hairline) bg-(--canvas)/40 px-3 py-2 text-[11px]">
        <span className="flex items-center gap-1.5 text-(--mute)">
          <FlaskConical className="size-3.5 shrink-0 text-(--faint)" />
          {t("No eval suite linked to this member yet.")}
        </span>
        <Link href={createHref} className={buttonVariants({ size: "xs", variant: "ghost" })}>
          <Plus className="size-3" />
          {t("Create eval suite")}
        </Link>
      </div>
    );
  }

  const runs = runsQuery.data?.runs ?? [];
  const { gateRun, baselineRun, deltaPassRate, regressed } = selectProposalGateRuns(
    runs,
    proposalId,
  );
  const autoTune = extractAutoTuneGateEvidence(payload);
  const autoTuneVerified =
    !gateRun && Boolean(autoTune?.evalRunId && autoTune.candidatePassRate !== undefined);
  const isRewindFork = autoTune?.source === "rewind_fork";
  const running = gateRun?.status === "running" || runMutation.isPending;

  const evalsHref = `/evals/personas?suite=${encodeURIComponent(primary.id)}`;
  const baselineSummary = baselineRun?.summary ?? primary.latestRun?.summary ?? null;

  return (
    <div className="mt-3 space-y-2 rounded-lg border border-(--hairline) bg-(--canvas)/60 p-3 text-[11px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <FlaskConical className="size-3.5 shrink-0 text-(--primary)" />
          <span className="truncate font-medium text-(--ink)">{primary.name}</span>
          {baselineSummary && (
            <span className="font-mono text-[10px] text-(--mute)">
              {t("Baseline {passed}/{total} ({rate}%)", {
                passed: baselineSummary.passedTrials,
                total: baselineSummary.totalTrials,
                rate: Math.round(baselineSummary.passRate * 100),
              })}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant={gateRun || autoTuneVerified ? "outline" : "default"}
            disabled={running}
            onClick={() => runMutation.mutate()}
          >
            {running ? <Loader2 className="size-3 animate-spin" /> : <Play className="size-3" />}
            {running
              ? t("Running gate…")
              : gateRun
                ? t("Re-run regression gate")
                : t("Run regression gate")}
          </Button>
          <Link href={evalsHref} className={buttonVariants({ size: "xs", variant: "ghost" })}>
            {t("Inspect")}
            <ArrowUpRight className="size-3" />
          </Link>
        </div>
      </div>

      {gateRun?.status === "running" && (
        <div className="flex items-center gap-1.5 font-mono text-[10px] text-(--primary)">
          <Loader2 className="size-3 animate-spin" />
          {t("Running proposal knobs against all cases in {suite}…", { suite: primary.name })}
        </div>
      )}

      {gateRun?.status === "completed" && gateRun.summary && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 font-mono text-[10px] ${
            regressed
              ? "border-(--err)/35 bg-(--err)/10 text-(--err)"
              : "border-(--ok)/35 bg-(--ok)/10 text-(--ok)"
          }`}
        >
          <span className="flex items-center gap-1.5">
            {regressed ? (
              <AlertTriangle className="size-3.5 shrink-0" />
            ) : (
              <CheckCircle2 className="size-3.5 shrink-0" />
            )}
            {regressed
              ? t("Regression detected: {passed}/{total} ({rate}%)", {
                  passed: gateRun.summary.passedTrials,
                  total: gateRun.summary.totalTrials,
                  rate: Math.round(gateRun.summary.passRate * 100),
                })
              : t("Regression gate passed: {passed}/{total} ({rate}%)", {
                  passed: gateRun.summary.passedTrials,
                  total: gateRun.summary.totalTrials,
                  rate: Math.round(gateRun.summary.passRate * 100),
                })}
            {deltaPassRate !== null && (
              <span>
                ({deltaPassRate >= 0 ? "+" : ""}
                {Math.round(deltaPassRate * 100)}%)
              </span>
            )}
          </span>
          <Badge variant={regressed ? "destructive" : "secondary"} className="text-[10px]">
            {regressed ? t("Hold before adopting") : t("Ready to adopt")}
          </Badge>
        </div>
      )}

      {gateRun && (gateRun.status === "failed" || gateRun.status === "cancelled") && (
        <div className="rounded border border-(--err)/35 bg-(--err)/10 px-2.5 py-1.5 font-mono text-[10px] text-(--err)">
          {t("Regression gate ended with status: {status}", { status: gateRun.status })}
          {gateRun.error ? ` — ${gateRun.error}` : ""}
        </div>
      )}

      {autoTuneVerified && autoTune?.candidatePassRate !== undefined && (
        <div className="flex flex-wrap items-center gap-1.5 rounded border border-(--ok)/30 bg-(--ok)/8 px-2.5 py-1.5 font-mono text-[10px] text-(--ok)">
          <CheckCircle2 className="size-3.5 shrink-0" />
          {t("Pre-verified by Auto-Tune ({rate}%)", {
            rate: Math.round(autoTune.candidatePassRate * 100),
          })}
        </div>
      )}

      {!gateRun && !autoTuneVerified && (
        <p className="text-[10px] text-(--mute)">
          {isRewindFork
            ? t(
                "Tuned from a single Rewind conversation — run the regression gate to verify it does not break other cases.",
              )
            : t("Run the member's eval suite with these proposed knobs before adopting.")}
        </p>
      )}
    </div>
  );
}
