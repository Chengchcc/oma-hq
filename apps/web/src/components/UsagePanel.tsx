"use client";

import { useUsageSummary } from "@/features/ops/hooks";
import { t } from "@/lib/i18n";

export type UsageTotals = {
  runs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  durationMs?: number;
  outputTokensPerSec?: number | null;
  cacheHitRate?: number | null;
  steadyRuns?: number;
  steadyInputTokens?: number;
  steadyOutputTokens?: number;
  steadyCacheReadTokens?: number;
  steadyCacheWriteTokens?: number;
  steadyCacheHitRate?: number | null;
};

const EMPTY: UsageTotals = {
  runs: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
  durationMs: 0,
  outputTokensPerSec: null,
  cacheHitRate: null,
  steadyRuns: 0,
  steadyInputTokens: 0,
  steadyOutputTokens: 0,
  steadyCacheReadTokens: 0,
  steadyCacheWriteTokens: 0,
  steadyCacheHitRate: null,
};

/** Total tokens billed across all legs (uncached input + cache read + cache write + output). */
export function totalUsageTokens(totals: UsageTotals): number {
  return (
    totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens + totals.outputTokens
  );
}

/** Prompt KV-cache hit rate as a percentage [0, 100], or null when no input tokens exist. */
export function cacheHitRatePct(totals: UsageTotals): number | null {
  const totalInput = totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens;
  if (!Number.isFinite(totalInput) || totalInput <= 0) return null;
  return (totals.cacheReadTokens / totalInput) * 100;
}

/** Same hit-rate formula over the steady subset (each conversation's first run excluded). */
export function steadyCacheHitRatePct(totals: UsageTotals): number | null {
  const totalInput =
    (totals.steadyInputTokens ?? 0) +
    (totals.steadyCacheReadTokens ?? 0) +
    (totals.steadyCacheWriteTokens ?? 0);
  if (!Number.isFinite(totalInput) || totalInput <= 0) return null;
  return ((totals.steadyCacheReadTokens ?? 0) / totalInput) * 100;
}

/** Render a hit-rate percentage, using an em dash when the denominator is empty. */
export function fmtCacheHitPct(pct: number | null): string {
  return pct === null || !Number.isFinite(pct) ? "—" : `${pct.toFixed(1)}%`;
}

/** Semantic color class for cache hit rate: >=80% ok, 50-79% warn, <50% err. */
export function cacheHitToneClass(pct: number | null): string {
  if (pct === null) return "text-(--mute)";
  if (pct >= 80) return "text-(--ok)";
  if (pct >= 50) return "text-amber-400";
  return "text-(--err)";
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function fmtTokPerSec(n: number | null | undefined): string | null {
  if (n == null || !Number.isFinite(n) || n <= 0) return null;
  if (n >= 100) return `${Math.round(n)} tok/s`;
  return `${n.toFixed(1)} tok/s`;
}

function UsageRow({ label, totals }: { label: string; totals: UsageTotals }) {
  const total = totalUsageTokens(totals);
  const hitPct = cacheHitRatePct(totals);
  const hitTone = cacheHitToneClass(hitPct);
  const steadyPct = steadyCacheHitRatePct(totals);
  const steadyTone = cacheHitToneClass(steadyPct);
  const speed = fmtTokPerSec(totals.outputTokensPerSec);
  const barTone =
    hitPct === null
      ? "bg-(--mute)"
      : hitPct >= 80
        ? "bg-(--ok)"
        : hitPct >= 50
          ? "bg-amber-400"
          : "bg-(--err)";

  return (
    <div className="rounded-lg border border-(--hairline) bg-(--panel) p-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[9px] font-semibold uppercase tracking-kicker text-(--mute)">
          {label}
        </span>
        <div className="flex items-center gap-2 font-mono text-[9px] tabular-nums">
          <span className={hitTone} title={t("All runs")}>
            {t("Cache")} {fmtCacheHitPct(hitPct)}
          </span>
          <span
            className={steadyTone}
            title={t("Excludes each conversation's first run (cold start)")}
          >
            {t("Steady cache")} {fmtCacheHitPct(steadyPct)}
          </span>
          {speed && <span className="text-(--ink)">{speed}</span>}
          <span className="text-(--ok)">≈${totals.costUsd.toFixed(2)}</span>
        </div>
      </div>
      <p className="mt-0.5 font-display text-xl font-semibold tracking-tight text-(--ink-strong) tabular-nums">
        {fmtTokens(total)}
        <span className="ml-1 font-mono text-[9px] font-normal text-(--mute)">tok</span>
      </p>
      {hitPct !== null && (
        <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-(--panel2)">
          <div
            className={`h-full rounded-full ${barTone}`}
            style={{ width: `${Math.min(100, Math.max(0, hitPct))}%` }}
          />
        </div>
      )}
      <p className="mt-1 font-mono text-[9px] text-(--mute) tabular-nums">
        {t("uncached")} {fmtTokens(totals.inputTokens)} · {t("cache read")}{" "}
        {fmtTokens(totals.cacheReadTokens)}
        {totals.cacheWriteTokens > 0 && ` · cache wr ${fmtTokens(totals.cacheWriteTokens)}`}
        {` · out ${fmtTokens(totals.outputTokens)}`}
        {` · ${totals.runs} run${totals.runs !== 1 ? "s" : ""}`}
      </p>
    </div>
  );
}

/** Token spend and KV-cache hit rate for a scope (chat session or agent) plus today's fleet total. */
export function UsagePanel({
  conversationId,
  agentId,
}: {
  conversationId?: string;
  agentId?: string;
}) {
  const { data } = useUsageSummary({ conversationId, agentId });

  return (
    <div className="space-y-2">
      {conversationId && <UsageRow label={t("This chat")} totals={data?.conversation ?? EMPTY} />}
      {conversationId && data?.conversationWithChildren && (
        <UsageRow label={t("Team total (incl. workers)")} totals={data.conversationWithChildren} />
      )}
      {agentId && <UsageRow label={t("This agent")} totals={data?.agent ?? EMPTY} />}
      <UsageRow label={t("Today total")} totals={data?.today ?? EMPTY} />
    </div>
  );
}
