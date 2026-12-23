import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiJsonAdvisor } from "../../infra/ai-advisor.js";
import { openDb } from "../../infra/sqlite/db.js";
import { EvalSqliteStore } from "./adapter-sqlite.js";
import { type EvalCase, evalCaseFixtureSchema } from "./domain.js";
import { gradeEvalTrial } from "./graders.js";
import { createEvalService } from "./service.js";
import {
  buildSkillEvalSystemPrompt,
  collectProducedArtifacts,
  resolveSkillSource,
} from "./skill-eval.js";
import { createFsEvalSuiteStore } from "./suite-store.js";
import { judgeWithAdvisor } from "./synthesize.js";

describe("Skill Input->Output & Artifact Evaluation", () => {
  let db: Database;
  let tmpDir: string;
  let suiteDir: string;

  beforeEach(() => {
    db = openDb(":memory:");
    db.exec("PRAGMA foreign_keys = OFF");
    tmpDir = mkdtempSync(join(tmpdir(), "skill-eval-test-"));
    suiteDir = join(tmpDir, "evals");
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("artifact_produced grader validates count, mimePrefix, and filenamePattern", async () => {
    const c: EvalCase = {
      id: "art-1",
      name: "Generate HTML report artifact",
      tags: ["golden"],
      input: "Generate a Q4 KPI report HTML page",
      graders: [
        {
          type: "artifact_produced",
          minCount: 1,
          mimePrefix: "text/html",
          filenamePattern: "report.*\\.html$",
        },
      ],
    };

    const failRes = await gradeEvalTrial(c, {
      input: c.input,
      outputText: "Here is a summary in plain text.",
      status: "completed",
      error: null,
      activeDurationMs: 1200,
      toolCalls: 1,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      costUsd: 0.002,
      skillsActivated: [],
      tools: [],
      artifacts: [],
    });
    expect(failRes.passed).toBe(false);
    expect(failRes.graderResults[0]?.reason).toContain("got 0");

    const passRes = await gradeEvalTrial(c, {
      input: c.input,
      outputText: "Generated artifacts://reports/q4-report.html",
      status: "completed",
      error: null,
      activeDurationMs: 1800,
      toolCalls: 2,
      inputTokens: 120,
      outputTokens: 80,
      cacheReadTokens: 0,
      costUsd: 0.003,
      skillsActivated: [],
      tools: [],
      artifacts: [
        {
          url: "artifacts://reports/q4-report.html",
          filename: "q4-report.html",
          mimeType: "text/html",
          size: 4096,
          textPreview: "<html><body><h1>Q4 KPI</h1></body></html>",
        },
      ],
    });
    expect(passRes.passed).toBe(true);
    expect(passRes.graderResults[0]?.reason).toContain("q4-report.html");
  });

  test("llm_judge receives produced artifact metadata and UTF-8 content previews", async () => {
    let capturedPrompt = "";
    const advisor: AiJsonAdvisor = {
      askJson: async <T>(req: { userPrompt: string }) => {
        capturedPrompt = req.userPrompt;
        return {
          modelId: "test/judge",
          data: { pass: true, score: 5, reason: "HTML artifact contains valid KPI table" } as T,
        };
      },
    };

    const res = await judgeWithAdvisor(advisor, {
      rubric: "Produces an HTML report with a KPI heading",
      input: "Build KPI report",
      outputText: "Saved report artifact",
      artifacts: [
        {
          url: "artifacts://reports/kpi.html",
          filename: "kpi.html",
          mimeType: "text/html",
          size: 512,
          textPreview: "<h1>KPI Dashboard</h1>",
        },
      ],
    });
    expect(res.pass).toBe(true);
    expect(res.score).toBe(5);
    expect(capturedPrompt).toContain("producedArtifacts");
    expect(capturedPrompt).toContain("<h1>KPI Dashboard</h1>");
  });

  test("collectProducedArtifacts reads SQLite artifact rows and attaches UTF-8 textPreview", () => {
    const artDir = join(tmpDir, "artifacts", "reports");
    mkdirSync(artDir, { recursive: true });
    writeFileSync(join(artDir, "summary.md"), "# Summary\nAll checks passed.\n", "utf8");
    const now = Date.now();
    db.query(
      `INSERT INTO artifact (url, folder, filename, size, mime_type, encoding, run_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "artifacts://reports/summary.md",
      "reports",
      "summary.md",
      28,
      "text/markdown",
      "utf8",
      "run-art-1",
      now,
      now,
    );

    const found = collectProducedArtifacts(db, tmpDir, { runId: "run-art-1" });
    expect(found).toHaveLength(1);
    expect(found[0]?.filename).toBe("summary.md");
    expect(found[0]?.textPreview).toContain("All checks passed.");
  });

  test("resolveSkillSource + generateSkillCases + with_skill vs without_skill A/B diff with outputs & artifacts", async () => {
    const skillDir = join(tmpDir, "skill-packs", "builtin", "report-maker");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: report-maker",
        "description: Generates executive Markdown report artifacts from raw metrics",
        "---",
        "# Report Maker",
        "Always save the final report as a `.md` artifact with Executive Summary and Next Actions.",
      ].join("\n"),
      "utf8",
    );

    const resolved = await resolveSkillSource(
      tmpDir,
      [
        {
          id: "builtin",
          name: "Builtin",
          description: "Builtin",
          sourceKind: "builtin",
          sourceUrl: null,
          versionRef: null,
          installedRef: null,
          status: "ready",
          error: null,
          keepSynced: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      "report-maker",
    );
    expect(resolved?.skillName).toBe("report-maker");
    expect(resolved?.content).toContain("Executive Summary");

    const promptWith = buildSkillEvalSystemPrompt({
      skillName: "report-maker",
      skillMode: "with_skill",
      skillContent: resolved?.content,
    });
    const promptWithout = buildSkillEvalSystemPrompt({
      skillName: "report-maker",
      skillMode: "without_skill",
    });
    expect(promptWith).toContain("<skill_specification>");
    expect(promptWithout).not.toContain("<skill_specification>");

    const seenModes: Array<string | undefined> = [];
    let seq = 0;
    const svc = createEvalService({
      db,
      suiteStore: createFsEvalSuiteStore(suiteDir),
      sqliteStore: new EvalSqliteStore(db),
      ulid: () => `sk-${++seq}`,
      skillSourceHooks: {
        getSkillSource: async () => resolved,
      },
      diagnoseHooks: {
        advisor: {
          askJson: async <T>() => ({
            modelId: "mock/advisor",
            data: {
              cases: [
                {
                  id: "q4-metrics",
                  name: "Q4 metrics report",
                  intentGroup: "executive_report",
                  input: "Turn these metrics into an executive report: MRR +18%, Churn 2.1%",
                  rubric:
                    "1) Includes Executive Summary 2) Includes Next Actions 3) Saved as .md artifact",
                  expectsArtifact: true,
                  artifactMimePrefix: "text/markdown",
                },
              ],
            } as T,
          }),
        },
      },
      execution: {
        runAgentCase: async ({ skillMode }) => {
          seenModes.push(skillMode);
          const withSkill = skillMode !== "without_skill";
          return {
            runId: withSkill ? "run-with" : "run-without",
            observation: {
              input: "Turn these metrics into an executive report",
              outputText: withSkill
                ? "Created executive report artifact artifacts://reports/q4.md"
                : "MRR grew 18% and churn is 2.1%.",
              status: "completed",
              error: null,
              activeDurationMs: withSkill ? 1400 : 900,
              toolCalls: withSkill ? 1 : 0,
              inputTokens: 120,
              outputTokens: 60,
              cacheReadTokens: 0,
              costUsd: 0.002,
              skillsActivated: withSkill ? ["report-maker"] : [],
              tools: [],
              artifacts: withSkill
                ? [
                    {
                      url: "artifacts://reports/q4.md",
                      filename: "q4.md",
                      mimeType: "text/markdown",
                      size: 320,
                      textPreview: "# Executive Summary\nMRR +18%\n# Next Actions",
                    },
                  ]
                : [],
            },
          };
        },
        runWorkflowCase: async () => {
          throw new Error("unused");
        },
        graders: {
          judge: async ({ artifacts }) => ({
            pass: Boolean(artifacts && artifacts.length > 0),
            score: artifacts && artifacts.length > 0 ? 5 : 2,
            reason:
              artifacts && artifacts.length > 0
                ? "Artifact satisfies rubric"
                : "Missing required report artifact",
          }),
        },
      },
    });

    // 1. Generate cases from SKILL.md
    const gen = await svc.generateSkillCases({ skillName: "report-maker", count: 3, useAi: true });
    expect(gen.analyzedBy).toBe("ai");
    expect(gen.skillFound).toBe(true);
    expect(gen.cases[0]?.origin).toBe("generated");
    expect(gen.cases[0]?.graders.some((g) => g.type === "artifact_produced")).toBe(true);

    // 2. Save into a Golden Set and run Without-Skill (baseline) vs With-Skill (candidate)
    svc.saveSuite("skill-report-maker", {
      id: "skill-report-maker",
      name: "Report Maker Golden Set",
      datasetKind: "conversation",
      target: { kind: "skill", ref: "report-maker" },
      cases: gen.cases,
    });

    const baseRun = await svc.startEvalRun("skill-report-maker", {
      label: "without-skill",
      skillMode: "without_skill",
      wait: true,
    });
    const candRun = await svc.startEvalRun("skill-report-maker", {
      label: "with-skill",
      skillMode: "with_skill",
      wait: true,
    });

    expect(seenModes).toEqual(["without_skill", "with_skill"]);
    expect(baseRun.skillMode).toBe("without_skill");
    expect(candRun.skillMode).toBe("with_skill");
    expect(baseRun.summary?.passRate).toBe(0);
    expect(candRun.summary?.passRate).toBe(1);

    const candDetail = svc.getEvalRun(candRun.evalRunId);
    expect(candDetail.results[0]?.outputText).toContain("q4.md");
    expect(candDetail.results[0]?.artifacts[0]?.filename).toBe("q4.md");

    const diff = svc.diffRuns(baseRun.evalRunId, candRun.evalRunId);
    expect(diff.improvements).toBe(1);
    expect(diff.regressions).toBe(0);
    expect(diff.cases[0]?.baselineOutputPreview).toContain("MRR grew 18%");
    expect(diff.cases[0]?.candidateOutputPreview).toContain("q4.md");
    expect(diff.cases[0]?.baselineArtifacts).toHaveLength(0);
    expect(diff.cases[0]?.candidateArtifacts[0]?.filename).toBe("q4.md");
  });

  test("evalCaseFixtureSchema accepts projectId and autoApproveHuman (boolean or form answers)", () => {
    const boolParsed = evalCaseFixtureSchema.parse({
      projectId: "demo-repo",
      autoApproveHuman: false,
    });
    expect(boolParsed.projectId).toBe("demo-repo");
    expect(boolParsed.autoApproveHuman).toBe(false);

    const objParsed = evalCaseFixtureSchema.parse({
      projectId: "wiki-sandbox",
      autoApproveHuman: { approved: true, reviewerNote: "LGTM" },
    });
    expect(objParsed.autoApproveHuman).toEqual({ approved: true, reviewerNote: "LGTM" });
  });
});
