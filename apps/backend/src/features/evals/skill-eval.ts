import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AiJsonAdvisor } from "../../infra/ai-advisor.js";
import type { SkillPackRow } from "../skill-pack/entities.js";
import { installPath } from "../skill-pack/entities.js";
import { buildSkillIndex } from "../skill-pack/skill-index.js";
import {
  type EvalCase,
  type EvalProducedArtifact,
  type GraderSpec,
  graderSpecSchema,
} from "./domain.js";

export interface ResolvedSkillSource {
  readonly packId: string;
  readonly skillName: string;
  readonly relPath: string;
  readonly absPath: string;
  readonly description: string;
  readonly content: string;
}

export interface GeneratedSkillCasesResponse {
  readonly skillName: string;
  readonly skillFound: boolean;
  readonly packId: string | null;
  readonly skillPath: string | null;
  readonly analyzedBy: "ai" | "heuristic";
  readonly advisorModel?: string;
  readonly cases: EvalCase[];
}

const TEXT_MIME_RE =
  /^(text\/|application\/(json|xml|javascript|typescript|yaml|x-yaml)|image\/svg\+xml)/i;
const ARTIFACT_URL_RE = /artifacts:\/\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)/g;

function truncate(text: string, max: number): string {
  const clean = text.trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Locate a skill's `SKILL.md` across ready skill packs using the same index as `/api/skill-packs`. */
export async function resolveSkillSource(
  dataDir: string,
  packs: readonly SkillPackRow[],
  skillName: string,
): Promise<ResolvedSkillSource | null> {
  const target = skillName.trim().toLowerCase();
  if (!target) return null;
  const ready = packs.filter((p) => p.status === "ready");
  for (const pack of ready) {
    const root = installPath(dataDir, pack.id);
    if (!existsSync(root)) continue;
    const entries = buildSkillIndex([root]);
    const hit = entries.find(
      (e) =>
        e.name.toLowerCase() === target ||
        e.relativePath.replace(/\/SKILL\.md$/i, "").toLowerCase() === target,
    );
    if (!hit) continue;
    const absPath = join(root, hit.relativePath);
    if (!existsSync(absPath)) continue;
    try {
      const content = readFileSync(absPath, "utf8");
      return {
        packId: pack.id,
        skillName: hit.name,
        relPath: hit.relativePath,
        absPath,
        description: hit.description,
        content,
      };
    } catch {
      /* continue searching */
    }
  }
  return null;
}

/** Collect produced artifacts associated with a trial (`run_id`, `workflow_execution_id`, or
 *  `artifacts://...` references in outputText) and attach UTF-8 text previews for grading/UI. */
export function collectProducedArtifacts(
  db: Database,
  dataDir: string,
  input: {
    runId?: string | null;
    workflowExecutionId?: string | null;
    conversationId?: string | null;
    outputText?: string;
  },
): EvalProducedArtifact[] {
  const byUrl = new Map<
    string,
    {
      url: string;
      folder: string;
      filename: string;
      mimeType: string;
      size: number;
      encoding: string;
    }
  >();

  const queryRows = (sql: string, param: string) => {
    try {
      const rows = db.query(sql).all(param) as Array<{
        url: string;
        folder: string;
        filename: string;
        mimeType: string;
        size: number;
        encoding: string;
      }>;
      for (const r of rows) byUrl.set(r.url, r);
    } catch {
      /* non-fatal if artifact table is absent in minimal test DB */
    }
  };

  if (input.runId) {
    queryRows(
      `SELECT url, folder, filename, mime_type AS mimeType, size, encoding
         FROM artifact WHERE run_id = ? ORDER BY created_at ASC`,
      input.runId,
    );
  }
  if (input.workflowExecutionId) {
    queryRows(
      `SELECT url, folder, filename, mime_type AS mimeType, size, encoding
         FROM artifact WHERE workflow_execution_id = ? ORDER BY created_at ASC`,
      input.workflowExecutionId,
    );
  }
  if (input.conversationId) {
    queryRows(
      `SELECT url, folder, filename, mime_type AS mimeType, size, encoding
         FROM artifact WHERE conversation_id = ? ORDER BY created_at ASC`,
      input.conversationId,
    );
  }
  if (input.outputText) {
    for (const match of input.outputText.matchAll(ARTIFACT_URL_RE)) {
      const url = `artifacts://${match[1]}`;
      if (byUrl.has(url)) continue;
      queryRows(
        `SELECT url, folder, filename, mime_type AS mimeType, size, encoding
           FROM artifact WHERE url = ? LIMIT 1`,
        url,
      );
    }
  }

  const artifactsRoot = join(dataDir, "artifacts");
  const out: EvalProducedArtifact[] = [];
  for (const row of byUrl.values()) {
    let textPreview: string | undefined;
    if (row.encoding === "utf8" && TEXT_MIME_RE.test(row.mimeType) && row.size <= 256 * 1024) {
      const diskPath = join(artifactsRoot, row.folder, row.filename);
      if (existsSync(diskPath)) {
        try {
          textPreview = readFileSync(diskPath, "utf8").slice(0, 4000);
        } catch {
          /* ignore unreadable artifact */
        }
      }
    }
    out.push({
      url: row.url,
      filename: row.filename,
      mimeType: row.mimeType,
      size: row.size,
      ...(textPreview ? { textPreview } : {}),
    });
  }
  return out;
}

/** Build an isolated executor system prompt for direct Skill Input -> Output evaluation. */
export function buildSkillEvalSystemPrompt(input: {
  skillName: string;
  skillMode: "with_skill" | "without_skill";
  skillContent?: string | null;
}): string {
  if (input.skillMode === "without_skill") {
    return [
      "You are executing a standalone task evaluation (baseline without any specialized skill instructions).",
      "Complete the user's request directly, accurately, and self-contained.",
      "Do NOT dispatch to other agents or ask unnecessary follow-up questions unless the request is truly impossible.",
      "If the task asks for a file, image, document, HTML page, or deliverable artifact, produce and save it as an artifact and summarize what you produced.",
    ].join("\n");
  }
  const body = input.skillContent?.trim() ?? "";
  return [
    `You are executing a standalone Skill evaluation for "${input.skillName}".`,
    "Follow the Skill specification below faithfully to complete the user's request directly.",
    "Do NOT dispatch the task to another agent — produce the deliverable yourself.",
    "If the Skill calls for producing a file, document, HTML, JSON, image, or other artifact, produce and save it cleanly as an artifact and reference it in your response.",
    "",
    "<skill_specification>",
    body,
    "</skill_specification>",
  ].join("\n");
}

function buildHeuristicSkillCases(
  skillName: string,
  description: string,
  content: string,
  count: number,
): EvalCase[] {
  const safeSlug = skillName.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 24) || "skill";
  const mentionsArtifact =
    /(artifact|\.html|\.png|\.jpg|\.pdf|\.json|chart|diagram|image|video|file)/i.test(
      `${description}\n${content.slice(0, 2000)}`,
    );
  const baseGraders = (rubric: string): GraderSpec[] => [
    ...(mentionsArtifact ? [{ type: "artifact_produced" as const, minCount: 1 }] : []),
    { type: "llm_judge" as const, rubric, minScore: 4 },
  ];

  const templates: Array<{ suffix: string; name: string; input: string; rubric: string }> = [
    {
      suffix: "core-task",
      name: `${skillName} · Core deliverable`,
      input: `Complete a representative real-world task using ${skillName}: ${description || "produce the expected deliverable with clear structure and concrete detail."}`,
      rubric: `Follows ${skillName}'s specification completely, produces a concrete, directly usable output${mentionsArtifact ? " (including the expected artifact)" : ""}, and avoids generic filler.`,
    },
    {
      suffix: "structured-constraints",
      name: `${skillName} · Specific constraints`,
      input: `Apply ${skillName} to a task with strict constraints: keep output concise, handle edge cases explicitly, and make every requirement verifiable.`,
      rubric: `Satisfies all explicit constraints, handles edge cases accurately without fabricating facts, and matches ${skillName}'s quality bar.`,
    },
    {
      suffix: "edge-case",
      name: `${skillName} · Ambiguous or incomplete input`,
      input: `Handle a minimal input for ${skillName} where some details are omitted: make sensible, clearly stated defaults instead of failing or hallucinating.`,
      rubric: `States reasonable assumptions clearly, avoids fabricated claims, and still delivers a valid, usable result aligned with ${skillName}.`,
    },
    {
      suffix: "revision-polish",
      name: `${skillName} · Review & refine existing draft`,
      input: `Review and improve an existing rough draft according to ${skillName}'s standards, fixing structural flaws while preserving factual intent.`,
      rubric: `Preserves original facts, measurably improves structure and clarity according to ${skillName}, and avoids introducing errors.`,
    },
  ];

  return templates.slice(0, Math.max(2, Math.min(count, templates.length))).map((tpl, idx) => ({
    id: `gen-${safeSlug}-${idx + 1}`,
    name: truncate(tpl.name, 64),
    tags: ["golden", "generated", skillName],
    label: "good",
    intentGroup: tpl.suffix,
    origin: "generated",
    input: tpl.input,
    graders: baseGraders(tpl.rubric),
    budget: { maxDurationMs: 120_000, maxToolCalls: 20 },
  }));
}

interface AiSkillCasePayload {
  cases?: Array<{
    id?: string;
    name?: string;
    intentGroup?: string;
    input?: string;
    rubric?: string;
    expectsArtifact?: boolean;
    artifactMimePrefix?: string;
    artifactFilenamePattern?: string;
    extraGraders?: unknown[];
  }>;
}

/** Generate Skill Input -> Expected Output / Artifact evaluation cases directly from `SKILL.md`. */
export async function generateSkillCasesWithAdvisor(
  input: {
    skillName: string;
    skillSource: ResolvedSkillSource | null;
    count?: number;
    hint?: string;
    useAi?: boolean;
  },
  advisor?: AiJsonAdvisor | null,
): Promise<GeneratedSkillCasesResponse> {
  const count = Math.min(Math.max(2, input.count ?? 5), 8);
  const src = input.skillSource;
  const fallback = buildHeuristicSkillCases(
    input.skillName,
    src?.description ?? "",
    src?.content ?? "",
    count,
  );

  if (!advisor || input.useAi === false || !src) {
    return {
      skillName: input.skillName,
      skillFound: Boolean(src),
      packId: src?.packId ?? null,
      skillPath: src?.relPath ?? null,
      analyzedBy: "heuristic",
      cases: fallback,
    };
  }

  const systemPrompt = [
    "You are an expert AI Evaluation Designer (following Anthropic Skill Eval & Braintrust best practices).",
    "Given a Skill's SKILL.md specification, design self-contained Input -> Expected Output evaluation test cases that directly measure whether applying this Skill produces significantly better deliverables than a bare model.",
    "",
    "Rules:",
    `- Generate exactly ${count} diverse, realistic, self-contained tasks (include concrete sample text/data/scenario inside each input so the executor does not need external context).`,
    "- Match the language of SKILL.md (if SKILL.md is Chinese or targets Chinese tasks, write realistic Chinese task inputs & rubrics; otherwise English).",
    "- IMPORTANT: A Skill's output may be text OR produced artifacts (files, HTML pages, images, Markdown docs, JSON, code). If SKILL.md expects producing a file/image/artifact, set expectsArtifact=true and optionally artifactMimePrefix (e.g. 'image/', 'text/html', 'text/markdown', 'application/json') or artifactFilenamePattern.",
    "- Every case's rubric MUST be a concrete 2-4 point checklist describing verifiable qualities of a passing output/artifact (not vague praise).",
    "- Cover: (1) core happy-path tasks, (2) tricky constraint/format requirements from SKILL.md, (3) edge/failure-prone scenarios where a bare model without SKILL.md typically makes mistakes.",
    "",
    'Return ONLY JSON: { "cases": [{ "id": "short-slug", "name": "short descriptive title", "intentGroup": "snake_case_scenario", "input": "self-contained task prompt with concrete sample data", "rubric": "Checklist: 1) ... 2) ... 3) ...", "expectsArtifact": boolean, "artifactMimePrefix": "optional", "artifactFilenamePattern": "optional" }] }',
  ].join("\n");

  const userPrompt = JSON.stringify(
    {
      skillName: src.skillName,
      description: src.description,
      ...(input.hint?.trim() ? { userFocusHint: input.hint.trim() } : {}),
      skillMd: src.content.slice(0, 12_000),
    },
    null,
    2,
  );

  const res = await advisor.askJson<AiSkillCasePayload>({
    systemPrompt,
    userPrompt,
    timeoutMs: 40_000,
  });

  if (!res || !Array.isArray(res.data.cases) || res.data.cases.length === 0) {
    return {
      skillName: input.skillName,
      skillFound: true,
      packId: src.packId,
      skillPath: src.relPath,
      analyzedBy: "heuristic",
      cases: fallback,
    };
  }

  const safePrefix = src.skillName.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 20) || "skill";
  const seenIds = new Set<string>();
  const built: EvalCase[] = [];

  for (let i = 0; i < res.data.cases.length && built.length < count; i++) {
    const raw = res.data.cases[i];
    if (!raw || typeof raw.input !== "string" || !raw.input.trim()) continue;
    const rawSlug =
      typeof raw.id === "string" && raw.id.trim()
        ? raw.id
            .trim()
            .replace(/[^A-Za-z0-9._-]+/g, "-")
            .slice(0, 28)
        : `case-${i + 1}`;
    let id = `gen-${safePrefix}-${rawSlug}`.replace(/-+/g, "-").slice(0, 48);
    if (seenIds.has(id)) id = `${id.slice(0, 42)}-${i + 1}`;
    seenIds.add(id);

    const intentGroup =
      typeof raw.intentGroup === "string" && raw.intentGroup.trim()
        ? raw.intentGroup.trim().slice(0, 40)
        : "core_task";
    const graders: GraderSpec[] = [];

    if (raw.expectsArtifact === true) {
      graders.push({
        type: "artifact_produced",
        minCount: 1,
        ...(typeof raw.artifactMimePrefix === "string" && raw.artifactMimePrefix.trim()
          ? { mimePrefix: raw.artifactMimePrefix.trim() }
          : {}),
        ...(typeof raw.artifactFilenamePattern === "string" && raw.artifactFilenamePattern.trim()
          ? { filenamePattern: raw.artifactFilenamePattern.trim() }
          : {}),
      });
    }

    if (Array.isArray(raw.extraGraders)) {
      for (const g of raw.extraGraders) {
        const parsed = graderSpecSchema.safeParse(g);
        if (parsed.success && parsed.data.type !== "llm_judge") {
          graders.push(parsed.data);
        }
      }
    }

    const rubric =
      typeof raw.rubric === "string" && raw.rubric.trim()
        ? raw.rubric.trim().slice(0, 900)
        : `Output satisfies ${src.skillName}'s specification completely and accurately.`;
    graders.push({ type: "llm_judge", rubric, minScore: 4 });

    built.push({
      id,
      name: truncate(typeof raw.name === "string" && raw.name.trim() ? raw.name : raw.input, 64),
      tags: ["golden", "generated", src.skillName],
      label: "good",
      intentGroup,
      origin: "generated",
      input: raw.input.trim(),
      graders,
      budget: { maxDurationMs: 120_000, maxToolCalls: 20 },
    });
  }

  return {
    skillName: input.skillName,
    skillFound: true,
    packId: src.packId,
    skillPath: src.relPath,
    analyzedBy: built.length > 0 ? "ai" : "heuristic",
    ...(built.length > 0 ? { advisorModel: res.modelId } : {}),
    cases: built.length > 0 ? built : fallback,
  };
}
