import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AiJsonAdvisor } from "../../infra/ai-advisor.js";

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const AUTO_EVOLVE_LINE_RE = /^auto_evolve\s*:\s*(true|false)\s*$/im;

export function parseAutoEvolveFlag(content: string): boolean {
  const m = FRONTMATTER_RE.exec(content);
  if (!m?.[1]) return false;
  const line = AUTO_EVOLVE_LINE_RE.exec(m[1]);
  return line?.[1]?.toLowerCase() === "true";
}

export function setAutoEvolveFlag(content: string, enabled: boolean): string {
  const val = enabled ? "true" : "false";
  const m = FRONTMATTER_RE.exec(content);
  if (m?.[1] !== undefined) {
    const fm = m[1];
    const nextFm = AUTO_EVOLVE_LINE_RE.test(fm)
      ? fm.replace(AUTO_EVOLVE_LINE_RE, `auto_evolve: ${val}`)
      : `${fm.trimEnd()}\nauto_evolve: ${val}`;
    const rest = content.slice(m[0].length);
    return `---\n${nextFm}\n---\n${rest}`;
  }
  return `---\nauto_evolve: ${val}\n---\n${content}`;
}

export function sanitizeSkillSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export interface SkillDraftResult {
  readonly skillName: string;
  readonly description: string;
  readonly content: string;
  readonly sampleCases: Array<{
    name: string;
    input: string;
    expectedContains?: string;
  }>;
  readonly analyzedBy: "ai" | "heuristic";
  readonly advisorModel?: string;
}

export async function draftSkillWithAdvisor(
  input: { goal: string; nameHint?: string; autoEvolve?: boolean; useAi?: boolean },
  advisor: AiJsonAdvisor | null,
): Promise<SkillDraftResult> {
  const goal = input.goal.trim();
  const autoEvolve = Boolean(input.autoEvolve);
  const fallbackName = sanitizeSkillSlug(input.nameHint || goal.slice(0, 32)) || "custom-skill";

  if (input.useAi !== false && advisor) {
    const res = await advisor.askJson<{
      skillName?: string;
      description?: string;
      content?: string;
      sampleCases?: Array<{ name?: string; input?: string; expectedContains?: string }>;
    }>({
      systemPrompt: [
        "You are a senior AI agent skill architect (like skill-creator).",
        "Given a user's goal, design a crisp, actionable SKILL.md with YAML frontmatter (name, description, auto_evolve) and 3 concrete evaluation test cases.",
        "Return strict JSON: { skillName, description, content, sampleCases: [{ name, input, expectedContains? }] }.",
        "skillName must be kebab-case ASCII (e.g. weekly-report-writer).",
        "content must be the full SKILL.md markdown including --- frontmatter ---, trigger conditions, step-by-step workflow, output format, and guardrails.",
      ].join("\n"),
      userPrompt: JSON.stringify({
        goal,
        nameHint: input.nameHint ?? null,
        autoEvolve,
      }),
      timeoutMs: 30_000,
    });

    if (res?.data?.content?.trim()) {
      const skillName = sanitizeSkillSlug(res.data.skillName || fallbackName) || fallbackName;
      const description = (res.data.description || goal).trim().slice(0, 180);
      const rawContent = setAutoEvolveFlag(res.data.content.trim(), autoEvolve);
      const sampleCases = (res.data.sampleCases ?? [])
        .filter((c) => c.input?.trim())
        .slice(0, 5)
        .map((c, idx) => ({
          name: (c.name || `Case ${idx + 1}`).trim(),
          input: c.input!.trim(),
          ...(c.expectedContains?.trim() ? { expectedContains: c.expectedContains.trim() } : {}),
        }));
      return {
        skillName,
        description,
        content: rawContent,
        sampleCases:
          sampleCases.length > 0
            ? sampleCases
            : [{ name: "Core scenario", input: `Apply ${skillName} to: ${goal}` }],
        analyzedBy: "ai",
        advisorModel: res.modelId,
      };
    }
  }

  const description = goal.slice(0, 180) || `Skill for ${fallbackName}`;
  const content = [
    "---",
    `name: ${fallbackName}`,
    `description: ${description.replace(/\n+/g, " ")}`,
    `auto_evolve: ${autoEvolve ? "true" : "false"}`,
    "---",
    "",
    `# ${fallbackName}`,
    "",
    "## When to use",
    `- ${description}`,
    "",
    "## Workflow",
    "1. Clarify the input constraints and target output format.",
    "2. Execute the core task step by step with concrete evidence.",
    "3. Verify completeness and formatting before responding.",
    "",
    "## Output requirements",
    "- Structured, actionable, and concise.",
    "",
  ].join("\n");

  return {
    skillName: fallbackName,
    description,
    content,
    sampleCases: [
      { name: "Standard request", input: `Help me with: ${goal}` },
      { name: "Edge case with minimal context", input: `${goal} (minimal input)` },
      { name: "Structured deliverable", input: `Produce a complete deliverable for: ${goal}` },
    ],
    analyzedBy: "heuristic",
  };
}

export function writeSkillToPack(
  packDir: string,
  skillName: string,
  content: string,
): { relPath: string; absPath: string } {
  const slug = sanitizeSkillSlug(skillName);
  if (!slug) throw new Error("Invalid skill name");
  const dir = join(packDir, slug);
  mkdirSync(dir, { recursive: true });
  const absPath = join(dir, "SKILL.md");
  writeFileSync(absPath, content, "utf8");
  return { relPath: `${slug}/SKILL.md`, absPath };
}

export function readPackSkillAutoEvolve(packDir: string, relativePath: string): boolean {
  const abs = join(packDir, relativePath);
  if (!existsSync(abs)) return false;
  try {
    return parseAutoEvolveFlag(readFileSync(abs, "utf8"));
  } catch {
    return false;
  }
}

export interface GitPushResult {
  readonly pushed: boolean;
  readonly changedFiles: string[];
  readonly commitSha: string | null;
  readonly message: string;
}

export function pushGitPack(
  packDir: string,
  opts?: string | { commitMessage?: string; remoteUrl?: string | null; ref?: string | null },
): GitPushResult {
  const commitMessage = typeof opts === "string" ? opts : opts?.commitMessage;
  const remoteUrl = typeof opts === "string" ? null : (opts?.remoteUrl?.trim() ?? null);
  const explicitRef = typeof opts === "string" ? null : (opts?.ref?.trim() ?? null);
  if (!existsSync(join(packDir, ".git"))) {
    throw new Error("Pack directory is not a git repository");
  }
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const statusRes = spawnSync("git", ["status", "--porcelain"], {
    cwd: packDir,
    encoding: "utf8",
    env,
  });
  if (statusRes.status !== 0) {
    throw new Error(statusRes.stderr?.trim() || "git status failed");
  }
  const changedFiles = (statusRes.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (changedFiles.length > 0) {
    const addRes = spawnSync("git", ["add", "-A"], { cwd: packDir, encoding: "utf8", env });
    if (addRes.status !== 0) {
      throw new Error(addRes.stderr?.trim() || "git add failed");
    }
    const msg =
      commitMessage?.trim() || `chore(skills): update skills (${changedFiles.length} file(s))`;
    const commitRes = spawnSync("git", ["commit", "-m", msg], {
      cwd: packDir,
      encoding: "utf8",
      env,
    });
    if (commitRes.status !== 0) {
      throw new Error(commitRes.stderr?.trim() || commitRes.stdout?.trim() || "git commit failed");
    }
  }

  let pushArgs: string[] = ["push"];
  if (remoteUrl) {
    if (remoteUrl.startsWith("-")) {
      throw new Error(`Unsafe git remote URL: ${remoteUrl}`);
    }
    let branch = explicitRef;
    if (!branch) {
      const brRes = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: packDir,
        encoding: "utf8",
        env,
      });
      branch = brRes.status === 0 ? brRes.stdout.trim() : "";
    }
    if (
      branch &&
      !branch.startsWith("-") &&
      /^[A-Za-z0-9._/-]+$/.test(branch) &&
      branch !== "HEAD"
    ) {
      pushArgs = ["push", "--", remoteUrl, `HEAD:${branch}`];
    } else {
      pushArgs = ["push", "--", remoteUrl, "HEAD"];
    }
  }
  const pushRes = spawnSync("git", pushArgs, { cwd: packDir, encoding: "utf8", env });
  if (pushRes.status !== 0) {
    throw new Error(pushRes.stderr?.trim() || pushRes.stdout?.trim() || "git push failed");
  }

  const shaRes = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: packDir,
    encoding: "utf8",
    env,
  });
  const commitSha = shaRes.status === 0 ? shaRes.stdout.trim() : null;
  return {
    pushed: true,
    changedFiles,
    commitSha,
    message:
      changedFiles.length > 0
        ? `Committed and pushed ${changedFiles.length} file(s)`
        : "Pushed existing commits to remote",
  };
}

export interface SkillEvolveJudgment {
  readonly shouldEvolve: boolean;
  readonly reason: string;
  readonly proposedContent?: string;
  readonly advisorModel?: string;
}

export async function evaluateSkillAutoEvolve(
  input: {
    skillName: string;
    skillContent: string;
    runId: string;
    errorSummary?: string | null;
    feedbackNote?: string | null;
    toolErrors?: readonly string[];
  },
  advisor: AiJsonAdvisor | null,
): Promise<SkillEvolveJudgment> {
  if (!advisor) {
    return { shouldEvolve: false, reason: "AI advisor not configured" };
  }
  const res = await advisor.askJson<{
    shouldEvolve?: boolean;
    reason?: string;
    proposedContent?: string;
  }>({
    systemPrompt: [
      "You are a Skill Auto-Evolve reviewer.",
      "A production run used a skill with auto_evolve enabled and hit an error or received negative user feedback.",
      "Decide whether the root cause is a missing/unclear instruction in SKILL.md (shouldEvolve=true) or an unrelated transient/external issue (shouldEvolve=false).",
      "If shouldEvolve=true, return the complete improved SKILL.md preserving its YAML frontmatter (including auto_evolve: true).",
      "Return strict JSON: { shouldEvolve: boolean, reason: string, proposedContent?: string }.",
    ].join("\n"),
    userPrompt: JSON.stringify({
      skillName: input.skillName,
      runId: input.runId,
      errorSummary: input.errorSummary ?? null,
      feedbackNote: input.feedbackNote ?? null,
      toolErrors: input.toolErrors ?? [],
      currentSkillMd: input.skillContent.slice(0, 6000),
    }),
    timeoutMs: 30_000,
  });

  if (!res?.data) {
    return { shouldEvolve: false, reason: "Advisor call failed" };
  }
  if (!res.data.shouldEvolve || !res.data.proposedContent?.trim()) {
    return {
      shouldEvolve: false,
      reason: res.data.reason?.trim() || "No skill change needed",
      advisorModel: res.modelId,
    };
  }
  return {
    shouldEvolve: true,
    reason: res.data.reason?.trim() || "Improved skill instructions based on production failure",
    proposedContent: setAutoEvolveFlag(res.data.proposedContent.trim(), true),
    advisorModel: res.modelId,
  };
}
