"use client";

import { Bot, GitCompare, Network, Package, Play, SlidersHorizontal, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  EVAL_EXPERIMENT_TEMPLATES,
  type EvalCatalogModelOption,
  type EvalExperimentTargetOverride,
  type EvalExperimentTemplateId,
  pickFastCatalogModel,
} from "@/components/ops/EvalExperimentDialog";
import { Button } from "@/components/ui/button";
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
import type { EvalTargetKind } from "@/features/ops/eval-form";
import type { AgentRow, EvalSuiteRow, PendingProposalRow } from "@/lib/api";
import { t } from "@/lib/i18n";
import { isSuiteCompatibleWith } from "./types";

type NewExpTemplateId = EvalExperimentTemplateId | "skill_with_vs_bare";

export function NewExperimentSheet({
  open,
  defaultKind = "skill",
  defaultSuiteId,
  defaultTargetRef,
  suites,
  skills,
  agents,
  workflows,
  pendingProposals,
  catalogModels,
  isPending,
  onClose,
  onRunStandard,
  onRunSkillWithVsBare,
  onRunWorkflowCheck,
  onOpenAdvancedKnobs,
  onOpenSkillGenerator,
  onOpenSessionImport,
  onOpenNewWorkflowSuite,
}: {
  open: boolean;
  defaultKind?: EvalTargetKind;
  defaultSuiteId?: string;
  defaultTargetRef?: string;
  suites: readonly EvalSuiteRow[];
  skills: readonly { name: string; packName?: string }[];
  agents: readonly AgentRow[];
  workflows: readonly { workflowId: string }[];
  pendingProposals: readonly PendingProposalRow[];
  catalogModels: readonly EvalCatalogModelOption[];
  isPending: boolean;
  onClose: () => void;
  onRunStandard: (input: {
    suiteId: string;
    label: string;
    targetOverride?: EvalExperimentTargetOverride;
    modelOverride?: string;
    reasoningEffort?: "none" | "low" | "high" | "max";
    skillMode?: "with_skill" | "without_skill" | "natural";
    proposalId?: string;
    trials: number;
    maxTotalCostUsd: number;
  }) => void;
  onRunSkillWithVsBare: (input: {
    suiteId: string;
    skillRef: string;
    needsTargetOverride: boolean;
  }) => void;
  onRunWorkflowCheck: (input: {
    workflowId: string;
    inputJson: string;
    proposalId?: string;
  }) => void;
  onOpenAdvancedKnobs: (
    suite: EvalSuiteRow,
    targetOverride?: EvalExperimentTargetOverride | null,
    templateSeed?: EvalExperimentTemplateId | null,
  ) => void;
  onOpenSkillGenerator: (skillName?: string) => void;
  onOpenSessionImport: (agentId?: string) => void;
  onOpenNewWorkflowSuite: (workflowId?: string) => void;
}) {
  const [kind, setKind] = useState<EvalTargetKind>(defaultKind);
  const [targetRef, setTargetRef] = useState(defaultTargetRef ?? "");
  const [suiteId, setSuiteId] = useState(defaultSuiteId ?? "");
  const [templateId, setTemplateId] = useState<NewExpTemplateId>("baseline");
  const [wfUseDraft, setWfUseDraft] = useState(true);

  useEffect(() => {
    if (!open) return;
    setKind(defaultKind);
    setTargetRef(defaultTargetRef ?? "");
    setSuiteId(defaultSuiteId ?? "");
    setTemplateId("baseline");
    setWfUseDraft(true);
  }, [open, defaultKind, defaultSuiteId, defaultTargetRef]);

  const compatibleSuites = useMemo(
    () => suites.filter((s) => isSuiteCompatibleWith(s, kind)),
    [suites, kind],
  );

  const resolvedTargetRef = useMemo(() => {
    if (kind === "skill") {
      if (skills.some((s) => s.name === targetRef)) return targetRef;
      return skills[0]?.name ?? "";
    }
    if (kind === "agent") {
      if (agents.some((a) => a.id === targetRef)) return targetRef;
      return agents[0]?.id ?? "";
    }
    if (workflows.some((w) => w.workflowId === targetRef)) return targetRef;
    return workflows[0]?.workflowId ?? "";
  }, [kind, targetRef, skills, agents, workflows]);

  const activeSuite = useMemo(() => {
    const exact = compatibleSuites.find((s) => s.id === suiteId);
    if (exact) return exact;
    const forTarget = compatibleSuites.find((s) => s.target?.ref === resolvedTargetRef);
    return forTarget ?? compatibleSuites[0] ?? null;
  }, [compatibleSuites, suiteId, resolvedTargetRef]);

  const pendingWfDraft = useMemo(() => {
    if (kind !== "workflow" || !resolvedTargetRef) return null;
    return (
      pendingProposals.find(
        (p) => p.kind === "workflow_definition" && p.targetId === resolvedTargetRef,
      ) ?? null
    );
  }, [kind, resolvedTargetRef, pendingProposals]);

  const templates = useMemo(() => {
    const list: Array<{ id: NewExpTemplateId; labelKey: string; descKey: string }> = [
      ...EVAL_EXPERIMENT_TEMPLATES.map((tpl) => ({
        id: tpl.id as NewExpTemplateId,
        labelKey: tpl.labelKey,
        descKey: tpl.descKey,
      })),
    ];
    if (kind === "skill") {
      list.splice(1, 0, {
        id: "skill_with_vs_bare",
        labelKey: "With vs Bare A/B",
        descKey:
          "Run both Without-Skill (bare baseline) and With-Skill back-to-back and open A/B Diff to measure true Skill lift.",
      });
    }
    return list;
  }, [kind]);

  const canLaunch =
    kind === "workflow"
      ? Boolean(activeSuite || resolvedTargetRef)
      : Boolean(activeSuite && (activeSuite.target || resolvedTargetRef));

  function handleLaunch() {
    if (kind === "workflow" && !activeSuite) {
      if (!resolvedTargetRef) return;
      onRunWorkflowCheck({
        workflowId: resolvedTargetRef,
        inputJson: "",
        proposalId: pendingWfDraft && wfUseDraft ? pendingWfDraft.id : undefined,
      });
      onClose();
      return;
    }

    if (!activeSuite) return;
    const effectiveRef = activeSuite.target?.ref ?? resolvedTargetRef;
    const targetOverride: EvalExperimentTargetOverride | undefined = !activeSuite.target
      ? { kind, ref: effectiveRef }
      : undefined;

    if (templateId === "skill_with_vs_bare" && kind === "skill") {
      onRunSkillWithVsBare({
        suiteId: activeSuite.id,
        skillRef: effectiveRef,
        needsTargetOverride: !activeSuite.target,
      });
      onClose();
      return;
    }

    const tpl = EVAL_EXPERIMENT_TEMPLATES.find((item) => item.id === templateId);
    if (!tpl || tpl.preferDraftOrPrompt) {
      onClose();
      onOpenAdvancedKnobs(activeSuite, targetOverride, tpl?.id ?? "ab_variant");
      return;
    }

    const targetAgent =
      kind === "agent"
        ? agents.find((a) => a.id === effectiveRef)
        : (agents.find((a) => a.role !== "worker") ?? agents[0]);
    const fastModel = tpl.preferFastModel
      ? pickFastCatalogModel(catalogModels, targetAgent?.model)
      : undefined;

    onRunStandard({
      suiteId: activeSuite.id,
      label: tpl.labelSlug,
      ...(targetOverride ? { targetOverride } : {}),
      ...(fastModel ? { modelOverride: fastModel } : {}),
      ...(tpl.reasoningEffort ? { reasoningEffort: tpl.reasoningEffort } : {}),
      ...(kind === "skill" ? { skillMode: "with_skill" } : {}),
      ...(kind === "workflow" && pendingWfDraft && wfUseDraft
        ? { proposalId: pendingWfDraft.id }
        : {}),
      trials: tpl.trials,
      maxTotalCostUsd: tpl.maxTotalCostUsd,
    });
    onClose();
  }

  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent
        side="right"
        className="flex w-[min(680px,94vw)] max-w-none flex-col overflow-hidden p-0"
      >
        <SheetHeader className="border-b border-(--hairline) pr-12">
          <SheetTitle className="flex items-center gap-2 text-base">
            <Play className="size-4 text-(--primary)" />
            {t("New experiment")}
          </SheetTitle>
          <SheetDescription className="text-xs">
            {t(
              "Choose what to evaluate, pick a Golden Set, and select an experiment template to run.",
            )}
          </SheetDescription>
        </SheetHeader>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {/* Step 1: Choose Target Type & Asset */}
          <div className="space-y-2.5">
            <Label className="text-xs font-medium text-(--ink-strong)">
              {t("1. What are you evaluating?")}
            </Label>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: "skill", label: t("Skill"), icon: Package },
                  { id: "agent", label: t("Persona"), icon: Bot },
                  { id: "workflow", label: t("Workflow"), icon: Network },
                ] as const
              ).map((item) => {
                const Icon = item.icon;
                const active = kind === item.id;
                return (
                  <Button
                    key={item.id}
                    type="button"
                    size="sm"
                    variant={active ? "default" : "outline"}
                    onClick={() => {
                      setKind(item.id);
                      setTargetRef("");
                      setSuiteId("");
                      if (item.id !== "skill" && templateId === "skill_with_vs_bare") {
                        setTemplateId("baseline");
                      }
                    }}
                  >
                    <Icon className="size-3.5" />
                    {item.label}
                  </Button>
                );
              })}
            </div>

            <div>
              {kind === "skill" ? (
                <Select value={resolvedTargetRef} onValueChange={(v) => setTargetRef(v ?? "")}>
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
              ) : kind === "agent" ? (
                <Select value={resolvedTargetRef} onValueChange={(v) => setTargetRef(v ?? "")}>
                  <SelectTrigger size="sm" className="w-full" aria-label={t("Persona")}>
                    <SelectValue
                      render={(v) => {
                        const found = agents.find((a) => a.id === v);
                        return found ? found.name : t("Select target");
                      }}
                    />
                  </SelectTrigger>
                  <SelectContent>
                    {agents.map((ag) => (
                      <SelectItem key={ag.id} value={ag.id}>
                        {ag.name} ({ag.id})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Select value={resolvedTargetRef} onValueChange={(v) => setTargetRef(v ?? "")}>
                  <SelectTrigger size="sm" className="w-full" aria-label={t("Workflow")}>
                    <SelectValue render={(v) => (v ? String(v) : t("Select workflow"))} />
                  </SelectTrigger>
                  <SelectContent>
                    {workflows.map((wf) => (
                      <SelectItem key={wf.workflowId} value={wf.workflowId}>
                        {wf.workflowId}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>
          </div>

          {/* Step 2: Choose Golden Set */}
          <div className="space-y-2.5">
            <Label className="text-xs font-medium text-(--ink-strong)">
              {t("2. Select Golden Set (test cases)")}
            </Label>

            {compatibleSuites.length === 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--hairline) bg-(--canvas-soft)/40 p-3.5">
                <p className="text-xs text-(--mute)">
                  {kind === "skill"
                    ? t("No Skill Golden Set yet. Generate cases from SKILL.md in one click.")
                    : kind === "workflow"
                      ? t(
                          "No Workflow Golden Set yet. Create a test suite with isolated inputs & fixtures, or run a quick check.",
                        )
                      : t("No Persona Golden Set yet. Import recent agent sessions first.")}
                </p>
                {kind === "skill" ? (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      onClose();
                      onOpenSkillGenerator(resolvedTargetRef || undefined);
                    }}
                  >
                    <Sparkles className="size-3.5" />
                    {t("Generate from SKILL.md")}
                  </Button>
                ) : kind === "workflow" ? (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      onClose();
                      onOpenNewWorkflowSuite(resolvedTargetRef || undefined);
                    }}
                  >
                    <Network className="size-3.5" />
                    {t("New Workflow Golden Set")}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      onClose();
                      onOpenSessionImport(resolvedTargetRef || undefined);
                    }}
                  >
                    <Sparkles className="size-3.5" />
                    {t("Import from Agent Sessions")}
                  </Button>
                )}
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <Select
                      value={activeSuite?.id ?? ""}
                      onValueChange={(v) => setSuiteId(v ?? "")}
                    >
                      <SelectTrigger size="sm" className="w-full" aria-label={t("Golden Set")}>
                        <SelectValue
                          render={(v) => {
                            const found = compatibleSuites.find((s) => s.id === v);
                            return found
                              ? `${found.name} (${found.cases.length})`
                              : t("Golden Set");
                          }}
                        />
                      </SelectTrigger>
                      <SelectContent>
                        {compatibleSuites.map((s) => (
                          <SelectItem key={s.id} value={s.id}>
                            {s.name} ({s.cases.length})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {kind === "skill" && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        onClose();
                        onOpenSkillGenerator(resolvedTargetRef || undefined);
                      }}
                    >
                      <Sparkles className="size-3.5" />
                      {t("Generate cases")}
                    </Button>
                  )}
                  {kind === "workflow" && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        onClose();
                        onOpenNewWorkflowSuite(resolvedTargetRef || undefined);
                      }}
                    >
                      <Network className="size-3.5" />
                      {t("New Workflow Golden Set")}
                    </Button>
                  )}
                </div>
                {kind === "workflow" && pendingWfDraft && (
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-(--primary)/25 bg-(--primary)/8 px-3 py-2 text-xs">
                    <span className="text-(--mute)">{t("Pending workflow draft detected")}</span>
                    <Button
                      type="button"
                      size="xs"
                      variant={wfUseDraft ? "default" : "outline"}
                      onClick={() => setWfUseDraft((v) => !v)}
                    >
                      <Sparkles className="size-3" />
                      {wfUseDraft ? t("Testing pending draft") : t("Test live version")}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Step 3: Choose Experiment Template */}
          <div className="space-y-2.5">
            <Label className="text-xs font-medium text-(--ink-strong)">
              {t("3. Choose experiment template")}
            </Label>
            <div className="grid gap-2 sm:grid-cols-2">
              {templates.map((tpl) => {
                const active = templateId === tpl.id;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => setTemplateId(tpl.id)}
                    className={`rounded-xl border p-3 text-left transition-colors ${
                      active
                        ? "border-(--primary) bg-(--primary)/10"
                        : "border-(--hairline) bg-(--panel) hover:border-(--primary)/40"
                    }`}
                  >
                    <div className="flex items-center gap-1.5 text-xs font-medium text-(--ink-strong)">
                      {tpl.id === "skill_with_vs_bare" && (
                        <GitCompare className="size-3.5 text-(--primary)" />
                      )}
                      <span>{t(tpl.labelKey)}</span>
                    </div>
                    <p className="mt-1 text-[11px] leading-snug text-(--mute)">{t(tpl.descKey)}</p>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <SheetFooter className="border-t border-(--hairline) px-5 py-3">
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            {activeSuite ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  const effectiveRef = activeSuite.target?.ref ?? resolvedTargetRef;
                  const targetOverride = !activeSuite.target
                    ? ({ kind, ref: effectiveRef } as const)
                    : null;
                  onClose();
                  onOpenAdvancedKnobs(
                    activeSuite,
                    targetOverride,
                    templateId === "skill_with_vs_bare" ? "baseline" : templateId,
                  );
                }}
              >
                <SlidersHorizontal className="size-3.5" />
                {t("Customize knobs…")}
              </Button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" variant="outline" onClick={onClose}>
                {t("Cancel")}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!canLaunch || isPending}
                onClick={handleLaunch}
              >
                <Play className="size-3.5" />
                {kind === "workflow" && !activeSuite
                  ? t("Run workflow check")
                  : templateId === "skill_with_vs_bare"
                    ? t("Run With vs Bare A/B")
                    : templateId === "ab_variant"
                      ? t("Configure A/B")
                      : t("Start experiment")}
              </Button>
            </div>
          </div>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
