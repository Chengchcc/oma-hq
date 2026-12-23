"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Check, Loader2, Package, Paperclip, Sparkles, Trash2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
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
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { evalKeys } from "@/features/ops/eval-queries";
import { api, type EvalSuiteRow, type GeneratedSkillCasesResponse } from "@/lib/api";
import { t } from "@/lib/i18n";
import { datasetKindOf } from "./types";

const NEW_SUITE_SENTINEL = "__new__";

export function SkillCaseGeneratorSheet({
  open,
  skills,
  suites,
  defaultSkillName,
  onClose,
  onSaved,
}: {
  open: boolean;
  skills: readonly { name: string; packName?: string }[];
  suites: readonly EvalSuiteRow[];
  defaultSkillName?: string;
  onClose: () => void;
  onSaved?: (suiteId: string, skillName: string) => void;
}) {
  const queryClient = useQueryClient();
  const [skillName, setSkillName] = useState(defaultSkillName ?? "");
  const [count, setCount] = useState("5");
  const [hint, setHint] = useState("");
  const [generated, setGenerated] = useState<GeneratedSkillCasesResponse | null>(null);
  const [removedIds, setRemovedIds] = useState<Record<string, boolean>>({});
  const [targetSuiteChoice, setTargetSuiteChoice] = useState(NEW_SUITE_SENTINEL);
  const [newSuiteId, setNewSuiteId] = useState("");
  const [newSuiteName, setNewSuiteName] = useState("");
  const [savedOutcome, setSavedOutcome] = useState<{
    suiteId: string;
    skillName: string;
    count: number;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    const chosen = defaultSkillName || skills[0]?.name || "";
    setSkillName(chosen);
    setGenerated(null);
    setRemovedIds({});
    setSavedOutcome(null);
    setHint("");
    setCount("5");
    setTargetSuiteChoice(NEW_SUITE_SENTINEL);
  }, [open, defaultSkillName, skills]);

  const compatibleSuites = useMemo(
    () => suites.filter((s) => datasetKindOf(s) === "conversation"),
    [suites],
  );

  const visibleCases = useMemo(
    () => (generated?.cases ?? []).filter((c) => !removedIds[c.id]),
    [generated, removedIds],
  );

  const generateMutation = useMutation({
    mutationFn: () =>
      api.generateSkillCases({
        skillName,
        count: Math.min(8, Math.max(2, Number.parseInt(count, 10) || 5)),
        hint: hint.trim() || undefined,
        useAi: true,
      }),
    onSuccess: (data) => {
      setGenerated(data);
      setRemovedIds({});
      setSavedOutcome(null);
      const slug = skillName
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .slice(0, 36);
      const existing = compatibleSuites.find(
        (s) => s.target?.kind === "skill" && s.target.ref === skillName,
      );
      if (existing) {
        setTargetSuiteChoice(existing.id);
      } else {
        setTargetSuiteChoice(NEW_SUITE_SENTINEL);
        setNewSuiteId(`skill-${slug}`);
        setNewSuiteName(`${skillName} · Golden Set`);
      }
    },
    onError: (err) =>
      toast.error(err instanceof Error ? err.message : t("Failed to generate Skill cases")),
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (visibleCases.length === 0) throw new Error(t("Keep at least one case"));
      const isNew = targetSuiteChoice === NEW_SUITE_SENTINEL;
      const suiteId = isNew
        ? newSuiteId.trim().replace(/[^A-Za-z0-9._-]+/g, "-")
        : targetSuiteChoice;
      if (!suiteId) throw new Error(t("Golden Set ID is required"));

      const existingSuite = !isNew ? suites.find((s) => s.id === suiteId) : undefined;
      const mergedCases = existingSuite
        ? [
            ...existingSuite.cases.filter((c) => !visibleCases.some((nc) => nc.id === c.id)),
            ...visibleCases,
          ]
        : visibleCases;

      const payload: Record<string, unknown> = existingSuite
        ? {
            id: existingSuite.id,
            name: existingSuite.name,
            description: existingSuite.description,
            datasetKind: "conversation",
            ...(existingSuite.target ? { target: existingSuite.target } : {}),
            cases: mergedCases,
            defaultTrials: existingSuite.defaultTrials ?? 1,
            budget: existingSuite.budget ?? { concurrency: 2, maxTotalCostUsd: 0.5 },
            summary: `Append ${visibleCases.length} AI-generated Skill case(s) for ${skillName}`,
          }
        : {
            id: suiteId,
            name: newSuiteName.trim() || `${skillName} · Golden Set`,
            description: t(
              "Input -> Output / Artifact Golden Set generated from {skill} SKILL.md",
              {
                skill: skillName,
              },
            ),
            datasetKind: "conversation",
            target: { kind: "skill", ref: skillName },
            cases: mergedCases,
            defaultTrials: 1,
            budget: { concurrency: 2, maxTotalCostUsd: 0.5 },
            summary: `Generate ${visibleCases.length} Skill case(s) from ${skillName} SKILL.md`,
          };

      await api.saveEvalSuite(suiteId, payload);
      return { suiteId, skillName, count: visibleCases.length };
    },
    onSuccess: (outcome) => {
      setSavedOutcome(outcome);
      toast.success(
        t("Saved {n} case(s) to Golden Set {id}", { n: outcome.count, id: outcome.suiteId }),
      );
      void queryClient.invalidateQueries({ queryKey: evalKeys.all });
      onSaved?.(outcome.suiteId, outcome.skillName);
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : t("Failed to save")),
  });

  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent
        side="right"
        className="flex w-[min(860px,94vw)] max-w-none flex-col overflow-hidden p-0"
      >
        <SheetHeader className="border-b border-(--hairline) pr-12">
          <SheetTitle className="flex items-center gap-2 text-base">
            <Package className="size-4 text-(--primary)" />
            {t("Generate Skill Cases from SKILL.md")}
          </SheetTitle>
          <SheetDescription className="text-xs">
            {t(
              "Reads the Skill's SKILL.md and synthesizes self-contained Input -> Expected Output / Artifact cases. Save as a new Golden Set or append to an existing one alongside real-session cases.",
            )}
          </SheetDescription>
        </SheetHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div className="grid gap-3 rounded-xl border border-(--hairline) bg-(--canvas-soft)/40 p-3.5 md:grid-cols-3">
            <div className="space-y-1.5 md:col-span-2">
              <Label className="text-xs">{t("Skill")}</Label>
              <Select value={skillName} onValueChange={(v) => setSkillName(v ?? "")}>
                <SelectTrigger size="sm" className="w-full" aria-label={t("Skill")}>
                  <SelectValue render={(v) => (v ? String(v) : t("Select skill"))} />
                </SelectTrigger>
                <SelectContent>
                  {skills.map((sk) => (
                    <SelectItem key={sk.name} value={sk.name}>
                      {sk.name}
                      {sk.packName ? ` · ${sk.packName}` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">{t("Case count")}</Label>
              <Select value={count} onValueChange={(v) => setCount(v ?? "5")}>
                <SelectTrigger size="sm" className="w-full" aria-label={t("Case count")}>
                  <SelectValue render={(v) => t("{n} case(s)", { n: v || "5" })} />
                </SelectTrigger>
                <SelectContent>
                  {["3", "5", "8"].map((n) => (
                    <SelectItem key={n} value={n}>
                      {t("{n} case(s)", { n })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5 md:col-span-3">
              <Label className="text-xs">{t("Optional focus hint")}</Label>
              <Textarea
                rows={2}
                value={hint}
                onChange={(e) => setHint(e.target.value)}
                placeholder={t(
                  "e.g. Focus on HTML chart artifacts, edge cases with missing metrics, or Chinese business reports…",
                )}
              />
            </div>
            <div className="flex items-center justify-end md:col-span-3">
              <Button
                type="button"
                size="sm"
                disabled={!skillName || generateMutation.isPending}
                onClick={() => generateMutation.mutate()}
              >
                {generateMutation.isPending ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Sparkles className="size-3.5" />
                )}
                {generated ? t("Regenerate cases") : t("Generate from SKILL.md")}
              </Button>
            </div>
          </div>

          {savedOutcome && (
            <div className="space-y-2.5 rounded-xl border border-(--ok)/40 bg-(--ok)/10 p-3.5">
              <div className="flex items-center gap-2 text-xs font-medium text-(--ink-strong)">
                <Check className="size-4 text-(--ok)" />
                {t("Saved {n} case(s) to Golden Set {id}", {
                  n: savedOutcome.count,
                  id: savedOutcome.suiteId,
                })}
              </div>
              <div className="flex flex-wrap gap-2">
                <Link
                  href={`/evals?kind=skill&suite=${encodeURIComponent(savedOutcome.suiteId)}&ref=${encodeURIComponent(savedOutcome.skillName)}`}
                  onClick={onClose}
                  className={buttonVariants({ size: "sm", variant: "default" })}
                >
                  {t("Run Skill Eval now")}
                  <ArrowUpRight className="size-3.5" />
                </Link>
              </div>
            </div>
          )}

          {generated && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-medium text-(--ink-strong)">
                  {t("Generated {n} Input -> Output case(s)", { n: visibleCases.length })}
                </span>
                <span className="font-mono text-[10px] text-(--mute)">
                  {generated.analyzedBy === "ai"
                    ? `AI (${generated.advisorModel ?? "advisor"})`
                    : t("Heuristic fallback")}
                  {generated.skillPath ? ` · ${generated.skillPath}` : ""}
                </span>
              </div>

              <div className="space-y-2.5">
                {visibleCases.map((c) => {
                  const artGrader = c.graders.find((g) => g.type === "artifact_produced");
                  const judgeGrader = c.graders.find((g) => g.type === "llm_judge");
                  return (
                    <div
                      key={c.id}
                      className="space-y-2 rounded-xl border border-(--hairline) bg-(--panel) p-3.5 text-xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-(--ink-strong)">{c.name}</span>
                            <Badge variant="secondary" className="font-mono text-[10px]">
                              {t("AI generated")}
                            </Badge>
                            {artGrader && (
                              <Badge
                                variant="outline"
                                className="font-mono text-[10px] text-(--primary)"
                              >
                                <Paperclip className="mr-1 size-3" />
                                {t("Expects artifact")}
                                {artGrader.mimePrefix ? ` (${artGrader.mimePrefix})` : ""}
                              </Badge>
                            )}
                          </div>
                        </div>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => setRemovedIds((prev) => ({ ...prev, [c.id]: true }))}
                        >
                          <Trash2 className="size-3.5 text-(--mute)" />
                        </Button>
                      </div>
                      <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-(--hairline) bg-(--canvas-soft)/45 p-2.5 font-sans text-xs text-(--ink)">
                        {typeof c.input === "string" ? c.input : JSON.stringify(c.input, null, 2)}
                      </pre>
                      {judgeGrader && (
                        <p className="text-[11px] leading-relaxed text-(--mute)">
                          <span className="font-mono text-(--primary)">{t("Rubric")}: </span>
                          {judgeGrader.rubric}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="grid gap-3 rounded-xl border border-(--hairline) bg-(--canvas-soft)/40 p-3.5 md:grid-cols-2">
                <div className="space-y-1.5">
                  <Label className="text-xs">{t("Save into Golden Set")}</Label>
                  <Select
                    value={targetSuiteChoice}
                    onValueChange={(v) => setTargetSuiteChoice(v ?? NEW_SUITE_SENTINEL)}
                  >
                    <SelectTrigger size="sm" className="w-full">
                      <SelectValue
                        render={(v) => {
                          if (v === NEW_SUITE_SENTINEL) return t("Create new Golden Set");
                          const found = compatibleSuites.find((s) => s.id === v);
                          return found ? `${t("Append to")}: ${found.name}` : String(v);
                        }}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NEW_SUITE_SENTINEL}>
                        {t("Create new Golden Set")}
                      </SelectItem>
                      {compatibleSuites.map((s) => (
                        <SelectItem key={s.id} value={s.id}>
                          {t("Append to")}: {s.name} ({s.cases.length})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {targetSuiteChoice === NEW_SUITE_SENTINEL && (
                  <>
                    <div className="space-y-1.5">
                      <Label className="text-xs">{t("Golden Set ID")}</Label>
                      <Input
                        value={newSuiteId}
                        onChange={(e) => setNewSuiteId(e.target.value)}
                        className="font-mono text-xs"
                      />
                    </div>
                    <div className="space-y-1.5 md:col-span-2">
                      <Label className="text-xs">{t("Golden Set name")}</Label>
                      <Input
                        value={newSuiteName}
                        onChange={(e) => setNewSuiteName(e.target.value)}
                      />
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </div>

        <SheetFooter className="border-t border-(--hairline) px-5 py-3">
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            {t("Close")}
          </Button>
          {generated && (
            <Button
              type="button"
              size="sm"
              disabled={visibleCases.length === 0 || saveMutation.isPending}
              onClick={() => saveMutation.mutate()}
            >
              {saveMutation.isPending && <Loader2 className="size-3.5 animate-spin" />}
              {t("Save {n} case(s) to Golden Set", { n: visibleCases.length })}
            </Button>
          )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
