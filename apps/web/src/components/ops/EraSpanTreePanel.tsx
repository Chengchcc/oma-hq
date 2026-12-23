"use client";

import Link from "next/link";
import { Note } from "@/components/ops/kit";
import type { EraSpanBundle } from "@/lib/api";
import { formatDurationMs } from "@/lib/duration";
import { t } from "@/lib/i18n";

type SpanRow = EraSpanBundle["spans"][number];

const TYPE_BADGE: Record<string, string> = {
  workflow: "bg-indigo-500/15 text-indigo-300",
  workflow_node: "bg-blue-500/15 text-blue-300",
  agent: "bg-emerald-500/15 text-emerald-300",
  skill: "bg-amber-500/15 text-amber-300",
  tool: "bg-zinc-500/15 text-zinc-300",
  llm: "bg-purple-500/15 text-purple-300",
};

const STATUS_DOT: Record<string, string> = {
  ok: "bg-(--ok)",
  error: "bg-(--err)",
  running: "bg-(--warn)",
};

function fmtSpanDuration(span: SpanRow): string {
  if (span.end_ts === null) return "—";
  const ms = Math.max(0, span.end_ts - span.start_ts);
  if (ms < 1000) return `${ms}ms`;
  return formatDurationMs(ms);
}

function buildOrderedRows(spans: readonly SpanRow[]): Array<{ span: SpanRow; depth: number }> {
  const byParent = new Map<string | null, SpanRow[]>();
  const idSet = new Set(spans.map((s) => s.span_id));
  for (const span of spans) {
    const parentKey =
      span.parent_span_id !== null && idSet.has(span.parent_span_id) ? span.parent_span_id : null;
    const list = byParent.get(parentKey) ?? [];
    list.push(span);
    byParent.set(parentKey, list);
  }
  for (const list of byParent.values()) {
    list.sort((a, b) => a.start_ts - b.start_ts);
  }
  const out: Array<{ span: SpanRow; depth: number }> = [];
  const visit = (parentId: string | null, depth: number) => {
    for (const span of byParent.get(parentId) ?? []) {
      out.push({ span, depth });
      visit(span.span_id, depth + 1);
    }
  };
  visit(null, 0);
  return out;
}

/** ADR 0087: Renders the projected ERA span tree and conformance summary for a run. */
export function EraSpanTreePanel({ bundle }: { bundle: EraSpanBundle }) {
  const rows = buildOrderedRows(bundle.spans);
  const { conformance } = bundle;
  const coveragePct =
    conformance.recommendedCoverage === null
      ? "—"
      : `${Math.round(conformance.recommendedCoverage * 100)}%`;

  return (
    <section className="rounded-2xl border border-white/6 bg-(--panel) p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[10px] tracking-[1.8px] uppercase text-(--faint)">{t("ERA spans")}</h2>
        <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-(--mute)">
          <span>{t("{count} spans", { count: conformance.spans })}</span>
          <span>{t("Recommended coverage: {pct}", { pct: coveragePct })}</span>
          {conformance.requiredMissing.length > 0 && (
            <span className="text-(--err)">
              {t("{count} required missing", { count: conformance.requiredMissing.length })}
            </span>
          )}
        </div>
      </div>

      {rows.length === 0 ? (
        <Note>{t("No ERA spans projected for this run.")}</Note>
      ) : (
        <ul className="divide-y divide-(--hairline)/50 font-mono text-xs">
          {rows.map(({ span, depth }) => {
            const type = String(span.tags.span_type ?? "span");
            const name = String(span.tags.span_name ?? span.span_id);
            const version = span.tags[`${type}.version`];
            const trigger = span.tags[`${type}.trigger`];
            const source = span.tags[`${type}.source`];
            const filesRead = span.tags["skill.files_read"];
            const loadMs = span.tags["skill.load_ms"];
            const routedTo = span.tags["workflow_node.routed_to"];
            const nodeErr = span.tags["workflow_node.error"];
            const linkedRunId = type === "agent" ? span.tags["run.id"] : undefined;
            const badgeCls = TYPE_BADGE[type] ?? "bg-zinc-500/15 text-zinc-300";
            const dotCls = STATUS_DOT[span.status] ?? "bg-(--faint)";

            return (
              <li
                key={span.span_id}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
                style={{ paddingLeft: `${Math.min(depth, 6) * 16}px` }}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`size-1.5 rounded-full ${dotCls}`} aria-hidden="true" />
                  <span className={`rounded px-1.5 py-0.5 text-[10px] ${badgeCls}`}>{type}</span>
                  {linkedRunId !== undefined ? (
                    <Link
                      href={`/system/runs/${encodeURIComponent(String(linkedRunId))}`}
                      className="text-(--ink-strong) underline-offset-2 hover:text-(--primary) hover:underline"
                    >
                      {name}
                    </Link>
                  ) : (
                    <span className="text-(--ink-strong)">{name}</span>
                  )}
                  {version !== undefined && (
                    <span className="text-[11px] text-(--faint)">@{String(version)}</span>
                  )}
                  {trigger !== undefined && (
                    <span className="rounded bg-white/5 px-1.5 py-0.5 text-[10px] text-(--mute)">
                      {String(trigger)}
                    </span>
                  )}
                  {source !== undefined && (
                    <span className="text-[10px] text-(--faint)">{String(source)}</span>
                  )}
                  {loadMs !== undefined && (
                    <span className="text-[10px] text-(--faint)">load {String(loadMs)}ms</span>
                  )}
                  {filesRead !== undefined && (
                    <span className="text-[10px] text-(--primary)">refs: {String(filesRead)}</span>
                  )}
                  {routedTo !== undefined && (
                    <span className="rounded bg-(--primary)/10 px-1.5 py-0.5 text-[10px] text-(--primary)">
                      → {String(routedTo)}
                    </span>
                  )}
                  {nodeErr !== undefined && (
                    <span className="max-w-[320px] truncate text-[10px] text-(--err)">
                      {String(nodeErr)}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 text-[11px] text-(--mute) tabular-nums">
                  {span.attribution === "heuristic" && (
                    <span className="text-[10px] text-(--faint)">~</span>
                  )}
                  <span>{fmtSpanDuration(span)}</span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
