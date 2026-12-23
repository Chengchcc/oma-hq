"use client";

import { useQuery } from "@tanstack/react-query";
import { Check, Eye, RotateCcw, SlidersHorizontal, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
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
import { agentIdentityQuery } from "@/features/agents/queries";
import { evalSkillSourceQuery } from "@/features/ops/eval-queries";
import type {
  AgentRow,
  EvalKnobRecipeRow,
  EvalRunRow,
  EvalSuiteRow,
  PendingProposalRow,
} from "@/lib/api";
import { t } from "@/lib/i18n";

export type EvalReasoningEffort = "none" | "low" | "high" | "max";

export interface EvalExperimentTargetOverride {
  kind: "skill" | "workflow" | "agent";
  ref: string;
  agentId?: string;
}

export interface EvalExperimentSubmitInput {
  suiteId: string;
  label?: string;
  targetOverride?: EvalExperimentTargetOverride;
  intentGroups?: string[];
  modelOverride?: string;
  promptOverride?: string;
  reasoningEffort?: EvalReasoningEffort;
  skillMode?: "with_skill" | "without_skill" | "natural";
  proposalId?: string;
  trials?: number;
  maxTotalCostUsd?: number | null;
  rerunFailedFrom?: string;
}

export interface EvalCatalogModelOption {
  readonly value: string;
  readonly label: string;
  readonly supportsVision?: boolean;
}

export type EvalExperimentTemplateId = "baseline" | "stability" | "speed_cost" | "ab_variant";

export interface EvalExperimentTemplate {
  readonly id: EvalExperimentTemplateId;
  readonly labelKey: string;
  readonly descKey: string;
  readonly labelSlug: string;
  readonly trials: number;
  readonly reasoningEffort?: EvalReasoningEffort;
  readonly maxTotalCostUsd: number;
  readonly preferFastModel?: boolean;
  readonly preferDraftOrPrompt?: boolean;
}

export const EVAL_EXPERIMENT_TEMPLATES: readonly EvalExperimentTemplate[] = [
  {
    id: "baseline",
    labelKey: "Baseline (1x)",
    descKey: "Measure the current live setup once to establish a reference score.",
    labelSlug: "baseline",
    trials: 1,
    maxTotalCostUsd: 0.5,
  },
  {
    id: "stability",
    labelKey: "Stability (3x)",
    descKey: "Run each case 3 times to check pass^3 consistency and catch flaky replies.",
    labelSlug: "stability-3x",
    trials: 3,
    maxTotalCostUsd: 1.5,
  },
  {
    id: "speed_cost",
    labelKey: "Speed & Cost",
    descKey: "Lower reasoning effort (low) and try a faster model to test latency & cost savings.",
    labelSlug: "speed-cost",
    trials: 1,
    reasoningEffort: "low",
    maxTotalCostUsd: 0.3,
    preferFastModel: true,
  },
  {
    id: "ab_variant",
    labelKey: "Prompt / Draft A/B",
    descKey: "Isolate a prompt tweak or pending workflow draft to compare against baseline.",
    labelSlug: "ab-variant",
    trials: 1,
    maxTotalCostUsd: 0.5,
    preferDraftOrPrompt: true,
  },
];

export function pickFastCatalogModel(
  catalogModels: readonly EvalCatalogModelOption[],
  currentModel?: string | null,
): string | undefined {
  const match = catalogModels.find(
    (m) => m.value !== currentModel && /(flash|mini|haiku|fast|air|lite|4\.5-air)/i.test(m.value),
  );
  return match?.value;
}
const EFFORT_OPTIONS: ReadonlyArray<{ value: "__default__" | EvalReasoningEffort; label: string }> =
  [
    { value: "__default__", label: "Default" },
    { value: "none", label: "none" },
    { value: "low", label: "low" },
    { value: "high", label: "high" },
    { value: "max", label: "max" },
  ];

const PROMPT_SNIPPETS: ReadonlyArray<{ id: string; labelKey: string; text: string }> = [
  {
    id: "concise-tools",
    labelKey: "+ Concise tool use",
    text: "\n- Tool discipline: answer general or documentation questions directly with at most 1-2 targeted lookups; never run redundant wiki queries or empty orchestrate batches.",
  },
  {
    id: "ask-vague",
    labelKey: "+ Clarify vague bugs first",
    text: "\n- Ambiguous requests: when a bug report or review request lacks repro steps, scope, or acceptance criteria, call `ask_question` immediately in one concise card instead of guessing or searching endlessly.",
  },
  {
    id: "dispatch-ready",
    labelKey: "+ Dispatch complete briefs",
    text: "\n- Ready-to-execute tasks: once repro/scope/acceptance or review criteria are provided, call `dispatch` directly with a structured brief without unnecessary back-and-forth.",
  },
];

export function EvalExperimentDialog({
  suite,
  targetOverride,
  seedRun,
  recipeSeed,
  templateSeed,
  agents,
  catalogModels,
  pendingDraft,
  isPending,
  onClose,
  onSubmit,
}: {
  suite: EvalSuiteRow | null;
  /** Explicit target when running a decoupled Golden Set against a Skill / Workflow / Persona. */
  targetOverride?: EvalExperimentTargetOverride | null;
  /** Optional prior run when opened via "Tune & Rerun" — pre-fills knobs & failed-case scope. */
  seedRun?: EvalRunRow | null;
  /** Optional AI-recommended knob recipe — pre-fills model, reasoningEffort, promptOverride & scope. */
  recipeSeed?: EvalKnobRecipeRow | null;
  /** Optional experiment template selected from Launch Bar. */
  templateSeed?: EvalExperimentTemplateId | null;
  agents: readonly AgentRow[];
  catalogModels: readonly EvalCatalogModelOption[];
  pendingDraft: PendingProposalRow | null;
  isPending: boolean;
  onClose: () => void;
  onSubmit: (input: EvalExperimentSubmitInput) => void;
}) {
  const effectiveTarget = targetOverride ?? suite?.target ?? null;
  const targetAgent = useMemo(() => {
    if (!suite || !effectiveTarget || effectiveTarget.kind === "workflow") return null;
    if (effectiveTarget.kind === "agent") {
      return agents.find((a) => a.id === effectiveTarget.ref) ?? null;
    }
    const explicitId = effectiveTarget.agentId;
    if (explicitId) return agents.find((a) => a.id === explicitId) ?? null;
    return agents.find((a) => a.role !== "worker") ?? agents[0] ?? null;
  }, [suite, effectiveTarget, agents]);
  const isSkillTarget = effectiveTarget?.kind === "skill";
  const identityQuery = useQuery({
    ...agentIdentityQuery(targetAgent?.id ?? ""),
    enabled: suite !== null && targetAgent !== null && !isSkillTarget,
  });
  const skillSourceQuery = useQuery({
    ...evalSkillSourceQuery(effectiveTarget?.ref ?? ""),
    enabled: suite !== null && isSkillTarget && Boolean(effectiveTarget?.ref),
  });

  const liveSoul = identityQuery.data?.soul ?? "";
  const liveSkillMd = skillSourceQuery.data?.source?.content ?? "";
  const liveBaselinePrompt = isSkillTarget ? liveSkillMd : liveSoul;
  const baselinePromptFetched = isSkillTarget
    ? skillSourceQuery.isFetched
    : identityQuery.isFetched;
  const catalogModelsRef = useRef(catalogModels);
  catalogModelsRef.current = catalogModels;

  const [activeTemplate, setActiveTemplate] = useState<EvalExperimentTemplateId | null>(null);
  const [skillMode, setSkillMode] = useState<"with_skill" | "without_skill" | "natural">(
    "with_skill",
  );
  const [label, setLabel] = useState("");
  const [model, setModel] = useState("__default__");
  const [effort, setEffort] = useState<"__default__" | EvalReasoningEffort>("__default__");
  const [promptDraft, setPromptDraft] = useState("");
  const [promptTouched, setPromptTouched] = useState(false);
  const [usePendingDraft, setUsePendingDraft] = useState(false);
  const [rerunFailedOnly, setRerunFailedOnly] = useState(false);
  const [trials, setTrials] = useState("1");
  const [maxCost, setMaxCost] = useState("0.5");
  const seedHasFailed = Boolean(
    seedRun?.summary && seedRun.summary.passedTrials < seedRun.summary.totalTrials,
  );
  const seedFailedCount = seedRun?.summary
    ? Math.max(0, seedRun.summary.totalTrials - seedRun.summary.passedTrials)
    : 0;

  // Reset form whenever the dialog opens for a new suite, seed run, or AI recipe
  function applyTemplate(tplId: EvalExperimentTemplateId) {
    const tpl = EVAL_EXPERIMENT_TEMPLATES.find((item) => item.id === tplId);
    if (!tpl) return;
    setActiveTemplate(tplId);
    setLabel(tpl.labelSlug);
    setTrials(String(tpl.trials));
    setEffort(tpl.reasoningEffort ?? "__default__");
    setMaxCost(String(tpl.maxTotalCostUsd));
    if (tpl.preferFastModel) {
      const fast = pickFastCatalogModel(catalogModels, targetAgent?.model);
      setModel(fast ?? "__default__");
    } else if (tpl.id === "baseline" || tpl.id === "stability") {
      setModel("__default__");
    }
    if (tpl.preferDraftOrPrompt && pendingDraft) {
      setUsePendingDraft(true);
    } else if (tpl.id === "baseline") {
      setUsePendingDraft(false);
    }
  }

  // Reset form only when the dialog opens for a different suite, seed run, AI recipe, or template
  useEffect(() => {
    if (!suite) return;
    const initSkillMode =
      seedRun?.skillMode === "without_skill" || seedRun?.skillMode === "natural"
        ? seedRun.skillMode
        : "with_skill";
    setSkillMode(initSkillMode);
    if (templateSeed && !seedRun && !recipeSeed) {
      const tpl = EVAL_EXPERIMENT_TEMPLATES.find((item) => item.id === templateSeed);
      setActiveTemplate(templateSeed);
      setLabel(tpl?.labelSlug ?? "");
      const fast = tpl?.preferFastModel
        ? pickFastCatalogModel(catalogModelsRef.current, targetAgent?.model)
        : undefined;
      setModel(fast ?? suite.defaultModel ?? "__default__");
      setEffort(tpl?.reasoningEffort ?? "__default__");
      setUsePendingDraft(Boolean(tpl?.preferDraftOrPrompt && pendingDraft));
      setRerunFailedOnly(false);
      setTrials(String(tpl?.trials ?? suite.defaultTrials ?? 1));
      setMaxCost(String(tpl?.maxTotalCostUsd ?? suite.budget?.maxTotalCostUsd ?? 0.5));
      setPromptDraft("");
      setPromptTouched(false);
      return;
    }
    setActiveTemplate(null);
    setLabel(
      recipeSeed?.label
        ? recipeSeed.label
        : seedRun
          ? `tune-${seedRun.evalRunId.slice(0, 6)}`
          : pendingDraft
            ? `draft-${pendingDraft.id.slice(0, 6)}`
            : "",
    );
    setModel(recipeSeed?.modelOverride ?? seedRun?.modelRef ?? suite.defaultModel ?? "__default__");
    const seedEff = recipeSeed?.reasoningEffort ?? seedRun?.reasoningEffort;
    setEffort(
      seedEff === "none" || seedEff === "low" || seedEff === "high" || seedEff === "max"
        ? seedEff
        : "__default__",
    );
    setUsePendingDraft(Boolean(pendingDraft));
    setRerunFailedOnly(recipeSeed ? recipeSeed.scope === "failed" && seedHasFailed : seedHasFailed);
    setTrials(String(seedRun?.trials ?? suite.defaultTrials ?? 1));
    setMaxCost(String(seedRun?.maxTotalCostUsd ?? suite.budget?.maxTotalCostUsd ?? 0.5));
    const seededPrompt = recipeSeed?.promptOverride ?? seedRun?.promptOverride;
    if (seededPrompt) {
      setPromptDraft(seededPrompt);
      setPromptTouched(true);
    } else {
      setPromptDraft("");
      setPromptTouched(false);
    }
  }, [suite, seedRun, recipeSeed, templateSeed, pendingDraft, seedHasFailed, targetAgent?.model]);

  // Populate live SOUL.md / SKILL.md once fetched (only when user hasn't edited or seeded an override)
  useEffect(() => {
    if (!suite || promptTouched || !baselinePromptFetched) return;
    setPromptDraft(liveBaselinePrompt);
  }, [suite, promptTouched, baselinePromptFetched, liveBaselinePrompt]);

  const promptModified =
    (isSkillTarget ? skillMode === "with_skill" : targetAgent !== null) &&
    promptDraft.trim().length > 0 &&
    promptDraft.trim() !== liveBaselinePrompt.trim();

  const modifiedKnobs: string[] = [];
  if (isSkillTarget && skillMode !== "with_skill") {
    modifiedKnobs.push(
      skillMode === "without_skill" ? t("Without Skill (Bare)") : t("Natural Trigger"),
    );
  }
  if (model !== "__default__" && model !== targetAgent?.model) modifiedKnobs.push(t("Model"));
  if (effort !== "__default__") modifiedKnobs.push(`${t("Reasoning")}: ${effort}`);
  if (promptModified) modifiedKnobs.push(isSkillTarget ? "SKILL.md" : "Prompt / SOUL");
  if (usePendingDraft && pendingDraft) modifiedKnobs.push(t("Test draft"));

  function appendSnippet(text: string) {
    setPromptTouched(true);
    setPromptDraft((prev) => {
      const base = prev || liveBaselinePrompt;
      if (base.includes(text.trim())) return base;
      return `${base.trimEnd()}\n${text.trim()}\n`;
    });
  }

  function handleSubmit() {
    if (!suite) return;
    const k = Math.max(1, Number.parseInt(trials, 10) || 1);
    const cap = Number.parseFloat(maxCost);
    onSubmit({
      suiteId: suite.id,
      label: label.trim() || undefined,
      ...(targetOverride ? { targetOverride } : {}),
      modelOverride: model !== "__default__" && model.trim() ? model.trim() : undefined,
      promptOverride: promptModified ? promptDraft.trim() : undefined,
      reasoningEffort: effort !== "__default__" ? effort : undefined,
      ...(isSkillTarget ? { skillMode } : {}),
      proposalId: usePendingDraft && pendingDraft ? pendingDraft.id : undefined,
      trials: k,
      maxTotalCostUsd: Number.isFinite(cap) && cap > 0 ? cap : null,
      rerunFailedFrom: rerunFailedOnly && seedRun ? seedRun.evalRunId : undefined,
    });
  }

  return (
    <Sheet open={suite !== null} onOpenChange={(o) => !o && onClose()}>
      <SheetContent
        side="right"
        data-testid="eval-experiment-dialog"
        className="flex w-[min(760px,94vw)] max-w-none flex-col overflow-hidden p-0"
      >
        <SheetHeader className="border-b border-(--hairline) pr-12">
          <SheetTitle className="flex items-center gap-2 text-base">
            <SlidersHorizontal className="size-4 text-(--primary)" />
            {seedRun ? t("Tune & rerun experiment") : t("Configure & run experiment")}
          </SheetTitle>
          <SheetDescription>
            {suite
              ? `${suite.name} · ${suite.cases.length} ${t("Cases")}${
                  effectiveTarget ? ` · ${effectiveTarget.kind}: ${effectiveTarget.ref}` : ""
                }${targetAgent ? ` (${targetAgent.name})` : ""}`
              : ""}
          </SheetDescription>
        </SheetHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* Built-in Experiment Templates */}
          <div className="space-y-2 rounded-xl border border-(--hairline) bg-(--canvas-soft)/40 p-3">
            <div className="font-mono text-[10px] uppercase tracking-kicker text-(--mute)">
              {t("Experiment template")}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {EVAL_EXPERIMENT_TEMPLATES.map((tpl) => (
                <Button
                  key={tpl.id}
                  type="button"
                  size="xs"
                  variant={activeTemplate === tpl.id ? "default" : "outline"}
                  onClick={() => applyTemplate(tpl.id)}
                >
                  {t(tpl.labelKey)}
                </Button>
              ))}
            </div>
            {activeTemplate && (
              <p className="text-[11px] text-(--mute)">
                {t(
                  EVAL_EXPERIMENT_TEMPLATES.find((item) => item.id === activeTemplate)?.descKey ??
                    "",
                )}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--hairline) bg-(--canvas-soft)/60 px-3.5 py-2 text-xs">
            <span className="text-(--mute)">
              {modifiedKnobs.length > 0
                ? t("Experimental overrides (isolated — live member unchanged):")
                : t("Baseline run using current live configuration")}
            </span>
            {modifiedKnobs.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {modifiedKnobs.map((k) => (
                  <span
                    key={k}
                    className="rounded-full border border-(--primary)/40 bg-(--primary)/12 px-2 py-0.5 font-mono text-[10px] text-(--primary)"
                  >
                    {k}
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Pending workflow draft toggle */}
          {pendingDraft && (
            <div className="rounded-[10px] border border-(--primary)/30 bg-(--primary)/8 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-medium text-(--ink-strong)">
                  <Sparkles className="size-3.5 text-(--primary)" />
                  {t("Pending workflow draft detected")}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant={usePendingDraft ? "default" : "outline"}
                  onClick={() => setUsePendingDraft((prev) => !prev)}
                >
                  {usePendingDraft && <Check className="size-3" />}
                  {t("Test draft")}
                </Button>
              </div>
              <p className="mt-1 text-[11px] text-(--mute)">
                {t("Runs the pending draft without overwriting the live workflow definition.")}
              </p>
            </div>
          )}

          {/* Scope selector when tuning from a prior run with failures */}
          {seedRun && seedHasFailed && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--hairline) bg-(--panel) px-3.5 py-2.5">
              <span className="text-xs text-(--ink)">{t("Case scope")}</span>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant={rerunFailedOnly ? "default" : "outline"}
                  onClick={() => setRerunFailedOnly(true)}
                >
                  {t("Failed cases only ({count})", { count: seedFailedCount })}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={!rerunFailedOnly ? "default" : "outline"}
                  onClick={() => setRerunFailedOnly(false)}
                >
                  {t("All cases ({count})", { count: suite?.cases.length ?? 0 })}
                </Button>
              </div>
            </div>
          )}

          {/* Experiment label + budget */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-1">
              <Label>{t("Experiment label")}</Label>
              <Input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="e.g. flash-concise-v2"
              />
            </div>
            <div>
              <Label>{t("Repeat per case")}</Label>
              <Input
                type="number"
                min={1}
                max={10}
                value={trials}
                onChange={(e) => setTrials(e.target.value)}
              />
            </div>
            <div>
              <Label>{t("Max total cost ($)")}</Label>
              <Input
                type="number"
                step="0.05"
                min={0.01}
                value={maxCost}
                onChange={(e) => setMaxCost(e.target.value)}
              />
            </div>
          </div>

          {/* Model + Reasoning effort knobs (for agent/skill targets) */}
          {effectiveTarget?.kind !== "workflow" && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <Label>{t("Model override (optional)")}</Label>
                {catalogModels.length > 0 ? (
                  <Select value={model} onValueChange={(v) => setModel(v ?? "__default__")}>
                    <SelectTrigger size="sm" aria-label={t("Model override (optional)")}>
                      <SelectValue
                        render={(v) => {
                          if (v === "__default__") {
                            return targetAgent?.model
                              ? `${t("Use target default model")} (${targetAgent.model.split("/").pop()})`
                              : t("Use target default model");
                          }
                          return catalogModels.find((m) => m.value === v)?.label ?? v;
                        }}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__default__">
                        {targetAgent?.model
                          ? `${t("Use target default model")} (${targetAgent.model.split("/").pop()})`
                          : t("Use target default model")}
                      </SelectItem>
                      {catalogModels.map((m) => (
                        <SelectItem key={m.value} value={m.value}>
                          <span className="flex items-center gap-1.5">
                            <span>{m.label}</span>
                            {m.supportsVision && <Eye className="size-3 text-(--primary)/80" />}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <Input
                    value={model === "__default__" ? "" : model}
                    onChange={(e) => setModel(e.target.value || "__default__")}
                    placeholder="provider/model-id"
                  />
                )}
              </div>

              <div>
                <Label>{t("Reasoning effort")}</Label>
                <div className="mt-1 flex gap-1">
                  {EFFORT_OPTIONS.map((opt) => (
                    <Button
                      key={opt.value}
                      type="button"
                      size="xs"
                      variant={effort === opt.value ? "default" : "outline"}
                      className="flex-1 font-mono text-[10px]"
                      onClick={() => setEffort(opt.value)}
                    >
                      {opt.value === "__default__" ? t("Default") : opt.label}
                    </Button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Skill Execution Mode selector (With Skill vs Without Skill Bare Baseline vs Natural) */}
          {isSkillTarget && (
            <div className="space-y-1.5 rounded-xl border border-(--hairline) bg-(--canvas-soft)/40 p-3">
              <Label className="text-xs font-medium text-(--ink-strong)">
                {t("Skill execution mode")}
              </Label>
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    { id: "with_skill", label: t("With Skill (Input -> Output)") },
                    { id: "without_skill", label: t("Without Skill (Bare baseline)") },
                    { id: "natural", label: t("Natural Trigger (via agent)") },
                  ] as const
                ).map((m) => (
                  <Button
                    key={m.id}
                    type="button"
                    size="xs"
                    variant={skillMode === m.id ? "default" : "outline"}
                    onClick={() => setSkillMode(m.id)}
                  >
                    {m.label}
                  </Button>
                ))}
              </div>
              <p className="text-[11px] text-(--mute)">
                {skillMode === "with_skill"
                  ? t(
                      "Directly executes tasks with this SKILL.md (or your sandbox edits below) so output quality is measured cleanly.",
                    )
                  : skillMode === "without_skill"
                    ? t(
                        "Runs the exact same tasks without this Skill so you can measure true Skill lift in A/B Diff.",
                      )
                    : t(
                        "Runs through the agent's normal conversation router to test whether the Skill triggers naturally.",
                      )}
              </p>
            </div>
          )}

          {/* Prompt / SOUL experiment editor */}
          {((isSkillTarget && skillMode === "with_skill") || (!isSkillTarget && targetAgent)) && (
            <div className="space-y-2 rounded-xl border border-(--hairline) bg-(--canvas-soft)/40 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Label className="text-xs font-medium text-(--ink-strong)">
                    {isSkillTarget
                      ? t("Experimental SKILL.md (sandbox)")
                      : t("Experimental Prompt / SOUL")}
                  </Label>
                  <span
                    className={`rounded-full px-2 py-0.5 font-mono text-[10px] ${
                      promptModified
                        ? "border border-(--primary)/40 bg-(--primary)/12 text-(--primary)"
                        : "border border-(--hairline) text-(--mute)"
                    }`}
                  >
                    {promptModified ? t("Modified for this experiment") : t("Matches live member")}
                  </span>
                </div>
                {promptModified && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setPromptDraft(liveBaselinePrompt);
                      setPromptTouched(false);
                    }}
                  >
                    <RotateCcw className="size-3" />
                    {isSkillTarget ? t("Reset to live SKILL.md") : t("Reset to live SOUL")}
                  </Button>
                )}
              </div>

              {/* Quick tuning snippets (for Persona SOUL.md) */}
              {!isSkillTarget && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-[10px] text-(--faint)">{t("Quick tweaks")}:</span>
                  {PROMPT_SNIPPETS.map((snip) => (
                    <Button
                      key={snip.id}
                      type="button"
                      size="xs"
                      variant="outline"
                      className="h-6 text-[10px]"
                      onClick={() => appendSnippet(snip.text)}
                    >
                      {t(snip.labelKey)}
                    </Button>
                  ))}
                </div>
              )}

              <Textarea
                data-testid="eval-prompt-override-textarea"
                rows={7}
                value={promptDraft}
                disabled={
                  (isSkillTarget ? skillSourceQuery.isLoading : identityQuery.isLoading) &&
                  !promptTouched
                }
                onChange={(e) => {
                  setPromptTouched(true);
                  setPromptDraft(e.target.value);
                }}
                placeholder={
                  isSkillTarget
                    ? skillSourceQuery.isLoading
                      ? t("Loading live SKILL.md…")
                      : t("Edit SKILL.md instructions to test in this isolated experiment…")
                    : identityQuery.isLoading
                      ? t("Loading live SOUL…")
                      : t("Edit instructions to test in this isolated experiment…")
                }
                className="font-mono text-xs leading-relaxed"
              />
              <p className="text-[11px] text-(--mute)">
                {t(
                  "Only this experiment uses your edited prompt. When results improve, apply it to the live member in one click.",
                )}
              </p>
            </div>
          )}
        </div>

        <SheetFooter className="flex-row items-center justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t("Cancel")}
          </Button>
          <Button disabled={!suite || isPending} onClick={handleSubmit}>
            {t("Start run")}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
