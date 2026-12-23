import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  draftSkillWithAdvisor,
  evaluateSkillAutoEvolve,
  parseAutoEvolveFlag,
  pushGitPack,
  setAutoEvolveFlag,
  writeSkillToPack,
} from "./creator.js";

describe("Skill Creator, Git Push, and Auto-Evolve", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "oma-skill-creator-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("parseAutoEvolveFlag and setAutoEvolveFlag toggle YAML frontmatter cleanly", () => {
    const base = "---\nname: demo\ndescription: test\n---\n# Body\n";
    expect(parseAutoEvolveFlag(base)).toBe(false);
    const enabled = setAutoEvolveFlag(base, true);
    expect(parseAutoEvolveFlag(enabled)).toBe(true);
    expect(enabled).toContain("auto_evolve: true");
    const disabled = setAutoEvolveFlag(enabled, false);
    expect(parseAutoEvolveFlag(disabled)).toBe(false);
    expect(disabled).toContain("auto_evolve: false");
  });

  test("draftSkillWithAdvisor produces valid SKILL.md + sample cases (heuristic fallback)", async () => {
    const draft = await draftSkillWithAdvisor(
      {
        goal: "Write concise weekly engineering summaries",
        nameHint: "weekly-summary",
        autoEvolve: true,
        useAi: false,
      },
      null,
    );
    expect(draft.skillName).toBe("weekly-summary");
    expect(draft.analyzedBy).toBe("heuristic");
    expect(parseAutoEvolveFlag(draft.content)).toBe(true);
    expect(draft.sampleCases.length).toBeGreaterThanOrEqual(3);
  });

  test("writeSkillToPack + pushGitPack commits and pushes to bare remote", () => {
    const bareDir = join(tmpDir, "remote.git");
    const cloneDir = join(tmpDir, "pack");
    mkdirSync(bareDir, { recursive: true });
    expect(spawnSync("git", ["init", "--bare", bareDir]).status).toBe(0);
    expect(spawnSync("git", ["clone", bareDir, cloneDir]).status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: cloneDir });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: cloneDir });

    const written = writeSkillToPack(
      cloneDir,
      "my-skill",
      "---\nname: my-skill\ndescription: hi\n---\n# Hi\n",
    );
    expect(written.relPath).toBe("my-skill/SKILL.md");
    expect(readFileSync(written.absPath, "utf8")).toContain("# Hi");

    const pushed = pushGitPack(cloneDir, "feat: add my-skill");
    expect(pushed.pushed).toBe(true);
    expect(pushed.changedFiles.length).toBe(1);
    expect(pushed.commitSha).toBeTruthy();
  });

  test("evaluateSkillAutoEvolve returns proposedContent when advisor recommends evolution", async () => {
    const fakeAdvisor = {
      askJson: async <T>() => ({
        modelId: "fake/judge",
        data: {
          shouldEvolve: true,
          reason: "Add explicit fallback for empty repo",
          proposedContent: "---\nname: demo\ndescription: test\n---\n# Improved\n",
        } as T,
      }),
    };
    const res = await evaluateSkillAutoEvolve(
      {
        skillName: "demo",
        skillContent: "---\nname: demo\nauto_evolve: true\n---\n# Old\n",
        runId: "run-1",
        feedbackNote: "Crashed on empty repo",
      },
      fakeAdvisor,
    );
    expect(res.shouldEvolve).toBe(true);
    expect(res.proposedContent).toContain("# Improved");
    expect(parseAutoEvolveFlag(res.proposedContent ?? "")).toBe(true);
  });
});
