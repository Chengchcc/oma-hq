import { createHash } from "node:crypto";
import { type Dirent, existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, posix, relative, resolve, sep } from "node:path";
import type { Message } from "@chengchenccc/message";
import { buildSkillIndex, type SkillIndexEntry } from "../skill-pack/skill-index.js";

/** ERA (Evaluation Reasoning Analysis) telemetry spans (ADR 0087).
 *
 *  A span is a wire shape and a view, never a stored entity (ADR 0085 D1
 *  still holds: no trace/span tables). Facts that can only be known while a
 *  run is live (the persona and skill versions, the skill trigger, load ok,
 *  and skill subfiles read) are written once as plain `agent_run_event` rows
 *  (`span_meta`, `skill_span`); every other part of a span (timing, nesting,
 *  status) is projected on read from rows that already exist:
 *  `workflow_execution`, `workflow_node_run`, `agent_run`, and the run's
 *  tool / LLM events.
 *
 *  Every span carries `span_type` + `span_name` (Required) and, per type, the
 *  same five recommended tag families keyed `<span_type>.<field>`:
 *  `id`, `version`, `source`, `trigger`, `operation`. */

export const ERA_SPAN_TYPES = [
  "workflow",
  "workflow_node",
  "agent",
  "skill",
  "tool",
  "llm",
] as const;
export type EraSpanType = (typeof ERA_SPAN_TYPES)[number];

/** Workflows the backend seeds at boot (`bootstrap/wiring-seed.ts`): their
 *  spans carry `workflow.source = builtin`, everything else is `local`. */
export const SEEDED_WORKFLOW_IDS = ["wiki-lint", "ops-health-check"] as const;

/** The most direct deciding cause, never the execution mechanism. */
export type EraTrigger = "user" | "rule" | "model" | "system";

export type EraSource = "builtin" | "local" | "plugin" | "remote" | "native" | "mcp";

export type EraTagValue = string | number | boolean;

export interface EraSpan {
  readonly span_id: string;
  readonly parent_span_id: string | null;
  readonly start_ts: number;
  readonly end_ts: number | null;
  readonly status: "ok" | "error" | "running";
  /** `exact` when start/end are recorded boundaries, `heuristic` when the
   *  end is inferred (a skill's invoke window has no natural end event). */
  readonly attribution: "exact" | "heuristic";
  readonly tags: Readonly<Record<string, EraTagValue>>;
}

const REQUIRED_TAGS = ["span_type", "span_name"] as const;

/** Recommended tags per span type. `version` is omitted where a type has no
 *  versioned definition (a tool call, an LLM turn). */
export const ERA_RECOMMENDED_TAGS: Readonly<Record<EraSpanType, readonly string[]>> = {
  workflow: [
    "workflow.id",
    "workflow.version",
    "workflow.source",
    "workflow.trigger",
    "workflow.operation",
  ],
  workflow_node: [
    "workflow_node.id",
    "workflow_node.version",
    "workflow_node.source",
    "workflow_node.trigger",
    "workflow_node.operation",
  ],
  agent: ["agent.id", "agent.version", "agent.source", "agent.trigger", "agent.operation"],
  skill: ["skill.id", "skill.version", "skill.source", "skill.trigger", "skill.operation"],
  tool: ["tool.id", "tool.source", "tool.trigger", "tool.operation"],
  llm: ["llm.model", "llm.operation"],
};

const VALID_SOURCES: Record<string, EraSource> = {
  builtin: "builtin",
  local: "local",
  plugin: "plugin",
  remote: "remote",
  native: "native",
  mcp: "mcp",
};

const VALID_TRIGGERS: Record<string, EraTrigger> = {
  user: "user",
  rule: "rule",
  model: "model",
  system: "system",
};

/** Short content hash used as a version when a definition carries none:
 *  editing one character yields a new version, so A/B comparisons split old
 *  and new definitions without anyone bumping a number. */
export function contentVersion(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

// ── Triggers ────────────────────────────────────────────────────────────

/** An agent run's trigger, read from the frozen `authorization` basis
 *  (ADR 0060 D7: "why this turn started"), which only the server writes. A
 *  run started by a workflow node is a rule, whatever its basis says. */
export function agentTrigger(input: {
  readonly authorization: string | null;
  readonly workflowNode: boolean;
}): EraTrigger {
  if (input.workflowNode) return "rule";
  const basis = input.authorization ?? "";
  if (basis === "user") return "user";
  if (basis.startsWith("dispatch:")) return "model";
  if (
    basis.startsWith("result:") ||
    basis.startsWith("ambient:") ||
    basis.startsWith("cron:") ||
    basis.startsWith("eval:")
  ) {
    return "rule";
  }
  return "system";
}

/** The author/cause of the turn's input text for skill trigger attribution.
 *  An eval trial (`eval:*`) replays a human-authored prompt against the agent
 *  (so naming `/skill` inside an eval prompt still attributes `skill.trigger`
 *  to `"user"`, while the enclosing agent span keeps `agent.trigger = "rule"`
 *  and `eval.run_id`). */
export function skillInputCause(input: {
  readonly authorization: string | null;
  readonly workflowNode: boolean;
}): EraTrigger {
  if (input.workflowNode) return "rule";
  const basis = input.authorization ?? "";
  if (basis === "user" || basis.startsWith("eval:")) return "user";
  return agentTrigger(input);
}

/** A workflow execution's trigger, read from `triggered_by`. */
export function workflowTrigger(triggeredBy: string | null): EraTrigger {
  const by = triggeredBy ?? "";
  if (by === "manual" || by.startsWith("replay:")) return "user";
  if (by.startsWith("agent:")) return "model";
  if (by.startsWith("cron:") || by === "webhook" || by.startsWith("eval:")) return "rule";
  return "system";
}

/** Whether the turn's input names the skill: `/name`, `/skill:name`, or the
 *  name as a standalone token (CJK text around it is fine). */
export function inputNamesSkill(inputText: string, skillName: string): boolean {
  if (!inputText || !skillName) return false;
  const text = inputText.toLowerCase();
  const lower = skillName.toLowerCase();
  const variants = [...new Set([lower, lower.replace(/_/g, "-"), lower.replace(/-/g, "_")])];
  return variants.some((v) => {
    if (text.includes(`/skill:${v}`) || text.includes(`/${v}`)) return true;
    const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`);
    return re.test(text);
  });
}

/** A skill's trigger. When the turn's input names the skill, whoever authored
 *  that input is the deciding cause (a human naming it is `user` even though a
 *  model then executes it; a workflow node prompt naming it is `rule`; a PA
 *  brief naming it is `model`). Otherwise the model picked it from the index. */
export function skillTrigger(input: {
  readonly skillName: string;
  readonly inputText: string;
  readonly inputCause: EraTrigger;
}): EraTrigger {
  return inputNamesSkill(input.inputText, input.skillName) ? input.inputCause : "model";
}

// ── Skill calls and identity ────────────────────────────────────────────

export interface SkillCall {
  readonly callId: string;
  readonly skillName: string;
  /** The SKILL.md path when the call read it by path; empty for name loads. */
  readonly path: string;
  /** False when the load tool call itself returned `is_error: true`. */
  readonly ok: boolean;
}

const SKILL_PATH_RE = /(?:^|[/\\])([^/\\]+)[/\\]SKILL\.md$/i;

function extractPathArg(rec: Record<string, unknown>): string | null {
  if (typeof rec.path === "string" && rec.path.trim() !== "") return rec.path.trim();
  if (typeof rec.file_path === "string" && rec.file_path.trim() !== "") return rec.file_path.trim();
  if (typeof rec.filePath === "string" && rec.filePath.trim() !== "") return rec.filePath.trim();
  return null;
}

/** Every skill load in a run, in call order, one entry per call. Three shapes
 *  exist across harnesses: oma `skill_load {name}`, Claude Code
 *  `Skill {skill}` (older builds: `{command}`), and a read of `<skill>/SKILL.md`. */
export function extractSkillCalls(messages: readonly Message[] | undefined): SkillCall[] {
  if (!messages) return [];
  const erroredCallIds = new Set<string>();
  for (const msg of messages) {
    for (const block of msg.blocks ?? []) {
      if (block.type === "tool_result" && block.is_error === true) {
        erroredCallIds.add(block.tool_use_id);
      }
    }
  }
  const out: SkillCall[] = [];
  for (const msg of messages) {
    for (const block of msg.blocks ?? []) {
      if (block.type !== "tool_use") continue;
      const input = block.input;
      if (!input || typeof input !== "object") continue;
      const rec = input as Record<string, unknown>;
      const name = block.name ?? "";
      const ok = !erroredCallIds.has(block.id);
      const isSkillLoad = name === "skill_load" || name.endsWith("__skill_load");
      if (isSkillLoad && typeof rec.name === "string" && rec.name.trim() !== "") {
        out.push({ callId: block.id, skillName: rec.name.trim(), path: "", ok });
        continue;
      }
      const isClaudeSkill = name === "Skill" || name.endsWith("__Skill");
      if (isClaudeSkill) {
        let raw = "";
        if (typeof rec.skill === "string") raw = rec.skill;
        else if (typeof rec.command === "string") raw = rec.command;
        const tail = raw.trim().replace(/^\//, "").split(":").pop() ?? "";
        if (tail) out.push({ callId: block.id, skillName: tail, path: "", ok });
        continue;
      }
      const rawPath = extractPathArg(rec);
      const match = rawPath ? SKILL_PATH_RE.exec(rawPath) : null;
      if (rawPath && match?.[1]) {
        out.push({ callId: block.id, skillName: match[1], path: rawPath, ok });
      }
    }
  }
  return out;
}

export interface SkillIdentity {
  /** Canonical name (frontmatter `name` when the file was found). */
  readonly name: string;
  readonly source: EraSource;
  /** Absent when the SKILL.md file could not be read. Covers the entire skill
   *  directory (SKILL.md + references/ + scripts/ + assets/) so edits to
   *  supporting files always split A/B versions. */
  readonly version?: string;
  /** Realpath of the skill's root directory, when resolved on disk. */
  readonly dir?: string;
}

function resolveRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

const SKIP_DIRS: Record<string, true> = { ".git": true, node_modules: true };
const MAX_SKILL_FILES = 200;
const MAX_SKILL_DEPTH = 5;

/** Deterministic hash of every file inside a skill's directory (SKILL.md plus
 *  references/, scripts/, assets/), sorted by POSIX relative path. */
export function skillDirHash(skillDir: string): string | null {
  const files: string[] = [];
  const walk = (current: string, depth: number) => {
    if (depth > MAX_SKILL_DEPTH || files.length >= MAX_SKILL_FILES) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (files.length >= MAX_SKILL_FILES) return;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS[entry.name]) continue;
        walk(resolve(current, entry.name), depth + 1);
      } else if (entry.isFile()) {
        files.push(resolve(current, entry.name));
      }
    }
  };
  walk(skillDir, 0);
  if (files.length === 0) return null;
  const hash = createHash("sha256");
  for (const abs of files) {
    const rel = relative(skillDir, abs).split(sep).join(posix.sep);
    try {
      const bytes = readFileSync(abs);
      hash.update(rel);
      hash.update("\0");
      hash.update(bytes);
      hash.update("\0");
    } catch {
      /* skip unreadable file */
    }
  }
  return hash.digest("hex").slice(0, 12);
}

/** Compute a skill's version from its SKILL.md and sibling directory files.
 *  When frontmatter declares `version`, appends `+<dirHash8>` so modifying
 *  `references/` or `scripts/` without bumping frontmatter still splits A/B. */
function versionOfSkillFile(filePath: string): string | undefined {
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
  const fm = /^---\n([\s\S]*?)\n---/.exec(content)?.[1] ?? "";
  const fmVersion = /^version:\s*["']?([^"'\n]+?)["']?\s*$/m.exec(fm)?.[1]?.trim() || null;
  const dirHash = skillDirHash(dirname(filePath)) ?? contentVersion(content);
  if (fmVersion) return `${fmVersion}+${dirHash.slice(0, 8)}`;
  return dirHash;
}

/** Resolve a skill's canonical name, source and version against the run's
 *  frozen skill roots. Root 0 is always the role-scoped builtin pack (see
 *  `resolveRunConfig`); later roots are installed skill packs (`plugin`).
 *  A SKILL.md read from anywhere else is a `local` skill. */
export function createSkillResolver(
  skillRoots: readonly string[],
): (call: SkillCall) => SkillIdentity {
  let index: SkillIndexEntry[] | null = null;
  const builtinRoot = skillRoots[0] ? resolveRealpath(skillRoots[0]) : null;
  const entries = (): SkillIndexEntry[] => {
    if (index === null) {
      try {
        index = buildSkillIndex(skillRoots);
      } catch {
        index = [];
      }
    }
    return index;
  };
  const normalize = (s: string) => s.trim().toLowerCase().replace(/[-_]+/g, "_");
  return (call) => {
    const wanted = normalize(call.skillName);
    let entry =
      entries().find((e) => e.name === call.skillName) ??
      entries().find((e) => normalize(e.name) === wanted);
    if (!entry && call.path) {
      const real = resolveRealpath(call.path);
      entry = real ? entries().find((e) => resolve(e.root, e.relativePath) === real) : undefined;
    }
    if (entry) {
      const file = resolve(entry.root, entry.relativePath);
      const version = versionOfSkillFile(file);
      const dir = resolveRealpath(dirname(file)) ?? dirname(file);
      const source: EraSource =
        builtinRoot !== null && entry.root === builtinRoot ? "builtin" : "plugin";
      const result: SkillIdentity = { name: entry.name, source, dir };
      if (version) return { ...result, version };
      return result;
    }
    // Not under any mounted root: a skill the agent read from its own disk.
    const foundPath = call.path && existsSync(call.path) ? call.path : "";
    const version = foundPath ? versionOfSkillFile(foundPath) : undefined;
    const name = foundPath ? basename(dirname(foundPath)) : call.skillName;
    const dir = foundPath ? (resolveRealpath(dirname(foundPath)) ?? dirname(foundPath)) : undefined;
    const localResult: { name: string; source: EraSource; version?: string; dir?: string } = {
      name,
      source: "local",
    };
    if (version) localResult.version = version;
    if (dir) localResult.dir = dir;
    return localResult;
  };
}

const MAX_RECORDED_SUBFILES = 20;

/** Find skill-directory subfiles (`references/`, `scripts/`, `assets/`, etc.)
 *  accessed by any tool call in the run's messages (excluding `SKILL.md`). */
function collectSkillSubfiles(
  messages: readonly Message[] | undefined,
  skillDir: string | undefined,
): string[] {
  if (!messages || !skillDir) return [];
  const prefix = skillDir.endsWith(sep) ? skillDir : `${skillDir}${sep}`;
  const seen = new Set<string>();
  for (const msg of messages) {
    for (const block of msg.blocks ?? []) {
      if (block.type !== "tool_use") continue;
      if (!block.input || typeof block.input !== "object") continue;
      const rawPath = extractPathArg(block.input as Record<string, unknown>);
      if (!rawPath) continue;
      const resolved = resolveRealpath(rawPath) ?? resolve(rawPath);
      if (!resolved.startsWith(prefix)) continue;
      const rel = relative(skillDir, resolved).split(sep).join(posix.sep);
      if (!rel || rel.toLowerCase() === "skill.md") continue;
      seen.add(rel);
      if (seen.size >= MAX_RECORDED_SUBFILES) break;
    }
    if (seen.size >= MAX_RECORDED_SUBFILES) break;
  }
  return [...seen].sort();
}

/** The persisted `skill_span` event payload: only the facts that can be known
 *  only while the run is live. Timing and nesting are projected on read. */
export interface SkillSpanRecord {
  readonly callId: string;
  readonly name: string;
  readonly id: string;
  readonly version?: string;
  readonly source: EraSource;
  readonly trigger: EraTrigger;
  /** False when the skill load tool call itself errored; absent on legacy rows (treated as true). */
  readonly ok?: boolean;
  /** Relative paths under the skill directory read during the run (e.g. `references/foo.md`). */
  readonly filesRead?: readonly string[];
}

export function skillSpanRecords(input: {
  readonly messages: readonly Message[] | undefined;
  readonly skillRoots: readonly string[];
  readonly inputText: string;
  readonly inputCause: EraTrigger;
}): SkillSpanRecord[] {
  const calls = extractSkillCalls(input.messages);
  if (calls.length === 0) return [];
  const resolveSkill = createSkillResolver(input.skillRoots);
  return calls.map((call) => {
    const identity = resolveSkill(call);
    const filesRead = collectSkillSubfiles(input.messages, identity.dir);
    const record: {
      callId: string;
      name: string;
      id: string;
      version?: string;
      source: EraSource;
      trigger: EraTrigger;
      ok: boolean;
      filesRead?: readonly string[];
    } = {
      callId: call.callId,
      name: identity.name,
      id: `${identity.source}:${identity.name}`,
      source: identity.source,
      trigger: skillTrigger({
        skillName: identity.name,
        inputText: input.inputText,
        inputCause: input.inputCause,
      }),
      ok: call.ok,
    };
    if (identity.version) record.version = identity.version;
    if (filesRead.length > 0) record.filesRead = filesRead;
    return record;
  });
}

// ── Projection ──────────────────────────────────────────────────────────

export interface RunEventRow {
  readonly type: string;
  readonly data: Record<string, unknown>;
  readonly ts: number;
}

export interface RunSpanInput {
  readonly runId: string;
  readonly parentSpanId: string | null;
  readonly agentId: string;
  readonly agentName: string | null;
  readonly status: string;
  readonly authorization: string | null;
  readonly workflowNode: boolean;
  readonly modelId: string | null;
  readonly configRevision: number | null;
  readonly createdAt: number;
  readonly terminalAt: number | null;
  readonly events: readonly RunEventRow[];
  /** Committed outcome messages: fallback skill identities for runs recorded
   *  before `skill_span` existed (names only, so their versions stay absent). */
  readonly messages?: readonly Message[];
}

function runStatus(status: string): EraSpan["status"] {
  if (status === "completed") return "ok";
  if (status === "running" || status === "waiting") return "running";
  return "error";
}

function nonEmptyStr(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  return v !== "" ? v : undefined;
}

function parseSkillSpanRecord(data: Record<string, unknown>): SkillSpanRecord | null {
  const callId = nonEmptyStr(data.callId);
  const name = nonEmptyStr(data.name);
  if (!callId || !name) return null;
  const sourceKey = nonEmptyStr(data.source) ?? "local";
  const triggerKey = nonEmptyStr(data.trigger) ?? "model";
  const record: {
    callId: string;
    name: string;
    id: string;
    version?: string;
    source: EraSource;
    trigger: EraTrigger;
    ok?: boolean;
    filesRead?: readonly string[];
  } = {
    callId,
    name,
    id: nonEmptyStr(data.id) ?? `${sourceKey}:${name}`,
    source: VALID_SOURCES[sourceKey] ?? "local",
    trigger: VALID_TRIGGERS[triggerKey] ?? "model",
  };
  const version = nonEmptyStr(data.version);
  if (version) record.version = version;
  if (typeof data.ok === "boolean") record.ok = data.ok;
  if (Array.isArray(data.filesRead)) {
    const cleaned = data.filesRead.filter((x): x is string => typeof x === "string" && x !== "");
    if (cleaned.length > 0) record.filesRead = cleaned;
  }
  return record;
}

function compactTags(
  tags: Record<string, EraTagValue | undefined | null>,
): Record<string, EraTagValue> {
  const out: Record<string, EraTagValue> = {};
  for (const [k, v] of Object.entries(tags)) {
    if (v !== undefined && v !== null && v !== "") out[k] = v;
  }
  return out;
}

export function agentSpanId(runId: string): string {
  return `agent:${runId}`;
}

/** Project one run into its agent span plus the skill, tool and LLM spans
 *  nested under it. Tools that start inside a skill's invoke window nest
 *  under that skill. */
export function projectRunSpans(run: RunSpanInput): EraSpan[] {
  const spans: EraSpan[] = [];
  const agentId = agentSpanId(run.runId);
  const lastEventTs = run.events.reduce((m, e) => Math.max(m, e.ts), run.createdAt);
  const runEnd = run.terminalAt ?? (runStatus(run.status) === "running" ? null : lastEventTs);
  const meta = [...run.events].reverse().find((e) => e.type === "span_meta")?.data ?? {};
  const trigger = agentTrigger({
    authorization: run.authorization,
    workflowNode: run.workflowNode,
  });
  const evalRunId = run.authorization?.startsWith("eval:")
    ? run.authorization.slice("eval:".length)
    : undefined;

  spans.push({
    span_id: agentId,
    parent_span_id: run.parentSpanId,
    start_ts: run.createdAt,
    end_ts: run.terminalAt,
    status: runStatus(run.status),
    attribution: "exact",
    tags: compactTags({
      span_type: "agent",
      span_name: run.agentName ?? nonEmptyStr(meta["agent.name"]) ?? run.agentId,
      "agent.id": run.agentId,
      "agent.version": nonEmptyStr(meta["agent.version"]),
      "agent.source": nonEmptyStr(meta["agent.source"]),
      "agent.trigger": trigger,
      "agent.operation": "invoke",
      "agent.config_revision": run.configRevision ?? undefined,
      "agent.model": run.modelId ?? undefined,
      "agent.authorization": run.authorization ?? undefined,
      "eval.run_id": evalRunId,
      "run.id": run.runId,
    }),
  });

  // Tool calls: pair start/complete by callId (first native_tool_started wins).
  const tools = new Map<
    string,
    { name: string; start: number; end: number | null; error: boolean }
  >();
  for (const ev of run.events) {
    const callId = nonEmptyStr(ev.data.callId);
    if (!callId) continue;
    if (ev.type === "native_tool_started" && !tools.has(callId)) {
      tools.set(callId, {
        name: nonEmptyStr(ev.data.toolName) ?? "tool",
        start: ev.ts,
        end: null,
        error: false,
      });
    } else if (ev.type === "native_tool_completed") {
      const t = tools.get(callId) ?? {
        name: nonEmptyStr(ev.data.toolName) ?? "tool",
        start: ev.ts,
        end: null,
        error: false,
      };
      const result = ev.data.result as { isError?: unknown } | undefined;
      tools.set(callId, { ...t, end: ev.ts, error: result?.isError === true });
    }
  }

  // Skills: persisted identities (never silently dropped if native_tool_started was
  // missing/truncated — fall back to the skill_span event timestamp), plus legacy
  // fallback names recovered from outcome messages.
  const recorded: Array<{ r: SkillSpanRecord; eventTs: number }> = [];
  for (const ev of run.events) {
    if (ev.type !== "skill_span") continue;
    const parsed = parseSkillSpanRecord(ev.data);
    if (parsed) recorded.push({ r: parsed, eventTs: ev.ts });
  }
  const recordedIds = new Set(recorded.map((x) => x.r.callId));
  const fallback: Array<{ r: SkillSpanRecord; eventTs: number | null }> = extractSkillCalls(
    run.messages,
  )
    .filter((c) => !recordedIds.has(c.callId))
    .map((c) => ({
      r: {
        callId: c.callId,
        name: c.skillName,
        id: "",
        source: "local",
        trigger: "model",
        ok: c.ok,
      },
      eventTs: null,
    }));

  const skillEntries: Array<{ r: SkillSpanRecord; start: number }> = [];
  for (const item of [...recorded, ...fallback]) {
    const start = tools.get(item.r.callId)?.start ?? item.eventTs;
    if (start !== null) skillEntries.push({ r: item.r, start });
  }
  skillEntries.sort((a, b) => a.start - b.start);

  const skillWindows: Array<{ spanId: string; start: number; end: number | null }> = [];
  skillEntries.forEach(({ r, start }, i) => {
    const next = skillEntries[i + 1]?.start ?? null;
    const end = next ?? runEnd;
    const spanId = `skill:${run.runId}:${r.callId}`;
    skillWindows.push({ spanId, start, end });
    const load = tools.get(r.callId);
    const isFallback = !recordedIds.has(r.callId);
    const failed = load?.error === true || r.ok === false;
    let skillStatus: EraSpan["status"] = "ok";
    if (failed) skillStatus = "error";
    else if (end === null) skillStatus = "running";
    spans.push({
      span_id: spanId,
      parent_span_id: agentId,
      start_ts: start,
      end_ts: end,
      status: skillStatus,
      attribution: "heuristic",
      tags: compactTags({
        span_type: "skill",
        span_name: r.name,
        "skill.id": isFallback ? undefined : r.id,
        "skill.version": isFallback ? undefined : r.version,
        "skill.source": isFallback ? undefined : r.source,
        "skill.trigger": isFallback ? undefined : r.trigger,
        "skill.operation": "invoke",
        "skill.load_ms": load?.end != null ? Math.max(0, load.end - start) : undefined,
        "skill.files_read": r.filesRead?.length ? r.filesRead.join(",") : undefined,
        "skill.files_read_count": r.filesRead?.length ? r.filesRead.length : undefined,
        "run.id": run.runId,
      }),
    });
  });

  const skillLoadCalls = new Set(skillEntries.map(({ r }) => r.callId));
  for (const [callId, t] of tools) {
    // A skill's own load call is the skill span itself (see `skill.load_ms`).
    if (skillLoadCalls.has(callId)) continue;
    let owner: { spanId: string; start: number; end: number | null } | undefined;
    for (let i = 0; i < skillWindows.length; i++) {
      const w = skillWindows[i]!;
      const isLast = i === skillWindows.length - 1;
      const inEnd = w.end === null || (isLast ? t.start <= w.end : t.start < w.end);
      if (t.start >= w.start && inEnd) owner = w;
    }
    let toolStatus: EraSpan["status"] = "ok";
    if (t.error) toolStatus = "error";
    else if (t.end === null) toolStatus = "running";
    spans.push({
      span_id: `tool:${run.runId}:${callId}`,
      parent_span_id: owner?.spanId ?? agentId,
      start_ts: t.start,
      end_ts: t.end,
      status: toolStatus,
      attribution: "exact",
      tags: compactTags({
        span_type: "tool",
        span_name: t.name,
        "tool.id": t.name,
        "tool.source": t.name.includes("__") ? "mcp" : "native",
        "tool.trigger": "model",
        "tool.operation": "invoke",
        "run.id": run.runId,
      }),
    });
  }

  const turns = run.events.filter((e) => e.type === "llm_turn_started");
  turns.forEach((ev, i) => {
    const end = turns[i + 1]?.ts ?? runEnd;
    spans.push({
      span_id: `llm:${run.runId}:${i}`,
      parent_span_id: agentId,
      start_ts: ev.ts,
      end_ts: end,
      status: end === null ? "running" : "ok",
      attribution: "heuristic",
      tags: compactTags({
        span_type: "llm",
        span_name: run.modelId ?? "llm",
        "llm.model": run.modelId ?? undefined,
        "llm.operation": "chat",
        "llm.turn": Number(ev.data.turn ?? i),
        "llm.ttft_ms": Number.isFinite(Number(ev.data.ttftMs)) ? Number(ev.data.ttftMs) : undefined,
        "run.id": run.runId,
      }),
    });
  });

  return spans;
}

export interface WorkflowSpanInput {
  readonly executionId: string;
  readonly workflowId: string;
  readonly definition: string;
  readonly triggeredBy: string | null;
  readonly status: string;
  readonly createdAt: number;
  readonly terminalAt: number | null;
  readonly builtin: boolean;
  readonly nodes: ReadonlyArray<{
    readonly seq: number;
    readonly nodeId: string;
    readonly runId: string | null;
    readonly status: string;
    readonly routedTo?: string | null;
    readonly error?: string | null;
    readonly createdAt: number;
    readonly terminalAt: number | null;
  }>;
}

export function workflowSpanId(executionId: string): string {
  return `workflow:${executionId}`;
}

export function workflowNodeSpanId(executionId: string, seq: number): string {
  return `workflow_node:${executionId}:${seq}`;
}

function workflowStatus(status: string): EraSpan["status"] {
  if (status === "running" || status === "waiting_human") return "running";
  if (status === "failure" || status === "failed" || status === "cancelled" || status === "aborted")
    return "error";
  return "ok";
}

/** Project a workflow execution and its node attempts. Agent runs started by
 *  nodes attach under their node span (see `workflowNodeSpanId`). */
export function projectWorkflowSpans(wf: WorkflowSpanInput): EraSpan[] {
  let def: { meta?: { name?: unknown }; nodes?: Array<{ id?: unknown; type?: unknown }> } = {};
  try {
    def = JSON.parse(wf.definition) as typeof def;
  } catch {
    /* an unreadable snapshot still yields a span */
  }
  const version = contentVersion(wf.definition);
  const source: EraSource = wf.builtin ? "builtin" : "local";
  const wfSpan = workflowSpanId(wf.executionId);
  const evalRunId = wf.triggeredBy?.startsWith("eval:")
    ? wf.triggeredBy.slice("eval:".length)
    : undefined;
  const spans: EraSpan[] = [
    {
      span_id: wfSpan,
      parent_span_id: null,
      start_ts: wf.createdAt,
      end_ts: wf.terminalAt,
      status: workflowStatus(wf.status),
      attribution: "exact",
      tags: compactTags({
        span_type: "workflow",
        span_name: typeof def.meta?.name === "string" ? def.meta.name : wf.workflowId,
        "workflow.id": wf.workflowId,
        "workflow.version": version,
        "workflow.source": source,
        "workflow.trigger": workflowTrigger(wf.triggeredBy),
        "workflow.operation": "invoke",
        "workflow.execution_id": wf.executionId,
        "workflow.triggered_by": wf.triggeredBy ?? undefined,
        "eval.run_id": evalRunId,
      }),
    },
  ];
  const attempts = new Map<string, number>();
  for (const node of [...wf.nodes].sort((a, b) => a.seq - b.seq)) {
    const attempt = (attempts.get(node.nodeId) ?? 0) + 1;
    attempts.set(node.nodeId, attempt);
    const nodeType = def.nodes?.find((n) => n.id === node.nodeId)?.type;
    spans.push({
      span_id: workflowNodeSpanId(wf.executionId, node.seq),
      parent_span_id: wfSpan,
      start_ts: node.createdAt,
      end_ts: node.terminalAt,
      status: workflowStatus(node.status),
      attribution: "exact",
      tags: compactTags({
        span_type: "workflow_node",
        span_name: node.nodeId,
        "workflow_node.id": `${wf.workflowId}:${node.nodeId}`,
        "workflow_node.version": version,
        "workflow_node.source": source,
        // The engine routes deterministically: every node attempt is a rule.
        "workflow_node.trigger": "rule",
        "workflow_node.operation": "invoke",
        "workflow_node.type": typeof nodeType === "string" ? nodeType : undefined,
        "workflow_node.attempt": attempt,
        "workflow_node.superseded": node.status === "superseded" ? true : undefined,
        "workflow_node.routed_to": (() => {
          if (!node.routedTo) return undefined;
          try {
            const parsed = JSON.parse(node.routedTo);
            if (Array.isArray(parsed) && parsed.length > 0) return parsed.join(",");
          } catch {
            /* ignore malformed JSON */
          }
          return undefined;
        })(),
        "workflow_node.error": node.error ? node.error.slice(0, 200) : undefined,
        "run.id": node.runId ?? undefined,
      }),
    });
  }
  return spans;
}

// ── Conformance ─────────────────────────────────────────────────────────

export interface EraConformance {
  readonly spans: number;
  /** Spans missing a Required tag: these break ERA and must stay at zero. */
  readonly requiredMissing: ReadonlyArray<{ readonly spanId: string; readonly key: string }>;
  /** Share of Recommended tags present across all spans, 0..1 (null when no spans). */
  readonly recommendedCoverage: number | null;
  readonly byType: Readonly<
    Record<
      string,
      {
        readonly spans: number;
        readonly recommendedCoverage: number;
        readonly missing: Readonly<Record<string, number>>;
      }
    >
  >;
}

export function eraConformance(spans: readonly EraSpan[]): EraConformance {
  const requiredMissing: Array<{ spanId: string; key: string }> = [];
  let expected = 0;
  let present = 0;
  const byType: Record<
    string,
    { spans: number; expected: number; present: number; missing: Record<string, number> }
  > = {};
  for (const span of spans) {
    for (const key of REQUIRED_TAGS) {
      const v = span.tags[key];
      if (v === undefined || v === "") requiredMissing.push({ spanId: span.span_id, key });
    }
    const type = String(span.tags.span_type ?? "");
    if (!(ERA_SPAN_TYPES as readonly string[]).includes(type)) {
      requiredMissing.push({ spanId: span.span_id, key: "span_type" });
      continue;
    }
    let bucket = byType[type];
    if (!bucket) {
      bucket = { spans: 0, expected: 0, present: 0, missing: {} };
      byType[type] = bucket;
    }
    bucket.spans += 1;
    for (const key of ERA_RECOMMENDED_TAGS[type as EraSpanType]) {
      expected += 1;
      bucket.expected += 1;
      if (span.tags[key] !== undefined) {
        present += 1;
        bucket.present += 1;
      } else {
        bucket.missing[key] = (bucket.missing[key] ?? 0) + 1;
      }
    }
  }
  const out: Record<
    string,
    { spans: number; recommendedCoverage: number; missing: Record<string, number> }
  > = {};
  for (const [type, b] of Object.entries(byType)) {
    out[type] = {
      spans: b.spans,
      recommendedCoverage: b.expected === 0 ? 1 : b.present / b.expected,
      missing: b.missing,
    };
  }
  return {
    spans: spans.length,
    requiredMissing,
    recommendedCoverage: expected === 0 ? null : present / expected,
    byType: out,
  };
}
