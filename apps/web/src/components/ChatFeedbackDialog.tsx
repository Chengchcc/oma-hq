"use client";

import { useMutation } from "@tanstack/react-query";
import { CheckCircle2, FlaskConical, Loader2, Sparkles, ThumbsDown } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { api, type SynthesizedEvalCaseResponse } from "@/lib/api";
import { t } from "@/lib/i18n";

interface ChatFeedbackDialogProps {
  runId: string;
  /** Optional positive reference run from a satisfactory Rewind & Replay fork. */
  goodRunId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRecorded?: () => void;
}

/** P0 AI-native in-chat feedback → regression case flywheel:
 *  Zero form clutter — user writes 1 sentence (or leaves blank), AI synthesizes
 *  an EvalCase with `llm_judge` rubric & routing assertions, 1 click saves it. */
export function ChatFeedbackDialog({
  runId,
  goodRunId,
  open,
  onOpenChange,
  onRecorded,
}: ChatFeedbackDialogProps) {
  const [feedback, setFeedback] = useState("");
  const [draft, setDraft] = useState<SynthesizedEvalCaseResponse | null>(null);
  const [savedSuiteId, setSavedSuiteId] = useState<string | null>(null);

  const feedbackOnlyMutation = useMutation({
    mutationFn: () =>
      api.saveRunFeedback({
        runId,
        rating: "down",
        tags: ["chat-feedback"],
        note: feedback.trim() || null,
      }),
    onSuccess: () => {
      toast.success(t("Negative feedback recorded"));
      onRecorded?.();
      onOpenChange(false);
      setFeedback("");
      setDraft(null);
    },
    onError: (err) =>
      toast.error(err instanceof Error ? err.message : t("Failed to submit feedback")),
  });

  const synthesizeMutation = useMutation({
    mutationFn: () =>
      api.synthesizeEvalCase({
        runId,
        ...(goodRunId ? { goodRunId } : {}),
        feedback: feedback.trim() || undefined,
        useAi: true,
      }),
    onSuccess: (data) => setDraft(data),
    onError: (err) =>
      toast.error(err instanceof Error ? err.message : t("Failed to synthesize eval case")),
  });

  const promoteMutation = useMutation({
    mutationFn: (d: SynthesizedEvalCaseResponse) =>
      api.promoteRunToEval({
        runId,
        suiteId: d.suiteId,
        suiteName: d.suiteName,
        caseId: d.case.id,
        caseName: d.case.name,
        tags: d.case.tags,
        note: feedback.trim() || d.rationale,
        input: d.case.input,
        graders: d.case.graders as unknown as Array<Record<string, unknown>>,
        targetAgentId: d.targetRef,
      }),
    onSuccess: (res) => {
      setSavedSuiteId(res.suite.id);
      toast.success(t("Added to regression suite {name}", { name: res.suite.name }));
      onRecorded?.();
    },
    onError: (err) =>
      toast.error(err instanceof Error ? err.message : t("Failed to save regression case")),
  });

  function handleClose(nextOpen: boolean) {
    onOpenChange(nextOpen);
    if (!nextOpen) {
      setDraft(null);
      setSavedSuiteId(null);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            <ThumbsDown className="size-4 text-(--err)" />
            {goodRunId
              ? t("Compare original vs replay -> Save regression case")
              : t("Correct & save as regression case")}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {goodRunId
              ? t(
                  "AI compares the original branch (negative) against this replay (positive) to synthesize a sharper semantic grading rubric.",
                )
              : t(
                  "Describe in one sentence what went wrong. AI synthesizes a reproducible regression case and rubric checked on future config edits and Auto-Tune runs.",
                )}
          </DialogDescription>
        </DialogHeader>

        {savedSuiteId ? (
          <div className="space-y-3 rounded-xl border border-(--ok)/35 bg-(--ok)/10 p-3.5 text-xs">
            <div className="flex items-center gap-2 font-medium text-(--ok)">
              <CheckCircle2 className="size-4 shrink-0" />
              {t("Saved to regression suite ({suiteId})", { suiteId: savedSuiteId })}
            </div>
            <p className="text-(--mute)">
              {t(
                "This live conversation is now a permanent regression case. Future model changes, SOUL.md edits, and Auto-Tune runs will verify it does not regress.",
              )}
            </p>
            <div className="flex items-center gap-2 pt-1">
              <Link
                href={`/evals/golden-sets?suite=${encodeURIComponent(savedSuiteId)}`}
                className={buttonVariants({ size: "sm", variant: "default" })}
              >
                <FlaskConical className="size-3.5" />
                {t("View eval suite")}
              </Link>
              <Button size="sm" variant="ghost" onClick={() => handleClose(false)}>
                {t("Back to conversation")}
              </Button>
            </div>
          </div>
        ) : !draft ? (
          <div className="space-y-3">
            <Textarea
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              placeholder={t(
                "e.g. Should dispatch directly to coder instead of guessing; or: reply was verbose without concrete file paths (optional)",
              )}
              className="min-h-20 text-xs"
              autoFocus
            />
            <DialogFooter className="flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={feedbackOnlyMutation.isPending || synthesizeMutation.isPending}
                onClick={() => feedbackOnlyMutation.mutate()}
              >
                {feedbackOnlyMutation.isPending && <Loader2 className="size-3.5 animate-spin" />}
                {t("Record feedback only")}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={synthesizeMutation.isPending || feedbackOnlyMutation.isPending}
                onClick={() => synthesizeMutation.mutate()}
              >
                {synthesizeMutation.isPending ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Sparkles className="size-3.5" />
                )}
                {synthesizeMutation.isPending
                  ? t("Synthesizing eval case…")
                  : t("Synthesize regression case")}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="space-y-2 rounded-xl border border-(--primary)/30 bg-(--canvas-soft) p-3.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-(--ink-strong)">{draft.case.name}</span>
                <span className="rounded-full border border-(--hairline) bg-(--panel) px-2 py-0.5 font-mono text-[10px] text-(--mute)">
                  {draft.suiteId} ·{" "}
                  {draft.source === "ai" ? t("AI synthesized") : t("Rule synthesized")}
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-(--mute)">{draft.rationale}</p>
              <div className="rounded-lg border border-(--hairline)/80 bg-(--panel) p-2.5">
                <div className="font-mono text-[10px] uppercase text-(--faint)">
                  {t("Original prompt input")}
                </div>
                <p className="mt-1 line-clamp-3 text-[11px] text-(--ink)">
                  {typeof draft.case.input === "string"
                    ? draft.case.input
                    : JSON.stringify(draft.case.input)}
                </p>
              </div>
              <div className="space-y-1">
                <div className="font-mono text-[10px] uppercase text-(--faint)">
                  {t("Generated graders ({count})", { count: draft.case.graders.length })}
                </div>
                {draft.case.graders.map((g, idx) => (
                  <div
                    key={idx}
                    className="rounded-md border border-(--hairline)/70 bg-(--panel) px-2.5 py-1.5 text-[11px] text-(--ink)"
                  >
                    <span className="mr-1.5 font-mono text-[10px] text-(--primary)">{g.type}</span>
                    {"rubric" in g && typeof g.rubric === "string"
                      ? g.rubric
                      : "toolName" in g && typeof g.toolName === "string"
                        ? g.toolName
                        : JSON.stringify(g)}
                  </div>
                ))}
              </div>
            </div>
            <DialogFooter className="flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={promoteMutation.isPending}
                onClick={() => setDraft(null)}
              >
                {t("Edit note")}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={promoteMutation.isPending}
                onClick={() => promoteMutation.mutate(draft)}
              >
                {promoteMutation.isPending ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <FlaskConical className="size-3.5" />
                )}
                {t("Confirm & add to suite")}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
