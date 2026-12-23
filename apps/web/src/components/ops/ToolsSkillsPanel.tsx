"use client";

import type { UseQueryResult } from "@tanstack/react-query";
import { Wrench } from "lucide-react";
import { Note, PanelCell, PanelRow, PanelTable } from "@/components/ops/kit";
import { EmptyState } from "@/components/ui/empty-state";
import type { EraStats, TelemetrySummary } from "@/lib/api";
import { formatDurationMs } from "@/lib/duration";
import { t } from "@/lib/i18n";

function fmtMs(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return formatDurationMs(ms);
}

function fmtPct(rate: number | null): string {
  if (rate === null) return "—";
  return `${Math.round(rate * 100)}%`;
}

function fmtTriggers(triggers: Record<string, number>): string {
  const entries = Object.entries(triggers).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return "—";
  return entries.map(([k, v]) => `${k}:${v}`).join(" · ");
}

/** ADR 0085 D3 + ADR 0087: Tool performance, Skill activation breakdown,
 *  and ERA version comparison (persona / skill / workflow + coverage). */
export function ToolsSkillsPanel({
  telemetry,
  eraStats,
  agentName,
}: {
  telemetry: UseQueryResult<TelemetrySummary>;
  eraStats?: UseQueryResult<EraStats>;
  agentName?: (agentId: string) => string;
}) {
  if (telemetry.isPending) {
    return <p className="px-4 py-6 text-xs text-(--mute)">{t("Loading…")}</p>;
  }
  if (telemetry.isError) {
    return (
      <EmptyState
        icon={Wrench}
        title={t("Tool metrics are not available")}
        description={t("The backend did not answer the telemetry summary request.")}
      />
    );
  }
  const summary = telemetry.data;
  const era = eraStats?.data;
  const hasEra =
    era !== undefined &&
    (era.personas.length > 0 || era.skills.length > 0 || era.workflows.length > 0);

  if (summary.toolStats.length === 0 && summary.skillStats.length === 0 && !hasEra) {
    return (
      <EmptyState
        icon={Wrench}
        title={t("No tool or skill activity in this window")}
        description={t("Tool latency and skill activations appear here as runs execute.")}
      />
    );
  }

  return (
    <div className="space-y-4">
      {era !== undefined && (
        <Note>
          {t(
            "ERA coverage: {persona}/{runs} runs with persona version · {spans} skill spans ({loads} tool loads)",
            {
              persona: era.coverage.runsWithPersonaVersion,
              runs: era.coverage.runs,
              spans: era.coverage.skillSpans,
              loads: era.coverage.skillLoads,
            },
          )}
        </Note>
      )}

      {era && era.skills.length > 0 && (
        <PanelTable
          label={t("Skill versions (ERA)")}
          columns={[
            t("Skill"),
            t("Version"),
            t("Calls"),
            t("Solo success"),
            t("Quality"),
            t("Subfiles"),
            t("Triggers"),
          ]}
        >
          {era.skills.map((sk) => (
            <PanelRow key={`${sk.id}@${sk.version}`}>
              <PanelCell label={t("Skill")} className="font-mono text-(--ink-strong)">
                <span>{sk.name}</span>
                {sk.loadErrors > 0 && (
                  <span className="ml-1.5 text-[11px] text-(--err)">
                    {t("({count} err)", { count: sk.loadErrors })}
                  </span>
                )}
              </PanelCell>
              <PanelCell label={t("Version")} className="font-mono text-(--mute)">
                {sk.version}
              </PanelCell>
              <PanelCell label={t("Calls")} className="font-mono tabular-nums">
                {sk.invocations}
              </PanelCell>
              <PanelCell label={t("Solo success")} className="font-mono tabular-nums">
                {sk.soloRuns > 0
                  ? `${fmtPct(sk.soloSuccessRate)} (${sk.soloRuns}/${sk.runs})`
                  : `${fmtPct(sk.runSuccessRate)} (0/${sk.runs})`}
              </PanelCell>
              <PanelCell label={t("Quality")} className="whitespace-nowrap font-mono text-[11px]">
                {sk.toolErrorRuns > 0 || sk.feedbackDown > 0 || sk.feedbackUp > 0 ? (
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    {sk.toolErrorRuns > 0 && (
                      <span className="text-amber-400">
                        {t("tool err {pct}", { pct: fmtPct(sk.toolErrorRate) })}
                      </span>
                    )}
                    {(sk.feedbackUp > 0 || sk.feedbackDown > 0) && (
                      <span className={sk.feedbackDown > 0 ? "text-(--err)" : "text-(--ok)"}>
                        +{sk.feedbackUp}/-{sk.feedbackDown}
                      </span>
                    )}
                  </span>
                ) : (
                  <span className="text-(--faint)">—</span>
                )}
              </PanelCell>
              <PanelCell label={t("Subfiles")} className="font-mono tabular-nums">
                {sk.subfileReads}
              </PanelCell>
              <PanelCell label={t("Triggers")} className="font-mono text-(--mute)">
                {fmtTriggers(sk.triggers)}
              </PanelCell>
            </PanelRow>
          ))}
        </PanelTable>
      )}

      {era && era.personas.length > 0 && (
        <PanelTable
          label={t("Persona versions (ERA)")}
          columns={[
            t("Member"),
            t("Version"),
            t("Runs"),
            t("Success rate"),
            t("Quality"),
            t("P50"),
            t("P95"),
          ]}
        >
          {era.personas.map((p) => (
            <PanelRow key={`${p.agentId}@${p.version}`}>
              <PanelCell label={t("Member")} className="text-(--ink-strong)">
                {agentName ? agentName(p.agentId) : p.agentId}
              </PanelCell>
              <PanelCell label={t("Version")} className="font-mono text-(--mute)">
                {p.version}
              </PanelCell>
              <PanelCell label={t("Runs")} className="font-mono tabular-nums">
                {p.runs}
              </PanelCell>
              <PanelCell label={t("Success rate")} className="font-mono tabular-nums">
                {fmtPct(p.successRate)}
              </PanelCell>
              <PanelCell label={t("Quality")} className="whitespace-nowrap font-mono text-[11px]">
                {p.toolErrorRuns > 0 || p.feedbackDown > 0 || p.feedbackUp > 0 ? (
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    {p.toolErrorRuns > 0 && (
                      <span className="text-amber-400">
                        {t("tool err {pct}", { pct: fmtPct(p.toolErrorRate) })}
                      </span>
                    )}
                    {(p.feedbackUp > 0 || p.feedbackDown > 0) && (
                      <span className={p.feedbackDown > 0 ? "text-(--err)" : "text-(--ok)"}>
                        +{p.feedbackUp}/-{p.feedbackDown}
                      </span>
                    )}
                  </span>
                ) : (
                  <span className="text-(--faint)">—</span>
                )}
              </PanelCell>
              <PanelCell label={t("P50")} className="font-mono tabular-nums">
                {fmtMs(p.p50DurationMs)}
              </PanelCell>
              <PanelCell label={t("P95")} className="font-mono tabular-nums">
                {fmtMs(p.p95DurationMs)}
              </PanelCell>
            </PanelRow>
          ))}
        </PanelTable>
      )}

      {era && era.workflows.length > 0 && (
        <PanelTable
          label={t("Workflow versions (ERA)")}
          columns={[
            t("Workflow"),
            t("Version"),
            t("Runs"),
            t("Success rate"),
            t("Quality"),
            t("P50"),
            t("P95"),
          ]}
        >
          {era.workflows.map((w) => (
            <PanelRow key={`${w.workflowId}@${w.version}`}>
              <PanelCell label={t("Workflow")} className="font-mono text-(--ink-strong)">
                {w.workflowId}
              </PanelCell>
              <PanelCell label={t("Version")} className="font-mono text-(--mute)">
                {w.version}
              </PanelCell>
              <PanelCell label={t("Runs")} className="font-mono tabular-nums">
                {w.executions}
              </PanelCell>
              <PanelCell label={t("Success rate")} className="font-mono tabular-nums">
                {fmtPct(w.successRate)}
              </PanelCell>
              <PanelCell label={t("Quality")} className="whitespace-nowrap font-mono text-[11px]">
                {w.feedbackUp > 0 || w.feedbackDown > 0 ? (
                  <span className={w.feedbackDown > 0 ? "text-(--err)" : "text-(--ok)"}>
                    +{w.feedbackUp}/-{w.feedbackDown}
                  </span>
                ) : (
                  <span className="text-(--faint)">—</span>
                )}
              </PanelCell>
              <PanelCell label={t("P50")} className="font-mono tabular-nums">
                {fmtMs(w.p50DurationMs)}
              </PanelCell>
              <PanelCell label={t("P95")} className="font-mono tabular-nums">
                {fmtMs(w.p95DurationMs)}
              </PanelCell>
            </PanelRow>
          ))}
        </PanelTable>
      )}

      {summary.toolStats.length > 0 && (
        <PanelTable
          label={t("Tool performance")}
          columns={[t("Tool"), t("Calls"), t("Errors"), t("Error rate"), t("P50"), t("P95")]}
        >
          {summary.toolStats.map((tool) => (
            <PanelRow key={tool.toolName}>
              <PanelCell label={t("Tool")} className="font-mono text-(--ink-strong)">
                {tool.toolName}
              </PanelCell>
              <PanelCell label={t("Calls")} className="font-mono tabular-nums">
                {tool.calls}
              </PanelCell>
              <PanelCell
                label={t("Errors")}
                className={`font-mono tabular-nums ${tool.errors > 0 ? "text-(--err)" : ""}`}
              >
                {tool.errors}
              </PanelCell>
              <PanelCell
                label={t("Error rate")}
                className={`font-mono tabular-nums ${tool.errorRate > 0.1 ? "text-(--err)" : ""}`}
              >
                {`${Math.round(tool.errorRate * 100)}%`}
              </PanelCell>
              <PanelCell label={t("P50")} className="font-mono tabular-nums">
                {fmtMs(tool.p50Ms)}
              </PanelCell>
              <PanelCell label={t("P95")} className="font-mono tabular-nums">
                {fmtMs(tool.p95Ms)}
              </PanelCell>
            </PanelRow>
          ))}
        </PanelTable>
      )}

      {summary.skillStats.length > 0 && (
        <PanelTable
          label={t("Skill activations")}
          columns={[t("Skill"), t("Activations"), t("Runs"), t("Success rate"), t("Avg active")]}
        >
          {summary.skillStats.map((sk) => (
            <PanelRow key={sk.skillName}>
              <PanelCell label={t("Skill")} className="font-mono text-(--ink-strong)">
                {sk.skillName}
              </PanelCell>
              <PanelCell label={t("Activations")} className="font-mono tabular-nums">
                {sk.activations}
              </PanelCell>
              <PanelCell label={t("Runs")} className="font-mono tabular-nums">
                {sk.runs}
              </PanelCell>
              <PanelCell label={t("Success rate")} className="font-mono tabular-nums">
                {fmtPct(sk.successRate)}
              </PanelCell>
              <PanelCell label={t("Avg active")} className="font-mono tabular-nums">
                {fmtMs(sk.avgDurationMs)}
              </PanelCell>
            </PanelRow>
          ))}
        </PanelTable>
      )}
    </div>
  );
}
