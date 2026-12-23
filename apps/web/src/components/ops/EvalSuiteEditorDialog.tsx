"use client";

import { useQuery } from "@tanstack/react-query";
import { Check, Code2, History, ListChecks, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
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
import { useAgentList } from "@/features/agents/hooks";
import {
  createEmptyCaseForm,
  type EvalCaseForm,
  type EvalSuiteForm,
  type EvalTargetKind,
  formToSuitePayload,
  slugifySuiteId,
  suiteToForm,
} from "@/features/ops/eval-form";
import { evalSuiteDetailQuery } from "@/features/ops/eval-queries";
import { workflowListQuery } from "@/features/workflow/queries";
import type { EvalSuiteRow } from "@/lib/api";
import { t } from "@/lib/i18n";

const KIND_LABELS: Record<EvalTargetKind, string> = {
  agent: "Member",
  skill: "Skill",
  workflow: "Workflow",
};

export function EvalSuiteEditorDialog({
  open,
  isNew,
  suiteId,
  initialForm,
  saving,
  reverting,
  onClose,
  onSave,
  onRevert,
}: {
  open: boolean;
  isNew: boolean;
  suiteId: string | null;
  initialForm: EvalSuiteForm | null;
  saving: boolean;
  reverting: boolean;
  onClose: () => void;
  onSave: (input: { suiteId: string; payload: Record<string, unknown>; summary: string }) => void;
  onRevert: (input: { suiteId: string; commit: string }) => void;
}) {
  const [form, setForm] = useState<EvalSuiteForm | null>(initialForm);
  const [mode, setMode] = useState<"form" | "json">("form");
  const [jsonText, setJsonText] = useState("");
  const [commitMsg, setCommitMsg] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);

  const { data: agents = [] } = useAgentList();
  const workflowsQuery = useQuery({ ...workflowListQuery(), enabled: open });
  const workflows = workflowsQuery.data?.definitions ?? [];
  const detailQuery = useQuery({
    ...evalSuiteDetailQuery(suiteId ?? ""),
    enabled: open && !isNew && Boolean(suiteId),
  });

  useEffect(() => {
    if (!open || !initialForm) return;
    setForm(initialForm);
    setMode("form");
    setErrorText(null);
    setCommitMsg(isNew ? "Create eval suite" : `Update ${initialForm.id}`);
    try {
      setJsonText(JSON.stringify(formToSuitePayload(initialForm), null, 2));
    } catch {
      setJsonText(JSON.stringify(initialForm, null, 2));
    }
  }, [open, isNew, initialForm]);

  if (!form) return null;

  function updateForm(patch: Partial<EvalSuiteForm>) {
    setForm((prev) => (prev ? { ...prev, ...patch } : prev));
    setErrorText(null);
  }

  function handleTargetKindChange(kind: EvalTargetKind) {
    setForm((prev) => {
      if (!prev) return prev;
      const nextRef =
        kind === "agent"
          ? (agents[0]?.id ?? "")
          : kind === "workflow"
            ? (workflows[0]?.workflowId ?? "")
            : "";
      const nextId = isNew && nextRef ? slugifySuiteId(kind, nextRef) : prev.id;
      return {
        ...prev,
        targetKind: kind,
        targetRef: nextRef,
        id: nextId,
        cases: prev.cases.map((c) => ({
          ...c,
          requireTargetSkill: kind === "skill",
          expectedWorkflowStatus: kind === "workflow" ? "success" : "any",
        })),
      };
    });
    setErrorText(null);
  }

  function handleTargetRefChange(ref: string, displayName?: string) {
    setForm((prev) => {
      if (!prev) return prev;
      const autoId = isNew && ref.trim() ? slugifySuiteId(prev.targetKind, ref) : prev.id;
      const autoName =
        isNew && (!prev.name.trim() || prev.name.endsWith(" regression")) && (displayName || ref)
          ? `${displayName || ref} regression`
          : prev.name;
      return { ...prev, targetRef: ref, id: autoId, name: autoName };
    });
    setErrorText(null);
  }

  function updateCase(index: number, patch: Partial<EvalCaseForm>) {
    setForm((prev) => {
      if (!prev) return prev;
      const next = prev.cases.map((c, i) => (i === index ? { ...c, ...patch } : c));
      return { ...prev, cases: next };
    });
    setErrorText(null);
  }

  function addCase() {
    setForm((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        cases: [...prev.cases, createEmptyCaseForm(prev.targetKind, prev.cases.length)],
      };
    });
  }

  function removeCase(index: number) {
    setForm((prev) => {
      if (!prev || prev.cases.length <= 1) return prev;
      return { ...prev, cases: prev.cases.filter((_, i) => i !== index) };
    });
  }

  function switchMode(next: "form" | "json") {
    if (next === mode || !form) return;
    setErrorText(null);
    if (next === "json") {
      try {
        setJsonText(JSON.stringify(formToSuitePayload(form), null, 2));
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : t("Invalid suite JSON"));
        return;
      }
      setMode("json");
      return;
    }
    try {
      const parsed = JSON.parse(jsonText) as EvalSuiteRow;
      setForm(suiteToForm(parsed));
      setMode("form");
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : t("Invalid suite JSON"));
    }
  }

  function handleSave() {
    if (!form) return;
    setErrorText(null);
    try {
      const payload =
        mode === "json"
          ? (JSON.parse(jsonText) as Record<string, unknown>)
          : formToSuitePayload(form);
      const targetId = isNew ? String(payload.id ?? form.id).trim() : (suiteId ?? form.id).trim();
      if (!targetId) {
        setErrorText(t("Suite ID is required"));
        return;
      }
      onSave({ suiteId: targetId, payload, summary: commitMsg.trim() });
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : t("Invalid suite JSON"));
    }
  }

  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent
        side="right"
        className="flex w-[min(860px,94vw)] max-w-none flex-col overflow-hidden p-0"
      >
        <SheetHeader className="border-b border-(--hairline) pr-12">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <SheetTitle className="text-base">
                {isNew ? t("New eval suite") : `${t("Edit")} · ${suiteId}`}
              </SheetTitle>
              <SheetDescription>
                {t(
                  "Pick what to test, add a few example prompts and checks, then run regression anytime.",
                )}
              </SheetDescription>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => switchMode(mode === "form" ? "json" : "form")}
            >
              {mode === "form" ? (
                <Code2 className="size-3.5" />
              ) : (
                <ListChecks className="size-3.5" />
              )}
              {mode === "form" ? t("Advanced JSON") : t("Visual form")}
            </Button>
          </div>
        </SheetHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {errorText && (
            <p
              role="alert"
              className="rounded-[8px] border border-(--err)/30 bg-(--err)/10 px-3 py-2 text-xs text-(--err)"
            >
              {errorText}
            </p>
          )}

          {mode === "form" ? (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label>{t("Target type")}</Label>
                  <Select
                    value={form.targetKind}
                    onValueChange={(v) => {
                      if (v === "agent" || v === "skill" || v === "workflow") {
                        handleTargetKindChange(v);
                      }
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={t("Target type")}>
                      <SelectValue
                        render={(v) => t(KIND_LABELS[v as EvalTargetKind] ?? "Member")}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="agent">{t("Member")}</SelectItem>
                      <SelectItem value="skill">{t("Skill")}</SelectItem>
                      <SelectItem value="workflow">{t("Workflow")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div>
                  <Label>{t("Target")}</Label>
                  {form.targetKind === "agent" && agents.length > 0 ? (
                    <Select
                      value={form.targetRef}
                      onValueChange={(v) => {
                        if (!v) return;
                        const found = agents.find((a) => a.id === v);
                        handleTargetRefChange(v, found?.name);
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={t("Target")}>
                        <SelectValue
                          render={(v) => {
                            const found = agents.find((a) => a.id === v);
                            return found ? `${found.name} (${found.id})` : v || t("Select target");
                          }}
                        />
                      </SelectTrigger>
                      <SelectContent>
                        {agents.map((a) => (
                          <SelectItem key={a.id} value={a.id}>
                            {a.name} ({a.id})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : form.targetKind === "workflow" && workflows.length > 0 ? (
                    <Select
                      value={form.targetRef}
                      onValueChange={(v) => {
                        if (!v) return;
                        const found = workflows.find((w) => w.workflowId === v);
                        handleTargetRefChange(v, found?.name);
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={t("Target")}>
                        <SelectValue
                          render={(v) => {
                            const found = workflows.find((w) => w.workflowId === v);
                            return found
                              ? `${found.name} (${found.workflowId})`
                              : v || t("Select target");
                          }}
                        />
                      </SelectTrigger>
                      <SelectContent>
                        {workflows.map((w) => (
                          <SelectItem key={w.workflowId} value={w.workflowId}>
                            {w.name} ({w.workflowId})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <Input
                      value={form.targetRef}
                      onChange={(e) => handleTargetRefChange(e.target.value)}
                      placeholder={
                        form.targetKind === "skill"
                          ? "e.g. refactor, workflow_design"
                          : form.targetKind === "workflow"
                            ? "workflow-id"
                            : "agent-id"
                      }
                    />
                  )}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label>{t("Suite name")}</Label>
                  <Input
                    value={form.name}
                    onChange={(e) => updateForm({ name: e.target.value })}
                    placeholder="e.g. Front desk routing regression"
                  />
                </div>
                <div>
                  <Label>{t("Suite ID")}</Label>
                  <Input
                    value={form.id}
                    disabled={!isNew}
                    onChange={(e) => updateForm({ id: e.target.value })}
                    placeholder="my-skill-eval"
                  />
                </div>
              </div>

              <div className="space-y-3 border-t border-(--hairline) pt-3">
                <div className="flex items-center justify-between">
                  <Label>{t("Test cases ({count})", { count: form.cases.length })}</Label>
                  <Button type="button" size="sm" variant="outline" onClick={addCase}>
                    <Plus className="size-3.5" />
                    {t("Add case")}
                  </Button>
                </div>

                {form.cases.map((c, idx) => (
                  <div
                    key={`${c.id}-${idx}`}
                    className="space-y-2.5 rounded-[12px] border border-(--hairline) bg-(--canvas-soft)/40 p-3.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[10px] uppercase text-(--faint)">
                        #{idx + 1} · {c.id}
                      </span>
                      {form.cases.length > 1 && (
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          title={t("Delete")}
                          onClick={() => removeCase(idx)}
                        >
                          <Trash2 className="size-3.5 text-(--err)" />
                        </Button>
                      )}
                    </div>

                    <div>
                      <Label className="text-[11px]">{t("Case title")}</Label>
                      <Input
                        value={c.name}
                        onChange={(e) => updateCase(idx, { name: e.target.value })}
                        placeholder={t("What scenario is this checking?")}
                      />
                    </div>

                    <div>
                      <Label className="text-[11px]">
                        {form.targetKind === "workflow"
                          ? t("Workflow input (JSON)")
                          : t("Input message")}
                      </Label>
                      <Textarea
                        rows={2}
                        className={form.targetKind === "workflow" ? "font-mono text-xs" : ""}
                        value={c.inputText}
                        onChange={(e) => updateCase(idx, { inputText: e.target.value })}
                        placeholder={
                          form.targetKind === "workflow"
                            ? '{"dryRun": true}'
                            : t("What the user says to trigger this behavior…")
                        }
                      />
                    </div>

                    {form.targetKind === "skill" && (
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant={c.requireTargetSkill ? "default" : "outline"}
                          onClick={() =>
                            updateCase(idx, { requireTargetSkill: !c.requireTargetSkill })
                          }
                        >
                          {c.requireTargetSkill && <Check className="size-3.5" />}
                          {t("Must activate target skill")}
                        </Button>
                      </div>
                    )}

                    {form.targetKind === "workflow" && (
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        <div>
                          <Label className="text-[11px]">{t("Expected status")}</Label>
                          <Select
                            value={c.expectedWorkflowStatus}
                            onValueChange={(v) => {
                              if (
                                v === "success" ||
                                v === "failure" ||
                                v === "waiting_human" ||
                                v === "any"
                              ) {
                                updateCase(idx, { expectedWorkflowStatus: v });
                              }
                            }}
                          >
                            <SelectTrigger size="sm" aria-label={t("Expected status")}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="success">success</SelectItem>
                              <SelectItem value="waiting_human">waiting_human</SelectItem>
                              <SelectItem value="failure">failure</SelectItem>
                              <SelectItem value="any">{t("Any")}</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div>
                          <Label className="text-[11px]">
                            {t("Required nodes (comma-separated)")}
                          </Label>
                          <Input
                            value={c.requiredNodes}
                            onChange={(e) => updateCase(idx, { requiredNodes: e.target.value })}
                            placeholder="scan, report"
                          />
                        </div>
                      </div>
                    )}

                    <div className="grid gap-2.5 sm:grid-cols-2">
                      <div>
                        <Label className="text-[11px]">{t("Must call tools (optional)")}</Label>
                        <Input
                          value={c.requiredTools}
                          onChange={(e) => updateCase(idx, { requiredTools: e.target.value })}
                          placeholder="dispatch, ask_question"
                        />
                      </div>
                      <div>
                        <Label className="text-[11px]">{t("Forbidden tools (optional)")}</Label>
                        <Input
                          value={c.forbiddenTools}
                          onChange={(e) => updateCase(idx, { forbiddenTools: e.target.value })}
                          placeholder="dispatch"
                        />
                      </div>
                    </div>

                    <div className="grid gap-2.5 sm:grid-cols-2">
                      <div>
                        <Label className="text-[11px]">{t("Output must contain (optional)")}</Label>
                        <Input
                          value={c.mustContain}
                          onChange={(e) => updateCase(idx, { mustContain: e.target.value })}
                          placeholder="keyword1, keyword2"
                        />
                      </div>
                      <div>
                        <Label className="text-[11px]">
                          {t("Output must not contain (optional)")}
                        </Label>
                        <Input
                          value={c.mustNotContain}
                          onChange={(e) => updateCase(idx, { mustNotContain: e.target.value })}
                          placeholder="Internal server error"
                        />
                      </div>
                    </div>

                    {form.targetKind !== "workflow" && (
                      <div>
                        <Label className="text-[11px]">
                          {t("Simulated user replies to ask_question (optional, one per line)")}
                        </Label>
                        <Textarea
                          rows={2}
                          value={c.mockAnswersText}
                          onChange={(e) => updateCase(idx, { mockAnswersText: e.target.value })}
                          placeholder={t(
                            "One scripted reply per ask round to test multi-turn clarify -> dispatch…",
                          )}
                        />
                      </div>
                    )}

                    <div>
                      <Label className="text-[11px]">{t("LLM Judge rubric (optional)")}</Label>
                      <Textarea
                        rows={2}
                        value={c.judgeRubric}
                        onChange={(e) => updateCase(idx, { judgeRubric: e.target.value })}
                        placeholder={t(
                          "Describe what a passing response must do or avoid (scored 1-5, pass >= 4)…",
                        )}
                      />
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div>
                        <Label className="text-[11px]">{t("Isolated project ID (optional)")}</Label>
                        <Input
                          value={c.fixtureProjectId ?? ""}
                          onChange={(e) => updateCase(idx, { fixtureProjectId: e.target.value })}
                          placeholder={t("e.g. demo-repo (runs in isolated worktree)")}
                          className="font-mono text-xs"
                        />
                      </div>
                      {form.targetKind === "workflow" && (
                        <div className="flex items-end">
                          <Button
                            type="button"
                            size="sm"
                            variant={c.autoApproveHuman === false ? "outline" : "secondary"}
                            className="w-full"
                            onClick={() =>
                              updateCase(idx, {
                                autoApproveHuman: c.autoApproveHuman === false,
                              })
                            }
                          >
                            {c.autoApproveHuman === false
                              ? t("Pause at human approval gates")
                              : t("Auto-approve human gates")}
                          </Button>
                        </div>
                      )}
                    </div>

                    {c.extraGraders.length > 0 && (
                      <p className="font-mono text-[10px] text-(--mute)">
                        {t("+{count} advanced grader(s) preserved (edit in JSON mode)", {
                          count: c.extraGraders.length,
                        })}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div>
              <Label>{t("Suite definition JSON")}</Label>
              <Textarea
                rows={16}
                className="font-mono text-xs"
                value={jsonText}
                onChange={(e) => setJsonText(e.target.value)}
              />
            </div>
          )}

          <div>
            <Label>{t("Commit summary")}</Label>
            <Input value={commitMsg} onChange={(e) => setCommitMsg(e.target.value)} />
          </div>

          {!isNew && detailQuery.data && detailQuery.data.history.length > 0 && suiteId && (
            <div className="space-y-1.5 rounded-[10px] border border-(--hairline) p-3">
              <div className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-kicker text-(--faint)">
                <History className="size-3.5" />
                {t("Git history")}
              </div>
              {detailQuery.data.history.slice(0, 6).map((h) => (
                <div
                  key={h.commit}
                  className="flex items-center justify-between gap-2 font-mono text-[11px]"
                >
                  <span className="truncate text-(--mute)">
                    {h.commit.slice(0, 7)} · {h.summary}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-[10px]"
                    disabled={reverting}
                    onClick={() => onRevert({ suiteId, commit: h.commit })}
                  >
                    {t("Revert")}
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>

        <SheetFooter className="flex-row items-center justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t("Cancel")}
          </Button>
          <Button disabled={saving} onClick={handleSave}>
            {t("Save suite")}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
