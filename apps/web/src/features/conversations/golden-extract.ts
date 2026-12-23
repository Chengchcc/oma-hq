import { extractText } from "@chengchenccc/message";
import type { EvalSuiteRow } from "@/lib/api";
import type { UiItem } from "@/lib/conversation-reducer";
import { type EvalTargetKind, slugifySuiteId, splitCsv } from "../ops/eval-form";

export interface ConversationTurn {
  readonly id: string;
  readonly index: number;
  readonly seq: number;
  readonly userText: string;
  readonly assistantText: string;
  readonly toolsUsed: readonly string[];
  readonly hadDispatch: boolean;
  readonly hadAsk: boolean;
}

export type GoldenTurnMode = "positive" | "negative";

function collectToolNamesFromItem(item: Extract<UiItem, { kind: "message" }>): string[] {
  const names: string[] = [];
  for (const block of item.content.blocks ?? []) {
    if (block.type === "tool_use" && typeof block.name === "string" && block.name.trim()) {
      if (!names.includes(block.name)) names.push(block.name);
    }
  }
  return names;
}

/** Pair non-undone human messages with their following agent reply(ies) so users
 *  can build a Golden Set directly from a real chat without opening telemetry runs. */
export function extractConversationTurns(items: readonly UiItem[]): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  let current: {
    id: string;
    seq: number;
    userText: string;
    assistantParts: string[];
    toolsUsed: string[];
    hadDispatch: boolean;
    hadAsk: boolean;
  } | null = null;

  const flush = () => {
    if (!current) return;
    const userText = current.userText.trim();
    if (!userText) {
      current = null;
      return;
    }
    turns.push({
      id: current.id,
      index: turns.length + 1,
      seq: current.seq,
      userText,
      assistantText: current.assistantParts.join("\n").trim(),
      toolsUsed: current.toolsUsed,
      hadDispatch: current.hadDispatch,
      hadAsk: current.hadAsk,
    });
    current = null;
  };

  for (const item of items) {
    if (item.kind === "ask") {
      if (current) {
        current.hadAsk = true;
        if (!current.toolsUsed.includes("ask_question")) {
          current.toolsUsed.push("ask_question");
        }
      }
      continue;
    }
    if (item.kind !== "message" || item.undone) continue;

    if (item.sender.kind === "human") {
      flush();
      const text = extractText(item.content).trim();
      if (!text) continue;
      current = {
        id: `turn-${item.seq}`,
        seq: item.seq,
        userText: text,
        assistantParts: [],
        toolsUsed: [],
        hadDispatch: false,
        hadAsk: false,
      };
      continue;
    }

    if (item.sender.kind === "agent" && current) {
      const text = extractText(item.content).trim();
      if (text) current.assistantParts.push(text);
      if (item.dispatchTo) {
        current.hadDispatch = true;
        if (!current.toolsUsed.includes("dispatch")) {
          current.toolsUsed.push("dispatch");
        }
      }
      for (const tool of collectToolNamesFromItem(item)) {
        if (!current.toolsUsed.includes(tool)) current.toolsUsed.push(tool);
        if (tool === "dispatch") current.hadDispatch = true;
        if (tool === "ask_question") current.hadAsk = true;
      }
    }
  }
  flush();
  return turns;
}

/** Build an EvalSuite payload by appending selected chat turns into an existing
 *  suite or creating a fresh Golden Set suite. */
export function buildGoldenSuiteFromTurns(input: {
  conversationId: string;
  turns: readonly ConversationTurn[];
  selectedIds: readonly string[];
  mode: GoldenTurnMode;
  existingSuite: EvalSuiteRow | null;
  newSuiteId: string;
  newSuiteName: string;
  targetKind: EvalTargetKind;
  targetRef: string;
  expectedContains?: string;
  forbiddenContains?: string;
}): { suiteId: string; payload: Record<string, unknown>; addedCount: number } {
  const selected = input.turns.filter((turn) => input.selectedIds.includes(turn.id));
  if (selected.length === 0) {
    throw new Error("Select at least one conversation turn");
  }

  const suiteId = (input.existingSuite?.id ?? input.newSuiteId).trim();
  if (!suiteId) throw new Error("Suite ID is required");
  const targetKind = input.existingSuite?.target?.kind ?? input.targetKind;
  const targetRef = (input.existingSuite?.target?.ref ?? input.targetRef).trim();
  if (!targetRef) throw new Error("Target reference is required");

  const contains = splitCsv(input.expectedContains ?? "");
  const notContains = splitCsv(input.forbiddenContains ?? "");
  const convPrefix = input.conversationId.slice(0, 6);

  const newCases = selected.map((turn) => {
    const graders: Array<Record<string, unknown>> = [];

    if (targetKind === "skill") {
      graders.push({
        type: "skill_activated",
        skillName: targetRef,
        expected: true,
      });
    } else if (targetKind === "agent") {
      if (input.mode === "positive") {
        if (turn.hadDispatch) {
          graders.push({ type: "tool_called", toolName: "dispatch", minCalls: 1 });
        } else if (turn.hadAsk) {
          graders.push({ type: "tool_called", toolName: "ask_question", minCalls: 1 });
        } else {
          graders.push({ type: "tool_forbidden", toolName: "dispatch" });
          graders.push({ type: "tool_forbidden", toolName: "ask_question" });
        }
      } else if (turn.hadDispatch) {
        graders.push({ type: "tool_forbidden", toolName: "dispatch" });
      }
    }

    if (contains.length > 0 || notContains.length > 0) {
      graders.push({
        type: "output_match",
        ...(contains.length > 0 ? { contains } : {}),
        ...(notContains.length > 0 ? { notContains } : {}),
      });
    }

    if (graders.length === 0) {
      graders.push({
        type: "output_match",
        notContains: ["Internal server error"],
      });
    }

    return {
      id: `chat-${convPrefix}-t${turn.seq}`,
      name: turn.userText.slice(0, 56),
      tags: ["golden", input.mode === "positive" ? "good-example" : "regression"],
      input: targetKind === "workflow" ? { message: turn.userText } : turn.userText,
      graders,
      budget: { maxDurationMs: 120_000, maxToolCalls: 20 },
    };
  });

  if (input.existingSuite) {
    const newIds = new Set(newCases.map((c) => c.id));
    const kept = input.existingSuite.cases.filter((c) => !newIds.has(c.id));
    return {
      suiteId,
      addedCount: newCases.length,
      payload: {
        id: input.existingSuite.id,
        name: input.existingSuite.name,
        description: input.existingSuite.description ?? "",
        ...(input.existingSuite.target ? { target: input.existingSuite.target } : {}),
        ...(input.existingSuite.defaultModel
          ? { defaultModel: input.existingSuite.defaultModel }
          : {}),
        defaultTrials: input.existingSuite.defaultTrials ?? 1,
        ...(input.existingSuite.budget ? { budget: input.existingSuite.budget } : {}),
        cases: [...kept, ...newCases],
      },
    };
  }

  return {
    suiteId,
    addedCount: newCases.length,
    payload: {
      id: suiteId,
      name: input.newSuiteName.trim() || suiteId,
      description: `Golden set collected from conversation ${input.conversationId.slice(0, 10)}`,
      target: { kind: targetKind, ref: targetRef },
      defaultTrials: 1,
      budget: { concurrency: 2, maxTotalCostUsd: 0.5 },
      cases: newCases,
    },
  };
}

export function defaultGoldenSuiteId(kind: EvalTargetKind, ref: string): string {
  return `${slugifySuiteId(kind, ref)}-golden`;
}
