"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Send } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { fmtBytes } from "@/components/ops/format";
import { Note } from "@/components/ops/kit";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useConfirm } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EntityLink } from "@/components/ui/entity-link";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RoleAvatar, roleKindOf } from "@/components/ui/role-avatar";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useAgentList } from "@/features/agents/hooks";
import {
  artifactKind,
  type DiffRow,
  type DiffRowKind,
  parseDiff,
} from "@/features/artifacts/artifact-view";
import { useArtifactContent, useDeleteArtifact } from "@/features/artifacts/hooks";
import { artifactDeliveriesQuery } from "@/features/artifacts/queries";
import { nodesQuery } from "@/features/nodes/queries";
import { type ArtifactMeta, api } from "@/lib/api";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { ArtifactPreview, downloadArtifact, storedEncoding } from "./ArtifactPreview";

/** What the document column shows: the file, its diff, or (from a
 *  conversation) its numbered lines to comment on. */
export type ArtifactView = "document" | "diff" | "lines";

const MAX_ROWS = 2000;

const ROW_CLASS: Record<DiffRowKind, string> = {
  add: "bg-[#b4f1d108] text-[#bbe9ce]",
  del: "bg-[#efa49e08] text-[#eeb8b4]",
  ctx: "text-(--body)",
  hunk: "text-[#728b80]",
  meta: "text-(--faint)",
};

const ROW_MARK: Record<DiffRowKind, string> = {
  add: "+",
  del: "\u2212",
  ctx: " ",
  hunk: "@@",
  meta: "",
};

function lineNumbers(row: DiffRow): string {
  const old = row.oldNo === null ? "" : String(row.oldNo);
  const current = row.newNo === null ? "" : String(row.newNo);
  return `${old.padStart(6)}${current.padStart(7)}`;
}

function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text;
}

/** A stored diff as it was written. Nothing here is compared with a repository. */
export function ArtifactDiff({ content }: { content: string }) {
  const [selected, setSelected] = useState("");
  const diff = useMemo(() => parseDiff(content), [content]);
  if (diff.files.length === 0) {
    return (
      <div className="space-y-3 px-8 py-7">
        <p className="text-xs text-(--warn)">
          {t("This file does not hold a recognisable diff. Its text is shown as it is stored.")}
        </p>
        <pre className="wrap-anywhere font-mono text-[11px]/[1.8] text-(--body)">{content}</pre>
      </div>
    );
  }
  const file = diff.files.find((candidate) => candidate.path === selected) ?? diff.files[0];
  if (file === undefined) return null;
  const shown = file.rows.slice(0, MAX_ROWS);
  const several = diff.files.length > 1;

  return (
    <div>
      <div className="flex flex-wrap items-center gap-4 border-b border-(--hairline) px-6 py-[15px] font-mono text-[10px] text-(--mute)">
        <span>{t("{count} files", { count: diff.files.length })}</span>
        <span>
          <span className="text-(--primary)">+{diff.additions}</span>{" "}
          <span className="text-(--err)">−{diff.deletions}</span>
        </span>
      </div>
      <div className={cn("grid", several && "sm:grid-cols-[175px_1fr]")}>
        {several && (
          <div className="border-b border-(--hairline) p-2 sm:border-r sm:border-b-0 sm:px-2.5 sm:py-4">
            {diff.files.map((candidate) => (
              <button
                key={candidate.path}
                type="button"
                onClick={() => setSelected(candidate.path)}
                className={cn(
                  "block w-full rounded-md p-2.5  text-left font-mono text-[10px] transition-colors",
                  candidate.path === file.path
                    ? "bg-[#b4f1d10a] text-(--primary)"
                    : "text-(--mute) hover:text-(--ink)",
                )}
              >
                {candidate.path}
              </button>
            ))}
          </div>
        )}
        <div className="min-h-[230px] overflow-auto bg-[#14191b] py-[15px] font-mono text-[11px]/8">
          {shown.map((row, index) => (
            <div key={index} className={cn("flex whitespace-pre pr-4", ROW_CLASS[row.kind])}>
              <span className="w-14 shrink-0 select-none text-[10px] text-(--faint)">
                {lineNumbers(row)}
              </span>
              <span className="w-5 shrink-0 select-none">{ROW_MARK[row.kind]}</span>
              <span>{row.text}</span>
            </div>
          ))}
          {file.rows.length > MAX_ROWS && (
            <p className="px-5 pt-2 text-[10px] text-(--faint)">
              {t("+{count} more rows", { count: file.rows.length - MAX_ROWS })}
            </p>
          )}
        </div>
      </div>
      <p className="border-t border-(--hairline) px-6 py-[15px] text-[10px]/relaxed text-(--mute)">
        {t(
          "The diff as it was stored. Nothing was compared with a repository, merged or pushed from here.",
        )}
      </p>
    </div>
  );
}

function SideRow({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="border-b border-(--hairline) py-3 last:border-b-0">
      <small className="mb-[5px] block text-[10px] text-(--faint)">{name}</small>
      <div className="wrap-anywhere text-[11px] font-medium">{children}</div>
    </div>
  );
}

/** Where a stored file came from, as the product recorded it. What was not
 *  recorded says so; nothing is inferred. */
function ArtifactSidebar({ artifact }: { artifact: ArtifactMeta }) {
  const { data: agents } = useAgentList();
  const source = artifact.source;
  const agentId = source?.agentId;
  const member = agentId === undefined ? undefined : agents?.find((a) => a.id === agentId);
  let memberName = t("No member recorded");
  if (agentId !== undefined) memberName = agentId;
  if (member !== undefined) memberName = member.name;
  const nameClass = "text-(--primary-deep) hover:text-(--primary)";

  const labels = artifact.labels;
  const resolvedMemberName = labels?.agentName ?? (member !== undefined ? member.name : memberName);

  return (
    <aside className="border-t border-(--hairline) px-5 py-6 md:border-l md:border-t-0">
      <h4 className="mb-[18px] text-[10px] uppercase tracking-[1px] text-(--faint)">
        {t("Source and evidence")}
      </h4>
      <div className="mb-[19px] flex items-center gap-2.5">
        {member !== undefined && (
          <RoleAvatar kind={roleKindOf(member)} name={member.name} size="sm" />
        )}
        <div className="min-w-0">
          {agentId !== undefined ? (
            <Link
              href={`/team/${agentId}`}
              className={cn("block truncate text-[11px] font-[550]", nameClass)}
            >
              {resolvedMemberName}
            </Link>
          ) : (
            <span className="block truncate text-[11px] font-[550] text-(--mute)">
              {resolvedMemberName}
            </span>
          )}
          <small className="block truncate font-mono text-[10px] text-(--faint)">
            {artifact.url}
          </small>
        </div>
      </div>
      <SideRow name={t("Requirement")}>
        {source?.requirementId !== undefined ? (
          <EntityLink
            kind="requirement"
            id={source.requirementId}
            label={labels?.requirementTitle}
            href={`/requirements/${encodeURIComponent(source.requirementId)}`}
          />
        ) : (
          <span className="text-(--mute)">{t("Not recorded")}</span>
        )}
      </SideRow>
      <SideRow name={t("Conversation")}>
        {source?.conversationId !== undefined ? (
          <EntityLink
            kind="conversation"
            id={source.conversationId}
            label={labels?.conversationTitle}
            href={`/chat/${encodeURIComponent(source.conversationId)}`}
          />
        ) : (
          <span className="text-(--mute)">{t("Not recorded")}</span>
        )}
      </SideRow>
      {source?.projectId !== undefined && (
        <SideRow name={t("Project")}>
          <EntityLink
            kind="project"
            id={source.projectId}
            label={labels?.projectName}
            href={`/team/projects/${encodeURIComponent(source.projectId)}`}
          />
        </SideRow>
      )}
      {source?.workflowExecutionId !== undefined && (
        <SideRow name={t("Workflow")}>
          <EntityLink
            kind="execution"
            id={source.workflowExecutionId}
            label={labels?.workflowName}
            showSecondaryId
          />
        </SideRow>
      )}
      <SideRow name={t("Run")}>
        {source?.runId !== undefined ? (
          <EntityLink
            kind="run"
            id={source.runId}
            label={agentId !== undefined ? resolvedMemberName : undefined}
            showSecondaryId
            href={`/system/runs/${encodeURIComponent(source.runId)}`}
          />
        ) : (
          <span className="text-(--mute)">{t("Not recorded")}</span>
        )}
      </SideRow>
      {artifact.nodeId && artifact.nodeId !== "local" && (
        <SideRow name={t("Machine")}>
          <span className="font-mono text-(--ink)">{artifact.nodeId}</span>
        </SideRow>
      )}
      <SideRow name={t("Evidence")}>
        <span className="text-(--warn)">{t("Not available")}</span>
        <Note className="mt-1">
          {t("The product keeps no check, review or revision for a stored file.")}
        </Note>
      </SideRow>
      <p className="mt-4 text-[10px]/[1.8] text-(--faint)">
        {t("Reading this is not approving a merge, and it does not accept a delivery.")}
      </p>
    </aside>
  );
}

/** The detail of one stored file: the document on the left, where it came
 *  from on the right. Reading it changes nothing. `lines` supplies the
 *  commentable-lines view a conversation opens. */
export function ArtifactDetail({
  artifact,
  view,
  lines,
  children,
}: {
  artifact: ArtifactMeta;
  view: ArtifactView;
  lines?: (content: string) => ReactNode;
  children?: ReactNode;
}) {
  const content = useArtifactContent(artifact.url, artifact.updatedAt);
  const data = content.data;

  let body: ReactNode = <p className="px-8 py-10 text-xs text-(--mute)">{t("Loading…")}</p>;
  if (content.isError) {
    body = (
      <p className="px-8 py-10 text-xs text-(--err)">
        {t("The file could not be loaded: {reason}", { reason: reasonOf(content.error) })}
      </p>
    );
  }
  if (data !== undefined && view === "diff") body = <ArtifactDiff content={data.content} />;
  if (data !== undefined && view === "lines" && lines !== undefined) {
    body = lines(data.content);
  }
  if (data !== undefined && view === "document") {
    body = (
      <>
        <ArtifactPreview
          artifact={artifact}
          content={data.content}
          encoding={storedEncoding(data.encoding)}
        />
        {children}
      </>
    );
  }

  return (
    <div className="grid md:grid-cols-[minmax(0,1fr)_230px]">
      <div className="min-h-[320px] min-w-0">{body}</div>
      <ArtifactSidebar artifact={artifact} />
    </div>
  );
}

/** Explicit ADR 0089 Phase C cross-node artifact delivery dialog + recent audit log. */
function DeliverArtifactDialog({
  artifact,
  open,
  onClose,
}: {
  artifact: ArtifactMeta | null;
  open: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const nodesList = useQuery({ ...nodesQuery(), enabled: open });
  const deliveriesQuery = useQuery({
    ...artifactDeliveriesQuery(artifact?.url, 5),
    enabled: open && artifact !== null,
  });

  const nodes = useMemo(() => nodesList.data?.nodes ?? [], [nodesList.data?.nodes]);
  const [toNode, setToNode] = useState("local");
  const [destPath, setDestPath] = useState("");
  const [force, setForce] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const artifactUrl = artifact?.url ?? null;
  const artifactFilename = artifact?.filename ?? "";

  useEffect(() => {
    if (!open || artifactUrl === null) return;
    const defaultNode =
      nodes.find((n) => n.nodeId !== "local" && n.status === "online") ?? nodes[0];
    const pickedId = defaultNode?.nodeId ?? "local";
    setToNode(pickedId);
    const firstRoot = defaultNode?.roots?.[0]?.replace(/:(ro|rw)$/, "") ?? "";
    setDestPath(firstRoot ? `${firstRoot.replace(/\/+$/, "")}/${artifactFilename}` : "");
    setForce(false);
  }, [open, artifactUrl, artifactFilename, nodes]);

  const selectedLabel = (() => {
    if (toNode === "local") return t("Local Hub (this host)");
    const matched = nodes.find((n) => n.nodeId === toNode);
    return matched ? `${matched.name} (${matched.status})` : toNode;
  })();

  function handleNodeChange(nextId: string | null) {
    const id = nextId ?? "local";
    setToNode(id);
    if (artifact) {
      const matched = nodes.find((n) => n.nodeId === id);
      const root = matched?.roots?.[0]?.replace(/:(ro|rw)$/, "") ?? "";
      if (root) setDestPath(`${root.replace(/\/+$/, "")}/${artifact.filename}`);
    }
  }

  async function submit(): Promise<void> {
    if (!artifact || !destPath.trim() || submitting) return;
    setSubmitting(true);
    try {
      const rec = await api.deliverArtifact({
        artifactUrl: artifact.url,
        toNode,
        destPath: destPath.trim(),
        force,
      });
      if (rec.reused) {
        toast.success(t("Already delivered (reused matching SHA-256)"));
      } else {
        toast.success(
          t("Delivered {bytes} to {node}", { bytes: fmtBytes(rec.bytes), node: rec.targetNode }),
        );
      }
      void qc.invalidateQueries({
        queryKey: artifactDeliveriesQuery(artifact.url, 5).queryKey,
      });
    } catch (error) {
      toast.error(t("Delivery failed: {reason}", { reason: reasonOf(error) }));
    } finally {
      setSubmitting(false);
    }
  }

  const deliveries = deliveriesQuery.data?.deliveries ?? [];

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("Deliver to machine")}</DialogTitle>
          <DialogDescription>
            {t("Copy this artifact explicitly to a writable directory on a target machine.")}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label className="text-xs text-(--mute)">{t("Target machine")}</Label>
            <Select value={toNode} onValueChange={handleNodeChange}>
              <SelectTrigger className="w-full" aria-label={t("Target machine")}>
                <SelectValue render={() => selectedLabel} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="local">{t("Local Hub (this host)")}</SelectItem>
                {nodes
                  .filter((n) => n.nodeId !== "local")
                  .map((n) => (
                    <SelectItem key={n.nodeId} value={n.nodeId}>
                      {n.name} ({n.status})
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="artifact-deliver-dest" className="text-xs text-(--mute)">
              {t("Destination path")}
            </Label>
            <Input
              id="artifact-deliver-dest"
              className="font-mono text-xs"
              value={destPath}
              onChange={(e) => setDestPath(e.target.value)}
              placeholder="/path/inside/allowed-rw-root/file.txt"
            />
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-xs text-(--body)">
            <Checkbox checked={force} onCheckedChange={(v) => setForce(v === true)} />
            <span>{t("Overwrite if a different file exists")}</span>
          </label>
          <div className="border-t border-(--hairline) pt-3">
            <p className="mb-1.5 text-[11px] font-medium text-(--mute)">{t("Recent deliveries")}</p>
            {deliveries.length === 0 ? (
              <p className="text-[11px] text-(--faint)">
                {t("No deliveries recorded for this artifact yet.")}
              </p>
            ) : (
              <ul className="space-y-1 text-[11px]">
                {deliveries.map((d) => (
                  <li
                    key={d.id}
                    className="flex items-center justify-between gap-2 rounded border border-(--hairline) bg-(--canvas-soft) px-2.5 py-1.5 font-mono"
                  >
                    <span className="truncate text-(--ink)">
                      {d.targetNode}:{d.destPath}
                    </span>
                    <span
                      className={cn(
                        "shrink-0 text-[10px]",
                        d.status === "completed"
                          ? "text-(--primary)"
                          : d.status === "failed"
                            ? "text-(--err)"
                            : "text-(--mute)",
                      )}
                    >
                      {d.status} · {fmtBytes(d.bytes)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            {t("Cancel")}
          </Button>
          <Button size="sm" disabled={!destPath.trim() || submitting} onClick={() => void submit()}>
            {submitting ? t("Delivering…") : t("Deliver")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The gallery's detail: a wide dialog over the page. Its actions only read
 *  (download), explicitly deliver to a machine, or delete (after a confirm). */
export function ArtifactDetailDialog({
  artifact,
  onClose,
}: {
  artifact: ArtifactMeta | null;
  onClose: () => void;
}) {
  const [view, setView] = useState<ArtifactView>("document");
  const [deliverOpen, setDeliverOpen] = useState(false);
  const { confirm, dialog: confirmDialog } = useConfirm();
  const remove = useDeleteArtifact();
  const isChange = artifact !== null && artifactKind(artifact) === "change";

  async function removeArtifact(): Promise<void> {
    if (artifact === null) return;
    const ok = await confirm({
      title: t('Delete "{name}"?', { name: artifact.filename }),
      description: t("The file is removed from the registry. This cannot be undone."),
      confirmText: t("Delete"),
      destructive: true,
    });
    if (!ok) return;
    try {
      await remove.mutateAsync(artifact.url);
      onClose();
    } catch (error) {
      toast.error(t("Delete failed: {reason}", { reason: reasonOf(error) }));
    }
  }

  return (
    <>
      <Dialog
        open={artifact !== null}
        onOpenChange={(next) => {
          if (next) return;
          setView("document");
          setDeliverOpen(false);
          onClose();
        }}
      >
        <DialogContent className="gap-0 p-0 sm:max-w-4xl">
          {artifact !== null && (
            <>
              <DialogHeader className="border-b border-(--hairline) px-[25px] py-[18px]">
                <p className="text-[9px] tracking-[1.8px] uppercase text-(--faint)">
                  {t("Evidence gallery")}
                </p>
                <DialogTitle className="truncate text-[18px] font-[550] tracking-[-0.5px]">
                  {artifact.filename}
                </DialogTitle>
                <DialogDescription className="truncate font-mono text-[10px]">
                  {artifact.folder} · {fmtBytes(artifact.size)} ·{" "}
                  {new Date(artifact.updatedAt).toLocaleString()}
                </DialogDescription>
              </DialogHeader>
              <div className="max-h-[66vh] overflow-y-auto">
                <ArtifactDetail artifact={artifact} view={view} />
              </div>
              <DialogFooter className="mt-0 items-center">
                <span className="mr-auto text-[10px] text-(--faint)">
                  {t("Opening this view changes nothing.")}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-(--err)"
                  onClick={() => void removeArtifact()}
                >
                  {t("Delete")}
                </Button>
                <Button variant="outline" size="sm" onClick={() => setDeliverOpen(true)}>
                  <Send className="size-3.5" />
                  {t("Deliver to machine")}
                </Button>
                <Button variant="outline" size="sm" onClick={() => void downloadArtifact(artifact)}>
                  {t("Download")}
                </Button>
                {isChange && (
                  <Button size="sm" onClick={() => setView(view === "diff" ? "document" : "diff")}>
                    {view === "diff" ? t("Back to the file") : t("View diff")}
                  </Button>
                )}
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
      <DeliverArtifactDialog
        artifact={artifact}
        open={deliverOpen}
        onClose={() => setDeliverOpen(false)}
      />
      {confirmDialog}
    </>
  );
}
