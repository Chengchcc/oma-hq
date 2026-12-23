"use client";

import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, FlaskConical, X } from "lucide-react";
import Link from "next/link";
import { EraSpanTreePanel } from "@/components/ops/EraSpanTreePanel";
import { Button, buttonVariants } from "@/components/ui/button";
import { runSpansQuery, workflowExecutionSpansQuery } from "@/features/ops/queries";
import { t } from "@/lib/i18n";
import type { InlineTraceSelection } from "./types";

export function InlineEvalTracePanel({
  trace,
  onClose,
}: {
  trace: InlineTraceSelection;
  onClose: () => void;
}) {
  const isWorkflow = Boolean(trace.workflowExecutionId);
  const wfQuery = useQuery({
    ...workflowExecutionSpansQuery(trace.workflowExecutionId ?? ""),
    enabled: isWorkflow,
  });
  const runQuery = useQuery({
    ...runSpansQuery(trace.runId ?? ""),
    enabled: !isWorkflow && Boolean(trace.runId),
  });
  const activeQuery = isWorkflow ? wfQuery : runQuery;
  const fullHref = isWorkflow
    ? trace.workflowId
      ? `/workflows/${encodeURIComponent(trace.workflowId)}/executions/${encodeURIComponent(trace.workflowExecutionId!)}`
      : null
    : trace.runId
      ? `/system/runs/${encodeURIComponent(trace.runId)}`
      : null;

  return (
    <div className="space-y-2.5 rounded-xl border border-(--primary)/35 bg-(--canvas-soft)/55 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-medium text-(--ink-strong)">
          <FlaskConical className="size-3.5 text-(--primary)" />
          <span>
            {t("Trace")}: {trace.label}
          </span>
          <span className="font-mono text-[10px] text-(--mute)">
            {(trace.workflowExecutionId ?? trace.runId ?? "").slice(0, 12)}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {fullHref && (
            <Link href={fullHref} className={buttonVariants({ variant: "ghost", size: "xs" })}>
              {t("Open full trace")}
              <ArrowUpRight className="size-3" />
            </Link>
          )}
          <Button type="button" size="xs" variant="ghost" onClick={onClose}>
            <X className="size-3.5" />
            {t("Close")}
          </Button>
        </div>
      </div>
      {activeQuery.isPending ? (
        <div className="py-4 text-center text-xs text-(--faint)">{t("Loading…")}</div>
      ) : activeQuery.isError ? (
        <div className="py-4 text-center text-xs text-(--err)">{t("Failed to load ERA spans")}</div>
      ) : activeQuery.data && activeQuery.data.spans.length > 0 ? (
        <EraSpanTreePanel bundle={activeQuery.data} />
      ) : (
        <div className="py-4 text-center text-xs text-(--mute)">
          {t("No ERA spans recorded for this trial yet.")}
        </div>
      )}
    </div>
  );
}
