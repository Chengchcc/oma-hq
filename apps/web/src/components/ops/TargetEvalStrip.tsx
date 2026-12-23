"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FlaskConical, Play, Plus, Sparkles } from "lucide-react";
import Link from "next/link";
import { toast } from "sonner";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  createEvalHref,
  type EvalTargetKind,
  evalKindHref,
  evalSuiteHref,
} from "@/features/ops/eval-form";
import { evalKeys, useEvalSuites } from "@/features/ops/eval-queries";
import { extractAgentProposalKnobs, proposalGateLabel } from "@/features/proposals/eval-gate";
import { pendingProposalsQuery } from "@/features/proposals/queries";
import { workflowProposalQuery } from "@/features/workflow/queries";
import { api } from "@/lib/api";
import { t } from "@/lib/i18n";

/** ADR 0085 D7: Compact regression status strip mounted directly on a Member,
 *  Workflow, or Skill surface so users create and trigger evals where the asset lives. */
export function TargetEvalStrip({
  targetKind,
  targetRef,
  targetLabel,
}: {
  targetKind: EvalTargetKind;
  targetRef?: string;
  targetLabel?: string;
}) {
  const suitesQuery = useEvalSuites();
  const queryClient = useQueryClient();

  const proposalQuery = useQuery({
    ...workflowProposalQuery(targetRef ?? "", false),
    enabled: targetKind === "workflow" && Boolean(targetRef),
  });
  const pendingWorkflowProposal =
    proposalQuery.data && "proposal" in proposalQuery.data ? proposalQuery.data.proposal : null;

  const allProposalsQuery = useQuery({
    ...pendingProposalsQuery(),
    enabled: targetKind === "agent" && Boolean(targetRef),
  });
  const pendingAgentProposal =
    targetKind === "agent" && targetRef
      ? ((allProposalsQuery.data?.proposals ?? []).find(
          (p) => p.kind === "agent_config" && p.targetId === targetRef,
        ) ?? null)
      : null;

  const runMutation = useMutation({
    mutationFn: (input: {
      suiteId: string;
      proposalId?: string;
      modelOverride?: string;
      reasoningEffort?: "none" | "low" | "high" | "max";
      promptOverride?: string;
    }) =>
      api.startEvalRun(input.suiteId, {
        label: input.proposalId ? proposalGateLabel(input.proposalId) : `${targetKind}-regression`,
        ...(input.proposalId ? { proposalId: input.proposalId } : {}),
        ...(input.modelOverride ? { modelOverride: input.modelOverride } : {}),
        ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        ...(input.promptOverride ? { promptOverride: input.promptOverride } : {}),
      }),
    onSuccess: () => {
      toast.success(t("Eval run started"));
      void queryClient.invalidateQueries({ queryKey: evalKeys.all });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : t("Failed to start eval")),
  });

  const matching = (suitesQuery.data?.suites ?? []).filter(
    (s) => s.target?.kind === targetKind && (targetRef ? s.target?.ref === targetRef : true),
  );
  const primary = matching[0];
  const latestSummary = primary?.latestRun?.summary ?? null;
  const passSummary = latestSummary
    ? `${latestSummary.passedTrials}/${latestSummary.totalTrials} (${Math.round(latestSummary.passRate * 100)}%)`
    : null;
  const createHref = createEvalHref({
    kind: targetKind,
    ref: targetRef,
    name: targetLabel ?? targetRef,
  });

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-(--hairline) bg-(--panel) px-4 py-2.5">
      <div className="flex min-w-0 items-center gap-2 font-mono text-[11px]">
        <FlaskConical className="size-3.5 shrink-0 text-(--primary)" />
        {suitesQuery.isPending ? (
          <span className="text-(--faint)">{t("Loading…")}</span>
        ) : matching.length === 0 ? (
          <span className="text-(--mute)">{t("No linked eval suite yet.")}</span>
        ) : (
          <span className="truncate text-(--ink-strong)">
            {matching.length === 1 && primary
              ? primary.name
              : t("{count} linked eval suite(s)", { count: matching.length })}
            {passSummary ? ` · ${t("Latest pass rate")}: ${passSummary}` : ` · ${t("Not run yet")}`}
          </span>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {primary ? (
          <>
            {pendingWorkflowProposal && (
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={runMutation.isPending}
                onClick={() =>
                  runMutation.mutate({
                    suiteId: primary.id,
                    proposalId: pendingWorkflowProposal.id,
                  })
                }
              >
                <Sparkles className="size-3.5" />
                {t("Test pending draft")}
              </Button>
            )}
            {pendingAgentProposal && (
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={runMutation.isPending}
                onClick={() => {
                  const knobs = extractAgentProposalKnobs(pendingAgentProposal.payload);
                  runMutation.mutate({
                    suiteId: primary.id,
                    proposalId: pendingAgentProposal.id,
                    ...knobs,
                  });
                }}
              >
                <Sparkles className="size-3.5" />
                {t("Test pending proposal")}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={runMutation.isPending}
              onClick={() => runMutation.mutate({ suiteId: primary.id })}
            >
              <Play className="size-3.5" />
              {t("Run regression")}
            </Button>
            <Link
              href={evalSuiteHref(primary.id, targetKind)}
              className={buttonVariants({ variant: "ghost", size: "sm" })}
            >
              {t("Open evals")}
            </Link>
          </>
        ) : (
          <>
            <Link href={createHref} className={buttonVariants({ variant: "outline", size: "sm" })}>
              <Plus className="size-3.5" />
              {t("Create eval")}
            </Link>
            <Link
              href={evalKindHref(targetKind, targetRef)}
              className={buttonVariants({ variant: "ghost", size: "sm" })}
            >
              {t("Open evals")}
            </Link>
          </>
        )}
      </div>
    </div>
  );
}
