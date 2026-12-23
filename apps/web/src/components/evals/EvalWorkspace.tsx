"use client";

import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  BookMarked,
  Bot,
  CheckCircle2,
  FlaskConical,
  GitCompare,
  Network,
  Package,
  Play,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { FailureInboxPanel } from "@/components/evals/FailureInboxPanel";
import {
  GoldenSetImportWizard,
  type ImportSourceKind,
} from "@/components/evals/GoldenSetImportWizard";
import { EvalExperimentsTrendChart } from "@/components/ops/EvalCharts";
import {
  type EvalCatalogModelOption,
  EvalExperimentDialog,
  type EvalExperimentSubmitInput,
  type EvalExperimentTargetOverride,
  type EvalExperimentTemplateId,
} from "@/components/ops/EvalExperimentDialog";
import { EvalSuiteEditorDialog } from "@/components/ops/EvalSuiteEditorDialog";
import { PanelCell, PanelRow, PanelTable, StatusBadge } from "@/components/ops/kit";
import { Page, PageBody, PageHeader } from "@/components/page";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { EmptyState } from "@/components/ui/empty-state";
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
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { agentKeys, useAgentList } from "@/features/agents/hooks";
import { useModelList } from "@/features/models/hooks";
import {
  createEmptyCaseForm,
  type EvalSuiteForm,
  type EvalTargetKind,
  evalKindHref,
  slugifySuiteId,
  suiteToForm,
  summarizeSuiteGraders,
  targetDomainHref,
} from "@/features/ops/eval-form";
import {
  evalKeys,
  evalRunDetailQuery,
  evalRunDiffQuery,
  useEvalRuns,
  useEvalSuites,
} from "@/features/ops/eval-queries";
import { pendingProposalsQuery, proposalKeys } from "@/features/proposals/queries";
import { useSkillPackList } from "@/features/skill-packs/hooks";
import { skillPackSkillsQuery } from "@/features/skill-packs/queries";
import { workflowKeys, workflowListQuery } from "@/features/workflow/queries";
import {
  api,
  type EvalKnobRecipeRow,
  type EvalRunRow,
  type EvalSuiteRow,
  type PendingProposalRow,
} from "@/lib/api";
import { formatDurationMs } from "@/lib/duration";
import { t } from "@/lib/i18n";
import { AbDiffPanel } from "./AbDiffPanel";
import { ExperimentDetailSheet } from "./ExperimentDetailSheet";
import { NewExperimentSheet } from "./NewExperimentSheet";
import { SkillCaseGeneratorSheet } from "./SkillCaseGeneratorSheet";
import {
  datasetKindOf,
  type EvalWorkspaceMode,
  fmtPassSummary,
  GRADER_LABELS,
  type InlineTraceSelection,
  isSuiteCompatibleWith,
  KIND_LABELS,
  runStatusBadge,
  SKILL_MODE_LABELS,
} from "./types";

export type { EvalWorkspaceMode };

export function EvalWorkspace({
  mode,
  targetKind: targetKindProp,
}: {
  mode: EvalWorkspaceMode;
  targetKind?: EvalTargetKind;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialSuite = searchParams.get("suite") ?? undefined;
  const initialRef = searchParams.get("ref") ?? undefined;
  const initialKindParam = searchParams.get("kind");
  const parsedKindParam: EvalTargetKind | undefined =
    initialKindParam === "agent" || initialKindParam === "skill" || initialKindParam === "workflow"
      ? initialKindParam
      : undefined;
  const initialKindFilter: EvalTargetKind | "__all__" =
    targetKindProp ?? parsedKindParam ?? "__all__";
  const initialNew = searchParams.get("new") === "1";

  const [diffOpen, setDiffOpen] = useState(false);
  const [selectedCompareIds, setSelectedCompareIds] = useState<string[]>([]);
  const [kindFilter, setKindFilter] = useState<EvalTargetKind | "__all__">(initialKindFilter);
  const [suiteFilter, setSuiteFilter] = useState<string>(initialSuite ?? "__all__");
  const [inspectRunId, setInspectRunId] = useState<string | null>(null);
  const [inspectedTrace, setInspectedTrace] = useState<InlineTraceSelection | null>(null);
  const [diffTrace, setDiffTrace] = useState<InlineTraceSelection | null>(null);
  const [diffFilter, setDiffFilter] = useState<"changed" | "all">("changed");
  const [baselineId, setBaselineId] = useState<string>("");
  const [candidateId, setCandidateId] = useState<string>("");

  useEffect(() => {
    if (targetKindProp) setKindFilter(targetKindProp);
    else if (parsedKindParam) setKindFilter(parsedKindParam);
  }, [targetKindProp, parsedKindParam]);

  useEffect(() => {
    if (!initialSuite) return;
    setSuiteFilter(initialSuite);
  }, [initialSuite]);

  // Drawers: New Experiment, Session Import, SKILL.md Generator, Knobs Workbench, Suite Editor
  const [newExpOpen, setNewExpOpen] = useState(false);
  const [collectOpen, setCollectOpen] = useState(false);
  const [importSource, setImportSource] = useState<ImportSourceKind>("agent");
  const [importAgentId, setImportAgentId] = useState<string | undefined>(undefined);
  const [importWorkflowId, setImportWorkflowId] = useState<string | undefined>(undefined);
  const [skillGenOpen, setSkillGenOpen] = useState(false);
  const [skillGenDefault, setSkillGenDefault] = useState<string | undefined>(undefined);

  const [runModalSuite, setRunModalSuite] = useState<EvalSuiteRow | null>(null);
  const [runTargetOverride, setRunTargetOverride] = useState<EvalExperimentTargetOverride | null>(
    null,
  );
  const [runSeedRun, setRunSeedRun] = useState<EvalRunRow | null>(null);
  const [runRecipeSeed, setRunRecipeSeed] = useState<EvalKnobRecipeRow | null>(null);
  const [runTemplateSeed, setRunTemplateSeed] = useState<EvalExperimentTemplateId | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editorNewMode, setEditorNewMode] = useState(false);
  const [editorSuiteId, setEditorSuiteId] = useState<string | null>(null);
  const [editorInitialForm, setEditorInitialForm] = useState<EvalSuiteForm | null>(null);

  function openImport(opts?: { source?: ImportSourceKind; agentId?: string; workflowId?: string }) {
    setImportSource(opts?.source ?? "agent");
    setImportAgentId(opts?.agentId);
    setImportWorkflowId(opts?.workflowId);
    setCollectOpen(true);
  }

  function openSkillGenerator(skillName?: string) {
    setSkillGenDefault(skillName);
    setSkillGenOpen(true);
  }

  function openNewWorkflowSuite(workflowId?: string) {
    const wfRef = workflowId || workflowsQuery.data?.definitions[0]?.workflowId || "";
    const id = wfRef ? slugifySuiteId("workflow", wfRef) : "wf-eval";
    setEditorNewMode(true);
    setEditorSuiteId(null);
    setEditorInitialForm({
      id,
      name: wfRef ? `${wfRef} · Golden Set` : t("Workflow Golden Set"),
      description: t(
        "Workflow test cases with explicit JSON inputs, isolated fixtures, and expected node/exit assertions.",
      ),
      targetKind: "workflow",
      targetRef: wfRef,
      targetAgentId: "",
      defaultModel: "",
      defaultTrials: 1,
      maxTotalCostUsd: "0.5",
      concurrency: 2,
      cases: [createEmptyCaseForm("workflow", 0)],
    });
    setEditorOpen(true);
  }

  const deepLinkOpenedRef = useRef(false);
  useEffect(() => {
    if (!initialNew || deepLinkOpenedRef.current) return;
    deepLinkOpenedRef.current = true;
    const kind: EvalTargetKind = initialKindFilter === "__all__" ? "agent" : initialKindFilter;
    if (kind === "skill") {
      setSkillGenDefault(initialRef);
      setSkillGenOpen(true);
    } else if (kind === "workflow") {
      const id = initialRef ? slugifySuiteId("workflow", initialRef) : "wf-eval";
      setEditorNewMode(true);
      setEditorSuiteId(null);
      setEditorInitialForm({
        id,
        name: initialRef ? `${initialRef} · Golden Set` : t("Workflow Golden Set"),
        description: "",
        targetKind: "workflow",
        targetRef: initialRef ?? "",
        targetAgentId: "",
        defaultModel: "",
        defaultTrials: 1,
        maxTotalCostUsd: "0.5",
        concurrency: 2,
        cases: [createEmptyCaseForm("workflow", 0)],
      });
      setEditorOpen(true);
    } else {
      setImportSource("agent");
      setImportAgentId(initialRef);
      setImportWorkflowId(undefined);
      setCollectOpen(true);
    }
  }, [initialNew, initialKindFilter, initialRef]);

  const queryClient = useQueryClient();
  const { confirm, dialog: confirmDialog } = useConfirm();

  const suitesQuery = useEvalSuites();
  const { data: agents = [] } = useAgentList();
  const modelsQuery = useModelList();
  const proposalsQuery = useQuery(pendingProposalsQuery());
  const pendingProposals = proposalsQuery.data?.proposals ?? [];
  const workflowsQuery = useQuery(workflowListQuery());
  const workflows = workflowsQuery.data?.definitions ?? [];

  const skillPacksQuery = useSkillPackList();
  const readyPacks = useMemo(
    () => (skillPacksQuery.data ?? []).filter((p) => p.status === "ready"),
    [skillPacksQuery.data],
  );
  const packSkillQueries = useQueries({
    queries: readyPacks.map((pack) => skillPackSkillsQuery(pack.id)),
  });

  const discoveredSkills = useMemo(() => {
    const map = new Map<string, { name: string; packName?: string }>();
    for (let i = 0; i < readyPacks.length; i++) {
      const pack = readyPacks[i]!;
      const packSkills = packSkillQueries[i]?.data ?? [];
      for (const sk of packSkills) {
        if (!map.has(sk.name)) map.set(sk.name, { name: sk.name, packName: pack.name });
      }
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [readyPacks, packSkillQueries]);

  const allSuites = suitesQuery.data?.suites ?? [];
  const suites = useMemo(
    () =>
      kindFilter === "__all__"
        ? allSuites
        : allSuites.filter((suite) => isSuiteCompatibleWith(suite, kindFilter)),
    [allSuites, kindFilter],
  );

  const runsQuery = useEvalRuns({
    suiteId: suiteFilter === "__all__" ? undefined : suiteFilter,
    targetKind: mode === "dimension" && kindFilter !== "__all__" ? kindFilter : undefined,
    limit: 50,
  });
  const runs = runsQuery.data?.runs ?? [];

  const detailQuery = useQuery({
    ...evalRunDetailQuery(inspectRunId ?? ""),
    enabled: mode === "dimension" && inspectRunId !== null,
  });
  const diffQuery = useQuery({
    ...evalRunDiffQuery(baselineId, candidateId),
    enabled:
      mode === "dimension" && Boolean(baselineId && candidateId && baselineId !== candidateId),
  });

  const startMutation = useMutation({
    mutationFn: (input: EvalExperimentSubmitInput & { diffBaselineId?: string }) =>
      api.startEvalRun(input.suiteId, {
        label: input.label || undefined,
        targetOverride: input.targetOverride,
        intentGroups: input.intentGroups,
        modelOverride: input.modelOverride || undefined,
        promptOverride: input.promptOverride || undefined,
        reasoningEffort: input.reasoningEffort || undefined,
        skillMode: input.skillMode,
        proposalId: input.proposalId || undefined,
        trials: input.trials,
        maxTotalCostUsd: input.maxTotalCostUsd,
        rerunFailedFrom: input.rerunFailedFrom,
      }),
    onSuccess: (created, input) => {
      toast.success(t("Eval run started"));
      const launchedSuite = allSuites.find((s) => s.id === input.suiteId);
      setRunModalSuite(null);
      setRunTargetOverride(null);
      setRunSeedRun(null);
      setRunTemplateSeed(null);
      void queryClient.invalidateQueries({ queryKey: evalKeys.all });
      const resolvedKind = input.targetOverride?.kind ?? launchedSuite?.target?.kind;
      if (mode === "golden-sets" && launchedSuite && resolvedKind) {
        router.push(`${evalKindHref(resolvedKind)}?suite=${encodeURIComponent(launchedSuite.id)}`);
        return;
      }
      if (input.diffBaselineId) {
        setBaselineId(input.diffBaselineId);
        setCandidateId(created.evalRunId);
        setInspectRunId(null);
        setSuiteFilter(input.suiteId);
        setDiffOpen(true);
        return;
      }
      setDiffOpen(false);
      setInspectRunId(created.evalRunId);
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : t("Failed to start eval")),
  });

  const skillAbMutation = useMutation({
    mutationFn: async (input: {
      suiteId: string;
      skillRef: string;
      needsTargetOverride: boolean;
    }) => {
      const targetOverride = input.needsTargetOverride
        ? ({ kind: "skill", ref: input.skillRef } as const)
        : undefined;
      const bareRun = await api.startEvalRun(input.suiteId, {
        label: `bare:${input.skillRef}`,
        ...(targetOverride ? { targetOverride } : {}),
        skillMode: "without_skill",
        trials: 1,
        maxTotalCostUsd: 0.5,
      });
      const skillRun = await api.startEvalRun(input.suiteId, {
        label: `with-skill:${input.skillRef}`,
        ...(targetOverride ? { targetOverride } : {}),
        skillMode: "with_skill",
        trials: 1,
        maxTotalCostUsd: 0.5,
      });
      return { bareRun, skillRun, suiteId: input.suiteId };
    },
    onSuccess: ({ bareRun, skillRun, suiteId }) => {
      toast.success(t("Started With-Skill vs Bare baseline A/B comparison"));
      void queryClient.invalidateQueries({ queryKey: evalKeys.all });
      setSuiteFilter(suiteId);
      setBaselineId(bareRun.evalRunId);
      setCandidateId(skillRun.evalRunId);
      setDiffOpen(true);
      setInspectRunId(null);
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : t("Failed to start eval")),
  });

  const workflowQuickCheckMutation = useMutation({
    mutationFn: async (input: { workflowId: string; inputJson: string; proposalId?: string }) => {
      let parsedInput: Record<string, unknown> = {};
      const trimmed = input.inputJson.trim();
      if (trimmed) {
        const val = JSON.parse(trimmed) as unknown;
        if (val && typeof val === "object" && !Array.isArray(val)) {
          parsedInput = val as Record<string, unknown>;
        } else {
          throw new Error(t("Workflow test input must be a JSON object, e.g. {}"));
        }
      }
      const suiteId = `wf-check-${input.workflowId.replace(/[^A-Za-z0-9._-]+/g, "-")}`.slice(0, 60);
      const existing = allSuites.find((s) => s.id === suiteId);
      if (!existing || trimmed.length > 0) {
        await api.saveEvalSuite(suiteId, {
          id: suiteId,
          name: `${input.workflowId} · ${t("Workflow check")}`,
          description: t("Auto-generated workflow contract check (exit=success & budget guard)."),
          datasetKind: "workflow",
          target: { kind: "workflow", ref: input.workflowId },
          cases: [
            {
              id: "contract-check",
              name: t("Workflow contract check"),
              input: parsedInput,
              graders: [
                {
                  type: "workflow_outcome",
                  expectedExit: "success",
                  forbidBudgetExhausted: true,
                },
              ],
              budget: { maxDurationMs: 180_000, maxToolCalls: 30 },
            },
          ],
          summary: `Upsert workflow contract check for ${input.workflowId}`,
        });
      }
      return api.startEvalRun(suiteId, {
        label: input.proposalId ? "draft-check" : "workflow-check",
        proposalId: input.proposalId,
      });
    },
    onSuccess: (created) => {
      toast.success(t("Eval run started"));
      void queryClient.invalidateQueries({ queryKey: evalKeys.all });
      setDiffOpen(false);
      setInspectRunId(created.evalRunId);
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : t("Failed to start eval")),
  });

  const cancelMutation = useMutation({
    mutationFn: (evalRunId: string) => api.cancelEvalRun(evalRunId),
    onSuccess: () => {
      toast.success(t("Cancel requested"));
      void queryClient.invalidateQueries({ queryKey: evalKeys.all });
    },
  });

  const saveSuiteMutation = useMutation({
    mutationFn: (input: { suiteId: string; payload: Record<string, unknown>; summary?: string }) =>
      api.saveEvalSuite(input.suiteId, {
        ...input.payload,
        ...(input.summary ? { summary: input.summary } : {}),
      }),
    onSuccess: () => {
      toast.success(t("Golden Set saved"));
      setEditorOpen(false);
      setEditorNewMode(false);
      void queryClient.invalidateQueries({ queryKey: evalKeys.all });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : t("Invalid suite JSON")),
  });

  const deleteSuiteMutation = useMutation({
    mutationFn: (suiteId: string) => api.deleteEvalSuite(suiteId),
    onSuccess: () => {
      toast.success(t("Golden Set deleted"));
      void queryClient.invalidateQueries({ queryKey: evalKeys.all });
    },
  });

  const revertSuiteMutation = useMutation({
    mutationFn: (input: { suiteId: string; commit: string }) =>
      api.revertEvalSuite(input.suiteId, input.commit),
    onSuccess: () => {
      toast.success(t("Golden Set reverted"));
      setEditorOpen(false);
      void queryClient.invalidateQueries({ queryKey: evalKeys.all });
    },
  });

  const adoptModelMutation = useMutation({
    mutationFn: (input: { agentId: string; model: string }) =>
      api.updateAgent(input.agentId, { model: input.model }),
    onSuccess: (_, input) => {
      toast.success(t("Updated member model to {model}", { model: input.model }));
      void queryClient.invalidateQueries({ queryKey: agentKeys.all });
    },
    onError: (err) =>
      toast.error(err instanceof Error ? err.message : t("Failed to update member model")),
  });

  const adoptPromptMutation = useMutation({
    mutationFn: (input: { agentId: string; soul: string }) =>
      api.setIdentity(input.agentId, { soul: input.soul }),
    onSuccess: (_, input) => {
      toast.success(
        t("Updated SOUL prompt for {name}", { name: targetDisplayName("agent", input.agentId) }),
      );
      void queryClient.invalidateQueries({ queryKey: ["agent-identity", input.agentId] });
      void queryClient.invalidateQueries({ queryKey: agentKeys.all });
    },
    onError: (err) =>
      toast.error(err instanceof Error ? err.message : t("Failed to update member prompt")),
  });

  const adoptWorkflowDraftMutation = useMutation({
    mutationFn: async (input: { workflowId: string; proposal: PendingProposalRow }) => {
      const def = input.proposal.payload as Record<string, unknown>;
      await api.saveWorkflowDefinition(input.workflowId, def);
      await api.resolveProposal(input.proposal.id, "adopted");
    },
    onSuccess: (_, input) => {
      toast.success(t("Workflow draft applied to {id}", { id: input.workflowId }));
      void queryClient.invalidateQueries({ queryKey: workflowKeys.all });
      void queryClient.invalidateQueries({ queryKey: workflowKeys.list() });
      void queryClient.invalidateQueries({ queryKey: proposalKeys.all });
      void queryClient.invalidateQueries({ queryKey: proposalKeys.pending });
    },
    onError: (err) =>
      toast.error(err instanceof Error ? err.message : t("Failed to apply workflow draft")),
  });

  const adoptSkillMutation = useMutation({
    mutationFn: (input: { skillName: string; content: string }) => api.adoptEvalSkill(input),
    onSuccess: (res) => {
      toast.success(t("SKILL.md applied to {name}", { name: res.skillName }));
      void queryClient.invalidateQueries({ queryKey: ["evals", "skill-source", res.skillName] });
    },
    onError: (err) =>
      toast.error(err instanceof Error ? err.message : t("Failed to apply SKILL.md")),
  });

  const catalogModels = useMemo<EvalCatalogModelOption[]>(() => {
    const out: EvalCatalogModelOption[] = [];
    for (const p of modelsQuery.data?.providers ?? []) {
      for (const m of p.models) {
        if (m.available === false) continue;
        out.push({
          value: `${p.id}/${m.id}`,
          label: `${p.name} · ${m.name}`,
          supportsVision: Array.isArray(m.input) && m.input.includes("image"),
        });
      }
    }
    return out;
  }, [modelsQuery.data]);

  function findPendingWorkflowProposal(workflowId: string): PendingProposalRow | null {
    return (
      pendingProposals.find((p) => p.kind === "workflow_definition" && p.targetId === workflowId) ??
      null
    );
  }

  function targetDisplayName(kind: EvalTargetKind, ref: string): string {
    if (kind === "agent") {
      return agents.find((a) => a.id === ref)?.name ?? ref;
    }
    return ref;
  }

  async function handleAdoptModel(agentId: string, model: string) {
    const name = targetDisplayName("agent", agentId);
    const ok = await confirm({
      title: t("Apply winning model"),
      description: t("Switch {name}'s production model to {model}?", { name, model }),
      confirmText: t("Apply"),
    });
    if (ok) adoptModelMutation.mutate({ agentId, model });
  }

  async function handleAdoptPrompt(agentId: string, soul: string) {
    const name = targetDisplayName("agent", agentId);
    const ok = await confirm({
      title: t("Apply winning prompt"),
      description: t(
        "Overwrite {name}'s live SOUL.md with this experiment's prompt override? You can revert from agent history if needed.",
        { name },
      ),
      confirmText: t("Apply SOUL.md"),
    });
    if (ok) adoptPromptMutation.mutate({ agentId, soul });
  }

  async function handleAdoptWorkflowDraft(workflowId: string, proposal: PendingProposalRow) {
    const ok = await confirm({
      title: t("Adopt workflow draft"),
      description: t("Apply the verified pending draft to {id} and mark proposal adopted?", {
        id: workflowId,
      }),
      confirmText: t("Adopt"),
    });
    if (ok) adoptWorkflowDraftMutation.mutate({ workflowId, proposal });
  }

  async function handleAdoptSkill(skillName: string, content: string) {
    const ok = await confirm({
      title: t("Apply winning SKILL.md"),
      description: t(
        "Overwrite {name}'s live SKILL.md with the verified draft from this experiment?",
        { name: skillName },
      ),
      confirmText: t("Apply"),
    });
    if (ok) adoptSkillMutation.mutate({ skillName, content });
  }

  function renderAdoptButtons(run: EvalRunRow, regressions = 0) {
    if (run.status !== "completed" || regressions > 0) return null;
    const buttons: React.ReactNode[] = [];

    if (run.targetKind === "agent" && run.modelRef) {
      const ag = agents.find((a) => a.id === run.targetRef);
      if (!ag || ag.model !== run.modelRef) {
        buttons.push(
          <Button
            key="adopt-model"
            type="button"
            size="sm"
            disabled={adoptModelMutation.isPending}
            onClick={() => void handleAdoptModel(run.targetRef, run.modelRef!)}
          >
            <CheckCircle2 className="size-3.5" />
            {t("Apply model {model}", { model: run.modelRef })}
          </Button>,
        );
      }
    }

    if (run.targetKind === "agent" && run.promptOverride) {
      buttons.push(
        <Button
          key="adopt-prompt"
          type="button"
          size="sm"
          disabled={adoptPromptMutation.isPending}
          onClick={() => void handleAdoptPrompt(run.targetRef, run.promptOverride!)}
        >
          <CheckCircle2 className="size-3.5" />
          {t("Apply SOUL.md")}
        </Button>,
      );
    }

    if (run.targetKind === "skill" && run.promptOverride) {
      buttons.push(
        <Button
          key="adopt-skill"
          type="button"
          size="sm"
          disabled={adoptSkillMutation.isPending}
          onClick={() => void handleAdoptSkill(run.targetRef, run.promptOverride!)}
        >
          <CheckCircle2 className="size-3.5" />
          {t("Apply SKILL.md")}
        </Button>,
      );
    }

    if (run.targetKind === "workflow") {
      const pending = findPendingWorkflowProposal(run.targetRef);
      if (pending) {
        buttons.push(
          <Button
            key="adopt-wf"
            type="button"
            size="sm"
            disabled={adoptWorkflowDraftMutation.isPending}
            onClick={() => void handleAdoptWorkflowDraft(run.targetRef, pending)}
          >
            <CheckCircle2 className="size-3.5" />
            {t("Adopt workflow draft")}
          </Button>,
        );
      }
    }

    return buttons.length > 0 ? buttons : null;
  }

  function openEditSuite(suite: EvalSuiteRow) {
    setEditorNewMode(false);
    setEditorSuiteId(suite.id);
    setEditorInitialForm(suiteToForm(suite));
    setEditorOpen(true);
  }

  function openRunModal(
    suite: EvalSuiteRow,
    targetOverride?: EvalExperimentTargetOverride | null,
    templateSeed?: EvalExperimentTemplateId | null,
  ) {
    if (!suite.target && !targetOverride) {
      const dest =
        datasetKindOf(suite) === "workflow" ? "/evals?kind=workflow" : "/evals?kind=agent";
      router.push(`${dest}&suite=${encodeURIComponent(suite.id)}`);
      return;
    }
    setRunSeedRun(null);
    setRunRecipeSeed(null);
    setRunTemplateSeed(templateSeed ?? null);
    setRunTargetOverride(targetOverride ?? null);
    setRunModalSuite(suite);
  }

  function openTuneModal(run: EvalRunRow, recipe?: EvalKnobRecipeRow) {
    const suite = allSuites.find((s) => s.id === run.suiteId);
    if (!suite) {
      toast.error(t("Suite not found"));
      return;
    }
    setRunSeedRun(run);
    setRunRecipeSeed(recipe ?? null);
    setRunTemplateSeed(null);
    setRunTargetOverride(suite.target ? null : { kind: run.targetKind, ref: run.targetRef });
    setRunModalSuite(suite);
  }

  function openCompareWithPrevious(run: EvalRunRow) {
    const sameTargetRuns = runs.filter(
      (r) => r.targetKind === run.targetKind && r.targetRef === run.targetRef,
    );
    const sameSuiteRuns = sameTargetRuns.filter((r) => r.suiteId === run.suiteId);
    const pool = sameSuiteRuns.length >= 2 ? sameSuiteRuns : sameTargetRuns;
    const idx = pool.findIndex((r) => r.evalRunId === run.evalRunId);
    const previous = pool[idx + 1] ?? pool.find((r) => r.evalRunId !== run.evalRunId);
    if (!previous) return;
    setBaselineId(previous.evalRunId);
    setCandidateId(run.evalRunId);
    setDiffTrace(null);
    setInspectRunId(null);
    setDiffOpen(true);
  }

  function toggleSelectForCompare(evalRunId: string) {
    setSelectedCompareIds((prev) => {
      if (prev.includes(evalRunId)) return prev.filter((id) => id !== evalRunId);
      if (prev.length >= 2) return [prev[1]!, evalRunId];
      return [...prev, evalRunId];
    });
  }

  function openCompareSelected() {
    if (selectedCompareIds.length !== 2) return;
    const rA = runs.find((r) => r.evalRunId === selectedCompareIds[0]);
    const rB = runs.find((r) => r.evalRunId === selectedCompareIds[1]);
    if (!rA || !rB) return;
    const [older, newer] =
      new Date(rA.createdAt).getTime() <= new Date(rB.createdAt).getTime() ? [rA, rB] : [rB, rA];
    setBaselineId(older.evalRunId);
    setCandidateId(newer.evalRunId);
    setDiffTrace(null);
    setInspectRunId(null);
    setDiffOpen(true);
  }

  function quickRunRecipe(run: EvalRunRow, recipe: EvalKnobRecipeRow) {
    const hasFailed = Boolean(run.summary && run.summary.passedTrials < run.summary.totalTrials);
    startMutation.mutate({
      suiteId: run.suiteId,
      label: recipe.label,
      targetOverride: { kind: run.targetKind, ref: run.targetRef },
      modelOverride: recipe.modelOverride,
      promptOverride: recipe.promptOverride,
      reasoningEffort: recipe.reasoningEffort,
      skillMode:
        run.targetKind === "skill" &&
        (run.skillMode === "with_skill" ||
          run.skillMode === "without_skill" ||
          run.skillMode === "natural")
          ? run.skillMode
          : undefined,
      trials: run.trials,
      maxTotalCostUsd: run.maxTotalCostUsd,
      rerunFailedFrom: recipe.scope === "failed" && hasFailed ? run.evalRunId : undefined,
    });
  }

  async function handleDeleteSuite(suite: EvalSuiteRow) {
    const ok = await confirm({
      title: t("Delete Golden Set"),
      description: t("Removes {id}.eval.json (recorded in local git history).", { id: suite.id }),
      confirmText: t("Delete"),
      destructive: true,
    });
    if (ok) deleteSuiteMutation.mutate(suite.id);
  }

  const effectiveModalTarget = runTargetOverride ?? runModalSuite?.target ?? null;
  const runModalDraft =
    effectiveModalTarget && effectiveModalTarget.kind === "workflow"
      ? findPendingWorkflowProposal(effectiveModalTarget.ref)
      : null;

  const kindFilters: Array<{ key: EvalTargetKind | "__all__"; label: string }> = [
    { key: "__all__", label: t("All") },
    { key: "skill", label: t("Skill") },
    { key: "agent", label: t("Persona") },
    { key: "workflow", label: t("Workflow") },
  ];

  function renderSuitesTable(list: EvalSuiteRow[]) {
    if (suitesQuery.isPending) {
      return <p className="text-xs text-(--faint)">{t("Loading Golden Sets…")}</p>;
    }
    if (list.length === 0) {
      return (
        <div className="space-y-3">
          <EmptyState
            icon={BookMarked}
            title={t("No Golden Sets yet")}
            description={t(
              "Build Skill, Persona, or Workflow Golden Sets to run repeatable evaluations.",
            )}
          />
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button size="sm" onClick={() => openSkillGenerator()}>
              <Package className="size-3.5" />
              {t("Generate from SKILL.md")}
            </Button>
            <Button size="sm" variant="outline" onClick={() => openImport({ source: "agent" })}>
              <Bot className="size-3.5" />
              {t("Import from Agent Sessions")}
            </Button>
            <Button size="sm" variant="outline" onClick={() => openNewWorkflowSuite()}>
              <Network className="size-3.5" />
              {t("New Workflow Golden Set")}
            </Button>
          </div>
        </div>
      );
    }
    return (
      <PanelTable
        label={t("Golden Sets")}
        columns={[
          t("Golden Set"),
          t("Type & Target"),
          t("Cases & checks"),
          t("Latest eval"),
          t("Actions"),
        ]}
      >
        {list.map((suite) => {
          const graderTypes = summarizeSuiteGraders(suite);
          const dk = datasetKindOf(suite);
          const goodCount = suite.cases.filter((c) => c.label === "good").length;
          const badCount = suite.cases.filter((c) => c.label === "bad").length;
          const redesignCount = suite.cases.filter((c) => c.label === "redesign").length;
          const genCount = suite.cases.filter((c) => c.origin === "generated").length;
          const sessCount = suite.cases.filter((c) => c.origin === "session").length;
          return (
            <PanelRow key={suite.id}>
              <PanelCell label={t("Golden Set")}>
                <div className="font-medium text-(--ink-strong)">{suite.name}</div>
                <small className="block font-mono text-[10px] text-(--mute)">
                  {suite.id}
                  {suite.commit ? ` · ${suite.commit.slice(0, 7)}` : ""}
                  {suite.defaultModel ? ` · ${suite.defaultModel}` : ""}
                </small>
                {suite.description && (
                  <p className="mt-1 line-clamp-1 text-xs text-(--mute)">{suite.description}</p>
                )}
              </PanelCell>
              <PanelCell label={t("Type & Target")} className="whitespace-nowrap text-xs">
                {suite.target ? (
                  <Link
                    href={targetDomainHref(suite.target.kind, suite.target.ref)}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap hover:text-(--primary)"
                  >
                    <span className="shrink-0 whitespace-nowrap rounded border border-(--hairline) px-1.5 py-0.5 font-mono text-[10px] text-(--primary)">
                      {t(KIND_LABELS[suite.target.kind])}
                    </span>
                    <span className="max-w-[180px] truncate font-mono">
                      {targetDisplayName(suite.target.kind, suite.target.ref)}
                    </span>
                    <ArrowUpRight className="size-3 shrink-0 text-(--faint)" />
                  </Link>
                ) : (
                  <Badge variant="secondary" className="whitespace-nowrap font-mono text-[10px]">
                    {dk === "workflow" ? t("Reusable · Workflow") : t("Reusable · Skill / Persona")}
                  </Badge>
                )}
              </PanelCell>
              <PanelCell label={t("Cases & checks")}>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="whitespace-nowrap font-mono text-xs tabular-nums text-(--ink-strong)">
                    {t("{n} case(s)", { n: suite.cases.length })}
                  </span>
                  {genCount > 0 && (
                    <Badge variant="secondary" className="whitespace-nowrap font-mono text-[9px]">
                      {t("{n} AI", { n: genCount })}
                    </Badge>
                  )}
                  {sessCount > 0 && (
                    <Badge variant="outline" className="whitespace-nowrap font-mono text-[9px]">
                      {t("{n} Chat", { n: sessCount })}
                    </Badge>
                  )}
                  {goodCount > 0 && (
                    <span
                      title={t("{n} Good", { n: goodCount })}
                      className="whitespace-nowrap font-mono text-[10px] text-(--ok)"
                    >
                      +{goodCount}G
                    </span>
                  )}
                  {badCount > 0 && (
                    <span
                      title={t("{n} Bad", { n: badCount })}
                      className="whitespace-nowrap font-mono text-[10px] text-(--err)"
                    >
                      -{badCount}B
                    </span>
                  )}
                  {redesignCount > 0 && (
                    <span
                      title={t("{n} Redesign", { n: redesignCount })}
                      className="whitespace-nowrap font-mono text-[10px] text-amber-400"
                    >
                      {redesignCount}R
                    </span>
                  )}
                  {graderTypes.slice(0, 3).map((gt) => (
                    <Badge
                      key={gt}
                      variant="outline"
                      className="whitespace-nowrap font-mono text-[10px] font-normal"
                    >
                      {t(GRADER_LABELS[gt] ?? gt)}
                    </Badge>
                  ))}
                </div>
              </PanelCell>
              <PanelCell label={t("Latest eval")} className="whitespace-nowrap">
                {suite.latestRun ? (
                  <div className="flex flex-wrap items-center gap-2 whitespace-nowrap">
                    <StatusBadge look={runStatusBadge(suite.latestRun.status)} />
                    <span className="font-mono text-xs tabular-nums text-(--ink)">
                      {fmtPassSummary(suite.latestRun)}
                    </span>
                  </div>
                ) : (
                  <span className="text-xs text-(--faint)">{t("Not run yet")}</span>
                )}
              </PanelCell>
              <PanelCell label={t("Actions")} className="whitespace-nowrap">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    disabled={startMutation.isPending}
                    onClick={() => openRunModal(suite)}
                  >
                    <Play className="size-3.5" />
                    {t("Run")}
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => openEditSuite(suite)}>
                    {t("Edit")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t("Delete Golden Set")}
                    onClick={() => void handleDeleteSuite(suite)}
                  >
                    <Trash2 className="size-3.5 text-(--mute)" />
                  </Button>
                </div>
              </PanelCell>
            </PanelRow>
          );
        })}
      </PanelTable>
    );
  }

  return (
    <Page>
      {mode === "golden-sets" ? (
        <PageHeader
          kicker={t("Agent Lab · Golden Sets")}
          title={t("Golden Sets")}
          description={t(
            "Organize reusable Skill, Persona, and Workflow test suites — combine AI-generated cases, real-session discoveries, and isolated workflow fixtures.",
          )}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={() => openSkillGenerator()}>
                <Package className="size-3.5" />
                {t("Generate from SKILL.md")}
              </Button>
              <Button size="sm" variant="outline" onClick={() => openImport({ source: "agent" })}>
                <Sparkles className="size-3.5" />
                {t("Import from Agent Sessions")}
              </Button>
              <Button size="sm" variant="outline" onClick={() => openNewWorkflowSuite()}>
                <Network className="size-3.5" />
                {t("New Workflow Golden Set")}
              </Button>
            </div>
          }
        />
      ) : (
        <PageHeader
          kicker={t("Agent Lab · Evaluations")}
          title={t("Evaluations")}
          description={t(
            "Create an experiment, pick a Golden Set and template, inspect outputs & traces, and compare A/B results before adopting changes.",
          )}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={() => setNewExpOpen(true)}>
                <Plus className="size-3.5" />
                {t("New experiment")}
              </Button>
              <Link
                href="/evals/golden-sets"
                className={buttonVariants({ variant: "outline", size: "sm" })}
              >
                <BookMarked className="size-3.5" />
                {t("Golden Sets")}
              </Link>
            </div>
          }
        />
      )}

      <PageBody className="space-y-5">
        {mode === "golden-sets" ? (
          <>
            <FailureInboxPanel
              suites={allSuites}
              onPromoted={() => {
                void queryClient.invalidateQueries({ queryKey: evalKeys.suites() });
              }}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {kindFilters.map((f) => (
                  <Button
                    key={f.key}
                    type="button"
                    size="sm"
                    variant={kindFilter === f.key ? "default" : "outline"}
                    onClick={() => setKindFilter(f.key)}
                  >
                    {f.label}
                  </Button>
                ))}
              </div>
              <span className="font-mono text-[11px] text-(--mute)">
                {t("{n} Golden Set(s)", { n: suites.length })}
              </span>
            </div>

            {renderSuitesTable(suites)}
          </>
        ) : (
          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex flex-wrap items-center gap-1">
                  {kindFilters.map((f) => (
                    <Button
                      key={f.key}
                      type="button"
                      size="xs"
                      variant={kindFilter === f.key ? "default" : "outline"}
                      onClick={() => {
                        setKindFilter(f.key);
                        setSuiteFilter("__all__");
                        setBaselineId("");
                        setCandidateId("");
                      }}
                    >
                      {f.label}
                    </Button>
                  ))}
                </div>
                <Select value={suiteFilter} onValueChange={(v) => setSuiteFilter(v ?? "__all__")}>
                  <SelectTrigger size="sm" aria-label={t("Golden Set")}>
                    <SelectValue
                      render={(v) => {
                        if (v === "__all__") return t("All Golden Sets");
                        return suites.find((s) => s.id === v)?.name ?? v;
                      }}
                    />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__all__">{t("All Golden Sets")}</SelectItem>
                    {suites.map((s) => (
                      <SelectItem key={s.id} value={s.id}>
                        {s.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {selectedCompareIds.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-(--primary)/35 bg-(--primary)/10 px-2.5 py-1 text-xs">
                  <span className="font-mono text-[11px] text-(--ink-strong)">
                    {t("Selected {n}/2", { n: selectedCompareIds.length })}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    disabled={selectedCompareIds.length !== 2}
                    onClick={openCompareSelected}
                  >
                    <GitCompare className="size-3.5" />
                    {t("Compare selected")}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setSelectedCompareIds([])}
                  >
                    {t("Clear")}
                  </Button>
                </div>
              )}
            </div>

            <div className="space-y-4">
              {runsQuery.isPending ? (
                <div className="rounded-xl border border-(--hairline) bg-(--panel) p-6 text-center text-xs text-(--faint)">
                  {t("Loading…")}
                </div>
              ) : runs.length === 0 ? (
                <div className="space-y-3">
                  <EmptyState
                    icon={FlaskConical}
                    title={t("No eval experiments yet")}
                    description={t(
                      "Click New experiment to choose a target, Golden Set, and experiment template.",
                    )}
                  />
                  <div className="flex justify-center">
                    <Button size="sm" onClick={() => setNewExpOpen(true)}>
                      <Plus className="size-3.5" />
                      {t("New experiment")}
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <EvalExperimentsTrendChart
                    runs={runs}
                    selectedRunId={inspectRunId}
                    onSelectRun={(id) => {
                      setInspectRunId(id);
                      setInspectedTrace(null);
                    }}
                  />
                  <PanelTable
                    label={t("Eval experiments")}
                    columns={[
                      t("Experiment"),
                      t("Status"),
                      t("Pass rate"),
                      t("P95 latency"),
                      t("Cost"),
                      t("Actions"),
                    ]}
                  >
                    {runs.map((r, idx) => {
                      const hasPrevious = runs.some(
                        (other) =>
                          other.targetKind === r.targetKind &&
                          other.targetRef === r.targetRef &&
                          other.evalRunId !== r.evalRunId,
                      );
                      const isPicked = selectedCompareIds.includes(r.evalRunId);
                      const hasFailed = Boolean(
                        r.summary && r.summary.passedTrials < r.summary.totalTrials,
                      );
                      return (
                        <PanelRow
                          key={r.evalRunId}
                          onClick={() => {
                            setInspectRunId(r.evalRunId);
                            setInspectedTrace(null);
                          }}
                          className={inspectRunId === r.evalRunId ? "bg-(--primary)/6" : undefined}
                        >
                          <PanelCell label={t("Experiment")}>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <input
                                type="checkbox"
                                checked={isPicked}
                                aria-label={t("Select for A/B comparison")}
                                onClick={(e) => e.stopPropagation()}
                                onChange={() => toggleSelectForCompare(r.evalRunId)}
                                className="size-3.5 shrink-0 cursor-pointer accent-(--primary)"
                              />
                              <span className="shrink-0 rounded border border-(--hairline) px-1.5 py-0.5 font-mono text-[9px] text-(--primary)">
                                {t(KIND_LABELS[r.targetKind])}
                              </span>
                              <span className="font-medium text-(--ink-strong)">
                                {r.label || r.suiteId}
                              </span>
                              {r.skillMode && (
                                <Badge
                                  variant={
                                    r.skillMode === "without_skill" ? "outline" : "secondary"
                                  }
                                  className="font-mono text-[9px]"
                                >
                                  {t(SKILL_MODE_LABELS[r.skillMode] ?? r.skillMode)}
                                </Badge>
                              )}
                              {idx === 0 && (
                                <Badge variant="outline" className="font-mono text-[9px]">
                                  {t("Latest")}
                                </Badge>
                              )}
                              {r.promptOverride && (
                                <span className="rounded-full border border-(--primary)/40 bg-(--primary)/12 px-1.5 py-0.5 font-mono text-[9px] text-(--primary)">
                                  {r.targetKind === "skill" ? "SKILL.md" : "SOUL"}
                                </span>
                              )}
                              {r.reasoningEffort && (
                                <span className="rounded-full border border-(--hairline) px-1.5 py-0.5 font-mono text-[9px] text-(--mute)">
                                  effort:{r.reasoningEffort}
                                </span>
                              )}
                            </div>
                            <small className="block font-mono text-[10px] text-(--mute)">
                              {r.suiteId} · {targetDisplayName(r.targetKind, r.targetRef)}
                              {r.summary?.targetVersion
                                ? ` · v:${r.summary.targetVersion.slice(0, 8)}`
                                : ""}
                              {r.modelRef ? ` · ${r.modelRef}` : ""} ·{" "}
                              {new Date(r.createdAt).toLocaleString()}
                            </small>
                          </PanelCell>
                          <PanelCell label={t("Status")} className="whitespace-nowrap">
                            <StatusBadge look={runStatusBadge(r.status)} />
                          </PanelCell>
                          <PanelCell
                            label={t("Pass rate")}
                            className="whitespace-nowrap font-mono tabular-nums"
                          >
                            {fmtPassSummary(r)}
                          </PanelCell>
                          <PanelCell
                            label={t("P95 latency")}
                            className="whitespace-nowrap font-mono tabular-nums"
                          >
                            {r.summary?.p95DurationMs != null
                              ? formatDurationMs(r.summary.p95DurationMs)
                              : "—"}
                          </PanelCell>
                          <PanelCell
                            label={t("Cost")}
                            className="whitespace-nowrap font-mono tabular-nums"
                          >
                            {r.summary ? `$${r.summary.totalCostUsd.toFixed(4)}` : "—"}
                          </PanelCell>
                          <PanelCell label={t("Actions")} className="whitespace-nowrap">
                            <div
                              className="flex flex-wrap items-center gap-1.5"
                              onClick={(e) => e.stopPropagation()}
                              onKeyDown={(e) => e.stopPropagation()}
                            >
                              <Button
                                size="sm"
                                variant={inspectRunId === r.evalRunId ? "default" : "outline"}
                                onClick={() => {
                                  setInspectRunId(r.evalRunId);
                                  setInspectedTrace(null);
                                }}
                              >
                                {t("Inspect")}
                              </Button>
                              {r.status !== "running" && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => openTuneModal(r)}
                                >
                                  <SlidersHorizontal className="size-3.5" />
                                  {t("Tune & rerun")}
                                </Button>
                              )}
                              {hasFailed && r.status === "completed" && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={startMutation.isPending}
                                  onClick={() =>
                                    startMutation.mutate({
                                      suiteId: r.suiteId,
                                      label: `retry:${r.evalRunId.slice(0, 6)}`,
                                      targetOverride: {
                                        kind: r.targetKind,
                                        ref: r.targetRef,
                                      },
                                      modelOverride: r.modelRef ?? undefined,
                                      promptOverride: r.promptOverride ?? undefined,
                                      reasoningEffort:
                                        r.reasoningEffort === "none" ||
                                        r.reasoningEffort === "low" ||
                                        r.reasoningEffort === "high" ||
                                        r.reasoningEffort === "max"
                                          ? r.reasoningEffort
                                          : undefined,
                                      skillMode:
                                        r.targetKind === "skill" &&
                                        (r.skillMode === "with_skill" ||
                                          r.skillMode === "without_skill" ||
                                          r.skillMode === "natural")
                                          ? r.skillMode
                                          : undefined,
                                      rerunFailedFrom: r.evalRunId,
                                    })
                                  }
                                >
                                  <RotateCcw className="size-3.5" />
                                  {t("Rerun failed")}
                                </Button>
                              )}
                              {hasPrevious && r.status !== "running" && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => openCompareWithPrevious(r)}
                                >
                                  <GitCompare className="size-3.5" />
                                  {t("Compare")}
                                </Button>
                              )}
                              {r.status === "running" && (
                                <Button
                                  size="sm"
                                  variant="destructive"
                                  disabled={cancelMutation.isPending}
                                  onClick={() => cancelMutation.mutate(r.evalRunId)}
                                >
                                  {t("Cancel")}
                                </Button>
                              )}
                            </div>
                          </PanelCell>
                        </PanelRow>
                      );
                    })}
                  </PanelTable>
                </>
              )}

              <ExperimentDetailSheet
                open={inspectRunId !== null}
                detail={detailQuery.data}
                allSuites={allSuites}
                inspectedTrace={inspectedTrace}
                isRunningExperiment={startMutation.isPending}
                renderAdoptButtons={renderAdoptButtons}
                onClose={() => {
                  setInspectRunId(null);
                  setInspectedTrace(null);
                }}
                onSelectTrace={setInspectedTrace}
                hasPrevious={
                  detailQuery.data
                    ? runs.some(
                        (other) =>
                          other.targetKind === detailQuery.data!.run.targetKind &&
                          other.targetRef === detailQuery.data!.run.targetRef &&
                          other.evalRunId !== detailQuery.data!.run.evalRunId,
                      )
                    : false
                }
                onCompareWithPrevious={openCompareWithPrevious}
                onRerunAndDiff={(base) =>
                  startMutation.mutate({
                    suiteId: base.suiteId,
                    label: `rerun:${base.evalRunId.slice(0, 8)}`,
                    targetOverride: { kind: base.targetKind, ref: base.targetRef },
                    trials: base.trials,
                    modelOverride: base.modelRef ?? undefined,
                    promptOverride: base.promptOverride ?? undefined,
                    reasoningEffort:
                      base.reasoningEffort === "none" ||
                      base.reasoningEffort === "low" ||
                      base.reasoningEffort === "high" ||
                      base.reasoningEffort === "max"
                        ? base.reasoningEffort
                        : undefined,
                    skillMode:
                      base.targetKind === "skill" &&
                      (base.skillMode === "with_skill" ||
                        base.skillMode === "without_skill" ||
                        base.skillMode === "natural")
                        ? base.skillMode
                        : undefined,
                    diffBaselineId: base.evalRunId,
                  })
                }
                onQuickRunRecipe={quickRunRecipe}
                onTuneRecipe={openTuneModal}
              />
            </div>

            <Sheet
              open={diffOpen}
              onOpenChange={(o) => {
                if (!o) {
                  setDiffOpen(false);
                  setDiffTrace(null);
                }
              }}
            >
              <SheetContent
                side="right"
                className="flex w-[min(1260px,96vw)] max-w-none flex-col overflow-hidden p-0"
              >
                {(() => {
                  const candRun = runs.find((r) => r.evalRunId === candidateId);
                  const baseRun = runs.find((r) => r.evalRunId === baselineId);
                  const anchor = candRun ?? baseRun;
                  const sameTarget =
                    anchor &&
                    (!baseRun ||
                      !candRun ||
                      (baseRun.targetKind === candRun.targetKind &&
                        baseRun.targetRef === candRun.targetRef));
                  const scopedRuns =
                    sameTarget && anchor
                      ? runs.filter(
                          (r) =>
                            r.targetKind === anchor.targetKind && r.targetRef === anchor.targetRef,
                        )
                      : runs;
                  return (
                    <>
                      <SheetHeader className="border-b border-(--hairline) pr-12">
                        <SheetTitle className="text-base">
                          {t("A/B Diff")}
                          {sameTarget && anchor
                            ? ` · ${targetDisplayName(anchor.targetKind, anchor.targetRef)}`
                            : ""}
                        </SheetTitle>
                        <SheetDescription className="font-mono text-[11px]">
                          {sameTarget && anchor
                            ? `${t(KIND_LABELS[anchor.targetKind])} · ${anchor.targetRef}`
                            : t("Comparing two selected experiments")}
                        </SheetDescription>
                      </SheetHeader>
                      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                        <AbDiffPanel
                          runs={scopedRuns}
                          baselineId={baselineId}
                          candidateId={candidateId}
                          diff={diffQuery.data}
                          diffFilter={diffFilter}
                          diffTrace={diffTrace}
                          renderAdoptButtons={renderAdoptButtons}
                          onBaselineChange={setBaselineId}
                          onCandidateChange={setCandidateId}
                          onSwap={() => {
                            const prev = baselineId;
                            setBaselineId(candidateId);
                            setCandidateId(prev);
                          }}
                          onDiffFilterChange={setDiffFilter}
                          onSelectTrace={setDiffTrace}
                        />
                      </div>
                    </>
                  );
                })()}
              </SheetContent>
            </Sheet>
          </section>
        )}
      </PageBody>

      <NewExperimentSheet
        open={newExpOpen}
        defaultKind={kindFilter === "__all__" ? "skill" : kindFilter}
        defaultSuiteId={suiteFilter === "__all__" ? initialSuite : suiteFilter}
        defaultTargetRef={initialRef}
        suites={allSuites}
        skills={discoveredSkills}
        agents={agents}
        workflows={workflows}
        pendingProposals={pendingProposals}
        catalogModels={catalogModels}
        isPending={
          startMutation.isPending ||
          skillAbMutation.isPending ||
          workflowQuickCheckMutation.isPending
        }
        onClose={() => setNewExpOpen(false)}
        onRunStandard={(input) => startMutation.mutate(input)}
        onRunSkillWithVsBare={(input) => skillAbMutation.mutate(input)}
        onRunWorkflowCheck={(input) => workflowQuickCheckMutation.mutate(input)}
        onOpenAdvancedKnobs={(suite, targetOverride, templateSeed) =>
          openRunModal(suite, targetOverride, templateSeed)
        }
        onOpenSkillGenerator={(skillName) => openSkillGenerator(skillName)}
        onOpenSessionImport={(agentId) => openImport({ source: "agent", agentId })}
        onOpenNewWorkflowSuite={(workflowId) => openNewWorkflowSuite(workflowId)}
      />

      <GoldenSetImportWizard
        open={collectOpen}
        suites={allSuites}
        defaultSource={importSource}
        defaultAgentId={importAgentId}
        defaultWorkflowId={importWorkflowId}
        onClose={() => setCollectOpen(false)}
        onSaved={(suiteId) => setSuiteFilter(suiteId)}
      />

      <SkillCaseGeneratorSheet
        open={skillGenOpen}
        skills={discoveredSkills}
        suites={allSuites}
        defaultSkillName={skillGenDefault}
        onClose={() => setSkillGenOpen(false)}
        onSaved={(suiteId) => setSuiteFilter(suiteId)}
      />

      <EvalExperimentDialog
        suite={runModalSuite}
        targetOverride={runTargetOverride}
        seedRun={runSeedRun}
        recipeSeed={runRecipeSeed}
        templateSeed={runTemplateSeed}
        agents={agents}
        catalogModels={catalogModels}
        pendingDraft={runModalDraft}
        isPending={startMutation.isPending}
        onClose={() => {
          setRunModalSuite(null);
          setRunTargetOverride(null);
          setRunSeedRun(null);
          setRunRecipeSeed(null);
          setRunTemplateSeed(null);
        }}
        onSubmit={(input) => startMutation.mutate(input)}
      />

      <EvalSuiteEditorDialog
        open={editorOpen}
        isNew={editorNewMode}
        suiteId={editorSuiteId}
        initialForm={editorInitialForm}
        saving={saveSuiteMutation.isPending}
        reverting={revertSuiteMutation.isPending}
        onClose={() => setEditorOpen(false)}
        onSave={(input) => saveSuiteMutation.mutate(input)}
        onRevert={(input) => revertSuiteMutation.mutate(input)}
      />

      {confirmDialog}
    </Page>
  );
}
