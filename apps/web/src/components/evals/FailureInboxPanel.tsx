"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ChevronDown, ChevronRight, PlusCircle, ThumbsDown, X } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { evalFailureInboxQuery, evalKeys } from "@/features/ops/eval-queries";
import { api, type EvalSuiteRow, type FailureInboxItemRow } from "@/lib/api";
import { t } from "@/lib/i18n";

const DISMISSED_KEY = "oma_failure_inbox_dismissed_v1";

function loadDismissed(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(DISMISSED_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw) as unknown;
    return Array.isArray(arr)
      ? new Set(arr.filter((x): x is string => typeof x === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

function saveDismissed(set: Set<string>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(DISMISSED_KEY, JSON.stringify([...set].slice(-200)));
  } catch {
    /* ignore storage quota */
  }
}

export interface FailureInboxPanelProps {
  suites: EvalSuiteRow[];
  onPromoted: () => void;
}

export function FailureInboxPanel({ suites, onPromoted }: FailureInboxPanelProps) {
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(true);
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const [targetSuiteByItem, setTargetSuiteByItem] = useState<Record<string, string>>({});

  useEffect(() => {
    setDismissed(loadDismissed());
  }, []);

  const inboxQuery = useQuery(evalFailureInboxQuery({ days: 7, limit: 20 }));

  const promoteMutation = useMutation({
    mutationFn: async (input: { item: FailureInboxItemRow; suiteId: string }) => {
      const { item, suiteId } = input;
      return api.promoteRunToEval({
        runId: item.runId ?? undefined,
        workflowExecutionId: item.workflowExecutionId ?? undefined,
        suiteId,
        tags: item.tags,
        note: item.note ?? item.errorPreview ?? undefined,
      });
    },
    onSuccess: (res) => {
      toast.success(t("Added to Golden Set {suite}", { suite: res.suite.name }));
      void queryClient.invalidateQueries({ queryKey: [...evalKeys.all, "failure-inbox"] });
      onPromoted();
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t("Failed to add to Golden Set"));
    },
  });

  const visibleItems = (inboxQuery.data?.items ?? []).filter((item) => !dismissed.has(item.id));
  if (inboxQuery.isPending || visibleItems.length === 0) return null;

  function dismissItem(id: string) {
    setDismissed((prev) => {
      const next = new Set(prev);
      next.add(id);
      saveDismissed(next);
      return next;
    });
  }

  function defaultSuiteFor(item: FailureInboxItemRow): string {
    const picked = targetSuiteByItem[item.id];
    if (picked) return picked;
    const match = suites.find(
      (s) => s.target?.kind === item.targetKind && s.target?.ref === item.targetRef,
    );
    if (match) return match.id;
    return `${item.targetRef.replace(/[^a-zA-Z0-9_-]/g, "-")}-regression`;
  }

  return (
    <section className="rounded-lg border border-amber-500/30 bg-amber-500/[0.04] p-3">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 text-left"
      >
        <div className="flex items-center gap-2">
          {expanded ? (
            <ChevronDown className="size-4 text-amber-300" />
          ) : (
            <ChevronRight className="size-4 text-amber-300" />
          )}
          <AlertTriangle className="size-4 text-amber-400" />
          <span className="text-xs font-medium text-fg">{t("Production Failure Inbox")}</span>
          <span className="rounded-full bg-amber-500/20 px-2 py-0.5 font-mono text-[11px] text-amber-300">
            {visibleItems.length}
          </span>
          <span className="text-xs text-fg-muted">
            {t("Recent thumbs-down and failed runs ready to turn into regression cases")}
          </span>
        </div>
      </button>

      {expanded && (
        <div className="mt-3 space-y-2">
          {visibleItems.map((item) => {
            const suiteId = defaultSuiteFor(item);
            const selectedSuite = suites.find((s) => s.id === suiteId);
            const kindLabel =
              item.kind === "feedback_down"
                ? t("Thumbs down")
                : item.kind === "workflow_failed"
                  ? t("Workflow failed")
                  : t("Run failed");

            return (
              <div
                key={item.id}
                className="flex flex-wrap items-start justify-between gap-3 rounded-md border border-border/60 bg-background/70 p-2.5"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="inline-flex items-center gap-1 rounded bg-rose-500/15 px-1.5 py-0.5 font-medium text-rose-300">
                      {item.kind === "feedback_down" && <ThumbsDown className="size-3" />}
                      {kindLabel}
                    </span>
                    <span className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-fg">
                      {item.targetKind}:{item.targetRef}
                    </span>
                    <span className="text-fg-muted">
                      {new Date(item.createdAt).toLocaleString()}
                    </span>
                  </div>
                  {item.inputPreview && (
                    <p className="line-clamp-2 text-xs text-fg">{item.inputPreview}</p>
                  )}
                  {(item.note || item.errorPreview) && (
                    <p className="line-clamp-2 font-mono text-[11px] text-rose-300/90">
                      {item.note || item.errorPreview}
                    </p>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <Select
                    value={suiteId}
                    onValueChange={(v) => {
                      if (v) setTargetSuiteByItem((prev) => ({ ...prev, [item.id]: v }));
                    }}
                  >
                    <SelectTrigger className="h-7 w-44 text-xs">
                      <SelectValue
                        render={() => (
                          <span className="truncate">
                            {selectedSuite ? selectedSuite.name : t("New: {id}", { id: suiteId })}
                          </span>
                        )}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      {!selectedSuite && (
                        <SelectItem value={suiteId}>{t("New: {id}", { id: suiteId })}</SelectItem>
                      )}
                      {suites.map((s) => (
                        <SelectItem key={s.id} value={s.id}>
                          {s.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button
                    type="button"
                    size="sm"
                    disabled={promoteMutation.isPending}
                    onClick={() => promoteMutation.mutate({ item, suiteId })}
                  >
                    <PlusCircle className="size-3.5" />
                    {t("Add to Golden Set")}
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    title={t("Dismiss")}
                    onClick={() => dismissItem(item.id)}
                  >
                    <X className="size-3.5" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
