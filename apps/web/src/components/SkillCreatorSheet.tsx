"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, Sparkles } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Sheet, SheetContent, SheetFooter, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { evalKeys } from "@/features/ops/eval-queries";
import { skillPackKeys } from "@/features/skill-packs/queries";
import { type ApiReturn, api } from "@/lib/api";
import { t } from "@/lib/i18n";

type PackOption = { id: string; name: string; sourceKind: string };
type DraftResult = ApiReturn<typeof api.draftSkill>;

export interface SkillCreatorSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  packs: PackOption[];
  defaultPackId?: string;
}

export function SkillCreatorSheet({
  open,
  onOpenChange,
  packs,
  defaultPackId,
}: SkillCreatorSheetProps) {
  const router = useRouter();
  const qc = useQueryClient();

  const preferredPack =
    defaultPackId || packs.find((p) => p.sourceKind === "git")?.id || packs[0]?.id || "builtin";

  const [packId, setPackId] = useState(preferredPack);
  const [goal, setGoal] = useState("");
  const [nameHint, setNameHint] = useState("");
  const [autoEvolve, setAutoEvolve] = useState(true);
  const [draft, setDraft] = useState<DraftResult | null>(null);
  const [skillName, setSkillName] = useState("");
  const [content, setContent] = useState("");
  const [createGoldenSet, setCreateGoldenSet] = useState(true);

  const draftMutation = useMutation({
    mutationFn: () =>
      api.draftSkill({
        goal: goal.trim(),
        ...(nameHint.trim() ? { nameHint: nameHint.trim() } : {}),
        autoEvolve,
        useAi: true,
      }),
    onSuccess: (res) => {
      setDraft(res);
      setSkillName(res.skillName);
      setContent(res.content);
      toast.success(t("Skill draft generated"));
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t("Failed to draft skill"));
    },
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      const targetPack = packId || preferredPack;
      const saved = await api.createSkillInPack(targetPack, {
        skillName: skillName.trim(),
        content,
      });
      if ("error" in saved) {
        throw new Error(saved.error);
      }
      let createdSuiteId: string | null = null;
      if (createGoldenSet && draft && draft.sampleCases.length > 0) {
        const suiteId = `${saved.skillName}-golden`;
        await api.saveEvalSuite(suiteId, {
          id: suiteId,
          name: `${saved.skillName} Golden Set`,
          description: draft.description,
          datasetKind: "conversation",
          target: { kind: "skill", ref: saved.skillName },
          defaultTrials: 1,
          budget: { concurrency: 2 },
          cases: draft.sampleCases.map((c, idx) => ({
            id: `case-${idx + 1}`,
            name: c.name,
            input: c.input,
            origin: "ai_generated",
            graders: c.expectedContains
              ? [{ type: "contains", value: c.expectedContains }]
              : [{ type: "llm_judge", rubric: `Verify output fulfills ${saved.skillName}` }],
          })),
        });
        createdSuiteId = suiteId;
      }
      return { saved, createdSuiteId };
    },
    onSuccess: ({ saved, createdSuiteId }) => {
      toast.success(
        t("Skill {name} saved to {pack}", { name: saved.skillName, pack: saved.packId }),
        createdSuiteId
          ? {
              action: {
                label: t("Run With vs Bare A/B"),
                onClick: () =>
                  router.push(
                    `/evals?kind=skill&ref=${encodeURIComponent(saved.skillName)}&suite=${encodeURIComponent(createdSuiteId)}`,
                  ),
              },
            }
          : undefined,
      );
      void qc.invalidateQueries({ queryKey: skillPackKeys.all });
      void qc.invalidateQueries({ queryKey: evalKeys.suites() });
      onOpenChange(false);
      setGoal("");
      setNameHint("");
      setDraft(null);
      setSkillName("");
      setContent("");
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t("Failed to save skill"));
    },
  });

  const selectedPack = packs.find((p) => p.id === (packId || preferredPack));

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex w-[min(780px,95vw)] flex-col gap-0 p-0 sm:max-w-none"
      >
        <div className="border-b border-(--line) px-5 py-4">
          <SheetTitle className="flex items-center gap-2 text-base">
            <Sparkles className="size-4 text-(--accent)" />
            {t("Skill Creator")}
          </SheetTitle>
          <p className="mt-1 text-xs text-(--mute)">
            {t(
              "Describe what the skill should do, assign it to a Skill Pack, and optionally generate starter Golden Set cases.",
            )}
          </p>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>{t("Target Skill Pack")}</Label>
              <Select
                value={packId || preferredPack}
                onValueChange={(v) => {
                  if (v) setPackId(v);
                }}
              >
                <SelectTrigger>
                  <SelectValue
                    render={() => (
                      <span className="truncate">
                        {selectedPack
                          ? `${selectedPack.name} (${selectedPack.sourceKind})`
                          : packId}
                      </span>
                    )}
                  />
                </SelectTrigger>
                <SelectContent>
                  {packs.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name} ({p.sourceKind})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>{t("Skill name (optional slug)")}</Label>
              <Input
                value={nameHint}
                onChange={(e) => setNameHint(e.target.value)}
                placeholder="e.g. weekly-report-writer"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>{t("What should this skill do?")}</Label>
            <Textarea
              rows={3}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              placeholder={t(
                "e.g. Turn raw meeting notes into a structured action list with owners and deadlines",
              )}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-2 text-xs text-(--ink)">
              <Checkbox
                checked={autoEvolve}
                onCheckedChange={(checked) => setAutoEvolve(checked === true)}
              />
              <span>
                {t(
                  "Enable Auto-Evolve (propose SKILL.md improvements after failed/thumbs-down runs)",
                )}
              </span>
            </label>
            <Button
              type="button"
              size="sm"
              disabled={!goal.trim() || draftMutation.isPending}
              onClick={() => draftMutation.mutate()}
            >
              {draftMutation.isPending ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Sparkles className="size-3.5" />
              )}
              {draftMutation.isPending ? t("Generating…") : t("Generate SKILL.md")}
            </Button>
          </div>

          {draft && (
            <div className="space-y-3 rounded-lg border border-(--line) bg-(--panel)/40 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-(--ink)">
                  {t("Generated SKILL.md")} (
                  {draft.analyzedBy === "ai" ? (draft.advisorModel ?? "AI") : "template"})
                </span>
                <Input
                  className="h-7 w-52 font-mono text-xs"
                  value={skillName}
                  onChange={(e) => setSkillName(e.target.value)}
                  placeholder="skill-slug"
                />
              </div>
              <Textarea
                rows={12}
                className="font-mono text-xs"
                value={content}
                onChange={(e) => setContent(e.target.value)}
              />

              <label className="flex cursor-pointer items-center gap-2 text-xs text-(--ink)">
                <Checkbox
                  checked={createGoldenSet}
                  onCheckedChange={(checked) => setCreateGoldenSet(checked === true)}
                />
                <span>
                  {t("Also create starter Golden Set ({n} cases) for With-vs-Bare verification", {
                    n: draft.sampleCases.length,
                  })}
                </span>
              </label>
            </div>
          )}
        </div>

        <SheetFooter className="border-t border-(--line) px-5 py-3">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t("Cancel")}
          </Button>
          <Button
            type="button"
            disabled={!skillName.trim() || !content.trim() || saveMutation.isPending}
            onClick={() => saveMutation.mutate()}
          >
            {saveMutation.isPending ? t("Saving…") : t("Save to Skill Pack")}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
