import { describe, expect, test } from "bun:test";
import type { EvalSuiteRow } from "@/lib/api";
import {
  buildDefaultSuiteForm,
  createEvalHref,
  evalKindHref,
  evalSuiteHref,
  formToSuitePayload,
  slugifySuiteId,
  suiteToForm,
  targetDomainHref,
} from "./eval-form";

describe("eval-form helpers", () => {
  test("slugifySuiteId builds valid suite ids per target kind", () => {
    expect(slugifySuiteId("skill", "workflow_design")).toBe("skill-workflow_design");
    expect(slugifySuiteId("workflow", "Artifact GC!")).toBe("wf-artifact-gc");
    expect(slugifySuiteId("agent", "default")).toBe("agent-default");
  });

  test("createEvalHref, evalKindHref, evalSuiteHref and targetDomainHref keep domain links bidirectional", () => {
    expect(createEvalHref({ kind: "skill", ref: "refactor", name: "Refactor" })).toBe(
      "/evals/golden-sets?new=1&kind=skill&ref=refactor&name=Refactor",
    );
    expect(evalKindHref("skill", "refactor")).toBe("/evals/skills?ref=refactor");
    expect(evalKindHref("workflow")).toBe("/evals/workflows");
    expect(evalKindHref("agent", "default")).toBe("/evals/personas?ref=default");
    expect(evalSuiteHref("s1", "agent")).toBe("/evals/personas?suite=s1");
    expect(targetDomainHref("workflow", "artifact-gc")).toBe("/workflows/artifact-gc");
    expect(targetDomainHref("agent", "coder-1")).toBe("/team/coder-1");
    expect(targetDomainHref("skill", "refactor")).toBe("/team/skills");
  });
  test("buildDefaultSuiteForm -> formToSuitePayload produces valid skill and workflow payloads", () => {
    const skillForm = buildDefaultSuiteForm({
      kind: "skill",
      ref: "refactor",
      name: "refactor",
    });
    skillForm.cases[0]!.inputText = "Please extract helper functions from src/a.ts";
    const skillPayload = formToSuitePayload(skillForm) as {
      id: string;
      target: { kind: string; ref: string };
      cases: Array<{ graders: Array<{ type: string; skillName?: string }> }>;
    };
    expect(skillPayload.id).toBe("skill-refactor");
    expect(skillPayload.target).toEqual({ kind: "skill", ref: "refactor" });
    expect(skillPayload.cases[0]!.graders.some((g) => g.type === "skill_activated")).toBe(true);

    const wfForm = buildDefaultSuiteForm({ kind: "workflow", ref: "artifact-gc" });
    wfForm.cases[0]!.inputText = '{"dryRun": true}';
    wfForm.cases[0]!.requiredNodes = "scan, report";
    const wfPayload = formToSuitePayload(wfForm) as {
      cases: Array<{
        input: Record<string, unknown>;
        graders: Array<{ type: string; requiredNodes?: string[] }>;
      }>;
    };
    expect(wfPayload.cases[0]!.input).toEqual({ dryRun: true });
    expect(wfPayload.cases[0]!.graders[0]).toMatchObject({
      type: "workflow_outcome",
      expectedStatus: "success",
      requiredNodes: ["scan", "report"],
    });
  });

  test("suiteToForm preserves advanced graders across round-trip edits", () => {
    const row = {
      id: "front-desk-routing",
      name: "Front Desk Routing",
      description: "Checks routing discipline",
      target: { kind: "agent" as const, ref: "default" },
      defaultTrials: 1,
      budget: { concurrency: 2, maxTotalCostUsd: 0.5 },
      cases: [
        {
          id: "c1",
          name: "Direct answer",
          tags: ["routing"],
          input: "hello",
          graders: [
            { type: "tool_forbidden" as const, toolName: "dispatch" },
            { type: "output_match" as const, regex: "hi|hello" },
          ],
          budget: { maxDurationMs: 60_000, maxToolCalls: 8 },
        },
      ],
      commit: null,
      latestRun: null,
    } as unknown as EvalSuiteRow;

    const form = suiteToForm(row);
    expect(form.cases[0]!.forbiddenTools).toBe("dispatch");
    expect(form.cases[0]!.extraGraders).toEqual([{ type: "output_match", regex: "hi|hello" }]);

    const out = formToSuitePayload(form) as {
      cases: Array<{ graders: Array<Record<string, unknown>> }>;
    };
    expect(out.cases[0]!.graders).toContainEqual({ type: "output_match", regex: "hi|hello" });
    expect(out.cases[0]!.graders).toContainEqual({ type: "tool_forbidden", toolName: "dispatch" });
  });
});
