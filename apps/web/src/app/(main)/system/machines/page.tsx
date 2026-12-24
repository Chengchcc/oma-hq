"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  Check,
  Copy,
  Cpu,
  HardDrive,
  Laptop,
  Plus,
  RefreshCw,
  Server,
  ShieldOff,
  Terminal,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Page, PageBody, PageHeader } from "@/components/page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { nodeKeys, nodesQuery } from "@/features/nodes/queries";
import { api } from "@/lib/api";
import { t } from "@/lib/i18n";

function Bar({ pct, tone = "ok" }: { pct: number; tone?: "ok" | "warn" | "err" }) {
  const clamped = Math.max(0, Math.min(100, pct));
  const fill = tone === "err" ? "bg-(--err)" : tone === "warn" ? "bg-amber-400" : "bg-(--primary)";
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
      <div
        className={`h-full rounded-full transition-all ${fill}`}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}

export default function MachinesPage() {
  const queryClient = useQueryClient();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const nodesQ = useQuery(nodesQuery());
  const nodes = nodesQ.data?.nodes ?? [];

  const [pairOpen, setPairOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [pairResult, setPairResult] = useState<{
    token: string;
    command: string;
    expiresAt: number;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  const mintMutation = useMutation({
    mutationFn: (machineLabel: string) =>
      api.createNodePairingToken(machineLabel.trim() ? { label: machineLabel.trim() } : {}),
    onSuccess: (res) => {
      setPairResult({ token: res.token, command: res.command, expiresAt: res.expiresAt });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (nodeId: string) => api.revokeNode(nodeId),
    onSuccess: () => {
      toast.success(t("Node revoked"));
      void queryClient.invalidateQueries({ queryKey: nodeKeys.all });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (nodeId: string) => api.deleteNode(nodeId),
    onSuccess: () => {
      toast.success(t("Node removed"));
      void queryClient.invalidateQueries({ queryKey: nodeKeys.all });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const onlineCount = nodes.filter((n) => n.status === "online").length;
  const totalCores = nodes.reduce((sum, n) => sum + (n.live.metrics?.cpuCount ?? 0), 0);
  const totalMemGb =
    Math.round((nodes.reduce((sum, n) => sum + (n.live.metrics?.memTotalMb ?? 0), 0) / 1024) * 10) /
    10;
  const activeAcp = nodes.reduce((sum, n) => sum + n.live.activeAcp, 0);
  const activePty = nodes.reduce((sum, n) => sum + n.live.activePty, 0);
  const totalAlerts = nodes.reduce((sum, n) => sum + n.live.problems.length, 0);

  async function handleRevoke(nodeId: string, name: string) {
    const ok = await confirm({
      title: `${t("Revoke node")}: ${name}`,
      description: t(
        "Revoke this machine? Its active connection will disconnect immediately and saved credentials will stop working.",
      ),
      confirmText: t("Revoke node"),
      destructive: true,
    });
    if (ok) revokeMutation.mutate(nodeId);
  }

  async function handleDelete(nodeId: string, name: string) {
    const ok = await confirm({
      title: `${t("Remove machine")}: ${name}`,
      description: t("Remove this machine from the registry?"),
      confirmText: t("Remove machine"),
      destructive: true,
    });
    if (ok) deleteMutation.mutate(nodeId);
  }

  function copyCommand() {
    if (!pairResult) return;
    void navigator.clipboard.writeText(pairResult.command);
    setCopied(true);
    toast.success(t("Command copied"));
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <Page>
      <PageHeader
        title={t("Machines")}
        subtitle={t("Manage local and remote execution nodes connected to this Hub.")}
        actions={
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void queryClient.invalidateQueries({ queryKey: nodeKeys.all })}
            >
              <RefreshCw className="size-3.5" />
              {t("Refresh")}
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setPairResult(null);
                setLabel("");
                setPairOpen(true);
              }}
            >
              <Plus className="size-3.5" />
              {t("Pair machine")}
            </Button>
          </div>
        }
      />

      <PageBody className="space-y-5">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <div className="rounded-xl border border-(--hairline) bg-(--panel) p-4">
            <div className="font-mono text-[10px] uppercase tracking-kicker text-(--mute)">
              {t("Online machines")}
            </div>
            <div className="mt-1.5 font-mono text-2xl font-semibold text-(--ink-strong)">
              {onlineCount}
              <span className="ml-1 text-sm font-normal text-(--mute)">/ {nodes.length}</span>
            </div>
          </div>
          <div className="rounded-xl border border-(--hairline) bg-(--panel) p-4">
            <div className="font-mono text-[10px] uppercase tracking-kicker text-(--mute)">
              {t("Fleet resources")}
            </div>
            <div className="mt-1.5 font-mono text-lg font-semibold text-(--ink-strong)">
              {totalCores} CPU · {totalMemGb} GB
            </div>
          </div>
          <div className="rounded-xl border border-(--hairline) bg-(--panel) p-4">
            <div className="font-mono text-[10px] uppercase tracking-kicker text-(--mute)">
              {t("Active executions")}
            </div>
            <div className="mt-1.5 font-mono text-lg font-semibold text-(--ink-strong)">
              {activeAcp} ACP · {activePty} PTY
            </div>
          </div>
          <div className="rounded-xl border border-(--hairline) bg-(--panel) p-4">
            <div className="font-mono text-[10px] uppercase tracking-kicker text-(--mute)">
              {t("Health alerts")}
            </div>
            <div
              className={`mt-1.5 font-mono text-2xl font-semibold ${
                totalAlerts > 0 ? "text-amber-300" : "text-(--ok)"
              }`}
            >
              {totalAlerts}
            </div>
          </div>
        </div>

        <div className="grid gap-4 lg:grid-cols-2">
          {nodes.map((n) => {
            const m = n.live.metrics;
            const online = n.status === "online";
            const isLocal = n.kind === "local";
            const availHarnesses = n.harnesses.filter((h) => h.available);
            return (
              <div
                key={n.nodeId}
                className="flex flex-col gap-4 rounded-xl border border-(--hairline) bg-(--panel) p-4"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`inline-block size-2 rounded-full ${
                          online ? "bg-(--ok)" : "bg-(--faint)"
                        }`}
                      />
                      {isLocal ? (
                        <Server className="size-4 shrink-0 text-(--primary)" />
                      ) : (
                        <Laptop className="size-4 shrink-0 text-(--ink)" />
                      )}
                      <span className="truncate font-medium text-(--ink-strong)">{n.name}</span>
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {isLocal ? t("Local Hub") : t("Remote Node")}
                      </Badge>
                      {n.revokedAt !== null && (
                        <Badge variant="destructive" className="font-mono text-[10px]">
                          {t("Revoked")}
                        </Badge>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-(--mute)">
                      <span>{n.nodeId}</span>
                      <span>
                        {n.os}/{n.arch}
                      </span>
                      {n.hostname && <span>{n.hostname}</span>}
                      {n.live.rttMs !== null && <span>{n.live.rttMs} ms</span>}
                    </div>
                  </div>
                  {!isLocal && (
                    <div className="flex shrink-0 items-center gap-1">
                      {n.revokedAt === null && (
                        <Button
                          variant="ghost"
                          size="icon"
                          title={t("Revoke node")}
                          onClick={() => void handleRevoke(n.nodeId, n.name)}
                        >
                          <ShieldOff className="size-4 text-amber-300" />
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        title={t("Remove machine")}
                        onClick={() => void handleDelete(n.nodeId, n.name)}
                      >
                        <Trash2 className="size-4 text-(--err)" />
                      </Button>
                    </div>
                  )}
                </div>

                {m ? (
                  <div className="grid grid-cols-3 gap-3 rounded-lg border border-(--hairline) bg-black/15 p-3">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between font-mono text-[10px] text-(--mute)">
                        <span className="flex items-center gap-1">
                          <Cpu className="size-3" /> CPU
                        </span>
                        <span className="text-(--ink)">{m.cpuPct}%</span>
                      </div>
                      <Bar
                        pct={m.cpuPct}
                        tone={m.cpuPct > 85 ? "err" : m.cpuPct > 65 ? "warn" : "ok"}
                      />
                    </div>
                    <div className="space-y-1">
                      <div className="flex items-center justify-between font-mono text-[10px] text-(--mute)">
                        <span className="flex items-center gap-1">
                          <Activity className="size-3" /> RAM
                        </span>
                        <span className="text-(--ink)">{m.memPct}%</span>
                      </div>
                      <Bar
                        pct={m.memPct}
                        tone={m.memPct > 90 ? "err" : m.memPct > 75 ? "warn" : "ok"}
                      />
                    </div>
                    <div className="space-y-1">
                      <div className="flex items-center justify-between font-mono text-[10px] text-(--mute)">
                        <span className="flex items-center gap-1">
                          <HardDrive className="size-3" /> Disk
                        </span>
                        <span className="text-(--ink)">
                          {m.diskTotalGb > 0 ? `${m.diskFreeGb} GB` : "—"}
                        </span>
                      </div>
                      <Bar
                        pct={m.diskPct}
                        tone={m.diskPct > 90 ? "err" : m.diskPct > 80 ? "warn" : "ok"}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="rounded-lg border border-(--hairline) bg-black/10 px-3 py-2 font-mono text-[11px] text-(--mute)">
                    {t("No live metrics yet")}
                  </div>
                )}

                {n.live.problems.length > 0 && (
                  <div className="space-y-1.5">
                    {n.live.problems.map((p) => (
                      <div
                        key={`${p.code}-${p.message}`}
                        className="flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-200"
                      >
                        <AlertTriangle className="size-3.5 shrink-0" />
                        <span>{p.message}</span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="grid gap-3 text-xs sm:grid-cols-2">
                  <div>
                    <div className="mb-1.5 font-mono text-[10px] uppercase tracking-kicker text-(--mute)">
                      {t("Detected harnesses")}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {availHarnesses.length > 0 ? (
                        availHarnesses.map((h) => (
                          <Badge key={h.key} variant="secondary" className="font-mono text-[10px]">
                            {h.key}
                          </Badge>
                        ))
                      ) : (
                        <span className="text-(--mute)">—</span>
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="mb-1.5 font-mono text-[10px] uppercase tracking-kicker text-(--mute)">
                      {t("Allowed roots")}
                    </div>
                    <div className="space-y-0.5 font-mono text-[11px] text-(--ink)">
                      {n.roots.length > 0 ? (
                        n.roots.map((r) => (
                          <div key={r} className="truncate" title={r}>
                            {r}
                          </div>
                        ))
                      ) : (
                        <span className="text-(--mute)">{t("Unrestricted")}</span>
                      )}
                    </div>
                  </div>
                </div>

                {m && m.managedProcesses.length > 0 && (
                  <div>
                    <div className="mb-1.5 flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-kicker text-(--mute)">
                      <Terminal className="size-3" />
                      {t("Managed processes")} ({m.managedProcesses.length})
                    </div>
                    <div className="space-y-1">
                      {m.managedProcesses.slice(0, 5).map((proc) => (
                        <div
                          key={`${proc.kind}-${proc.pid}`}
                          className="flex items-center justify-between rounded border border-(--hairline) bg-black/15 px-2 py-1 font-mono text-[11px]"
                        >
                          <span className="truncate text-(--ink)">
                            [{proc.kind}] {proc.label}
                          </span>
                          <span className="shrink-0 text-(--mute)">
                            PID {proc.pid} · {proc.rssMb} MB · {proc.cpuPct}%
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {nodes.length <= 1 && (
          <div className="rounded-xl border border-dashed border-(--hairline) bg-(--panel)/50 p-6 text-center text-sm text-(--mute)">
            {t(
              "No remote machines paired yet. Pair your laptop or dev server to run coding agents remotely.",
            )}
          </div>
        )}
      </PageBody>

      <Sheet open={pairOpen} onOpenChange={setPairOpen}>
        <SheetContent side="right" className="w-[min(560px,95vw)] overflow-y-auto">
          <SheetHeader>
            <SheetTitle>{t("Pair a remote machine")}</SheetTitle>
            <SheetDescription>
              {t(
                "Generate a one-time pairing token (valid 15 min) and run the command on your laptop or remote server.",
              )}
            </SheetDescription>
          </SheetHeader>

          <div className="space-y-4 px-4 py-4">
            <div className="space-y-1.5">
              <label htmlFor="pair-machine-label" className="text-xs font-medium text-(--ink)">
                {t("Machine label (optional)")}
              </label>
              <Input
                id="pair-machine-label"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={t("e.g. MacBook Pro / GPU Server")}
              />
            </div>

            <Button
              onClick={() => mintMutation.mutate(label)}
              disabled={mintMutation.isPending}
              className="w-full"
            >
              <Plus className="size-4" />
              {t("Generate pairing command")}
            </Button>

            {pairResult && (
              <div className="space-y-2 rounded-lg border border-(--hairline) bg-black/25 p-3">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-[10px] uppercase tracking-kicker text-(--mute)">
                    {t("Run on the target machine")}
                  </span>
                  <Button variant="ghost" size="sm" onClick={copyCommand}>
                    {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    {t("Copy")}
                  </Button>
                </div>
                <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-black/40 p-2.5 font-mono text-xs text-(--ink-strong)">
                  {pairResult.command}
                </pre>
              </div>
            )}

            <div className="space-y-1.5 rounded-lg border border-(--hairline) bg-(--panel)/50 p-3">
              <div className="font-mono text-[10px] uppercase tracking-kicker text-(--mute)">
                {t("Useful node commands")}
              </div>
              <pre className="overflow-x-auto rounded bg-black/30 p-2 font-mono text-[11px] leading-relaxed text-(--ink)">
                {`oma node doctor      # Check daemon, harnesses & Hub latency
oma node ls          # List active PTY terminals on this machine
oma attach [id]      # Attach local terminal (Ctrl-] to detach)`}
              </pre>
            </div>
          </div>

          <SheetFooter>
            <Button variant="outline" onClick={() => setPairOpen(false)}>
              {t("Close")}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      {confirmDialog}
    </Page>
  );
}
