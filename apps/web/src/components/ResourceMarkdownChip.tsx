"use client";

import { formatResourceUri, type ResourceRef, resourceWebHref } from "@chengchenccc/api-contract";
import { BookOpen, Bot, FolderGit2, GitBranch, MessageSquare, Sparkles } from "lucide-react";
import Link from "next/link";
import { t } from "@/lib/i18n";

function chipMeta(ref: Exclude<ResourceRef, { kind: "artifact" | "requirement" }>): {
  icon: typeof GitBranch;
  kindLabel: string;
  label: string;
} {
  switch (ref.kind) {
    case "workflow":
      return {
        icon: GitBranch,
        kindLabel: t("Ref kind: workflow"),
        label: ref.executionId
          ? `${ref.workflowId} · #${ref.executionId.slice(0, 8)}`
          : ref.workflowId,
      };
    case "wiki":
      return {
        icon: BookOpen,
        kindLabel: t("Ref kind: wiki"),
        label: ref.heading ? `${ref.path}#${ref.heading}` : ref.path,
      };
    case "project":
      return {
        icon: FolderGit2,
        kindLabel: t("Ref kind: project"),
        label: ref.branch
          ? `${ref.projectId.slice(0, 10)}@${ref.branch}`
          : ref.path
            ? `${ref.projectId.slice(0, 10)}/${ref.path}`
            : ref.projectId.slice(0, 12),
      };
    case "chat":
      return {
        icon: MessageSquare,
        kindLabel: t("Ref kind: chat"),
        label: ref.seq
          ? `${ref.conversationId.slice(0, 10)} #${ref.seq.start}${ref.seq.end ? `-${ref.seq.end}` : ""}`
          : ref.conversationId.slice(0, 12),
      };
    case "agent":
      return {
        icon: Bot,
        kindLabel: t("Ref kind: agent"),
        label: ref.agentId,
      };
    case "skill":
      return {
        icon: Sparkles,
        kindLabel: t("Ref kind: skill"),
        label: `${ref.packId}/${ref.skillName}`,
      };
  }
}

/** Inline semantic chip for domain URIs (`workflow://`, `wiki://`, `project://`,
 *  `chat://`, `agent://`) rendered inside Markdown messages. */
export function ResourceMarkdownChip({
  resource,
}: {
  resource: Exclude<ResourceRef, { kind: "artifact" | "requirement" }>;
}) {
  const href = resourceWebHref(resource);
  const canonical = formatResourceUri(resource);
  const { icon: Icon, kindLabel, label } = chipMeta(resource);

  if (!href) return <span className="font-mono text-xs">{canonical}</span>;

  return (
    <Link
      href={href}
      title={canonical}
      className="mx-0.5 inline-flex max-w-full items-center gap-1.5 rounded-full border border-(--hairline) bg-white/4 px-2.5 py-0.5 align-baseline text-xs font-medium text-(--ink) no-underline transition-colors hover:border-(--primary)/45 hover:bg-(--primary)/10 hover:text-(--primary)"
    >
      <Icon className="size-3 shrink-0 text-(--primary)" aria-hidden />
      <span className="shrink-0 text-[10px] text-(--mute)">{kindLabel}</span>
      <span className="truncate font-mono text-[11px]">{label}</span>
    </Link>
  );
}
