"use client";

import { AlertTriangle, ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import type { EvalRunDetail, EvalRunDiff, EvalRunRow } from "@/lib/api";
import { formatDurationMs } from "@/lib/duration";
import { t } from "@/lib/i18n";

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined) return "—";
  return `${Math.round(v * 100)}%`;
}

function shortRunLabel(r: EvalRunRow): string {
  if (r.label) return r.label.length > 14 ? `${r.label.slice(0, 13)}…` : r.label;
  if (r.modelRef) {
    const bare = r.modelRef.includes("/")
      ? r.modelRef.slice(r.modelRef.indexOf("/") + 1)
      : r.modelRef;
    return bare.length > 14 ? `${bare.slice(0, 13)}…` : bare;
  }
  return new Date(r.createdAt).toLocaleDateString(undefined, { month: "numeric", day: "numeric" });
}

function parseDurationBudgetMs(graders: readonly { type: string; label: string }[]): number | null {
  for (const g of graders) {
    if (g.type !== "budget_duration") continue;
    const m = g.label.match(/(\d+)\s*ms/i);
    if (m) return Number(m[1]);
  }
  return null;
}

/** Zero-dependency SVG trend & latency charts across multiple experiment runs
 *  (shown when >=2 runs have summaries). Renders immediately on first paint
 *  with no ResizeObserver / animation lag. */
export function EvalExperimentsTrendChart({
  runs,
  selectedRunId,
  onSelectRun,
}: {
  runs: readonly EvalRunRow[];
  selectedRunId: string | null;
  onSelectRun: (evalRunId: string) => void;
}) {
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const chronological = [...runs]
    .filter((r) => r.summary !== null)
    .reverse()
    .slice(-15);

  if (chronological.length < 2) return null;

  const points = chronological.map((r, idx) => ({
    evalRunId: r.evalRunId,
    name: `${shortRunLabel(r)} #${idx + 1}`,
    passRatePct: Math.round((r.summary?.passRate ?? 0) * 100),
    avgScorePct: Math.round((r.summary?.avgScore ?? 0) * 100),
    p95Ms: r.summary?.p95DurationMs ?? 0,
    p95Sec:
      r.summary?.p95DurationMs != null ? Number((r.summary.p95DurationMs / 1000).toFixed(1)) : 0,
    costUsd: r.summary?.totalCostUsd ?? 0,
    passedTrials: r.summary?.passedTrials ?? 0,
    totalTrials: r.summary?.totalTrials ?? 0,
  }));

  // Coordinate space for the Pass Rate & Avg Score SVG
  const W = 480;
  const H = 180;
  const padL = 36;
  const padR = 18;
  const padT = 14;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const xOf = (i: number) =>
    points.length <= 1 ? padL + plotW / 2 : padL + (i / (points.length - 1)) * plotW;
  const yPct = (pct: number) => padT + (1 - Math.max(0, Math.min(100, pct)) / 100) * plotH;

  const passCoords = points.map((p, i) => ({ x: xOf(i), y: yPct(p.passRatePct), p }));
  const scoreCoords = points.map((p, i) => ({ x: xOf(i), y: yPct(p.avgScorePct), p }));
  const passLinePath = passCoords
    .map((c, i) => `${i === 0 ? "M" : "L"} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
    .join(" ");
  const passAreaPath = `${passLinePath} L ${passCoords[passCoords.length - 1]!.x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${passCoords[0]!.x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;
  const scoreLinePath = scoreCoords
    .map((c, i) => `${i === 0 ? "M" : "L"} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
    .join(" ");

  // Coordinate space for the P95 Latency Bar SVG
  const maxP95Sec = Math.max(10, ...points.map((p) => p.p95Sec));
  const niceMaxSec = Math.ceil((maxP95Sec * 1.15) / 10) * 10;
  const ySec = (sec: number) => padT + (1 - Math.max(0, sec) / niceMaxSec) * plotH;
  const slotW = plotW / points.length;
  const barW = Math.min(44, Math.max(12, slotW * 0.48));

  const activePoint =
    points.find((p) => p.evalRunId === hoveredId) ??
    points.find((p) => p.evalRunId === selectedRunId) ??
    points[points.length - 1]!;

  return (
    <div data-testid="eval-trend-chart" className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      {/* Pass rate & average score trend */}
      <div className="min-w-0 rounded-[15px] border border-(--hairline) bg-(--panel) p-4">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-[11px] tracking-[1px] uppercase text-(--primary)">
            {t("Pass rate & score trend")}
          </span>
          <div className="flex items-center gap-3 font-mono text-[10px] text-(--mute)">
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-full bg-(--ok)" />
              {t("Pass rate")} ({activePoint.passRatePct}%)
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-full bg-(--warn)" />
              {t("Avg score")} ({activePoint.avgScorePct}%)
            </span>
          </div>
        </div>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="h-[180px] w-full overflow-visible"
          role="img"
          aria-label={t("Pass rate & score trend")}
        >
          <defs>
            <linearGradient id="evalPassAreaGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--ok)" stopOpacity={0.22} />
              <stop offset="100%" stopColor="var(--ok)" stopOpacity={0.02} />
            </linearGradient>
          </defs>
          {[0, 25, 50, 75, 100].map((tick) => {
            const y = yPct(tick);
            return (
              <g key={tick}>
                <line
                  x1={padL}
                  x2={W - padR}
                  y1={y}
                  y2={y}
                  stroke="var(--hairline)"
                  strokeOpacity={0.65}
                  strokeWidth={1}
                />
                <text
                  x={padL - 6}
                  y={y + 3}
                  textAnchor="end"
                  fill="var(--mute)"
                  fontSize="10"
                  fontFamily="var(--font-mono, monospace)"
                >
                  {tick}%
                </text>
              </g>
            );
          })}
          <path d={passAreaPath} fill="url(#evalPassAreaGrad)" />
          <path
            d={scoreLinePath}
            fill="none"
            stroke="var(--warn)"
            strokeWidth={1.75}
            strokeDasharray="4 3"
          />
          <path d={passLinePath} fill="none" stroke="var(--ok)" strokeWidth={2.25} />
          {scoreCoords.map((c) => (
            <circle key={`s-${c.p.evalRunId}`} cx={c.x} cy={c.y} r={3} fill="var(--warn)" />
          ))}
          {passCoords.map((c, idx) => {
            const isSelected = c.p.evalRunId === selectedRunId;
            return (
              <g
                key={c.p.evalRunId}
                className="cursor-pointer"
                onMouseEnter={() => setHoveredId(c.p.evalRunId)}
                onMouseLeave={() => setHoveredId(null)}
                onClick={() => onSelectRun(c.p.evalRunId)}
              >
                <circle
                  cx={c.x}
                  cy={c.y}
                  r={isSelected ? 5.5 : 4}
                  fill="var(--ok)"
                  stroke={isSelected ? "var(--ink-strong)" : "var(--panel)"}
                  strokeWidth={1.5}
                >
                  <title>
                    {`${c.p.name}: ${c.p.passRatePct}% (${c.p.passedTrials}/${c.p.totalTrials}) · ${t("Avg score")} ${c.p.avgScorePct}%`}
                  </title>
                </circle>
                <text
                  x={c.x}
                  y={H - 8}
                  textAnchor={idx === 0 ? "start" : idx === points.length - 1 ? "end" : "middle"}
                  fill={isSelected ? "var(--ink-strong)" : "var(--mute)"}
                  fontSize="10"
                  fontFamily="var(--font-mono, monospace)"
                >
                  {points.length <= 4 ? c.p.name : `#${idx + 1}`}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      {/* P95 Latency comparison */}
      <div className="min-w-0 rounded-[15px] border border-(--hairline) bg-(--panel) p-4">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-[11px] tracking-[1px] uppercase text-(--primary)">
            {t("P95 latency by experiment")}
          </span>
          <span className="font-mono text-[10px] text-(--mute)">
            {activePoint.name} · {formatDurationMs(activePoint.p95Ms)} · $
            {activePoint.costUsd.toFixed(4)}
          </span>
        </div>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="h-[180px] w-full overflow-visible"
          role="img"
          aria-label={t("P95 latency by experiment")}
        >
          {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
            const sec = Math.round(niceMaxSec * frac);
            const y = ySec(sec);
            return (
              <g key={sec}>
                <line
                  x1={padL}
                  x2={W - padR}
                  y1={y}
                  y2={y}
                  stroke="var(--hairline)"
                  strokeOpacity={0.65}
                  strokeWidth={1}
                />
                <text
                  x={padL - 6}
                  y={y + 3}
                  textAnchor="end"
                  fill="var(--mute)"
                  fontSize="10"
                  fontFamily="var(--font-mono, monospace)"
                >
                  {sec}s
                </text>
              </g>
            );
          })}
          {points.map((p, idx) => {
            const cx = padL + slotW * idx + slotW / 2;
            const y = ySec(p.p95Sec);
            const h = Math.max(2, padT + plotH - y);
            const isSelected = p.evalRunId === selectedRunId;
            const barFill = isSelected
              ? "var(--primary)"
              : p.passRatePct >= 100
                ? "var(--ok)"
                : p.passRatePct >= 60
                  ? "var(--warn)"
                  : "var(--err)";
            return (
              <g
                key={p.evalRunId}
                className="cursor-pointer"
                onMouseEnter={() => setHoveredId(p.evalRunId)}
                onMouseLeave={() => setHoveredId(null)}
                onClick={() => onSelectRun(p.evalRunId)}
              >
                <rect
                  x={cx - barW / 2}
                  y={y}
                  width={barW}
                  height={h}
                  rx={4}
                  fill={barFill}
                  fillOpacity={isSelected ? 0.95 : 0.75}
                >
                  <title>{`${p.name}: P95 ${formatDurationMs(p.p95Ms)} · $${p.costUsd.toFixed(4)}`}</title>
                </rect>
                <text
                  x={cx}
                  y={Math.max(padT + 9, y - 4)}
                  textAnchor="middle"
                  fill="var(--ink)"
                  fontSize="10"
                  fontFamily="var(--font-mono, monospace)"
                >
                  {p.p95Sec}s
                </text>
                <text
                  x={cx}
                  y={H - 8}
                  textAnchor="middle"
                  fill={isSelected ? "var(--ink-strong)" : "var(--mute)"}
                  fontSize="10"
                  fontFamily="var(--font-mono, monospace)"
                >
                  {points.length <= 4 ? p.name : `#${idx + 1}`}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

/** Visual overview + per-case duration/grader bar chart for a single eval experiment. */
export function EvalRunVisualSummary({
  detail,
  expectedCases,
}: {
  detail: EvalRunDetail;
  expectedCases?: number;
}) {
  const { run, results } = detail;
  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;
  const expectedTotal = Math.max(
    results.length,
    expectedCases ? expectedCases * Math.max(1, run.trials) : 0,
  );
  const unrunCount = Math.max(0, expectedTotal - results.length);
  const denom = Math.max(1, expectedTotal);

  const avgScore =
    run.summary?.avgScore ??
    (results.length > 0 ? results.reduce((acc, r) => acc + r.score, 0) / results.length : null);
  const passRate =
    run.summary?.passRate ?? (results.length > 0 ? passedCount / results.length : null);

  // Determine the horizontal bar scale across all cases & any declared duration budget
  const budgetCandidates = results
    .map((r) => parseDurationBudgetMs(r.graderResults))
    .filter((v): v is number => v !== null && v > 0);
  const maxDur = Math.max(
    1_000,
    ...results.map((r) => r.activeDurationMs ?? 0),
    ...budgetCandidates,
  );

  // Sort results by caseId + trialIndex so golden-01..08 display in natural order
  const ordered = [...results].sort((a, b) =>
    a.caseId === b.caseId ? a.trialIndex - b.trialIndex : a.caseId.localeCompare(b.caseId),
  );

  return (
    <div data-testid="eval-run-visual-summary" className="space-y-4">
      {run.error && (
        <div className="flex items-center gap-2 rounded-xl border border-(--warn)/40 bg-(--warn)/10 px-3 py-2 text-xs text-(--warn)">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span>{run.error}</span>
        </div>
      )}

      {/* KPI cards + segmented outcome bar */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <div className="rounded-xl border border-(--hairline) bg-(--canvas-soft)/60 px-3.5 py-2.5">
          <div className="font-mono text-[10px] uppercase text-(--faint)">{t("Pass rate")}</div>
          <div
            className={`mt-0.5 font-mono text-base font-semibold tabular-nums ${
              passRate === null
                ? "text-(--ink-strong)"
                : passRate >= 0.9
                  ? "text-(--ok)"
                  : passRate >= 0.6
                    ? "text-(--warn)"
                    : "text-(--err)"
            }`}
          >
            {fmtPct(passRate)}
            <span className="ml-1.5 text-[11px] font-normal text-(--mute)">
              {passedCount}/{results.length}
              {unrunCount > 0 ? ` (+${unrunCount})` : ""}
            </span>
          </div>
        </div>
        <div className="rounded-xl border border-(--hairline) bg-(--canvas-soft)/60 px-3.5 py-2.5">
          <div className="font-mono text-[10px] uppercase text-(--faint)">{t("Avg score")}</div>
          <div className="mt-0.5 font-mono text-base font-semibold tabular-nums text-(--ink-strong)">
            {fmtPct(avgScore)}
          </div>
        </div>
        <div className="rounded-xl border border-(--hairline) bg-(--canvas-soft)/60 px-3.5 py-2.5">
          <div className="font-mono text-[10px] uppercase text-(--faint)">{t("P95 latency")}</div>
          <div className="mt-0.5 font-mono text-base font-semibold tabular-nums text-(--ink-strong)">
            {run.summary?.p95DurationMs != null ? formatDurationMs(run.summary.p95DurationMs) : "—"}
          </div>
        </div>
        <div className="rounded-xl border border-(--hairline) bg-(--canvas-soft)/60 px-3.5 py-2.5">
          <div className="font-mono text-[10px] uppercase text-(--faint)">
            {t("Cost")} · {t("Cache hit")}
          </div>
          <div className="mt-0.5 font-mono text-base font-semibold tabular-nums text-(--ink-strong)">
            ${(run.summary?.totalCostUsd ?? 0).toFixed(4)}
            <span className="ml-1.5 text-[11px] font-normal text-(--mute)">
              {fmtPct(run.summary?.cacheHitRate)}
            </span>
          </div>
        </div>
      </div>

      {/* Segmented Pass / Fail / Unrun distribution bar */}
      <div className="space-y-1.5">
        <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-(--hairline)/50">
          {passedCount > 0 && (
            <div
              className="h-full bg-(--ok) transition-all"
              style={{ width: `${(passedCount / denom) * 100}%` }}
              title={`${t("Passed")}: ${passedCount}`}
            />
          )}
          {failedCount > 0 && (
            <div
              className="h-full bg-(--err) transition-all"
              style={{ width: `${(failedCount / denom) * 100}%` }}
              title={`${t("Failed")}: ${failedCount}`}
            />
          )}
          {unrunCount > 0 && (
            <div
              className="h-full bg-(--mute)/35 transition-all"
              style={{ width: `${(unrunCount / denom) * 100}%` }}
              title={`${t("Not executed")}: ${unrunCount}`}
            />
          )}
        </div>
        <div className="flex flex-wrap items-center gap-4 font-mono text-[10px] text-(--mute)">
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-(--ok)" />
            {t("Passed")}: {passedCount}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-(--err)" />
            {t("Failed")}: {failedCount}
          </span>
          {unrunCount > 0 && (
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-full bg-(--mute)/50" />
              {t("Not executed")}: {unrunCount}
            </span>
          )}
        </div>
      </div>

      {/* Per-case duration & score horizontal bar chart */}
      {ordered.length > 0 && (
        <div
          data-testid="eval-case-bars"
          className="space-y-2 rounded-xl border border-(--hairline) bg-(--canvas-soft)/40 p-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-[10px] uppercase tracking-kicker text-(--primary)">
              {t("Case duration & score breakdown")}
            </span>
            {budgetCandidates.length > 0 && (
              <span className="inline-flex items-center gap-1.5 font-mono text-[10px] text-(--mute)">
                <span className="inline-block h-2.5 w-0.5 border-l border-dashed border-(--warn)" />
                {t("Duration budget")} ({formatDurationMs(budgetCandidates[0]!)})
              </span>
            )}
          </div>
          <div className="space-y-2">
            {ordered.map((cr) => {
              const durMs = cr.activeDurationMs ?? 0;
              const widthPct = Math.max(2, Math.min(100, (durMs / maxDur) * 100));
              const budgetMs = parseDurationBudgetMs(cr.graderResults);
              const budgetPct = budgetMs !== null ? Math.min(100, (budgetMs / maxDur) * 100) : null;
              const failedGraders = cr.graderResults.filter((g) => !g.passed);
              const toolOverBudget = failedGraders.some((g) => g.type === "budget_tools");

              return (
                <div
                  key={cr.resultId}
                  className="grid grid-cols-[minmax(88px,116px)_1fr_auto] items-center gap-2.5 text-xs"
                >
                  <div className="flex items-center gap-1.5 truncate font-mono text-[11px] text-(--ink-strong)">
                    <span
                      className={`size-2 shrink-0 rounded-full ${cr.passed ? "bg-(--ok)" : "bg-(--err)"}`}
                    />
                    <span className="truncate">
                      {cr.caseId}
                      {run.trials > 1 ? ` #${cr.trialIndex + 1}` : ""}
                    </span>
                  </div>
                  <div className="relative flex h-6 items-center overflow-hidden rounded-md bg-(--hairline)/35 px-1">
                    <div
                      className={`h-4 rounded-sm transition-all ${
                        cr.passed ? "bg-(--ok)/75" : "bg-(--err)/80"
                      }`}
                      style={{ width: `${widthPct}%` }}
                      title={`${cr.caseId}: ${formatDurationMs(durMs)} · ${Math.round(cr.score * 100)}%`}
                    />
                    {budgetPct !== null && (
                      <span
                        aria-hidden
                        className="pointer-events-none absolute top-0 bottom-0 border-l border-dashed border-(--warn)/85"
                        style={{ left: `${budgetPct}%` }}
                      />
                    )}
                    {failedGraders.length > 0 && (
                      <span className="pointer-events-none absolute right-2 truncate font-mono text-[10px] text-(--ink)/85">
                        {failedGraders.map((g) => g.label).join(" · ")}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center justify-end gap-2 font-mono text-[11px] tabular-nums">
                    <span className={cr.passed ? "text-(--ok)" : "text-(--err)"}>
                      {Math.round(cr.score * 100)}%
                    </span>
                    <span className={toolOverBudget ? "text-(--err)" : "text-(--mute)"}>
                      {cr.toolCalls}t
                    </span>
                    <span className="w-12 text-right text-(--ink)">
                      {cr.activeDurationMs != null ? formatDurationMs(cr.activeDurationMs) : "—"}
                    </span>
                    {cr.runId ? (
                      <Link
                        href={`/system/runs/${cr.runId}`}
                        title={t("Open trace")}
                        className="text-(--primary) hover:opacity-80"
                      >
                        <ArrowUpRight className="size-3.5" />
                      </Link>
                    ) : (
                      <span className="w-3.5" />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/** Baseline vs Candidate visual composition & paired metric bars for the A/B Diff tab. */
export function EvalDiffVisualSummary({ diff }: { diff: EvalRunDiff }) {
  const improved = diff.cases.filter((c) => c.change === "improved").length;
  const regressed = diff.cases.filter((c) => c.change === "regressed").length;
  const unchangedPass = diff.cases.filter((c) => c.change === "unchanged_pass").length;
  const unchangedFail = diff.cases.filter((c) => c.change === "unchanged_fail").length;
  const total = Math.max(1, improved + regressed + unchangedPass + unchangedFail);

  const basePass = Math.round((diff.baseline.summary?.passRate ?? 0) * 100);
  const candPass = Math.round((diff.candidate.summary?.passRate ?? 0) * 100);
  const baseP95 = diff.baseline.summary?.p95DurationMs ?? 0;
  const candP95 = diff.candidate.summary?.p95DurationMs ?? 0;
  const maxP95 = Math.max(1, baseP95, candP95);

  return (
    <div data-testid="eval-diff-visual-summary" className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      {/* Outcome shift stacked bar */}
      <div className="space-y-3 rounded-[12px] border border-(--hairline) bg-(--panel) p-4">
        <div className="font-mono text-[11px] uppercase tracking-kicker text-(--primary)">
          {t("Case outcome shift")}
        </div>
        <div className="flex h-3 w-full overflow-hidden rounded-full bg-(--hairline)/50">
          {improved > 0 && (
            <div className="h-full bg-(--ok)" style={{ width: `${(improved / total) * 100}%` }} />
          )}
          {unchangedPass > 0 && (
            <div
              className="h-full bg-(--primary)/70"
              style={{ width: `${(unchangedPass / total) * 100}%` }}
            />
          )}
          {unchangedFail > 0 && (
            <div
              className="h-full bg-(--warn)/75"
              style={{ width: `${(unchangedFail / total) * 100}%` }}
            />
          )}
          {regressed > 0 && (
            <div className="h-full bg-(--err)" style={{ width: `${(regressed / total) * 100}%` }} />
          )}
        </div>
        <div className="flex flex-wrap gap-4 font-mono text-[10px] text-(--mute)">
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-(--ok)" />
            {t("improved")}: {improved}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-(--primary)/70" />
            {t("Pass")}: {unchangedPass}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-(--warn)/75" />
            {t("still failing")}: {unchangedFail}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-(--err)" />
            {t("regressed")}: {regressed}
          </span>
        </div>
      </div>

      {/* Paired metric bars */}
      <div className="space-y-3 rounded-[12px] border border-(--hairline) bg-(--panel) p-4">
        <div className="font-mono text-[11px] uppercase tracking-kicker text-(--primary)">
          {t("Baseline vs Candidate")}
        </div>
        <div className="space-y-2.5 font-mono text-[11px]">
          <div className="space-y-1">
            <div className="flex justify-between text-(--mute)">
              <span>{t("Pass rate")}</span>
              <span className="tabular-nums text-(--ink)">
                {basePass}% → {candPass}%
              </span>
            </div>
            <div className="space-y-1">
              <div className="h-2 w-full overflow-hidden rounded bg-(--hairline)/40">
                <div className="h-full bg-(--mute)/60" style={{ width: `${basePass}%` }} />
              </div>
              <div className="h-2 w-full overflow-hidden rounded bg-(--hairline)/40">
                <div
                  className={`h-full ${candPass >= basePass ? "bg-(--ok)" : "bg-(--err)"}`}
                  style={{ width: `${candPass}%` }}
                />
              </div>
            </div>
          </div>
          <div className="space-y-1">
            <div className="flex justify-between text-(--mute)">
              <span>{t("P95 latency")}</span>
              <span className="tabular-nums text-(--ink)">
                {baseP95 > 0 ? formatDurationMs(baseP95) : "—"} →{" "}
                {candP95 > 0 ? formatDurationMs(candP95) : "—"}
              </span>
            </div>
            <div className="space-y-1">
              <div className="h-2 w-full overflow-hidden rounded bg-(--hairline)/40">
                <div
                  className="h-full bg-(--mute)/60"
                  style={{ width: `${(baseP95 / maxP95) * 100}%` }}
                />
              </div>
              <div className="h-2 w-full overflow-hidden rounded bg-(--hairline)/40">
                <div
                  className={`h-full ${candP95 <= baseP95 ? "bg-(--ok)" : "bg-(--warn)"}`}
                  style={{ width: `${(candP95 / maxP95) * 100}%` }}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
