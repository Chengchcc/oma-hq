import type { Database } from "bun:sqlite";
import type { Message } from "@chengchenccc/message";
import {
  agentSpanId,
  contentVersion,
  type EraConformance,
  type EraSpan,
  eraConformance,
  projectRunSpans,
  projectWorkflowSpans,
  type RunEventRow,
  SEEDED_WORKFLOW_IDS,
  workflowNodeSpanId,
} from "./era-spans.js";
import { percentile } from "./telemetry-helpers.js";

/** Read-side assembly of ERA spans (ADR 0087) from rows that already exist.
 *  Nothing here writes: spans are a view over `agent_run`, `agent_run_event`,
 *  `workflow_execution` and `workflow_node_run` (ADR 0085 D1). */

export interface EraSpanBundle {
  readonly spans: EraSpan[];
  readonly conformance: EraConformance;
}

export interface EraPersonaVersionStat {
  readonly agentId: string;
  readonly version: string;
  readonly runs: number;
  readonly successRate: number | null;
  readonly p50DurationMs: number | null;
  readonly p95DurationMs: number | null;
  readonly toolErrorRuns: number;
  readonly toolErrorRate: number | null;
  readonly feedbackUp: number;
  readonly feedbackDown: number;
  readonly feedbackDownRate: number | null;
}

export interface EraSkillVersionStat {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  /** Successful load invocations (load errors are counted separately in `loadErrors`). */
  readonly invocations: number;
  readonly loadErrors: number;
  readonly runs: number;
  readonly runSuccessRate: number | null;
  /** Runs where this skill was the ONLY successfully loaded skill (avoids multi-skill confounding). */
  readonly soloRuns: number;
  readonly soloSuccessRate: number | null;
  /** Invocations that also read at least one subfile (`references/`, `scripts/`, `assets/`). */
  readonly subfileReads: number;
  readonly triggers: Record<string, number>;
  readonly toolErrorRuns: number;
  readonly toolErrorRate: number | null;
  readonly feedbackUp: number;
  readonly feedbackDown: number;
  readonly feedbackDownRate: number | null;
}

export interface EraWorkflowVersionStat {
  readonly workflowId: string;
  readonly version: string;
  readonly executions: number;
  readonly ok: number;
  readonly successRate: number | null;
  readonly p50DurationMs: number | null;
  readonly p95DurationMs: number | null;
  readonly feedbackUp: number;
  readonly feedbackDown: number;
  readonly feedbackDownRate: number | null;
}

export interface EraStats {
  readonly personas: EraPersonaVersionStat[];
  readonly skills: EraSkillVersionStat[];
  readonly workflows: EraWorkflowVersionStat[];
  readonly coverage: {
    readonly runs: number;
    readonly runsWithPersonaVersion: number;
    readonly skillLoads: number;
    readonly skillSpans: number;
  };
}

export interface EraSpanStore {
  getRunSpans(runId: string): EraSpanBundle | null;
  getWorkflowExecutionSpans(executionId: string): EraSpanBundle | null;
  eraStats(opts: { sinceMs: number; scope: "production" | "eval" | "all" }): EraStats;
}

type RunRow = {
  runId: string;
  parentRunId: string | null;
  agentId: string;
  status: string;
  modelRef: string;
  authorization: string | null;
  configRevision: number | null;
  terminalResult: string | null;
  createdAt: number;
  terminalAt: number | null;
};

const RUN_COLUMNS = `run_id AS runId, parent_run_id AS parentRunId, agent_id AS agentId,
  status, model_ref AS modelRef, authorization, config_revision AS configRevision,
  terminal_result AS terminalResult, created_at AS createdAt, terminal_at AS terminalAt`;

const MAX_RUNS = 200;
const MAX_EVENTS_PER_RUN = 2000;

function modelIdOf(ref: string): string | null {
  try {
    const parsed = JSON.parse(ref) as { harnessModel?: unknown; modelId?: unknown };
    if (typeof parsed.harnessModel === "string") return parsed.harnessModel;
    if (typeof parsed.modelId === "string") return parsed.modelId;
  } catch {
    /* fall through */
  }
  return null;
}

function messagesOf(terminalResult: string | null): readonly Message[] | undefined {
  if (!terminalResult) return undefined;
  try {
    const parsed = JSON.parse(terminalResult) as { messages?: unknown };
    return Array.isArray(parsed.messages) ? (parsed.messages as Message[]) : undefined;
  } catch {
    return undefined;
  }
}

function scopeClause(scope: "production" | "eval" | "all", col: string): string {
  if (scope === "production") return `AND (${col} IS NULL OR ${col} NOT LIKE 'eval:%')`;
  if (scope === "eval") return `AND ${col} LIKE 'eval:%'`;
  return "";
}

export function createEraSpanStore(db: Database): EraSpanStore {
  const loadRun = (runId: string): RunRow | null =>
    (db
      .query(`SELECT ${RUN_COLUMNS} FROM agent_run WHERE run_id = ?`)
      .get(runId) as RunRow | null) ?? null;

  const childrenOf = (runId: string): RunRow[] =>
    db
      .query(`SELECT ${RUN_COLUMNS} FROM agent_run WHERE parent_run_id = ? ORDER BY created_at ASC`)
      .all(runId) as RunRow[];

  const eventsOf = (runId: string): RunEventRow[] =>
    (
      db
        .query(
          `SELECT type, data, ts FROM agent_run_event WHERE run_id = ? ORDER BY seq ASC LIMIT ?`,
        )
        .all(runId, MAX_EVENTS_PER_RUN) as Array<{ type: string; data: string; ts: number }>
    ).map((e) => {
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(e.data) as Record<string, unknown>;
      } catch {
        /* keep empty */
      }
      return { type: e.type, data, ts: e.ts };
    });

  const agentNameOf = (agentId: string): string | null => {
    const row = db.query("SELECT config FROM agents WHERE id = ?").get(agentId) as {
      config: string;
    } | null;
    if (!row) return null;
    try {
      const parsed: unknown = JSON.parse(row.config);
      if (parsed && typeof parsed === "object" && "name" in parsed) {
        return typeof parsed.name === "string" && parsed.name !== "" ? parsed.name : null;
      }
      return null;
    } catch {
      return null;
    }
  };

  /** The node span a run hangs from, when a workflow node started it. */
  const nodeSpanOf = (runId: string): string | null => {
    const row = db
      .query(
        "SELECT execution_id AS executionId, seq FROM workflow_node_run WHERE run_id = ? LIMIT 1",
      )
      .get(runId) as { executionId: string; seq: number } | null;
    return row ? workflowNodeSpanId(row.executionId, row.seq) : null;
  };

  /** Agent run `root` and every descendant run (BFS, capped). */
  const runTreeSpans = (root: RunRow, rootParent: string | null): EraSpan[] => {
    const spans: EraSpan[] = [];
    const queue: Array<{ row: RunRow; parent: string | null }> = [
      { row: root, parent: rootParent },
    ];
    const seen = new Set<string>();
    while (queue.length > 0 && seen.size < MAX_RUNS) {
      const { row, parent } = queue.shift()!;
      if (seen.has(row.runId)) continue;
      seen.add(row.runId);
      const nodeSpan = nodeSpanOf(row.runId);
      spans.push(
        ...projectRunSpans({
          runId: row.runId,
          parentSpanId: parent ?? nodeSpan,
          agentId: row.agentId,
          agentName: agentNameOf(row.agentId),
          status: row.status,
          authorization: row.authorization,
          workflowNode: nodeSpan !== null,
          modelId: modelIdOf(row.modelRef),
          configRevision: row.configRevision,
          createdAt: row.createdAt,
          terminalAt: row.terminalAt,
          events: eventsOf(row.runId),
          messages: messagesOf(row.terminalResult),
        }),
      );
      for (const kid of childrenOf(row.runId)) {
        queue.push({ row: kid, parent: agentSpanId(row.runId) });
      }
    }
    return spans;
  };

  return {
    /** Spans for the run's whole dispatch tree, from its root run down. */
    getRunSpans(runId: string): EraSpanBundle | null {
      let root = loadRun(runId);
      if (!root) return null;
      const up = new Set<string>([root.runId]);
      for (let hop = 0; hop < 20 && root.parentRunId; hop++) {
        if (up.has(root.parentRunId)) break;
        const parent = loadRun(root.parentRunId);
        if (!parent) break;
        up.add(parent.runId);
        root = parent;
      }
      const spans = runTreeSpans(root, null);
      return { spans, conformance: eraConformance(spans) };
    },

    /** Spans for a workflow execution: the workflow, each node attempt, and
     *  the agent run tree each node started. */
    getWorkflowExecutionSpans(executionId: string): EraSpanBundle | null {
      const exec = db
        .query(
          `SELECT execution_id AS executionId, workflow_id AS workflowId, definition,
                  triggered_by AS triggeredBy, status, created_at AS createdAt,
                  terminal_at AS terminalAt
             FROM workflow_execution WHERE execution_id = ?`,
        )
        .get(executionId) as {
        executionId: string;
        workflowId: string;
        definition: string;
        triggeredBy: string | null;
        status: string;
        createdAt: number;
        terminalAt: number | null;
      } | null;
      if (!exec) return null;
      const nodes = db
        .query(
          `SELECT seq, node_id AS nodeId, run_id AS runId, status,
                  routed_to AS routedTo, error,
                  created_at AS createdAt, terminal_at AS terminalAt
             FROM workflow_node_run WHERE execution_id = ? ORDER BY seq ASC`,
        )
        .all(executionId) as Array<{
        seq: number;
        nodeId: string;
        runId: string | null;
        status: string;
        routedTo: string | null;
        error: string | null;
        createdAt: number;
        terminalAt: number | null;
      }>;
      const spans = projectWorkflowSpans({
        ...exec,
        builtin: (SEEDED_WORKFLOW_IDS as readonly string[]).includes(exec.workflowId),
        nodes,
      });
      for (const node of nodes) {
        if (!node.runId) continue;
        const run = loadRun(node.runId);
        if (run) spans.push(...runTreeSpans(run, workflowNodeSpanId(executionId, node.seq)));
      }
      return { spans, conformance: eraConformance(spans) };
    },

    /** Aggregates for the eval platform and `/system`, grouped by the versions
     *  that ERA spans carry: persona versions, skill versions and workflow
     *  versions. `coverage` tells how much of the window carries those facts
     *  at all (runs recorded before ADR 0087 carry none). */
    eraStats(opts: { sinceMs: number; scope: "production" | "eval" | "all" }): EraStats {
      const runScopeSql = scopeClause(opts.scope, "ar.authorization");
      const wfScopeSql = scopeClause(opts.scope, "triggered_by");

      // Runs in window that hit at least one tool error (separates "completed cleanly"
      // from "degraded / recovered after tool failures").
      const toolErrorRunRows = db
        .query(
          `SELECT DISTINCT e.run_id AS runId
             FROM agent_run_event e JOIN agent_run ar ON ar.run_id = e.run_id
            WHERE e.type = 'native_tool_completed'
              AND json_extract(e.data, '$.result.isError') = 1
              AND ar.created_at >= ? ${runScopeSql}`,
        )
        .all(opts.sinceMs) as Array<{ runId: string }>;
      const runsWithToolError = new Set(toolErrorRunRows.map((r) => r.runId));

      // Human quality feedback attached to agent runs or workflow executions in window.
      const runFeedbackRows = db
        .query(
          `SELECT rf.run_id AS runId, rf.rating AS rating
             FROM run_feedback rf JOIN agent_run ar ON ar.run_id = rf.run_id
            WHERE rf.run_id IS NOT NULL AND ar.created_at >= ? ${runScopeSql}`,
        )
        .all(opts.sinceMs) as Array<{ runId: string; rating: string }>;
      const runFeedbackByRun = new Map<string, { up: number; down: number }>();
      for (const f of runFeedbackRows) {
        const entry = runFeedbackByRun.get(f.runId) ?? { up: 0, down: 0 };
        if (f.rating === "up") entry.up += 1;
        else if (f.rating === "down") entry.down += 1;
        runFeedbackByRun.set(f.runId, entry);
      }

      const wfFeedbackRows = db
        .query(
          `SELECT rf.workflow_execution_id AS executionId, rf.rating AS rating
             FROM run_feedback rf JOIN workflow_execution we ON we.execution_id = rf.workflow_execution_id
            WHERE rf.workflow_execution_id IS NOT NULL AND we.created_at >= ? ${wfScopeSql}`,
        )
        .all(opts.sinceMs) as Array<{ executionId: string; rating: string }>;
      const wfFeedbackByExec = new Map<string, { up: number; down: number }>();
      for (const f of wfFeedbackRows) {
        const entry = wfFeedbackByExec.get(f.executionId) ?? { up: 0, down: 0 };
        if (f.rating === "up") entry.up += 1;
        else if (f.rating === "down") entry.down += 1;
        wfFeedbackByExec.set(f.executionId, entry);
      }

      // Latest `span_meta` per run_id so resumed runs never double-count.
      const personaRows = db
        .query(
          `SELECT ar.run_id AS runId, ar.agent_id AS agentId,
                  json_extract(e.data, '$."agent.version"') AS version,
                  ar.status AS status, ar.created_at AS createdAt, ar.terminal_at AS terminalAt
             FROM agent_run_event e JOIN agent_run ar ON ar.run_id = e.run_id
            WHERE e.type = 'span_meta' AND ar.created_at >= ? ${runScopeSql}
            ORDER BY e.seq DESC`,
        )
        .all(opts.sinceMs) as Array<{
        runId: string;
        agentId: string;
        version: string | null;
        status: string;
        createdAt: number;
        terminalAt: number | null;
      }>;
      const seenPersonaRuns = new Set<string>();
      const personas = new Map<
        string,
        {
          agentId: string;
          version: string;
          runs: number;
          ok: number;
          durations: number[];
          toolErrorRuns: number;
          feedbackUp: number;
          feedbackDown: number;
        }
      >();
      for (const r of personaRows) {
        if (seenPersonaRuns.has(r.runId)) continue;
        seenPersonaRuns.add(r.runId);
        const version = r.version ?? "unknown";
        const key = `${r.agentId}@${version}`;
        const p = personas.get(key) ?? {
          agentId: r.agentId,
          version,
          runs: 0,
          ok: 0,
          durations: [],
          toolErrorRuns: 0,
          feedbackUp: 0,
          feedbackDown: 0,
        };
        p.runs += 1;
        if (r.status === "completed") p.ok += 1;
        if (r.terminalAt != null) p.durations.push(Math.max(0, r.terminalAt - r.createdAt));
        if (runsWithToolError.has(r.runId)) p.toolErrorRuns += 1;
        const fb = runFeedbackByRun.get(r.runId);
        if (fb) {
          p.feedbackUp += fb.up;
          p.feedbackDown += fb.down;
        }
        personas.set(key, p);
      }
      const skillRows = db
        .query(
          `SELECT json_extract(e.data, '$.id') AS id, json_extract(e.data, '$.name') AS name,
                  json_extract(e.data, '$.version') AS version, json_extract(e.data, '$.trigger') AS trigger,
                  json_extract(e.data, '$.ok') AS ok,
                  json_array_length(json_extract(e.data, '$.filesRead')) AS filesReadCount,
                  ar.status AS status, ar.run_id AS runId
             FROM agent_run_event e JOIN agent_run ar ON ar.run_id = e.run_id
            WHERE e.type = 'skill_span' AND ar.created_at >= ? ${runScopeSql}`,
        )
        .all(opts.sinceMs) as Array<{
        id: string | null;
        name: string | null;
        version: string | null;
        trigger: string | null;
        ok: number | null;
        filesReadCount: number | null;
        status: string;
        runId: string;
      }>;

      // Track distinct successfully loaded skill IDs per run so soloRuns
      // distinguishes unconfounded single-skill runs from multi-skill runs.
      const skillsPerRun = new Map<string, Set<string>>();
      for (const r of skillRows) {
        if (r.ok === 0) continue;
        const id = r.id ?? `local:${r.name ?? "unknown"}`;
        let set = skillsPerRun.get(r.runId);
        if (!set) {
          set = new Set<string>();
          skillsPerRun.set(r.runId, set);
        }
        set.add(id);
      }

      const skills = new Map<
        string,
        {
          id: string;
          name: string;
          version: string;
          invocations: number;
          loadErrors: number;
          runs: Set<string>;
          okRuns: Set<string>;
          soloRuns: Set<string>;
          soloOkRuns: Set<string>;
          toolErrorRuns: Set<string>;
          subfileReads: number;
          triggers: Record<string, number>;
        }
      >();
      for (const r of skillRows) {
        const id = r.id ?? `local:${r.name ?? "unknown"}`;
        const version = r.version ?? "unknown";
        const key = `${id}@${version}`;
        const s = skills.get(key) ?? {
          id,
          name: r.name ?? id,
          version,
          invocations: 0,
          loadErrors: 0,
          runs: new Set<string>(),
          okRuns: new Set<string>(),
          soloRuns: new Set<string>(),
          soloOkRuns: new Set<string>(),
          toolErrorRuns: new Set<string>(),
          subfileReads: 0,
          triggers: {},
        };
        if (r.ok === 0) {
          s.loadErrors += 1;
        } else {
          s.invocations += 1;
          s.runs.add(r.runId);
          if (r.status === "completed") s.okRuns.add(r.runId);
          if (runsWithToolError.has(r.runId)) s.toolErrorRuns.add(r.runId);
          if ((skillsPerRun.get(r.runId)?.size ?? 0) === 1) {
            s.soloRuns.add(r.runId);
            if (r.status === "completed") s.soloOkRuns.add(r.runId);
          }
          if ((r.filesReadCount ?? 0) > 0) s.subfileReads += 1;
          const trigger = r.trigger ?? "unknown";
          s.triggers[trigger] = (s.triggers[trigger] ?? 0) + 1;
        }
        skills.set(key, s);
      }

      const wfRows = db
        .query(
          `SELECT execution_id AS executionId, workflow_id AS workflowId, definition, status,
                  created_at AS createdAt, terminal_at AS terminalAt
             FROM workflow_execution
            WHERE created_at >= ? ${wfScopeSql}`,
        )
        .all(opts.sinceMs) as Array<{
        executionId: string;
        workflowId: string;
        definition: string;
        status: string;
        createdAt: number;
        terminalAt: number | null;
      }>;
      const workflows = new Map<
        string,
        {
          workflowId: string;
          version: string;
          executions: number;
          ok: number;
          durations: number[];
          feedbackUp: number;
          feedbackDown: number;
        }
      >();
      for (const r of wfRows) {
        const version = contentVersion(r.definition);
        const key = `${r.workflowId}@${version}`;
        const w = workflows.get(key) ?? {
          workflowId: r.workflowId,
          version,
          executions: 0,
          ok: 0,
          durations: [],
          feedbackUp: 0,
          feedbackDown: 0,
        };
        w.executions += 1;
        if (r.status === "success") w.ok += 1;
        if (r.terminalAt != null) w.durations.push(Math.max(0, r.terminalAt - r.createdAt));
        const fb = wfFeedbackByExec.get(r.executionId);
        if (fb) {
          w.feedbackUp += fb.up;
          w.feedbackDown += fb.down;
        }
        workflows.set(key, w);
      }
      // Deduplicate `native_tool_started` by (run_id, callId) because ACP emits
      // both `pending` and `in_progress` start events for one tool call.
      const coverage = db
        .query(
          `SELECT
              (SELECT count(*) FROM agent_run ar WHERE ar.created_at >= ?1 ${runScopeSql}) AS runs,
              (SELECT count(DISTINCT e.run_id) FROM agent_run_event e JOIN agent_run ar ON ar.run_id = e.run_id
                WHERE e.type = 'span_meta' AND ar.created_at >= ?1 ${runScopeSql}) AS runsWithPersona,
              (SELECT count(DISTINCT e.run_id || ':' || COALESCE(json_extract(e.data, '$.callId'), CAST(e.seq AS TEXT)))
                 FROM agent_run_event e JOIN agent_run ar ON ar.run_id = e.run_id
                WHERE e.type = 'native_tool_started' AND ar.created_at >= ?1 ${runScopeSql}
                  AND (json_extract(e.data, '$.toolName') IN ('skill_load', 'Skill')
                       OR json_extract(e.data, '$.toolName') LIKE '%\\_\\_skill_load' ESCAPE '\\'
                       OR json_extract(e.data, '$.toolName') LIKE '%\\_\\_Skill' ESCAPE '\\')) AS skillLoads,
              (SELECT count(*) FROM agent_run_event e JOIN agent_run ar ON ar.run_id = e.run_id
                WHERE e.type = 'skill_span' AND ar.created_at >= ?1 ${runScopeSql}) AS skillSpans`,
        )
        .get(opts.sinceMs) as {
        runs: number;
        runsWithPersona: number;
        skillLoads: number;
        skillSpans: number;
      };

      const rate = (ok: number, total: number) => (total === 0 ? null : ok / total);
      return {
        personas: [...personas.values()]
          .map((p) => ({
            agentId: p.agentId,
            version: p.version,
            runs: p.runs,
            successRate: rate(p.ok, p.runs),
            p50DurationMs: percentile(p.durations, 50),
            p95DurationMs: percentile(p.durations, 95),
            toolErrorRuns: p.toolErrorRuns,
            toolErrorRate: rate(p.toolErrorRuns, p.runs),
            feedbackUp: p.feedbackUp,
            feedbackDown: p.feedbackDown,
            feedbackDownRate: rate(p.feedbackDown, p.feedbackUp + p.feedbackDown),
          }))
          .sort((a, b) => b.runs - a.runs),
        skills: [...skills.values()]
          .map((s) => {
            let fbUp = 0;
            let fbDown = 0;
            for (const rid of s.runs) {
              const fb = runFeedbackByRun.get(rid);
              if (fb) {
                fbUp += fb.up;
                fbDown += fb.down;
              }
            }
            return {
              id: s.id,
              name: s.name,
              version: s.version,
              invocations: s.invocations,
              loadErrors: s.loadErrors,
              runs: s.runs.size,
              runSuccessRate: rate(s.okRuns.size, s.runs.size),
              soloRuns: s.soloRuns.size,
              soloSuccessRate: rate(s.soloOkRuns.size, s.soloRuns.size),
              subfileReads: s.subfileReads,
              triggers: s.triggers,
              toolErrorRuns: s.toolErrorRuns.size,
              toolErrorRate: rate(s.toolErrorRuns.size, s.runs.size),
              feedbackUp: fbUp,
              feedbackDown: fbDown,
              feedbackDownRate: rate(fbDown, fbUp + fbDown),
            };
          })
          .sort((a, b) => b.invocations + b.loadErrors - (a.invocations + a.loadErrors)),
        workflows: [...workflows.values()]
          .map((w) => ({
            workflowId: w.workflowId,
            version: w.version,
            executions: w.executions,
            ok: w.ok,
            successRate: rate(w.ok, w.executions),
            p50DurationMs: percentile(w.durations, 50),
            p95DurationMs: percentile(w.durations, 95),
            feedbackUp: w.feedbackUp,
            feedbackDown: w.feedbackDown,
            feedbackDownRate: rate(w.feedbackDown, w.feedbackUp + w.feedbackDown),
          }))
          .sort((a, b) => b.executions - a.executions),
        coverage: {
          runs: coverage.runs,
          runsWithPersonaVersion: coverage.runsWithPersona,
          skillLoads: coverage.skillLoads,
          skillSpans: coverage.skillSpans,
        },
      };
    },
  };
}
