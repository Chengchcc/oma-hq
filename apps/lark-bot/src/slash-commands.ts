/**
 * Slash-command parser & help text shared by `ingest.ts` (execution) and
 * `main.ts` (`MergeHold` bypass) so command recognition never drifts between
 * layers.
 */

import type { ConversationNotifyMode } from "./attention-policy.js";

export type SlashCommand =
  | { kind: "new"; initialPrompt?: string }
  | { kind: "bind"; conversationId: string | null; notifyMode?: ConversationNotifyMode }
  | { kind: "unbind"; conversationId: string | null; invalidArgument?: boolean }
  | { kind: "notify_mode"; mode: ConversationNotifyMode | null }
  | { kind: "compact" }
  | { kind: "stop" }
  | { kind: "run_list" }
  | { kind: "run"; workflowId: string; prompt: string }
  | { kind: "help" };

export const SLASH_HELP_TEXT = [
  "可用命令：",
  "- /new [消息]（或 /clear）— 开启全新对话（可附带首条消息）",
  "- /bind <会话ID> [--mirror] — 将当前飞书群/话题绑定到已有的 Web 会话（默认安静模式）",
  "- /unbind [会话ID] — 解绑当前会话并关闭其未绑定通知兜底（/bind 可重新开启）",
  "- /quiet — 切换为安静模式（仅推送飞书回复、审批/提问与最终交付，不刷屏）",
  "- /mirror — 切换为镜像模式（同步推送 Web 端普通对话到飞书）",
  "- /notify — 查看当前通知模式（也可使用 /notify quiet 或 /notify mirror）",
  "- /compact — 压缩当前对话的历史上下文",
  "- /stop — 停止当前会话正在运行的任务",
  "- /run — 列出可用的 workflow",
  "- /run <名字> [说明] — 启动指定 workflow",
  "- /help — 显示此帮助",
].join("\n");

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Strip leading Feishu @mention tokens (`@_user_1` or `@DisplayName`) that
 *  appear in `event.mentions` so group commands like `@Bot /new` parse cleanly
 *  without ever stripping unmentioned literal text. */
export function stripLeadingMentions(
  content: string,
  mentions?: ReadonlyArray<{ key: string; name: string }>,
): string {
  let rest = content.trim();
  if (!mentions || mentions.length === 0) return rest;
  const tokens: string[] = [];
  for (const m of mentions) {
    if (m.key.trim().length > 0) tokens.push(m.key.trim());
    if (m.name.trim().length > 0) tokens.push(`@${m.name.trim()}`);
  }
  if (tokens.length === 0) return rest;
  // Longest token first so `@Bot Name` matches before `@Bot`.
  tokens.sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`^(?:${tokens.map(escapeRegex).join("|")})(?:\\s+|$)`, "i");
  for (;;) {
    const next = rest.replace(pattern, "").trimStart();
    if (next === rest) break;
    rest = next;
  }
  return rest.trim();
}

/** Extract a canonical conversation ID from a raw `/bind` argument: accepts
 *  plain IDs (`conv_abc`), `chats://conv_abc`, or full Web URLs
 *  (`https://host/chat/conv_abc?foo=1#bar`). */
function normalizeBindConversationId(raw: string): string | null {
  let token = raw.trim();
  if (!token) return null;
  if (token.startsWith("chats://")) {
    token = token.slice("chats://".length);
  } else {
    const urlMatch = /^https?:\/\/[^\s/]+\/chat\/([^/?#\s]+)/i.exec(token);
    if (urlMatch?.[1]) {
      try {
        token = decodeURIComponent(urlMatch[1]);
      } catch {
        token = urlMatch[1];
      }
    }
  }
  token = token.split(/[?#\s]/)[0]?.replace(/\/+$/, "") ?? "";
  if (!/^[A-Za-z0-9._:-]+$/.test(token)) return null;
  return token;
}

export function parseSlashCommand(
  content: string,
  mentions?: ReadonlyArray<{ key: string; name: string }>,
): SlashCommand | null {
  const cleaned = stripLeadingMentions(content, mentions);
  if (!cleaned.startsWith("/")) return null;

  if (cleaned === "/stop") return { kind: "stop" };
  if (cleaned === "/compact") return { kind: "compact" };
  if (cleaned === "/help") return { kind: "help" };
  if (cleaned === "/clear") return { kind: "new" };
  if (cleaned === "/new") return { kind: "new" };
  if (cleaned === "/quiet") return { kind: "notify_mode", mode: "quiet" };
  if (cleaned === "/mirror") return { kind: "notify_mode", mode: "mirror" };
  if (cleaned === "/notify") return { kind: "notify_mode", mode: null };
  const notifyMatch = /^\/notify\s+(quiet|mirror)$/i.exec(cleaned);
  if (notifyMatch?.[1]) {
    return {
      kind: "notify_mode",
      mode: notifyMatch[1].toLowerCase() === "mirror" ? "mirror" : "quiet",
    };
  }

  if (cleaned === "/bind") return { kind: "bind", conversationId: null };
  const bindMatch = /^\/bind\s+([\s\S]+)$/.exec(cleaned);
  if (bindMatch?.[1]) {
    const tokens = bindMatch[1].trim().split(/\s+/).filter(Boolean);
    let notifyMode: ConversationNotifyMode | undefined;
    const rest: string[] = [];
    for (const tok of tokens) {
      if (tok === "--mirror" || tok === "mirror") notifyMode = "mirror";
      else if (tok === "--quiet" || tok === "quiet") notifyMode = "quiet";
      else rest.push(tok);
    }
    return {
      kind: "bind",
      conversationId: normalizeBindConversationId(rest[0] ?? ""),
      ...(notifyMode ? { notifyMode } : {}),
    };
  }

  if (cleaned === "/unbind") return { kind: "unbind", conversationId: null };
  const unbindMatch = /^\/unbind\s+([\s\S]+)$/.exec(cleaned);
  if (unbindMatch?.[1]) {
    const conversationId = normalizeBindConversationId(unbindMatch[1].trim().split(/\s+/)[0] ?? "");
    if (!conversationId) {
      return { kind: "unbind", conversationId: null, invalidArgument: true };
    }
    return { kind: "unbind", conversationId };
  }

  const newWithPrompt = /^\/new\s+([\s\S]+)$/.exec(cleaned);
  if (newWithPrompt?.[1]) {
    return { kind: "new", initialPrompt: newWithPrompt[1].trim() };
  }

  if (cleaned === "/run") return { kind: "run_list" };
  const runMatch = /^\/run\s+([A-Za-z0-9._-]+)(?:\s+([\s\S]+))?$/.exec(cleaned);
  if (runMatch?.[1]) {
    return { kind: "run", workflowId: runMatch[1], prompt: runMatch[2] ?? "" };
  }

  return null;
}
