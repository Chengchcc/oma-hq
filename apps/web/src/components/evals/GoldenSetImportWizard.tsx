"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  FlaskConical,
  Loader2,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  Wrench,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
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
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useAgentList } from "@/features/agents/hooks";
import { useAllConversations } from "@/features/conversations/hooks";
import { filterWorkConversations } from "@/features/conversations/overview";
import { evalKeys } from "@/features/ops/eval-queries";
import { workflowListQuery } from "@/features/workflow/queries";
import {
  api,
  type BatchSynthesisResponse,
  type EvalSuiteRow,
  type TriageImportResponse,
  type TriageItemRow,
} from "@/lib/api";
import { conversationDisplayName } from "@/lib/conversation-title";
import { formatDurationMs } from "@/lib/duration";
import { t } from "@/lib/i18n";

export type ImportSourceKind = "agent" | "workflow";
type TimePreset = "all" | "24h" | "7d" | "30d" | "custom";
type Verdict = "good" | "bad" | "redesign" | "drop";

const NEW_SUITE_SENTINEL = "__new__";
const RECENT_COUNTS = [3, 5, 10, 20] as const;

const BAD_REASON_TAGS = [
  "Missed Skill",
  "Tool error",
  "Off-topic / hallucinated",
  "Lost context",
] as const;

type TriageProgressState = {
  phase: "connecting" | "extracted" | "chunk_done";
  itemCount?: number;
  conversationCount?: number;
  skills?: readonly string[];
  chunksDone?: number;
  chunksTotal?: number;
  elapsedMs?: number;
};

async function streamTriageImport(
  body: Record<string, unknown>,
  onProgress: (ev: TriageProgressState) => void,
): Promise<TriageImportResponse> {
  const res = await fetch("/api/bff/eval-suites/triage-import/stream", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.body || !res.headers.get("content-type")?.includes("text/event-stream")) {
    // Graceful fallback to standard JSON endpoint if SSE isn't available.
    return api.triageImportEval(body as Parameters<typeof api.triageImportEval>[0]);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let finalResult: TriageImportResponse | null = null;
  let streamError: string | null = null;
  let currentEvent = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      if (!line) {
        currentEvent = "";
        continue;
      }
      if (line.startsWith("event:")) {
        currentEvent = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        const payload = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
        if (currentEvent === "progress") {
          onProgress(payload as unknown as TriageProgressState);
        } else if (currentEvent === "result") {
          finalResult = payload as unknown as TriageImportResponse;
        } else if (currentEvent === "error") {
          streamError = String(payload.message ?? "Triage failed");
        }
      }
    }
  }
  if (streamError) throw new Error(streamError);
  if (!finalResult) throw new Error("Triage stream ended without result");
  return finalResult;
}
const PRESET_MS: Record<Exclude<TimePreset, "all" | "custom">, number> = {
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
};

function sanitizeSuiteSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  return cleaned || "golden-set";
}

function datasetKindOfSuite(suite: EvalSuiteRow): "conversation" | "workflow" {
  const explicit = (suite as { datasetKind?: "conversation" | "workflow" }).datasetKind;
  if (explicit) return explicit;
  return suite.target?.kind === "workflow" ? "workflow" : "conversation";
}

export function GoldenSetImportWizard({
  open,
  suites,
  defaultSource = "agent",
  defaultAgentId,
  defaultWorkflowId,
  onClose,
  onSaved,
}: {
  open: boolean;
  suites: readonly EvalSuiteRow[];
  defaultSource?: ImportSourceKind;
  defaultAgentId?: string;
  defaultWorkflowId?: string;
  onClose: () => void;
  onSaved?: (suiteId: string) => void;
}) {
  const queryClient = useQueryClient();
  const { data: agents = [] } = useAgentList();
  const { data: allConvs = [] } = useAllConversations();
  const workflowsQuery = useQuery({ ...workflowListQuery(), enabled: open });

  const conversations = useMemo(() => filterWorkConversations(allConvs), [allConvs]);
  const workflows = workflowsQuery.data?.definitions ?? [];

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [source, setSource] = useState<ImportSourceKind>(defaultSource);
  const [agentId, setAgentId] = useState("");
  const [recentCount, setRecentCount] = useState<number>(5);
  const [selectedConvIds, setSelectedConvIds] = useState<string[]>([]);
  const [workflowId, setWorkflowId] = useState("");
  const [timePreset, setTimePreset] = useState<TimePreset>("7d");
  const [customSince, setCustomSince] = useState("");
  const [customUntil, setCustomUntil] = useState("");

  const [triage, setTriage] = useState<TriageImportResponse | null>(null);
  const [triageProgress, setTriageProgress] = useState<TriageProgressState | null>(null);
  const [verdicts, setVerdicts] = useState<Record<string, Verdict>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [noteOpenIds, setNoteOpenIds] = useState<Record<string, boolean>>({});
  const [step2Filter, setStep2Filter] = useState<"all" | "attention" | "kept">("all");

  const [synthesized, setSynthesized] = useState<BatchSynthesisResponse | null>(null);
  const [removedSynthIds, setRemovedSynthIds] = useState<Record<string, boolean>>({});
  const [targetSuiteChoice, setTargetSuiteChoice] = useState<string>(NEW_SUITE_SENTINEL);
  const [newSuiteId, setNewSuiteId] = useState("");
  const [newSuiteName, setNewSuiteName] = useState("");
  const [savedOutcome, setSavedOutcome] = useState<{
    suiteId: string;
    datasetKind: "conversation" | "workflow";
    caseCount: number;
  } | null>(null);

  // Conversations belonging to the currently selected agent, filtered by the active Time window.
  const agentConversations = useMemo(() => {
    if (!agentId) return [];
    let sinceCutoff: number | null = null;
    let untilCutoff: number | null = null;
    if (timePreset === "24h" || timePreset === "7d" || timePreset === "30d") {
      sinceCutoff = Date.now() - PRESET_MS[timePreset];
    } else if (timePreset === "custom") {
      const s = customSince ? Date.parse(customSince) : Number.NaN;
      const u = customUntil ? Date.parse(customUntil) : Number.NaN;
      if (Number.isFinite(s)) sinceCutoff = s;
      if (Number.isFinite(u)) untilCutoff = u;
    }
    return conversations
      .filter((c) => {
        if (c.agentId !== agentId || c.parentConversationId) return false;
        const ts = c.lastActivityAt ?? c.createdAt ?? 0;
        if (sinceCutoff !== null && ts < sinceCutoff) return false;
        if (untilCutoff !== null && ts > untilCutoff) return false;
        return true;
      })
      .sort(
        (a, b) => (b.lastActivityAt ?? b.createdAt ?? 0) - (a.lastActivityAt ?? a.createdAt ?? 0),
      );
  }, [conversations, agentId, timePreset, customSince, customUntil]);

  const visibleAgentConversations = useMemo(
    () => agentConversations.slice(0, Math.max(recentCount, 20)),
    [agentConversations, recentCount],
  );

  useEffect(() => {
    if (!open) return;
    setStep(1);
    setSource(defaultSource);
    setTriage(null);
    setTriageProgress(null);
    setSavedOutcome(null);
    setSynthesized(null);
    setRemovedSynthIds({});
    setVerdicts({});
    setNotes({});
    setExpandedIds({});
    setCollapsedGroups({});
    setNoteOpenIds({});
    setStep2Filter("all");
    setTargetSuiteChoice(NEW_SUITE_SENTINEL);
    if (defaultAgentId) setAgentId(defaultAgentId);
    if (defaultWorkflowId) setWorkflowId(defaultWorkflowId);
  }, [open, defaultSource, defaultAgentId, defaultWorkflowId]);

  useEffect(() => {
    if (!open) return;
    if (!agentId && agents.length > 0) {
      const preferred = agents.find((a) => a.role !== "worker") ?? agents[0]!;
      setAgentId(preferred.id);
    }
    if (!workflowId && workflows.length > 0) {
      setWorkflowId(workflows[0]!.workflowId);
    }
  }, [open, agentId, agents, workflowId, workflows]);

  // Whenever agentId or recentCount changes, pre-select the agent's most recent N conversations.
  useEffect(() => {
    if (!open || source !== "agent") return;
    setSelectedConvIds(agentConversations.slice(0, recentCount).map((c) => c.conversationId));
  }, [open, source, recentCount, agentConversations]);

  function toggleConv(cid: string) {
    setSelectedConvIds((prev) =>
      prev.includes(cid) ? prev.filter((id) => id !== cid) : [...prev, cid],
    );
  }

  function resolveWindow(): { sinceMs?: number; untilMs?: number } {
    if (timePreset === "all") return {};
    if (timePreset === "custom") {
      const s = customSince ? Date.parse(customSince) : Number.NaN;
      const u = customUntil ? Date.parse(customUntil) : Number.NaN;
      return {
        ...(Number.isFinite(s) ? { sinceMs: s } : {}),
        ...(Number.isFinite(u) ? { untilMs: u } : {}),
      };
    }
    return { sinceMs: Date.now() - PRESET_MS[timePreset] };
  }

  const selectedAgentName = useMemo(
    () => agents.find((a) => a.id === agentId)?.name ?? agentId,
    [agents, agentId],
  );

  const triageMutation = useMutation({
    mutationFn: () => {
      setTriageProgress({ phase: "connecting" });
      const win = resolveWindow();
      const payload =
        source === "workflow"
          ? { source: "workflow", workflowId, ...win, useAi: true }
          : {
              source: "agent",
              agentId,
              recentConversations: recentCount,
              ...(selectedConvIds.length > 0 ? { conversationIds: selectedConvIds } : {}),
              ...win,
              useAi: true,
            };
      return streamTriageImport(payload, (ev) =>
        setTriageProgress((prev) => ({
          ...prev,
          ...ev,
          itemCount: ev.itemCount ?? prev?.itemCount,
          conversationCount: ev.conversationCount ?? prev?.conversationCount,
          skills: ev.skills ?? prev?.skills,
          chunksTotal: ev.chunksTotal ?? prev?.chunksTotal,
        })),
      );
    },
    onSuccess: (res) => {
      setTriageProgress(null);
      setTriage(res);
      const nextVerdicts: Record<string, Verdict> = {};
      for (const it of res.items) {
        nextVerdicts[it.id] = it.recommendation;
      }
      setVerdicts(nextVerdicts);
      setNotes({});
      setExpandedIds({});
      setNoteOpenIds({});
      // Smart auto-collapse: keep groups with degraded/unhealthy/bad/redesign expanded;
      // collapse purely healthy routine groups (unless every group is healthy, then open the first).
      const itemById = new Map(res.items.map((it) => [it.id, it]));
      const nextCollapsed: Record<string, boolean> = {};
      let anyAttentionGroup = false;
      for (const g of res.groups) {
        const hasAttention = g.itemIds.some((id) => {
          const it = itemById.get(id);
          return (
            it &&
            (it.health !== "healthy" ||
              it.recommendation === "bad" ||
              it.recommendation === "redesign")
          );
        });
        if (hasAttention) anyAttentionGroup = true;
        nextCollapsed[g.name] = !hasAttention;
      }
      if (!anyAttentionGroup && res.groups[0]) {
        nextCollapsed[res.groups[0].name] = false;
      }
      setCollapsedGroups(nextCollapsed);
      const baseSlug = sanitizeSuiteSlug(
        res.source === "workflow"
          ? `wf-${res.sourceId}-golden`
          : `${agentId || res.sourceId}-golden`,
      );
      setNewSuiteId(baseSlug);
      setNewSuiteName(
        res.source === "workflow"
          ? `${res.sourceId} Golden Set`
          : `${selectedAgentName || res.sourceLabel} Golden Set`,
      );
      setStep(2);
    },
    onError: (err) => {
      setTriageProgress(null);
      toast.error(err instanceof Error ? err.message : t("Failed to analyze history"));
    },
  });

  const keptItems = useMemo(() => {
    if (!triage) return [];
    return triage.items.filter((it) => {
      const v = verdicts[it.id] ?? it.recommendation;
      return v !== "drop";
    });
  }, [triage, verdicts]);

  const verdictCounts = useMemo(() => {
    const counts = { good: 0, bad: 0, redesign: 0, drop: 0 };
    if (!triage) return counts;
    for (const it of triage.items) {
      const v = verdicts[it.id] ?? it.recommendation;
      counts[v] += 1;
    }
    return counts;
  }, [triage, verdicts]);

  const synthesizeMutation = useMutation({
    mutationFn: () => {
      if (!triage) throw new Error("No triage result");
      return api.synthesizeEvalBatch({
        datasetKind: triage.datasetKind,
        useAi: true,
        items: keptItems.map((it) => {
          const v = verdicts[it.id] ?? it.recommendation;
          const label = v === "bad" ? "bad" : v === "redesign" ? "redesign" : "good";
          return {
            item: it as unknown as Record<string, unknown>,
            label,
            note: notes[it.id]?.trim() || undefined,
            includeSpanGraders: true,
          };
        }),
      });
    },
    onSuccess: (res) => {
      setSynthesized(res);
      setStep(3);
    },
    onError: (err) =>
      toast.error(err instanceof Error ? err.message : t("Failed to synthesize cases")),
  });

  const compatibleSuites = useMemo(() => {
    if (!triage) return [];
    return suites.filter((s) => datasetKindOfSuite(s) === triage.datasetKind);
  }, [suites, triage]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const keptCases = synthesized ? synthesized.cases.filter((c) => !removedSynthIds[c.id]) : [];
      if (!triage || keptCases.length === 0) {
        throw new Error("No cases to save");
      }
      const existing =
        targetSuiteChoice === NEW_SUITE_SENTINEL
          ? null
          : (compatibleSuites.find((s) => s.id === targetSuiteChoice) ?? null);
      const suiteId = existing ? existing.id : sanitizeSuiteSlug(newSuiteId);
      const existingCases = existing ? existing.cases : [];
      const newIds = new Set(keptCases.map((c) => c.id));
      const mergedCases = [...existingCases.filter((c) => !newIds.has(c.id)), ...keptCases];
      const payload: Record<string, unknown> = existing
        ? {
            id: existing.id,
            name: existing.name,
            description: existing.description ?? "",
            datasetKind: datasetKindOfSuite(existing),
            ...(existing.target ? { target: existing.target } : {}),
            ...(existing.defaultModel ? { defaultModel: existing.defaultModel } : {}),
            defaultTrials: existing.defaultTrials ?? 1,
            ...(existing.budget ? { budget: existing.budget } : {}),
            cases: mergedCases,
          }
        : {
            id: suiteId,
            name: newSuiteName.trim() || suiteId,
            description: `Curated from ${triage.source} "${triage.sourceLabel}" (${verdictCounts.good} good, ${verdictCounts.bad} bad)`,
            datasetKind: triage.datasetKind,
            defaultTrials: 1,
            budget: { concurrency: 2, maxTotalCostUsd: 0.5 },
            cases: mergedCases,
          };

      await api.saveEvalSuite(suiteId, {
        ...payload,
        summary: `Import ${keptCases.length} curated cases from ${triage.source} ${triage.sourceId}`,
      });
      return { suiteId, datasetKind: triage.datasetKind, caseCount: keptCases.length };
    },
    onSuccess: (outcome) => {
      toast.success(
        t("Saved {n} curated case(s) to Golden Set {id}", {
          n: outcome.caseCount,
          id: outcome.suiteId,
        }),
      );
      void queryClient.invalidateQueries({ queryKey: evalKeys.all });
      onSaved?.(outcome.suiteId);
      setSavedOutcome(outcome);
    },
    onError: (err) =>
      toast.error(err instanceof Error ? err.message : t("Failed to save Golden Set")),
  });

  function healthBadge(health: TriageItemRow["health"]) {
    if (health === "healthy") {
      return (
        <Badge variant="outline" className="border-(--ok)/40 text-(--ok) font-mono text-[10px]">
          {t("Healthy")}
        </Badge>
      );
    }
    if (health === "degraded") {
      return (
        <Badge
          variant="outline"
          className="border-amber-500/40 text-amber-400 font-mono text-[10px]"
        >
          {t("Degraded")}
        </Badge>
      );
    }
    return (
      <Badge variant="outline" className="border-(--err)/40 text-(--err) font-mono text-[10px]">
        {t("Unhealthy")}
      </Badge>
    );
  }

  return (
    <Sheet open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <SheetContent
        side="right"
        className="flex w-[min(960px,94vw)] max-w-none flex-col overflow-hidden p-0"
      >
        <SheetHeader className="min-w-0 border-b border-(--hairline) pr-12">
          <SheetTitle className="flex items-center gap-2 text-base">
            <Sparkles className="size-4 shrink-0 text-(--primary)" />
            <span className="truncate">{t("Import & Curate Golden Set (AI Triage)")}</span>
          </SheetTitle>
          <SheetDescription className="text-xs">
            {step === 1 &&
              t(
                "Step 1/3: Pick an agent's recent sessions and time range. AI Judge will group intents, diagnose health from Skill & Tool spans, and suggest Good / Bad / Redesign.",
              )}
            {step === 2 &&
              t(
                "Step 2/3: Review AI intent groups, inspect Skill/Tool spans & traces, and confirm which turns are Good, Bad, Redesign, or Drop.",
              )}
            {step === 3 &&
              t(
                "Step 3/3: Preview AI-synthesized Golden Set cases & graders, then save into a reusable Golden Set.",
              )}
          </SheetDescription>
        </SheetHeader>

        <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-5 py-4">
          {step === 1 && (
            <div className="space-y-4">
              {source === "workflow" && (
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setSource("agent")}
                  >
                    <Bot className="size-3.5" />
                    {t("From Agent Recent Sessions")}
                  </Button>
                </div>
              )}

              {source === "agent" ? (
                <>
                  <div className="grid gap-4 md:grid-cols-3">
                    <div className="min-w-0 space-y-1.5">
                      <Label className="text-xs">{t("Select agent")}</Label>
                      <Select value={agentId} onValueChange={(v) => setAgentId(v ?? "")}>
                        <SelectTrigger
                          size="sm"
                          className="w-full min-w-0"
                          aria-label={t("Select agent")}
                        >
                          <SelectValue
                            render={(v) => {
                              const found = agents.find((a) => a.id === v);
                              return found
                                ? `${found.name} · ${found.role === "worker" ? "Worker" : "PA"}`
                                : t("Choose an agent");
                            }}
                          />
                        </SelectTrigger>
                        <SelectContent>
                          {agents.map((a) => (
                            <SelectItem key={a.id} value={a.id}>
                              {a.name} · {a.role === "worker" ? "Worker" : "PA"}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="space-y-1.5">
                      <Label className="text-xs">{t("Quick select count")}</Label>
                      <div className="flex flex-wrap gap-1.5">
                        {RECENT_COUNTS.map((n) => (
                          <Button
                            key={n}
                            type="button"
                            size="sm"
                            variant={recentCount === n ? "default" : "outline"}
                            onClick={() => setRecentCount(n)}
                          >
                            {t("Last {n}", { n })}
                          </Button>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <Label className="text-xs">{t("Time window")}</Label>
                      <div className="flex flex-wrap gap-1.5">
                        {(["24h", "7d", "30d", "all", "custom"] as TimePreset[]).map((p) => (
                          <Button
                            key={p}
                            type="button"
                            size="sm"
                            variant={timePreset === p ? "default" : "outline"}
                            onClick={() => setTimePreset(p)}
                          >
                            {p === "all" ? t("All time") : p === "custom" ? t("Custom") : p}
                          </Button>
                        ))}
                      </div>
                    </div>
                  </div>

                  {timePreset === "custom" && (
                    <div className="grid gap-3 rounded-xl border border-(--hairline) bg-(--canvas-soft)/40 p-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label className="text-xs">{t("Start time")}</Label>
                        <Input
                          type="datetime-local"
                          value={customSince}
                          onChange={(e) => setCustomSince(e.target.value)}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label className="text-xs">{t("End time")}</Label>
                        <Input
                          type="datetime-local"
                          value={customUntil}
                          onChange={(e) => setCustomUntil(e.target.value)}
                        />
                      </div>
                    </div>
                  )}

                  {/* Spacious multi-select checklist of this agent's recent sessions */}
                  <div className="space-y-2 rounded-2xl border border-(--hairline) bg-(--canvas-soft)/35 p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-xs font-medium text-(--ink-strong)">
                        {t("Sessions included ({selected} of {total})", {
                          selected: selectedConvIds.length,
                          total: agentConversations.length,
                        })}
                      </div>
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setSelectedConvIds(
                              visibleAgentConversations.map((c) => c.conversationId),
                            )
                          }
                        >
                          {t("Select all")}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => setSelectedConvIds([])}
                        >
                          {t("Clear")}
                        </Button>
                      </div>
                    </div>

                    {visibleAgentConversations.length === 0 ? (
                      <div className="space-y-2 py-4 text-center text-xs text-(--mute)">
                        <p>{t("No conversations found in this time window.")}</p>
                        {timePreset !== "all" && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => setTimePreset("all")}
                          >
                            {t("All time")}
                          </Button>
                        )}
                      </div>
                    ) : (
                      <div className="max-h-60 space-y-1.5 overflow-y-auto pr-1">
                        {visibleAgentConversations.map((c) => {
                          const checked = selectedConvIds.includes(c.conversationId);
                          const title = conversationDisplayName(c);
                          const ts = c.lastActivityAt ?? c.createdAt;
                          return (
                            <label
                              key={c.conversationId}
                              className={`flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2 transition-colors ${
                                checked
                                  ? "border-(--primary)/40 bg-(--primary)/8"
                                  : "border-(--hairline)/70 bg-(--panel) hover:border-(--hairline)"
                              }`}
                            >
                              <Checkbox
                                checked={checked}
                                onCheckedChange={() => toggleConv(c.conversationId)}
                                className="mt-0.5 shrink-0"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="line-clamp-2 break-words text-xs font-medium text-(--ink-strong)">
                                  {title}
                                </div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[10px] text-(--faint)">
                                  <span>{c.conversationId.slice(0, 10)}</span>
                                  {ts ? <span>· {new Date(ts).toLocaleString()}</span> : null}
                                </div>
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <div className="grid gap-4 md:grid-cols-2">
                  <div className="min-w-0 space-y-1.5">
                    <Label className="text-xs">{t("Select workflow")}</Label>
                    <Select value={workflowId} onValueChange={(v) => setWorkflowId(v ?? "")}>
                      <SelectTrigger
                        size="sm"
                        className="w-full min-w-0"
                        aria-label={t("Select workflow")}
                      >
                        <SelectValue render={(v) => (v ? String(v) : t("Choose a workflow"))} />
                      </SelectTrigger>
                      <SelectContent>
                        {workflows.map((w) => (
                          <SelectItem key={w.workflowId} value={w.workflowId}>
                            {w.workflowId}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-1.5">
                    <Label className="text-xs">{t("Time window")}</Label>
                    <div className="flex flex-wrap gap-1.5">
                      {(["24h", "7d", "30d", "all", "custom"] as TimePreset[]).map((p) => (
                        <Button
                          key={p}
                          type="button"
                          size="sm"
                          variant={timePreset === p ? "default" : "outline"}
                          onClick={() => setTimePreset(p)}
                        >
                          {p === "all" ? t("All time") : p === "custom" ? t("Custom") : p}
                        </Button>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {source === "workflow" && timePreset === "custom" && (
                <div className="grid gap-3 rounded-xl border border-(--hairline) bg-(--canvas-soft)/40 p-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label className="text-xs">{t("Start time")}</Label>
                    <Input
                      type="datetime-local"
                      value={customSince}
                      onChange={(e) => setCustomSince(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">{t("End time")}</Label>
                    <Input
                      type="datetime-local"
                      value={customUntil}
                      onChange={(e) => setCustomUntil(e.target.value)}
                    />
                  </div>
                </div>
              )}
              {triageMutation.isPending && triageProgress && (
                <div className="space-y-2 rounded-xl border border-(--primary)/35 bg-(--primary)/8 p-3.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 font-medium text-(--ink-strong)">
                      <Loader2 className="size-3.5 animate-spin text-(--primary)" />
                      {triageProgress.phase === "connecting"
                        ? t("Extracting turns & ERA spans…")
                        : triageProgress.chunksTotal
                          ? t("AI Judge triaging chunk {done}/{total}…", {
                              done: triageProgress.chunksDone ?? 0,
                              total: triageProgress.chunksTotal,
                            })
                          : t("Finalizing triage…")}
                    </span>
                    {triageProgress.elapsedMs != null && (
                      <span className="font-mono text-[11px] tabular-nums text-(--mute)">
                        {(triageProgress.elapsedMs / 1000).toFixed(1)}s
                      </span>
                    )}
                  </div>
                  {triageProgress.itemCount != null && (
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-(--mute)">
                      <span>
                        {t("Extracted {items} turn(s) across {convs} session(s)", {
                          items: triageProgress.itemCount,
                          convs: triageProgress.conversationCount ?? 1,
                        })}
                      </span>
                      {(triageProgress.skills ?? []).map((sk) => (
                        <Badge key={sk} variant="secondary" className="font-mono text-[10px]">
                          {sk}
                        </Badge>
                      ))}
                    </div>
                  )}
                  {triageProgress.chunksTotal != null && triageProgress.chunksTotal > 0 && (
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                      <div
                        className="h-full rounded-full bg-(--primary) transition-all duration-300"
                        style={{
                          width: `${Math.max(
                            8,
                            Math.round(
                              ((triageProgress.chunksDone ?? 0) / triageProgress.chunksTotal) * 100,
                            ),
                          )}%`,
                        }}
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {step === 2 && triage && (
            <div className="space-y-4">
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--hairline) bg-(--canvas-soft)/50 px-3.5 py-2.5 text-xs">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Badge variant="secondary" className="font-mono text-[10px]">
                      {triage.analyzedBy === "ai"
                        ? t("AI Judge · {model}", { model: triage.advisorModel ?? "LLM" })
                        : t("Rule triage")}
                    </Badge>
                    <span className="truncate font-medium text-(--ink-strong)">
                      {triage.source === "agent"
                        ? `${selectedAgentName} (${selectedConvIds.length || recentCount})`
                        : triage.sourceLabel}
                    </span>
                    <span className="font-mono text-[11px] text-(--mute)">
                      {t("{groups} intent group(s) · {items} item(s)", {
                        groups: triage.groups.length,
                        items: triage.items.length,
                      })}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                    <span className="text-(--ok)">Good {verdictCounts.good}</span>
                    <span className="text-(--err)">Bad {verdictCounts.bad}</span>
                    <span className="text-amber-400">Redesign {verdictCounts.redesign}</span>
                    <span className="text-(--faint)">Drop {verdictCounts.drop}</span>
                  </div>
                </div>

                {triage.analyzedBy !== "ai" && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                    <span>
                      {t("AI Judge fell back to rule triage (model unavailable or timed out).")}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={triageMutation.isPending}
                      onClick={() => triageMutation.mutate()}
                    >
                      {t("Retry AI Judge")}
                    </Button>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        ["all", t("All")],
                        ["attention", t("Needs attention")],
                        ["kept", t("Kept only")],
                      ] as const
                    ).map(([key, label]) => (
                      <Button
                        key={key}
                        type="button"
                        size="sm"
                        variant={step2Filter === key ? "default" : "outline"}
                        onClick={() => setStep2Filter(key)}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      const itemById = new Map(triage.items.map((it) => [it.id, it]));
                      let dropped = 0;
                      setVerdicts((prev) => {
                        const next = { ...prev };
                        for (const g of triage.groups) {
                          const isHealthyGroup = g.itemIds.every((id) => {
                            const it = itemById.get(id);
                            const v = prev[id] ?? it?.recommendation;
                            return it?.health === "healthy" && v !== "bad" && v !== "redesign";
                          });
                          if (!isHealthyGroup || g.itemIds.length <= 1) continue;
                          g.itemIds.forEach((id, idx) => {
                            if (idx === 0) {
                              next[id] = "good";
                            } else {
                              if (next[id] !== "drop") dropped += 1;
                              next[id] = "drop";
                            }
                          });
                        }
                        return next;
                      });
                      toast.success(
                        dropped > 0
                          ? t("Sampled 1 representative turn per healthy group ({n} dropped)", {
                              n: dropped,
                            })
                          : t("Healthy groups already sampled"),
                      );
                    }}
                  >
                    {t("Sample healthy (1/group)")}
                  </Button>
                </div>
              </div>

              {triage.items.length === 0 ? (
                <div className="rounded-xl border border-(--hairline) bg-(--panel) p-6 text-center text-xs text-(--mute)">
                  {t(
                    "No turns or executions found in this time window. Try expanding to All time.",
                  )}
                </div>
              ) : (
                <div className="space-y-4">
                  {triage.groups.map((group) => {
                    const allGroupItems = triage.items.filter((it) =>
                      group.itemIds.includes(it.id),
                    );
                    const groupItems = allGroupItems.filter((it) => {
                      const v = verdicts[it.id] ?? it.recommendation;
                      if (step2Filter === "attention") {
                        return it.health !== "healthy" || v === "bad" || v === "redesign";
                      }
                      if (step2Filter === "kept") return v !== "drop";
                      return true;
                    });
                    if (groupItems.length === 0) return null;
                    const isCollapsed = Boolean(collapsedGroups[group.name]);
                    const showSummary =
                      Boolean(group.summary) && !/^\d+\s+item\(s\)$/.test(group.summary.trim());
                    return (
                      <section
                        key={group.name}
                        className="space-y-2 rounded-2xl border border-(--hairline) bg-(--panel) p-3.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-(--hairline) pb-2">
                          <button
                            type="button"
                            onClick={() =>
                              setCollapsedGroups((p) => ({ ...p, [group.name]: !p[group.name] }))
                            }
                            className="flex min-w-0 items-center gap-2 text-left hover:text-(--primary)"
                          >
                            {isCollapsed ? (
                              <ChevronRight className="size-3.5 shrink-0" />
                            ) : (
                              <ChevronDown className="size-3.5 shrink-0" />
                            )}
                            <span className="break-words text-xs font-semibold text-(--ink-strong)">
                              {group.name}
                            </span>
                            <Badge variant="outline" className="shrink-0 font-mono text-[10px]">
                              {groupItems.length}
                            </Badge>
                            {showSummary && (
                              <span className="hidden truncate text-[11px] text-(--mute) sm:inline">
                                · {group.summary}
                              </span>
                            )}
                          </button>
                          <div className="flex shrink-0 items-center gap-1">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                setVerdicts((prev) => {
                                  const next = { ...prev };
                                  for (const it of groupItems) next[it.id] = "good";
                                  return next;
                                })
                              }
                            >
                              {t("All Good")}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="text-(--mute)"
                              onClick={() =>
                                setVerdicts((prev) => {
                                  const next = { ...prev };
                                  for (const it of groupItems) next[it.id] = "drop";
                                  return next;
                                })
                              }
                            >
                              {t("Drop group")}
                            </Button>
                          </div>
                        </div>

                        {!isCollapsed && (
                          <div className="space-y-2.5">
                            {groupItems.map((item) => {
                              const verdict = verdicts[item.id] ?? item.recommendation;
                              const expanded = Boolean(expandedIds[item.id]);
                              const toolErrors = item.tools.filter((tl) => tl.status === "error");
                              return (
                                <div
                                  key={item.id}
                                  className={`rounded-xl border p-3 transition-colors ${
                                    verdict === "drop"
                                      ? "border-(--hairline)/60 bg-(--canvas-soft)/20 opacity-65"
                                      : verdict === "bad"
                                        ? "border-(--err)/35 bg-(--err)/5"
                                        : verdict === "redesign"
                                          ? "border-amber-500/35 bg-amber-500/5"
                                          : "border-(--ok)/35 bg-(--ok)/5"
                                  }`}
                                >
                                  <div className="flex flex-wrap items-start justify-between gap-2">
                                    <div className="min-w-0 flex-1 space-y-1">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setExpandedIds((prev) => ({
                                              ...prev,
                                              [item.id]: !prev[item.id],
                                            }))
                                          }
                                          className="inline-flex min-w-0 max-w-full items-start gap-1 text-left text-xs font-medium text-(--ink-strong) hover:text-(--primary)"
                                        >
                                          {expanded ? (
                                            <ChevronDown className="mt-0.5 size-3.5 shrink-0" />
                                          ) : (
                                            <ChevronRight className="mt-0.5 size-3.5 shrink-0" />
                                          )}
                                          <span className="break-words">{item.title}</span>
                                        </button>
                                        {healthBadge(item.health)}
                                        {item.durationMs != null && (
                                          <span className="font-mono text-[10px] text-(--faint)">
                                            {formatDurationMs(item.durationMs)}
                                          </span>
                                        )}
                                      </div>

                                      <p className="break-words text-[11px] leading-relaxed text-(--mute)">
                                        {item.rationale}
                                      </p>

                                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                        {item.conversationTitle && (
                                          <span
                                            title={item.conversationTitle}
                                            className="max-w-[220px] truncate rounded border border-(--hairline) bg-(--canvas-soft)/50 px-1.5 py-0.5 font-mono text-[10px] text-(--mute)"
                                          >
                                            {item.conversationTitle}
                                          </span>
                                        )}
                                        {item.skills.map((sk, i) => (
                                          <span
                                            key={`sk-${i}`}
                                            className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                                              sk.status === "error"
                                                ? "border-(--err)/40 text-(--err)"
                                                : "border-(--primary)/35 text-(--primary)"
                                            }`}
                                          >
                                            skill:{sk.name}
                                            {sk.version ? `@${sk.version.slice(0, 6)}` : ""}
                                          </span>
                                        ))}
                                        {item.tools.length > 0 && (
                                          <span
                                            className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                                              toolErrors.length > 0
                                                ? "border-(--err)/40 text-(--err)"
                                                : "border-(--hairline) text-(--mute)"
                                            }`}
                                          >
                                            {t("{n} tool(s)", { n: item.tools.length })}
                                            {toolErrors.length > 0
                                              ? ` · ${toolErrors.length} err`
                                              : ""}
                                          </span>
                                        )}
                                        {item.childRuns.length > 0 && (
                                          <span className="rounded border border-(--hairline) px-1.5 py-0.5 font-mono text-[10px] text-(--mute)">
                                            +{item.childRuns.length} child
                                          </span>
                                        )}
                                        {item.runId && (
                                          <Link
                                            href={`/system/runs/${item.runId}`}
                                            target="_blank"
                                            className="inline-flex items-center gap-0.5 font-mono text-[10px] text-(--primary) hover:underline"
                                          >
                                            {t("Trace")}
                                            <ArrowUpRight className="size-2.5" />
                                          </Link>
                                        )}
                                      </div>
                                    </div>

                                    <div className="flex shrink-0 flex-wrap items-center gap-1">
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        className={
                                          verdict === "good"
                                            ? "border-emerald-400 bg-emerald-500/25 font-semibold text-emerald-100 hover:bg-emerald-500/35"
                                            : "text-(--mute)"
                                        }
                                        onClick={() =>
                                          setVerdicts((p) => ({ ...p, [item.id]: "good" }))
                                        }
                                      >
                                        <ThumbsUp className="size-3" />
                                        {t("Good")}
                                      </Button>
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        className={
                                          verdict === "bad"
                                            ? "border-rose-400 bg-rose-500/25 font-semibold text-rose-100 hover:bg-rose-500/35"
                                            : "text-(--mute)"
                                        }
                                        onClick={() =>
                                          setVerdicts((p) => ({ ...p, [item.id]: "bad" }))
                                        }
                                      >
                                        <ThumbsDown className="size-3" />
                                        {t("Bad")}
                                      </Button>
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        className={
                                          verdict === "redesign"
                                            ? "border-amber-400 bg-amber-500/25 font-semibold text-amber-100 hover:bg-amber-500/35"
                                            : "text-(--mute)"
                                        }
                                        onClick={() =>
                                          setVerdicts((p) => ({ ...p, [item.id]: "redesign" }))
                                        }
                                      >
                                        <Wrench className="size-3" />
                                        {t("Redesign")}
                                      </Button>
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="ghost"
                                        className={
                                          verdict === "drop"
                                            ? "border border-white/25 bg-white/15 font-semibold text-(--ink-strong)"
                                            : "text-(--faint)"
                                        }
                                        onClick={() =>
                                          setVerdicts((p) => ({ ...p, [item.id]: "drop" }))
                                        }
                                      >
                                        {t("Drop")}
                                      </Button>
                                    </div>
                                  </div>

                                  {verdict !== "drop" && (
                                    <div className="mt-2 space-y-1.5">
                                      {(verdict === "bad" || verdict === "redesign") && (
                                        <div className="flex flex-wrap items-center gap-1">
                                          {BAD_REASON_TAGS.map((tagKey) => {
                                            const label = t(tagKey);
                                            const cur = notes[item.id] ?? "";
                                            const active = cur.includes(label);
                                            return (
                                              <button
                                                key={tagKey}
                                                type="button"
                                                onClick={() => {
                                                  setNoteOpenIds((p) => ({
                                                    ...p,
                                                    [item.id]: true,
                                                  }));
                                                  setNotes((p) => {
                                                    const prevText = (p[item.id] ?? "").trim();
                                                    if (prevText.includes(label)) {
                                                      const cleaned = prevText
                                                        .split(/[;；]\s*/)
                                                        .filter((s) => s && s !== label)
                                                        .join("; ");
                                                      return { ...p, [item.id]: cleaned };
                                                    }
                                                    return {
                                                      ...p,
                                                      [item.id]: prevText
                                                        ? `${prevText}; ${label}`
                                                        : label,
                                                    };
                                                  });
                                                }}
                                                className={`rounded-full border px-2 py-0.5 text-[10px] transition ${
                                                  active
                                                    ? "border-rose-400/60 bg-rose-500/20 text-rose-100"
                                                    : "border-(--hairline) bg-(--canvas-soft)/60 text-(--mute) hover:border-(--primary)/40 hover:text-(--ink-strong)"
                                                }`}
                                              >
                                                + {label}
                                              </button>
                                            );
                                          })}
                                        </div>
                                      )}
                                      {verdict === "bad" ||
                                      verdict === "redesign" ||
                                      noteOpenIds[item.id] ||
                                      (notes[item.id] ?? "").length > 0 ? (
                                        <Input
                                          value={notes[item.id] ?? ""}
                                          onChange={(e) =>
                                            setNotes((prev) => ({
                                              ...prev,
                                              [item.id]: e.target.value,
                                            }))
                                          }
                                          placeholder={
                                            verdict === "bad"
                                              ? t(
                                                  "Optional: what went wrong or what should happen instead?",
                                                )
                                              : verdict === "redesign"
                                                ? t(
                                                    "Optional: how should this flow / skill be redesigned?",
                                                  )
                                                : t("Optional: note what makes this example Good")
                                          }
                                          className="h-8 text-xs"
                                        />
                                      ) : (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setNoteOpenIds((prev) => ({ ...prev, [item.id]: true }))
                                          }
                                          className="font-mono text-[10px] text-(--faint) hover:text-(--primary)"
                                        >
                                          + {t("Add note")}
                                        </button>
                                      )}
                                    </div>
                                  )}

                                  {expanded && (
                                    <div className="mt-3 space-y-2.5 border-t border-(--hairline) pt-2.5 text-[11px]">
                                      {item.healthReasons.length > 0 && (
                                        <div className="flex flex-wrap items-center gap-1.5 text-amber-300">
                                          <AlertTriangle className="size-3.5 shrink-0" />
                                          <span>{item.healthReasons.join(" · ")}</span>
                                        </div>
                                      )}
                                      <div className="grid gap-2 md:grid-cols-2">
                                        <div className="min-w-0 rounded-lg border border-(--hairline) bg-(--canvas-soft)/40 p-2">
                                          <div className="font-mono text-[10px] uppercase text-(--faint)">
                                            {t("Input")}
                                          </div>
                                          <pre className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-(--ink)">
                                            {item.userInput}
                                          </pre>
                                        </div>
                                        <div className="min-w-0 rounded-lg border border-(--hairline) bg-(--canvas-soft)/40 p-2">
                                          <div className="font-mono text-[10px] uppercase text-(--faint)">
                                            {t("Output")}
                                          </div>
                                          <pre className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-(--ink)">
                                            {item.assistantOutput || t("(empty)")}
                                          </pre>
                                        </div>
                                      </div>
                                      {item.tools.length > 0 && (
                                        <div className="space-y-1">
                                          <div className="font-mono text-[10px] uppercase text-(--faint)">
                                            {t("Tool Spans")}
                                          </div>
                                          <div className="space-y-1">
                                            {item.tools.map((tl, ti) => (
                                              <div
                                                key={ti}
                                                className={`rounded border px-2 py-1 font-mono text-[10px] ${
                                                  tl.status === "error"
                                                    ? "border-(--err)/40 bg-(--err)/5 text-(--err)"
                                                    : "border-(--hairline) bg-(--canvas-soft)/30 text-(--ink)"
                                                }`}
                                              >
                                                <span className="font-semibold">{tl.name}</span>
                                                <span className="text-(--faint)">
                                                  {" "}
                                                  [{tl.source} · {tl.status}
                                                  {tl.durationMs != null
                                                    ? ` · ${tl.durationMs}ms`
                                                    : ""}
                                                  ]
                                                </span>
                                                {tl.argsPreview && (
                                                  <div className="truncate text-(--mute)">
                                                    args: {tl.argsPreview}
                                                  </div>
                                                )}
                                                {tl.errorPreview && (
                                                  <div className="truncate text-(--err)">
                                                    err: {tl.errorPreview}
                                                  </div>
                                                )}
                                              </div>
                                            ))}
                                          </div>
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </section>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {step === 3 && triage && synthesized && (
            <div className="space-y-4">
              {savedOutcome && (
                <div className="space-y-3 rounded-2xl border border-(--ok)/40 bg-(--ok)/10 p-4">
                  <div className="flex items-center gap-2 text-sm font-medium text-(--ink-strong)">
                    <Check className="size-4 text-(--ok)" />
                    {t("Saved {n} curated case(s) to Golden Set {id}", {
                      n: savedOutcome.caseCount,
                      id: savedOutcome.suiteId,
                    })}
                  </div>
                  <p className="text-xs text-(--mute)">
                    {t(
                      "Jump straight into an eval dimension with this Golden Set pre-selected in the Launch Bar.",
                    )}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    {savedOutcome.datasetKind === "workflow" ? (
                      <Link
                        href={`/evals/workflows?suite=${encodeURIComponent(savedOutcome.suiteId)}`}
                        onClick={onClose}
                        className={buttonVariants({ size: "sm", variant: "default" })}
                      >
                        {t("Run Workflow Eval now")}
                        <ArrowUpRight className="size-3.5" />
                      </Link>
                    ) : (
                      <>
                        <Link
                          href={`/evals/skills?suite=${encodeURIComponent(savedOutcome.suiteId)}`}
                          onClick={onClose}
                          className={buttonVariants({ size: "sm", variant: "default" })}
                        >
                          {t("Run Skill Eval now")}
                          <ArrowUpRight className="size-3.5" />
                        </Link>
                        <Link
                          href={`/evals/personas?suite=${encodeURIComponent(savedOutcome.suiteId)}`}
                          onClick={onClose}
                          className={buttonVariants({ size: "sm", variant: "outline" })}
                        >
                          {t("Run Persona Eval")}
                          <ArrowUpRight className="size-3.5" />
                        </Link>
                      </>
                    )}
                  </div>
                </div>
              )}
              <div className="grid gap-3 rounded-xl border border-(--hairline) bg-(--canvas-soft)/40 p-3.5 md:grid-cols-2">
                <div className="min-w-0 space-y-1.5">
                  <Label className="text-xs">{t("Save into Golden Set")}</Label>
                  <Select
                    value={targetSuiteChoice}
                    onValueChange={(v) => setTargetSuiteChoice(v ?? NEW_SUITE_SENTINEL)}
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-full min-w-0"
                      aria-label={t("Save into Golden Set")}
                    >
                      <SelectValue
                        render={(v) => {
                          if (v === NEW_SUITE_SENTINEL) return t("Create new reusable Golden Set");
                          return compatibleSuites.find((s) => s.id === v)?.name ?? v;
                        }}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NEW_SUITE_SENTINEL}>
                        {t("Create new reusable Golden Set")}
                      </SelectItem>
                      {compatibleSuites.map((s) => (
                        <SelectItem key={s.id} value={s.id}>
                          {s.name} ({s.id})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {targetSuiteChoice === NEW_SUITE_SENTINEL && (
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label className="text-xs">{t("Golden Set name")}</Label>
                      <Input
                        value={newSuiteName}
                        onChange={(e) => setNewSuiteName(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">{t("ID")}</Label>
                      <Input
                        value={newSuiteId}
                        onChange={(e) => setNewSuiteId(e.target.value)}
                        className="font-mono text-xs"
                      />
                    </div>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-(--ink-strong)">
                  {t("AI-synthesized cases ({n})", { n: synthesized.cases.length })}
                </span>
                <Badge variant="secondary" className="font-mono text-[10px]">
                  {synthesized.analyzedBy === "ai"
                    ? t("AI · {model}", { model: synthesized.advisorModel ?? "LLM" })
                    : t("Heuristic")}
                </Badge>
              </div>

              <div className="space-y-2">
                {synthesized.cases
                  .filter((c) => !removedSynthIds[c.id])
                  .map((c) => (
                    <div
                      key={c.id}
                      className="rounded-xl border border-(--hairline) bg-(--panel) p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <Badge
                            variant={c.label === "bad" ? "destructive" : "outline"}
                            className="font-mono text-[10px]"
                          >
                            {c.label ?? "good"}
                          </Badge>
                          {c.intentGroup && (
                            <Badge variant="secondary" className="font-mono text-[10px]">
                              {c.intentGroup}
                            </Badge>
                          )}
                          <span className="break-words font-medium text-(--ink-strong)">
                            {c.name}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[10px] text-(--faint)">{c.id}</span>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-6 px-1.5 text-[10px] text-(--err)"
                            onClick={() =>
                              setRemovedSynthIds((prev) => ({ ...prev, [c.id]: true }))
                            }
                          >
                            {t("Remove")}
                          </Button>
                        </div>
                      </div>
                      <pre className="mt-2 max-h-20 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-(--hairline)/70 bg-(--canvas-soft)/35 px-2.5 py-1.5 font-mono text-[11px] text-(--ink)">
                        {typeof c.input === "string" ? c.input : JSON.stringify(c.input, null, 2)}
                      </pre>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {c.graders.map((g, gi) => (
                          <span
                            key={gi}
                            className="rounded border border-(--hairline) bg-(--canvas-soft)/40 px-2 py-0.5 font-mono text-[10px] text-(--ink)"
                          >
                            {g.type}
                            {g.type === "skill_activated" && "skillName" in g
                              ? `:${String(g.skillName)}`
                              : ""}
                            {(g.type === "tool_called" || g.type === "tool_forbidden") &&
                            "toolName" in g
                              ? `:${String(g.toolName)}`
                              : ""}
                          </span>
                        ))}
                      </div>
                      {c.graders.map((g, gi) =>
                        g.type === "llm_judge" && "rubric" in g ? (
                          <p
                            key={`r-${gi}`}
                            className="mt-1.5 break-words text-[11px] text-(--mute)"
                          >
                            {t("Rubric")}: {String(g.rubric)}
                          </p>
                        ) : null,
                      )}
                    </div>
                  ))}
              </div>
            </div>
          )}
        </div>

        <SheetFooter className="flex-row flex-wrap items-center justify-end gap-2">
          {step === 1 && (
            <>
              <Button type="button" variant="outline" size="sm" onClick={onClose}>
                {t("Cancel")}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={
                  triageMutation.isPending ||
                  (source === "agent" ? !agentId || selectedConvIds.length === 0 : !workflowId)
                }
                onClick={() => triageMutation.mutate()}
              >
                {triageMutation.isPending ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Sparkles className="size-3.5" />
                )}
                {source === "agent"
                  ? t("Analyze {n} session(s) with AI Judge", { n: selectedConvIds.length })
                  : t("Analyze with AI Judge")}
              </Button>
            </>
          )}

          {step === 2 && (
            <>
              <Button type="button" variant="outline" size="sm" onClick={() => setStep(1)}>
                {t("Back")}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={keptItems.length === 0 || synthesizeMutation.isPending}
                onClick={() => synthesizeMutation.mutate()}
              >
                {synthesizeMutation.isPending ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <FlaskConical className="size-3.5" />
                )}
                {t("Synthesize {n} case(s) with AI", { n: keptItems.length })}
              </Button>
            </>
          )}

          {step === 3 &&
            (savedOutcome ? (
              <Button type="button" variant="outline" size="sm" onClick={onClose}>
                {t("Done")}
              </Button>
            ) : (
              <>
                <Button type="button" variant="outline" size="sm" onClick={() => setStep(2)}>
                  {t("Back")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={saveMutation.isPending || !synthesized?.cases.length}
                  onClick={() => saveMutation.mutate()}
                >
                  {saveMutation.isPending ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <Check className="size-3.5" />
                  )}
                  {t("Save to Golden Set")}
                </Button>
              </>
            ))}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
