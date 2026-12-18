import type { ChatState, ResponsePart } from "@microsoft/agent-host-protocol";
import { z } from "zod";

/**
 * Attention-management policy for Lark IM delivery (ADR 0061).
 *
 * Web is the full workbench; Lark is the attention & decision rail.
 * - `quiet` (default): replies to Lark-originated turns, urgent human-input
 *   requests (ask/approval), and terminal worker deliveries/blockers land in
 *   Lark. Ordinary Web back-and-forth stays in Web, and internal worker relays
 *   (`result:*` -> next `agent_dispatch`) stay silent in BOTH modes.
 * - `mirror`: opt-in toggle (`/mirror`) that also mirrors Web user turns to
 *   Lark, while still suppressing internal worker relays and multi-part splits.
 */
export type ConversationNotifyMode = "quiet" | "mirror" | "off";

export const DEFAULT_NOTIFY_MODE: ConversationNotifyMode = "quiet";

const DELIVERY_GATE_PREFIX = "⚑ 核验：";
// Match the real product tool names (`dispatch`, `workflow_run`, `steer_worker`,
// plus legacy `agent_dispatch`) with any MCP server prefix (including hyphens
// and underscores, e.g. `mcp__product-tools__dispatch`, `mcp__product_tools__dispatch`).
const DISPATCH_TOOL_RE =
  /^(?:mcp__[a-zA-Z0-9_-]+__)?(?:dispatch|agent_dispatch|workflow_run|steer_worker)$/;

type TurnLike = ChatState["turns"][number] | NonNullable<ChatState["activeTurn"]>;

const PlainRecord = z.record(z.string(), z.unknown());

function recordOf(value: unknown): Record<string, unknown> | undefined {
  const parsed = PlainRecord.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Backend `delivery-gate.ts` writes `⚑ 核验：...` as its own assistant row for
 *  the workbench; it should never be pushed as a standalone IM notification. */
export function isDeliveryGateNote(text: string): boolean {
  return text.trimStart().startsWith(DELIVERY_GATE_PREFIX);
}

/** ADR 0047 run authorization carried in `turn.message._meta.authorization`. */
export function turnAuthorization(turn: TurnLike): string | undefined {
  const msg = recordOf(turn.message);
  const meta = recordOf(msg?._meta);
  const auth = meta?.authorization;
  return typeof auth === "string" && auth.length > 0 ? auth : undefined;
}

/** True when the turn currently has an unanswered ask / approval request. */
export function turnHasPendingInputRequest(turn: TurnLike): boolean {
  for (const part of turn.responseParts) {
    if ((part.kind as string) !== "inputRequest") continue;
    if ("response" in part && part.response !== undefined && part.response !== null) continue;
    return true;
  }
  return false;
}

/** True when the turn successfully dispatched work to another agent or workflow. */
export function turnDispatchedWork(turn: TurnLike): boolean {
  for (const part of turn.responseParts) {
    if ((part.kind as string) !== "toolCall") continue;
    if (!("toolCall" in part)) continue;
    const call = part.toolCall;
    if (!DISPATCH_TOOL_RE.test(call.toolName)) continue;
    const status = call.status as string;
    const failed =
      status === "failed" ||
      status === "cancelled" ||
      ("success" in call && call.success === false);
    if (!failed) return true;
  }
  return false;
}

/** True when a settled `result:*` / `handback:*` turn merely handed the baton
 *  to the next worker without needing human input or encountering a run error. */
export function isQuietHandoffTurn(turn: TurnLike): boolean {
  const auth = turnAuthorization(turn);
  if (!auth?.startsWith("result:") && !auth?.startsWith("handback:")) return false;
  if (turnHasPendingInputRequest(turn)) return false;
  if ("state" in turn && (turn.state as string) === "error") return false;
  return turnDispatchedWork(turn);
}

/** Whether a live `activeTurn` that originated on another surface (not started
 *  from a Lark message) should proactively open a streaming card in Lark. */
export function shouldStartCrossSurfaceCard(input: {
  readonly turn: TurnLike;
  readonly notifyMode: ConversationNotifyMode;
}): boolean {
  // A muted session (`/unbind` writes `off`) produces no proactive cards.
  if (input.notifyMode === "off") return false;

  // Human attention required (approval / ask): ALWAYS surface immediately.
  if (turnHasPendingInputRequest(input.turn)) return true;

  // Worker-result wakeups (`result:*`): never open a card up front because we
  // do not yet know whether the PA is merely relaying to the next worker. If it
  // finishes with a final delivery/blocker, `deliverChatState` sends 1 clean
  // message once settled; if it parks on an ask/approval, the branch above fires.
  const auth = turnAuthorization(input.turn);
  if (auth?.startsWith("result:") || auth?.startsWith("handback:")) return false;

  // Quiet mode keeps ordinary Web chat in Web; mirror mode mirrors it to Lark.
  return input.notifyMode === "mirror";
}

/** Whether a settled turn in `state.turns` should deliver text/images to Lark. */
export function shouldDeliverSettledTurn(input: {
  readonly turn: TurnLike;
  readonly notifyMode: ConversationNotifyMode;
  readonly originatedInLark: boolean;
}): boolean {
  // A muted session produces no delivery, even for final results.
  if (input.notifyMode === "off") return false;

  // Quiet handoffs are suppressed in BOTH quiet and mirror modes.
  if (isQuietHandoffTurn(input.turn)) return false;

  // Worker-result / handback wakeup that did NOT hand off = final delivery,
  // summary, or blocker/failure that the human actually needs to see.
  const auth = turnAuthorization(input.turn);
  if (auth?.startsWith("result:") || auth?.startsWith("handback:")) return true;

  // Turns initiated from Lark always deliver (e.g. fallback if card failed).
  if (input.originatedInLark) return true;

  // Pending input request safety net.
  if (turnHasPendingInputRequest(input.turn)) return true;

  return input.notifyMode === "mirror";
}

/** Helper to check if a response part carries a markdown body. */
export function isMarkdownPart(part: ResponsePart): boolean {
  return (part.kind as string) === "markdown";
}
