"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, FlaskConical, ThumbsDown, ThumbsUp } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  buildGoldenSuiteFromTurns,
  type ConversationTurn,
  defaultGoldenSuiteId,
  type GoldenTurnMode,
} from "@/features/conversations/golden-extract";
import type { EvalTargetKind } from "@/features/ops/eval-form";
import { evalKeys, useEvalSuites } from "@/features/ops/eval-queries";
import { api } from "@/lib/api";
import { t } from "@/lib/i18n";

const NEW_SUITE_SENTINEL = "__new__";

export function CollectGoldenSetDialog({
  open,
  conversationId,
  agentId,
  agentName,
  turns,
  onClose,
}: {
  open: boolean;
  conversationId: string;
  agentId: string;
  agentName: string;
  turns: readonly ConversationTurn[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const suitesQuery = useEvalSuites();
  const suites = suitesQuery.data?.suites ?? [];

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [mode, setMode] = useState<GoldenTurnMode>("positive");
  const [suiteChoice, setSuiteChoice] = useState<string>(NEW_SUITE_SENTINEL);
  const [targetKind, setTargetKind] = useState<EvalTargetKind>("agent");
  const [targetRef, setTargetRef] = useState(agentId);
  const [newSuiteId, setNewSuiteId] = useState(defaultGoldenSuiteId("agent", agentId));
  const [newSuiteName, setNewSuiteName] = useState(`${agentName} Golden Set`);
  const [expectedContains, setExpectedContains] = useState("");
  const [forbiddenContains, setForbiddenContains] = useState("");
  const [savedSuiteId, setSavedSuiteId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSavedSuiteId(null);
    const last = turns[turns.length - 1];
    setSelectedIds(last ? [last.id] : []);
    setMode("positive");
    setTargetKind("agent");
    setTargetRef(agentId);
    const matching = suites.find((s) => s.target?.kind === "agent" && s.target?.ref === agentId);
    setSuiteChoice(matching ? matching.id : NEW_SUITE_SENTINEL);
    setNewSuiteId(defaultGoldenSuiteId("agent", agentId));
    setNewSuiteName(`${agentName} Golden Set`);
    setExpectedContains("");
    setForbiddenContains("");
  }, [open, agentId, agentName, turns, suites]);

  const saveMutation = useMutation({
    mutationFn: () => {
      const existingSuite =
        suiteChoice === NEW_SUITE_SENTINEL
          ? null
          : (suites.find((s) => s.id === suiteChoice) ?? null);
      const built = buildGoldenSuiteFromTurns({
        conversationId,
        turns,
        selectedIds,
        mode,
        existingSuite,
        newSuiteId,
        newSuiteName,
        targetKind,
        targetRef,
        expectedContains,
        forbiddenContains,
      });
      return api
        .saveEvalSuite(built.suiteId, {
          ...built.payload,
          summary: `Collect ${built.addedCount} golden case(s) from chat ${conversationId.slice(0, 8)}`,
        })
        .then(() => built);
    },
    onSuccess: (built) => {
      toast.success(
        t("Saved {count} turn(s) to Golden Set {suite}", {
          count: built.addedCount,
          suite: built.suiteId,
        }),
      );
      setSavedSuiteId(built.suiteId);
      void queryClient.invalidateQueries({ queryKey: evalKeys.all });
    },
    onError: (err) =>
      toast.error(err instanceof Error ? err.message : t("Failed to save Golden Set")),
  });

  function toggleTurn(id: string) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FlaskConical className="size-4 text-(--primary)" />
            {t("Collect Golden Set from this chat")}
          </DialogTitle>
          <DialogDescription>
            {t(
              "Pick one or more real turns from this conversation to save as reusable regression test cases.",
            )}
          </DialogDescription>
        </DialogHeader>

        {savedSuiteId ? (
          <div className="space-y-4 py-4">
            <p className="text-sm text-(--ink)">
              {t("Saved to Golden Set {suite}. You can run it right away or keep chatting.", {
                suite: savedSuiteId,
              })}
            </p>
            <div className="flex flex-wrap gap-2">
              <Link
                href={`/evals/golden-sets?suite=${encodeURIComponent(savedSuiteId)}`}
                className={buttonVariants({ size: "sm" })}
              >
                {t("Open in Evals")}
              </Link>
              <Button variant="outline" size="sm" onClick={onClose}>
                {t("Done")}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="max-h-[64vh] space-y-4 overflow-y-auto py-2 pr-1">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label>
                    {t("1. Pick conversation turns ({selected}/{total})", {
                      selected: selectedIds.length,
                      total: turns.length,
                    })}
                  </Label>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      setSelectedIds(
                        selectedIds.length === turns.length ? [] : turns.map((turn) => turn.id),
                      )
                    }
                  >
                    {selectedIds.length === turns.length ? t("Clear all") : t("Select all")}
                  </Button>
                </div>

                {turns.length === 0 ? (
                  <p className="text-xs text-(--mute)">
                    {t("Send at least one message before collecting a Golden Set.")}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {turns.map((turn) => {
                      const checked = selectedIds.includes(turn.id);
                      return (
                        <Button
                          key={turn.id}
                          type="button"
                          variant="outline"
                          onClick={() => toggleTurn(turn.id)}
                          className={`h-auto w-full flex-col items-start gap-1 rounded-[12px] p-3 text-left whitespace-normal ${
                            checked
                              ? "border-(--primary)/60 bg-(--primary)/10"
                              : "border-(--hairline) bg-(--canvas-soft)/40"
                          }`}
                        >
                          <div className="flex w-full items-center justify-between gap-2">
                            <span className="font-mono text-[10px] text-(--primary)">
                              #{turn.index}
                              {turn.hadDispatch ? ` · ${t("Dispatched")}` : ""}
                              {turn.hadAsk ? ` · ${t("Asked user")}` : ""}
                            </span>
                            {checked && <Check className="size-3.5 text-(--primary)" />}
                          </div>
                          <p className="line-clamp-2 text-xs font-medium text-(--ink-strong)">
                            {turn.userText}
                          </p>
                          {turn.assistantText && (
                            <p className="line-clamp-2 text-[11px] font-normal text-(--mute)">
                              {turn.assistantText}
                            </p>
                          )}
                        </Button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="space-y-2 border-t border-(--hairline) pt-3">
                <Label>{t("2. How should these turns be judged?")}</Label>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant={mode === "positive" ? "default" : "outline"}
                    onClick={() => setMode("positive")}
                  >
                    <ThumbsUp className="size-3.5" />
                    {t("Good example (keep this behavior)")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={mode === "negative" ? "default" : "outline"}
                    onClick={() => setMode("negative")}
                  >
                    <ThumbsDown className="size-3.5" />
                    {t("Regression case (avoid repeating)")}
                  </Button>
                </div>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <div>
                    <Label className="text-[11px]">{t("Output must contain (optional)")}</Label>
                    <Input
                      value={expectedContains}
                      onChange={(e) => setExpectedContains(e.target.value)}
                      placeholder="keyword1, keyword2"
                    />
                  </div>
                  <div>
                    <Label className="text-[11px]">{t("Output must not contain (optional)")}</Label>
                    <Input
                      value={forbiddenContains}
                      onChange={(e) => setForbiddenContains(e.target.value)}
                      placeholder="Internal server error"
                    />
                  </div>
                </div>
              </div>

              <div className="space-y-2.5 border-t border-(--hairline) pt-3">
                <Label>{t("3. Save to Golden Set")}</Label>
                <Select
                  value={suiteChoice}
                  onValueChange={(v) => setSuiteChoice(v ?? NEW_SUITE_SENTINEL)}
                >
                  <SelectTrigger size="sm" aria-label={t("Save to Golden Set")}>
                    <SelectValue
                      render={(v) => {
                        if (v === NEW_SUITE_SENTINEL) return t("Create a new Golden Set");
                        return suites.find((s) => s.id === v)?.name ?? v;
                      }}
                    />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NEW_SUITE_SENTINEL}>
                      {t("Create a new Golden Set")}
                    </SelectItem>
                    {suites.map((s) => (
                      <SelectItem key={s.id} value={s.id}>
                        {s.name} ({s.id})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>

                {suiteChoice === NEW_SUITE_SENTINEL && (
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    <div>
                      <Label className="text-[11px]">{t("Target type")}</Label>
                      <Select
                        value={targetKind}
                        onValueChange={(v) => {
                          if (v === "agent" || v === "skill") {
                            setTargetKind(v);
                            const ref = v === "agent" ? agentId : "";
                            setTargetRef(ref);
                            setNewSuiteId(defaultGoldenSuiteId(v, ref || "custom"));
                          }
                        }}
                      >
                        <SelectTrigger size="sm" aria-label={t("Target type")}>
                          <SelectValue render={(v) => (v === "skill" ? t("Skill") : t("Member"))} />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="agent">{t("Member")}</SelectItem>
                          <SelectItem value="skill">{t("Skill")}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div>
                      <Label className="text-[11px]">
                        {targetKind === "skill" ? t("Skill name") : t("Member")}
                      </Label>
                      <Input
                        value={targetRef}
                        disabled={targetKind === "agent"}
                        onChange={(e) => {
                          setTargetRef(e.target.value);
                          if (e.target.value.trim()) {
                            setNewSuiteId(defaultGoldenSuiteId(targetKind, e.target.value));
                          }
                        }}
                        placeholder={targetKind === "skill" ? "e.g. workflow_design" : agentId}
                      />
                    </div>
                    <div>
                      <Label className="text-[11px]">{t("Suite name")}</Label>
                      <Input
                        value={newSuiteName}
                        onChange={(e) => setNewSuiteName(e.target.value)}
                      />
                    </div>
                    <div>
                      <Label className="text-[11px]">{t("Suite ID")}</Label>
                      <Input value={newSuiteId} onChange={(e) => setNewSuiteId(e.target.value)} />
                    </div>
                  </div>
                )}
              </div>
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={onClose}>
                {t("Cancel")}
              </Button>
              <Button
                disabled={selectedIds.length === 0 || saveMutation.isPending}
                onClick={() => saveMutation.mutate()}
              >
                <FlaskConical className="size-3.5" />
                {t("Save to Golden Set")}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
