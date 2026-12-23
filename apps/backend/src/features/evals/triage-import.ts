import type { Database } from "bun:sqlite";
import { extractText, type Message } from "@chengchenccc/message";
import type { AiJsonAdvisor } from "../../infra/ai-advisor.js";
import type { EraSpan, EraSpanStore } from "../runtime-ops/index.js";
import {
  type EvalCase,
  type EvalCaseHealth,
  type EvalCaseLabel,
  type EvalDatasetKind,
  type GraderSpec,
  graderSpecSchema,
} from "./domain.js";

export type TriageRecommendation = "good" | "bad" | "redesign" | "drop";

export interface TriageSkillFact {
  readonly name: string;
  readonly version?: string;
  readonly trigger?: string;
  readonly status: "ok" | "error" | "running";
  readonly filesRead?: readonly string[];
}

export interface TriageToolFact {
  readonly name: string;
  readonly source: "mcp" | "native";
  readonly status: "ok" | "error" | "running";
  readonly durationMs?: number | null;
  readonly argsPreview?: string;
  readonly errorPreview?: string;
}

export interface TriageChildRunFact {
  readonly runId: string;
  readonly agentId: string;
  readonly status: string;
  readonly tools: readonly string[];
}

export interface TriageItem {
  readonly id: string;
  readonly sourceKind: EvalDatasetKind;
  readonly timestamp: number;
  readonly seq?: number;
  readonly title: string;
  readonly userInput: string;
  readonly assistantOutput: string;
  readonly workflowInput?: Record<string, unknown>;
  readonly workflowOutputPreview?: string;
  readonly conversationId?: string;
  readonly conversationTitle?: string;
  readonly runId?: string;
  readonly workflowExecutionId?: string;
  readonly status: string;
  readonly durationMs?: number | null;
  readonly error?: string | null;
  readonly skills: readonly TriageSkillFact[];
  readonly tools: readonly TriageToolFact[];
  readonly childRuns: readonly TriageChildRunFact[];
  readonly llmTurns: number;
  readonly intentGroup: string;
  readonly health: EvalCaseHealth;
  readonly healthReasons: readonly string[];
  readonly recommendation: TriageRecommendation;
  readonly rationale: string;
}

export interface TriageIntentGroup {
  readonly name: string;
  readonly summary: string;
  readonly itemIds: readonly string[];
}

export interface TriageImportResponse {
  readonly source: "agent" | "conversation" | "workflow";
  readonly sourceId: string;
  readonly sourceLabel: string;
  readonly datasetKind: EvalDatasetKind;
  readonly analyzedBy: "ai" | "heuristic";
  readonly advisorModel?: string;
  readonly groups: readonly TriageIntentGroup[];
  readonly items: readonly TriageItem[];
}

export type TriageProgressEvent =
  | {
      readonly phase: "extracted";
      readonly itemCount: number;
      readonly conversationCount: number;
      readonly skills: readonly string[];
      readonly chunksTotal: number;
      readonly useAi: boolean;
    }
  | {
      readonly phase: "chunk_done";
      readonly chunksDone: number;
      readonly chunksTotal: number;
      readonly elapsedMs: number;
    };

export interface BatchSynthesisItemInput {
  readonly item: TriageItem;
  readonly label: EvalCaseLabel;
  readonly note?: string;
  readonly includeSpanGraders?: boolean;
}

export interface BatchSynthesisResponse {
  readonly datasetKind: EvalDatasetKind;
  readonly analyzedBy: "ai" | "heuristic";
  readonly advisorModel?: string;
  readonly cases: readonly EvalCase[];
}

const MAX_IMPORT_ITEMS = 40;
const MAX_PREVIEW_CHARS = 220;

function truncate(raw: string, max = MAX_PREVIEW_CHARS): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

function safeJsonParse<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

interface ParsedToolPayload {
  readonly name: string;
  readonly argsPreview: string;
  readonly errorPreview?: string;
  readonly isError: boolean;
}

function extractToolPayloads(terminalResultJson: string | null): ParsedToolPayload[] {
  const parsed = safeJsonParse<{ messages?: Message[] }>(terminalResultJson);
  const messages = parsed?.messages;
  if (!Array.isArray(messages)) return [];

  const resultByCallId = new Map<string, { isError: boolean; text: string }>();
  for (const m of messages) {
    for (const b of m.blocks ?? []) {
      if (b.type === "tool_result" && b.tool_use_id) {
        const raw = typeof b.content === "string" ? b.content : "";
        resultByCallId.set(b.tool_use_id, {
          isError: Boolean(b.is_error),
          text: truncate(raw, 180),
        });
      }
    }
  }

  const out: ParsedToolPayload[] = [];
  for (const m of messages) {
    for (const b of m.blocks ?? []) {
      if (b.type !== "tool_use") continue;
      let argsRaw: string;
      try {
        argsRaw = JSON.stringify(b.input ?? {});
      } catch {
        argsRaw = "";
      }
      const res = b.id ? resultByCallId.get(b.id) : undefined;
      out.push({
        name: b.name,
        argsPreview: truncate(argsRaw, 180),
        isError: Boolean(res?.isError),
        ...(res?.isError && res.text ? { errorPreview: res.text } : {}),
      });
    }
  }
  return out;
}

function extractSpanFacts(
  spans: readonly EraSpan[],
  toolPayloads: readonly ParsedToolPayload[],
  rootRunId?: string,
): {
  skills: TriageSkillFact[];
  tools: TriageToolFact[];
  childRuns: TriageChildRunFact[];
  llmTurns: number;
} {
  const skills: TriageSkillFact[] = [];
  const tools: TriageToolFact[] = [];
  const childRunsMap = new Map<string, { agentId: string; status: string; tools: string[] }>();
  let llmTurns = 0;

  // Match tool spans with terminal_result payloads by tool name occurrence order.
  const payloadCursors = new Map<string, number>();
  const payloadsByName = new Map<string, ParsedToolPayload[]>();
  for (const p of toolPayloads) {
    const arr = payloadsByName.get(p.name) ?? [];
    arr.push(p);
    payloadsByName.set(p.name, arr);
  }

  const nextPayloadFor = (name: string): ParsedToolPayload | undefined => {
    const arr = payloadsByName.get(name);
    if (!arr || arr.length === 0) return undefined;
    const idx = payloadCursors.get(name) ?? 0;
    payloadCursors.set(name, idx + 1);
    return arr[idx];
  };

  for (const sp of spans) {
    const spanType = String(sp.tags.span_type ?? "");
    const runId = typeof sp.tags["run.id"] === "string" ? sp.tags["run.id"] : undefined;

    if (spanType === "agent" && runId && rootRunId && runId !== rootRunId) {
      childRunsMap.set(runId, {
        agentId: String(sp.tags["agent.id"] ?? sp.tags.span_name ?? "worker"),
        status: sp.status,
        tools: [],
      });
      continue;
    }

    if (spanType === "skill") {
      const filesRaw = sp.tags["skill.files_read"];
      skills.push({
        name: String(sp.tags.span_name ?? sp.tags["skill.id"] ?? "skill"),
        version:
          typeof sp.tags["skill.version"] === "string" ? sp.tags["skill.version"] : undefined,
        trigger:
          typeof sp.tags["skill.trigger"] === "string" ? sp.tags["skill.trigger"] : undefined,
        status: sp.status === "error" ? "error" : sp.status === "running" ? "running" : "ok",
        filesRead:
          typeof filesRaw === "string" && filesRaw
            ? filesRaw.split(",").filter(Boolean)
            : undefined,
      });
      continue;
    }

    if (spanType === "tool") {
      const name = String(sp.tags.span_name ?? sp.tags["tool.id"] ?? "tool");
      if (runId && childRunsMap.has(runId)) {
        childRunsMap.get(runId)!.tools.push(name);
      }
      const matched = nextPayloadFor(name);
      const durationMs =
        sp.end_ts !== null && sp.end_ts >= sp.start_ts ? sp.end_ts - sp.start_ts : null;
      tools.push({
        name,
        source: sp.tags["tool.source"] === "mcp" ? "mcp" : "native",
        status:
          sp.status === "error" || matched?.isError
            ? "error"
            : sp.status === "running"
              ? "running"
              : "ok",
        durationMs,
        argsPreview: matched?.argsPreview || undefined,
        errorPreview: matched?.errorPreview || undefined,
      });
      continue;
    }

    if (spanType === "llm") {
      llmTurns += 1;
    }
  }

  // Fallback: if no tool spans were projected (older run), populate from toolPayloads.
  if (tools.length === 0 && toolPayloads.length > 0) {
    for (const p of toolPayloads) {
      tools.push({
        name: p.name,
        source: p.name.includes("__") ? "mcp" : "native",
        status: p.isError ? "error" : "ok",
        argsPreview: p.argsPreview || undefined,
        errorPreview: p.errorPreview || undefined,
      });
    }
  }

  const childRuns: TriageChildRunFact[] = [...childRunsMap.entries()].map(([runId, info]) => ({
    runId,
    agentId: info.agentId,
    status: info.status,
    tools: info.tools,
  }));

  return { skills, tools, childRuns, llmTurns };
}

type RawExtractedItem = Omit<
  TriageItem,
  "intentGroup" | "health" | "healthReasons" | "recommendation" | "rationale"
>;

export interface ExtractedSource {
  readonly source: "agent" | "conversation" | "workflow";
  readonly sourceId: string;
  readonly sourceLabel: string;
  readonly datasetKind: EvalDatasetKind;
  readonly items: readonly RawExtractedItem[];
}

export function extractConversationTriageSource(
  db: Database,
  eraSpanStore: EraSpanStore | undefined,
  input: { conversationId: string; sinceMs?: number; untilMs?: number },
): ExtractedSource {
  const conv = db
    .query(
      `SELECT conversation_id AS conversationId, title, agent_id AS agentId
         FROM conversation WHERE conversation_id = ?`,
    )
    .get(input.conversationId) as {
    conversationId: string;
    title: string | null;
    agentId: string | null;
  } | null;

  if (!conv) {
    throw new Error(`Conversation not found: ${input.conversationId}`);
  }

  const rows = db
    .query(
      `SELECT seq, kind, content, ts, agent_run_id AS agentRunId, undone
         FROM conversation_ledger
        WHERE conversation_id = ?
        ORDER BY seq ASC`,
    )
    .all(input.conversationId) as Array<{
    seq: number;
    kind: string;
    content: string;
    ts: number;
    agentRunId: string | null;
    undone: number;
  }>;

  const runs = db
    .query(
      `SELECT run_id AS runId, agent_id AS agentId, status, terminal_result AS terminalResult,
              created_at AS createdAt, terminal_at AS terminalAt
         FROM agent_run
        WHERE conversation_id = ? AND parent_run_id IS NULL
        ORDER BY created_at ASC`,
    )
    .all(input.conversationId) as Array<{
    runId: string;
    agentId: string;
    status: string;
    terminalResult: string | null;
    createdAt: number;
    terminalAt: number | null;
  }>;
  const runById = new Map(runs.map((r) => [r.runId, r]));

  interface TurnDraft {
    seq: number;
    ts: number;
    userText: string;
    assistantParts: string[];
    runId?: string;
  }

  const isSyntheticSystemTurn = (text: string): boolean => {
    if (/^→\s*已派给\s+/.test(text)) return true;
    if (/^[（(][^）)\n]{1,40}\s*完成了你派给/.test(text)) return true;
    if (/^【Workflow\s/.test(text)) return true;
    if (/^⏰\s*Reminder\b/i.test(text)) return true;
    if (/^\[(?:system|workflow|reminder|dispatch)\b/i.test(text)) return true;
    return false;
  };

  const turns: TurnDraft[] = [];
  let current: TurnDraft | null = null;

  for (const row of rows) {
    if (row.undone !== 0) continue;
    if (row.kind !== "message") continue;
    const msg = safeJsonParse<Message>(row.content);
    if (!msg) continue;
    if (msg.role === "system" || msg.role === "tool") continue;

    const text = extractText({ text: msg.text, blocks: msg.blocks }).trim();
    if (msg.role === "user") {
      if (isSyntheticSystemTurn(text)) continue;
      if (current) turns.push(current);
      if (!text) {
        current = null;
        continue;
      }
      current = { seq: row.seq, ts: row.ts, userText: text, assistantParts: [] };
      continue;
    }

    if (msg.role === "assistant" && current) {
      if (text) current.assistantParts.push(text);
      if (row.agentRunId) current.runId = row.agentRunId;
    }
  }
  if (current) turns.push(current);

  const inRange = turns.filter((turn) => {
    if (input.sinceMs !== undefined && turn.ts < input.sinceMs) return false;
    if (input.untilMs !== undefined && turn.ts > input.untilMs) return false;
    return true;
  });

  const sliced = inRange.slice(-MAX_IMPORT_ITEMS);

  const items: RawExtractedItem[] = sliced.map((turn, idx) => {
    let run = turn.runId ? runById.get(turn.runId) : undefined;
    if (!run) {
      // Fallback: closest root run created within 15s after the user turn.
      run = runs.find((r) => r.createdAt >= turn.ts - 2000 && r.createdAt <= turn.ts + 15_000);
    }

    const parsedTerm = safeJsonParse<{ error?: string | null }>(run?.terminalResult);
    const toolPayloads = extractToolPayloads(run?.terminalResult ?? null);
    const spans = run && eraSpanStore ? (eraSpanStore.getRunSpans(run.runId)?.spans ?? []) : [];
    const spanFacts = extractSpanFacts(spans, toolPayloads, run?.runId);

    const assistantOutput = turn.assistantParts.join("\n\n").trim();
    const durationMs =
      run?.terminalAt != null && run.createdAt != null
        ? Math.max(0, run.terminalAt - run.createdAt)
        : null;

    const convLabel =
      conv.title?.trim() || `${conv.agentId ?? "agent"} · ${conv.conversationId.slice(0, 8)}`;
    return {
      id: `turn-${turn.seq || idx + 1}`,
      sourceKind: "conversation",
      timestamp: turn.ts,
      seq: turn.seq,
      title: truncate(turn.userText, 64),
      userInput: turn.userText,
      assistantOutput,
      conversationId: conv.conversationId,
      conversationTitle: convLabel,
      runId: run?.runId,
      status: run?.status ?? (assistantOutput ? "completed" : "no_reply"),
      durationMs,
      error: parsedTerm?.error ?? null,
      skills: spanFacts.skills,
      tools: spanFacts.tools,
      childRuns: spanFacts.childRuns,
      llmTurns: spanFacts.llmTurns,
    };
  });

  return {
    source: "conversation",
    sourceId: conv.conversationId,
    sourceLabel:
      conv.title?.trim() || `${conv.agentId ?? "agent"} · ${conv.conversationId.slice(0, 8)}`,
    datasetKind: "conversation",
    items,
  };
}

export function extractAgentTriageSource(
  db: Database,
  eraSpanStore: EraSpanStore | undefined,
  input: {
    agentId: string;
    recentConversations?: number;
    conversationIds?: readonly string[];
    sinceMs?: number;
    untilMs?: number;
  },
): ExtractedSource {
  const limit = Math.min(Math.max(1, input.recentConversations ?? 5), 20);
  let targetConvIds: string[];
  if (input.conversationIds && input.conversationIds.length > 0) {
    targetConvIds = [
      ...new Set(input.conversationIds.map((id) => id.trim()).filter(Boolean)),
    ].slice(0, 20);
  } else {
    const rows = db
      .query(
        `SELECT c.conversation_id AS conversationId
           FROM conversation c
          WHERE c.agent_id = ?
            AND c.origin NOT IN ('eval', 'workflow')
            AND c.parent_conversation_id IS NULL
          ORDER BY COALESCE(
            (SELECT MAX(l.ts) FROM conversation_ledger l WHERE l.conversation_id = c.conversation_id),
            c.created_at
          ) DESC
          LIMIT ?`,
      )
      .all(input.agentId, limit) as Array<{ conversationId: string }>;
    targetConvIds = rows.map((r) => r.conversationId);
  }

  const perConvItems: RawExtractedItem[][] = [];
  for (const cid of targetConvIds) {
    try {
      const sub = extractConversationTriageSource(db, eraSpanStore, {
        conversationId: cid,
        sinceMs: input.sinceMs,
        untilMs: input.untilMs,
      });
      if (sub.items.length === 0) continue;
      const prefix = cid.slice(0, 6);
      perConvItems.push(
        sub.items.map((it) => ({
          ...it,
          id: `c-${prefix}-${it.id}`,
        })),
      );
    } catch {
      /* skip deleted or unreadable conversation */
    }
  }

  // Fair per-conversation sampling so one chatty PA conversation never crowds
  // out the other selected sessions: take the newest turns round-robin up to MAX_IMPORT_ITEMS.
  const combined: RawExtractedItem[] = [];
  if (perConvItems.length > 0) {
    const cursors = perConvItems.map((list) => list.length - 1);
    let remaining = MAX_IMPORT_ITEMS;
    while (remaining > 0) {
      let progressed = false;
      for (let i = 0; i < perConvItems.length && remaining > 0; i++) {
        const idx = cursors[i]!;
        if (idx < 0) continue;
        combined.push(perConvItems[i]![idx]!);
        cursors[i] = idx - 1;
        remaining -= 1;
        progressed = true;
      }
      if (!progressed) break;
    }
  }

  combined.sort((a, b) => a.timestamp - b.timestamp);

  return {
    source: "agent",
    sourceId: input.agentId,
    sourceLabel: `${input.agentId} (${targetConvIds.length} sessions)`,
    datasetKind: "conversation",
    items: combined,
  };
}

export function extractWorkflowTriageSource(
  db: Database,
  eraSpanStore: EraSpanStore | undefined,
  input: { workflowId: string; sinceMs?: number; untilMs?: number },
): ExtractedSource {
  const execs = db
    .query(
      `SELECT execution_id AS executionId, workflow_id AS workflowId, triggered_by AS triggeredBy,
              input, store, status, exit, error, created_at AS createdAt, terminal_at AS terminalAt
         FROM workflow_execution
        WHERE workflow_id = ?
        ORDER BY created_at DESC
        LIMIT 80`,
    )
    .all(input.workflowId) as Array<{
    executionId: string;
    workflowId: string;
    triggeredBy: string | null;
    input: string;
    store: string;
    status: string;
    exit: string | null;
    error: string | null;
    createdAt: number;
    terminalAt: number | null;
  }>;

  const inRange = execs
    .filter((ex) => {
      if (input.sinceMs !== undefined && ex.createdAt < input.sinceMs) return false;
      if (input.untilMs !== undefined && ex.createdAt > input.untilMs) return false;
      return true;
    })
    .reverse()
    .slice(-MAX_IMPORT_ITEMS);

  const items: RawExtractedItem[] = inRange.map((ex) => {
    const inputObj = safeJsonParse<Record<string, unknown>>(ex.input) ?? {};
    const storeObj = safeJsonParse<Record<string, unknown>>(ex.store) ?? {};
    const spans = eraSpanStore
      ? (eraSpanStore.getWorkflowExecutionSpans(ex.executionId)?.spans ?? [])
      : [];

    // Collect tool payloads from any child agent runs linked to this execution's nodes.
    const nodeRuns = db
      .query(
        `SELECT ar.terminal_result AS terminalResult
           FROM workflow_node_run wnr
           JOIN agent_run ar ON ar.run_id = wnr.run_id
          WHERE wnr.execution_id = ?`,
      )
      .all(ex.executionId) as Array<{ terminalResult: string | null }>;
    const toolPayloads = nodeRuns.flatMap((nr) => extractToolPayloads(nr.terminalResult));
    const spanFacts = extractSpanFacts(spans, toolPayloads);

    const durationMs = ex.terminalAt != null ? Math.max(0, ex.terminalAt - ex.createdAt) : null;
    const inputText = truncate(JSON.stringify(inputObj), 160);
    const outputPreview = truncate(JSON.stringify(storeObj), 220);

    return {
      id: `exec-${ex.executionId.slice(0, 10)}`,
      sourceKind: "workflow",
      timestamp: ex.createdAt,
      title: `${ex.workflowId} · ${ex.exit ?? ex.status} · ${ex.executionId.slice(0, 8)}`,
      userInput: inputText,
      assistantOutput: outputPreview,
      workflowInput: inputObj,
      workflowOutputPreview: outputPreview,
      workflowExecutionId: ex.executionId,
      status: ex.status,
      durationMs,
      error: ex.error,
      skills: spanFacts.skills,
      tools: spanFacts.tools,
      childRuns: spanFacts.childRuns,
      llmTurns: spanFacts.llmTurns,
    };
  });

  return {
    source: "workflow",
    sourceId: input.workflowId,
    sourceLabel: input.workflowId,
    datasetKind: "workflow",
    items,
  };
}

function detectSpinningTool(tools: readonly TriageToolFact[]): string | null {
  let streakName = "";
  let streakCount = 0;
  for (const t of tools) {
    if (t.name === streakName) {
      streakCount += 1;
      if (streakCount >= 4) return t.name;
      continue;
    }
    streakName = t.name;
    streakCount = 1;
  }
  return null;
}

function inferHeuristicIntentGroup(item: RawExtractedItem): string {
  if (item.sourceKind === "workflow") {
    return item.status === "success" ? "Main workflow path" : "Workflow failure / edge path";
  }
  if (item.skills.length > 0) {
    return `Skill: ${item.skills[0]!.name}`;
  }
  if (item.childRuns.length > 0 || item.tools.some((t) => t.name === "dispatch")) {
    return "Delegated / Multi-agent";
  }
  if (item.tools.some((t) => t.name === "bash" || t.name === "edit" || t.name === "write")) {
    return "Code / Workspace Execution";
  }
  if (item.tools.length > 0) {
    return "Tool-assisted Query";
  }
  return "Direct Q&A";
}

function triageHeuristically(extracted: ExtractedSource): TriageImportResponse {
  const items: TriageItem[] = extracted.items.map((item) => {
    const reasons: string[] = [];
    const failedTools = item.tools.filter((t) => t.status === "error");
    const failedSkills = item.skills.filter((s) => s.status === "error");
    const spinningTool = detectSpinningTool(item.tools);
    const isTerminalFailure =
      item.status === "failed" ||
      item.status === "failure" ||
      item.status === "timeout" ||
      item.status === "aborted" ||
      Boolean(item.error);

    if (isTerminalFailure) {
      reasons.push(
        item.error ? `Run failed: ${truncate(item.error, 80)}` : `Status: ${item.status}`,
      );
    }
    if (failedSkills.length > 0) {
      reasons.push(`Skill load failed: ${failedSkills.map((s) => s.name).join(", ")}`);
    }
    if (failedTools.length > 0) {
      reasons.push(`${failedTools.length} tool error(s): ${failedTools[0]!.name}`);
    }
    if (spinningTool) {
      reasons.push(`Repeated tool loop on "${spinningTool}" (4+ consecutive calls)`);
    }
    if (item.sourceKind === "conversation" && !item.assistantOutput.trim()) {
      reasons.push("Empty assistant reply");
    }

    let health: EvalCaseHealth = "healthy";
    if (isTerminalFailure || failedTools.length >= 2 || failedSkills.length > 0 || spinningTool) {
      health = "unhealthy";
    } else if (failedTools.length === 1 || item.tools.length >= 12) {
      health = "degraded";
    }

    const trimmedInput = item.userInput.trim();
    const isTrivial =
      item.sourceKind === "conversation" &&
      trimmedInput.length < 6 &&
      item.tools.length === 0 &&
      item.skills.length === 0 &&
      health === "healthy";
    const isExcessiveDegraded = item.tools.length >= 12 && health === "degraded";

    let recommendation: TriageRecommendation = "good";
    let rationale = "Clean execution with no tool errors; good candidate for baseline regression.";
    if (isTrivial) {
      recommendation = "drop";
      rationale = "Very short ack/chitchat turn with no tool or skill activity.";
    } else if (isTerminalFailure || failedSkills.length > 0) {
      recommendation = "bad";
      rationale = `Observed failure (${item.error ? truncate(item.error, 60) : item.status}); keep as a Bad regression guard.`;
    } else if (spinningTool || isExcessiveDegraded) {
      recommendation = "redesign";
      rationale =
        "High retry/tool churn suggests the prompt, skill guidance, or flow should be redesigned before locking a baseline.";
    } else if (failedTools.length > 0) {
      recommendation = "bad";
      rationale = `Recovered after tool error (${failedTools[0]!.name}); label Bad if this failure should be prevented.`;
    }

    return {
      ...item,
      intentGroup: inferHeuristicIntentGroup(item),
      health,
      healthReasons: reasons,
      recommendation,
      rationale,
    };
  });

  const groupMap = new Map<string, string[]>();
  for (const it of items) {
    const arr = groupMap.get(it.intentGroup) ?? [];
    arr.push(it.id);
    groupMap.set(it.intentGroup, arr);
  }

  const groups: TriageIntentGroup[] = [...groupMap.entries()].map(([name, itemIds]) => ({
    name,
    summary: `${itemIds.length} item(s)`,
    itemIds,
  }));

  return {
    source: extracted.source,
    sourceId: extracted.sourceId,
    sourceLabel: extracted.sourceLabel,
    datasetKind: extracted.datasetKind,
    analyzedBy: "heuristic",
    groups,
    items,
  };
}

interface AiTriagePayload {
  groups?: Array<{ name?: string; summary?: string }>;
  items?: Array<{
    id?: string;
    intentGroup?: string;
    health?: string;
    healthReasons?: string[];
    recommendation?: string;
    rationale?: string;
  }>;
}

export async function triageImportWithAdvisor(
  extracted: ExtractedSource,
  advisor?: AiJsonAdvisor | null,
  opts?: { useAi?: boolean; onProgress?: (ev: TriageProgressEvent) => void },
): Promise<TriageImportResponse> {
  const baseline = triageHeuristically(extracted);
  const willUseAi = extracted.items.length > 0 && opts?.useAi !== false && Boolean(advisor);
  const AI_TRIAGE_CHUNK_SIZE = 12;
  const chunksTotal = willUseAi ? Math.ceil(extracted.items.length / AI_TRIAGE_CHUNK_SIZE) : 0;
  const distinctConvs = new Set(
    extracted.items.map((it) => it.conversationId).filter((id): id is string => Boolean(id)),
  );
  const distinctSkills = [
    ...new Set(extracted.items.flatMap((it) => it.skills.map((s) => s.name))),
  ].slice(0, 8);
  opts?.onProgress?.({
    phase: "extracted",
    itemCount: extracted.items.length,
    conversationCount:
      distinctConvs.size || (extracted.source === "workflow" ? extracted.items.length : 1),
    skills: distinctSkills,
    chunksTotal,
    useAi: willUseAi,
  });
  if (!willUseAi || !advisor) {
    return baseline;
  }
  const startedAt = Date.now();
  const compactItems = extracted.items.map((it) => ({
    id: it.id,
    status: it.status,
    error: it.error ? truncate(it.error, 100) : undefined,
    input: truncate(it.userInput, 180),
    output: truncate(it.assistantOutput, 160),
    skills: it.skills.map((s) => `${s.name}(${s.status}${s.trigger ? `,${s.trigger}` : ""})`),
    tools: it.tools.slice(0, 8).map((t) => ({
      name: t.name,
      status: t.status,
      ...(t.errorPreview ? { err: truncate(t.errorPreview, 80) } : {}),
    })),
    childRuns: it.childRuns.length,
    llmTurns: it.llmTurns,
  }));

  const systemPrompt = [
    "You are an LLM Evaluation & Telemetry Triage Judge (ERA).",
    "Given real production conversation turns or workflow executions with their Skill Spans and Tool Spans:",
    "1. Cluster items into 1-5 concise semantic intent groups (`intentGroup`, same language as the user inputs).",
    "2. Assess each item's execution health: `healthy`, `degraded` (recovered tool error, high churn, suboptimal path), or `unhealthy` (failure, repeated tool loop, wrong/missing skill, user had to retry/correct).",
    "3. Recommend curation action per item: `good` (keep as positive golden baseline), `bad` (keep as negative regression guard), `redesign` (underlying workflow/skill/prompt interaction is poorly designed and needs rework), or `drop` (chitchat/noise/duplicate).",
    "Output ONLY strict JSON matching:",
    '{"groups":[{"name":"...","summary":"..."}],"items":[{"id":"...","intentGroup":"...","health":"healthy|degraded|unhealthy","healthReasons":["..."],"recommendation":"good|bad|redesign|drop","rationale":"..."}]}',
  ].join("\n");

  const chunks: Array<typeof compactItems> = [];
  for (let i = 0; i < compactItems.length; i += AI_TRIAGE_CHUNK_SIZE) {
    chunks.push(compactItems.slice(i, i + AI_TRIAGE_CHUNK_SIZE));
  }

  const aiById = new Map<string, NonNullable<AiTriagePayload["items"]>[number] & { id: string }>();
  const aiGroupSummary = new Map<string, string>();
  let advisorModel: string | undefined;
  let anyAiSuccess = false;

  let chunksDone = 0;
  // Run up to 2 chunks concurrently with a generous 45s timeout per chunk so
  // multi-session 40-turn imports never silently time out.
  for (let i = 0; i < chunks.length; i += 2) {
    const pair = chunks.slice(i, i + 2);
    const responses = await Promise.all(
      pair.map((chunk) =>
        advisor
          .askJson<AiTriagePayload>({
            systemPrompt,
            userPrompt: JSON.stringify({
              source: extracted.source,
              sourceLabel: extracted.sourceLabel,
              items: chunk,
            }),
            timeoutMs: 45_000,
          })
          .finally(() => {
            chunksDone += 1;
            opts?.onProgress?.({
              phase: "chunk_done",
              chunksDone,
              chunksTotal: chunks.length,
              elapsedMs: Date.now() - startedAt,
            });
          }),
      ),
    );
    for (const res of responses) {
      if (!res || !Array.isArray(res.data?.items)) continue;
      anyAiSuccess = true;
      advisorModel = advisorModel ?? res.modelId;
      for (const x of res.data.items) {
        if (typeof x?.id === "string") aiById.set(x.id, x as typeof x & { id: string });
      }
      for (const g of res.data.groups ?? []) {
        if (g?.name && !aiGroupSummary.has(g.name.trim())) {
          aiGroupSummary.set(g.name.trim(), g.summary?.trim() || "");
        }
      }
    }
  }

  if (!anyAiSuccess) {
    return baseline;
  }
  const validHealth = (v: unknown, fb: EvalCaseHealth): EvalCaseHealth =>
    v === "healthy" || v === "degraded" || v === "unhealthy" ? v : fb;
  const validRec = (v: unknown, fb: TriageRecommendation): TriageRecommendation =>
    v === "good" || v === "bad" || v === "redesign" || v === "drop" ? v : fb;

  const mergedItems: TriageItem[] = baseline.items.map((base) => {
    const ai = aiById.get(base.id);
    if (!ai) return base;
    return {
      ...base,
      intentGroup: ai.intentGroup?.trim() || base.intentGroup,
      health: validHealth(ai.health, base.health),
      healthReasons:
        Array.isArray(ai.healthReasons) && ai.healthReasons.length > 0
          ? ai.healthReasons.filter((s): s is string => typeof s === "string").slice(0, 4)
          : base.healthReasons,
      recommendation: validRec(ai.recommendation, base.recommendation),
      rationale: ai.rationale?.trim() || base.rationale,
    };
  });

  const groupMap = new Map<string, string[]>();
  for (const it of mergedItems) {
    const arr = groupMap.get(it.intentGroup) ?? [];
    arr.push(it.id);
    groupMap.set(it.intentGroup, arr);
  }

  const groups: TriageIntentGroup[] = [...groupMap.entries()].map(([name, itemIds]) => ({
    name,
    summary: aiGroupSummary.get(name) || `${itemIds.length} item(s)`,
    itemIds,
  }));

  return {
    source: extracted.source,
    sourceId: extracted.sourceId,
    sourceLabel: extracted.sourceLabel,
    datasetKind: extracted.datasetKind,
    analyzedBy: "ai",
    advisorModel,
    groups,
    items: mergedItems,
  };
}

function buildHeuristicCase(
  entry: BatchSynthesisItemInput,
  index: number,
  sourceConversationId?: string,
): EvalCase {
  const { item, label, note } = entry;
  const includeSpanGraders = entry.includeSpanGraders !== false;
  const graders: GraderSpec[] = [];

  if (item.sourceKind === "workflow") {
    graders.push({
      type: "workflow_outcome",
      expectedStatus: "success",
      forbidBudgetExhausted: true,
    });
  }

  if (includeSpanGraders && label === "good") {
    const okSkill = item.skills.find((s) => s.status === "ok");
    if (okSkill) {
      graders.push({
        type: "skill_activated",
        skillName: okSkill.name,
        expected: true,
      });
    }
    const distinctTools = [
      ...new Set(item.tools.filter((t) => t.status === "ok").map((t) => t.name)),
    ];
    if (distinctTools.includes("dispatch")) {
      graders.push({ type: "tool_called", toolName: "dispatch", minCalls: 1 });
    }
  }

  const cleanNote = note?.trim() ?? "";
  let rubric: string;
  if (label === "good") {
    rubric = cleanNote
      ? `Match the quality of this verified Good example (${cleanNote}). Reference reply: "${truncate(item.assistantOutput, 180)}".`
      : `Match the accuracy, completeness, and discipline of this verified Good example. Reference reply: "${truncate(item.assistantOutput, 180)}".`;
  } else if (label === "bad") {
    rubric = cleanNote
      ? `Avoid repeating the recorded Bad behavior. Required fix: ${cleanNote}`
      : `Avoid repeating the recorded failure (${item.healthReasons.join("; ") || item.rationale}). Respond accurately without unnecessary tool errors.`;
  } else {
    rubric = cleanNote
      ? `Redesign target: ${cleanNote}`
      : `Redesign benchmark: streamline execution and resolve ${item.healthReasons.join("; ") || "observed workflow friction"}.`;
  }

  graders.push({ type: "llm_judge", rubric, minScore: 4 });

  const safeId = item.id.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 32) || `case-${index + 1}`;
  const inputVal: string | Record<string, unknown> =
    item.sourceKind === "workflow" ? (item.workflowInput ?? {}) : item.userInput || item.title;

  return {
    id: `${label}-${safeId}`,
    name: cleanNote ? truncate(`${cleanNote} · ${item.title}`, 64) : truncate(item.title, 64),
    tags: ["golden", label, item.intentGroup],
    label,
    intentGroup: item.intentGroup,
    health: item.health,
    origin: "session",
    sourceRef: {
      ...(item.conversationId || sourceConversationId
        ? { conversationId: item.conversationId ?? sourceConversationId }
        : {}),
      ...(item.runId ? { runId: item.runId } : {}),
      ...(item.workflowExecutionId ? { workflowExecutionId: item.workflowExecutionId } : {}),
      ...(item.seq !== undefined ? { seq: item.seq } : {}),
      spanSummary: {
        skills: item.skills.map((s) => s.name),
        tools: [...new Set(item.tools.map((t) => t.name))],
        toolErrors: item.tools.filter((t) => t.status === "error").map((t) => t.name),
      },
    },
    input: inputVal,
    graders,
    budget: { maxDurationMs: 120_000, maxToolCalls: 20 },
  };
}

interface AiBatchSynthesisPayload {
  cases?: Array<{
    itemId?: string;
    name?: string;
    rewrittenInput?: string;
    rubric?: string;
    graders?: unknown[];
  }>;
}

export async function synthesizeBatchWithAdvisor(
  input: {
    datasetKind: EvalDatasetKind;
    sourceConversationId?: string;
    items: readonly BatchSynthesisItemInput[];
    useAi?: boolean;
  },
  advisor?: AiJsonAdvisor | null,
): Promise<BatchSynthesisResponse> {
  const heuristics = input.items.map((entry, idx) =>
    buildHeuristicCase(entry, idx, input.sourceConversationId),
  );

  if (input.items.length === 0 || input.useAi === false || !advisor) {
    return {
      datasetKind: input.datasetKind,
      analyzedBy: "heuristic",
      cases: heuristics,
    };
  }

  const sortedAll = [...input.items].sort((a, b) => a.item.timestamp - b.item.timestamp);
  const promptItems = input.items.map((entry) => {
    // Include up to 2 preceding turns from the same intent group so AI can rewrite
    // context-dependent PA follow-ups (e.g. "change that to error only") into a
    // self-contained replayable prompt.
    const priorTopicTurns =
      input.datasetKind === "conversation"
        ? sortedAll
            .filter(
              (other) =>
                other.item.id !== entry.item.id &&
                other.item.intentGroup === entry.item.intentGroup &&
                other.item.timestamp < entry.item.timestamp,
            )
            .slice(-2)
            .map((prev) => ({
              user: truncate(prev.item.userInput, 140),
              assistant: truncate(prev.item.assistantOutput, 140),
            }))
        : [];
    return {
      itemId: entry.item.id,
      label: entry.label,
      intentGroup: entry.item.intentGroup,
      health: entry.item.health,
      healthReasons: entry.item.healthReasons,
      userNote: entry.note?.trim() || undefined,
      ...(priorTopicTurns.length > 0 ? { priorTopicTurns } : {}),
      input: truncate(entry.item.userInput, 260),
      output: truncate(entry.item.assistantOutput, 260),
      skills: entry.item.skills.map((s) => ({ name: s.name, status: s.status })),
      tools: entry.item.tools.slice(0, 10).map((t) => ({
        name: t.name,
        status: t.status,
        ...(t.errorPreview ? { err: truncate(t.errorPreview, 90) } : {}),
      })),
    };
  });

  const res = await advisor.askJson<AiBatchSynthesisPayload>({
    systemPrompt: [
      "You synthesize high-signal Golden Set eval cases from human-labeled production traces (Good / Bad / Redesign).",
      "For each item produce a sharp case `name`, a clear semantic `rubric` (for `llm_judge`), and optional deterministic `graders`.",
      "If `input` is a context-dependent follow-up in a long conversation (uses pronouns/references to `priorTopicTurns`), ALSO set `rewrittenInput` to a self-contained single prompt preserving the exact user intent so it replays cleanly without prior chat history.",
      "Allowed grader types: skill_activated, tool_called, tool_forbidden, workflow_outcome, output_match, llm_judge.",
      "Only emit deterministic graders clearly supported by the trace or userNote; never invent tool names not present in the trace.",
      'Output ONLY strict JSON: {"cases":[{"itemId":"...","name":"...","rewrittenInput":"(optional)","rubric":"...","graders":[...]}]}',
    ].join("\n"),
    userPrompt: JSON.stringify({ datasetKind: input.datasetKind, items: promptItems }),
  });

  if (!res || !Array.isArray(res.data?.cases)) {
    return {
      datasetKind: input.datasetKind,
      analyzedBy: "heuristic",
      cases: heuristics,
    };
  }

  const aiByItemId = new Map(
    res.data.cases
      .filter((c): c is NonNullable<typeof c> & { itemId: string } => typeof c?.itemId === "string")
      .map((c) => [c.itemId, c]),
  );

  const merged: EvalCase[] = input.items.map((entry, idx) => {
    const base = heuristics[idx]!;
    const ai = aiByItemId.get(entry.item.id);
    if (!ai) return base;

    const validatedGraders: GraderSpec[] = [];
    if (Array.isArray(ai.graders)) {
      for (const raw of ai.graders) {
        const parsed = graderSpecSchema.safeParse(raw);
        if (!parsed.success) continue;
        // Guard cross-dataset grader compatibility.
        if (input.datasetKind === "conversation" && parsed.data.type === "workflow_outcome") {
          continue;
        }
        if (input.datasetKind === "workflow" && parsed.data.type === "skill_activated") {
          continue;
        }
        validatedGraders.push(parsed.data);
      }
    }

    const hasJudge = validatedGraders.some((g) => g.type === "llm_judge");
    if (!hasJudge && ai.rubric?.trim()) {
      validatedGraders.push({ type: "llm_judge", rubric: ai.rubric.trim(), minScore: 4 });
    }
    if (validatedGraders.length === 0) {
      validatedGraders.push(...base.graders);
    }

    const rewrittenInput =
      input.datasetKind === "conversation" &&
      typeof ai.rewrittenInput === "string" &&
      ai.rewrittenInput.trim().length > 0
        ? ai.rewrittenInput.trim()
        : base.input;

    return {
      ...base,
      input: rewrittenInput,
      name: ai.name?.trim() ? truncate(ai.name.trim(), 72) : base.name,
      graders: validatedGraders,
    };
  });

  return {
    datasetKind: input.datasetKind,
    analyzedBy: "ai",
    advisorModel: res.modelId,
    cases: merged,
  };
}
