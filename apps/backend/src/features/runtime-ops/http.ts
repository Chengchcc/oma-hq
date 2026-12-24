import { Elysia, t } from "elysia";
import { NotFoundError } from "../../infra/domain-errors.js";
import { parseBoundedLimit } from "../../infra/http-utils.js";
import type { RuntimeOpsService } from "./service.js";

export interface DrainStatusSnapshot {
  draining: boolean;
  reason?: string;
  startedAt?: number;
  readyForRestart: boolean;
  inflightCount: number;
  runningRuns: Array<{ runId: string; agentId: string; conversationId: string }>;
  waitingRuns: Array<{ runId: string; agentId: string; conversationId: string }>;
  runningWorkflows: Array<{ executionId: string; workflowId: string }>;
}

export interface DrainController {
  enterDrain(reason?: string): void;
  cancelDrain(): Promise<void>;
  getDrainStatus(): Promise<DrainStatusSnapshot>;
}

const NOOP_DRAIN: DrainController = {
  enterDrain: () => {},
  cancelDrain: async () => {},
  getDrainStatus: async () => ({
    draining: false,
    readyForRestart: true,
    inflightCount: 0,
    runningRuns: [],
    waitingRuns: [],
    runningWorkflows: [],
  }),
};

/** Surface-health audit + run telemetry & trace endpoints. Run execution state
 *  lives under /api/agent-runs (Agent Run is the sole execution identity);
 *  telemetry is the durable normalized event log written by execution. */
export function opsRoutes(svc: RuntimeOpsService, drain: DrainController = NOOP_DRAIN) {
  return new Elysia()
    .get("/api/ops/drain", () => drain.getDrainStatus())
    .post(
      "/api/ops/drain",
      async ({ body }) => {
        drain.enterDrain(body?.reason);
        return await drain.getDrainStatus();
      },
      {
        body: t.Optional(
          t.Object({
            reason: t.Optional(t.String()),
          }),
        ),
      },
    )
    .delete("/api/ops/drain", async () => {
      await drain.cancelDrain();
      return await drain.getDrainStatus();
    })
    .get("/api/ops/agents/:id/runtime", ({ params: { id } }) => svc.getAgentRuntime(id))
    .get("/api/ops/surfaces", () => svc.listSurfaces())
    .get("/api/ops/system-metrics", () => svc.getSystemMetrics())
    .get(
      "/api/telemetry/summary",
      ({ query }) => {
        const since = query.since ? Number(query.since) : undefined;
        return svc.telemetrySummary({
          sinceMs: since !== undefined && Number.isFinite(since) && since > 0 ? since : undefined,
          agentId: query.agentId || undefined,
          modelId: query.modelId || undefined,
          status: query.status || undefined,
          skill: query.skill || undefined,
          nodeId: query.nodeId || undefined,
          scope: query.scope ?? "production",
        });
      },
      {
        query: t.Object({
          since: t.Optional(t.String()),
          agentId: t.Optional(t.String()),
          modelId: t.Optional(t.String()),
          status: t.Optional(t.String()),
          skill: t.Optional(t.String()),
          nodeId: t.Optional(t.String()),
          scope: t.Optional(
            t.Union([t.Literal("production"), t.Literal("eval"), t.Literal("all")]),
          ),
        }),
      },
    )
    .get(
      "/api/telemetry/digest",
      ({ query }) => {
        const since = query.since ? Number(query.since) : undefined;
        return svc.telemetryDigest({
          sinceMs: since !== undefined && Number.isFinite(since) && since > 0 ? since : undefined,
          scope: query.scope ?? "production",
        });
      },
      {
        query: t.Object({
          since: t.Optional(t.String()),
          scope: t.Optional(
            t.Union([t.Literal("production"), t.Literal("eval"), t.Literal("all")]),
          ),
        }),
      },
    )
    .get(
      "/api/agent-runs/:runId/telemetry",
      ({ params: { runId }, query }) => ({
        events: svc.listRunEvents(runId, parseBoundedLimit(query.limit, 500, 2000)),
      }),
      { query: t.Object({ limit: t.Optional(t.String()) }) },
    )
    .get("/api/agent-runs/:runId/trace", ({ params: { runId } }) => {
      const trace = svc.getRunTrace(runId);
      if (!trace) throw new NotFoundError("Run", runId);
      return trace;
    })
    .get("/api/agent-runs/:runId/spans", ({ params: { runId } }) => {
      const bundle = svc.getRunSpans(runId);
      if (!bundle) throw new NotFoundError("Run", runId);
      return bundle;
    })
    .get("/api/workflow-executions/:executionId/spans", ({ params: { executionId } }) => {
      const bundle = svc.getWorkflowExecutionSpans(executionId);
      if (!bundle) throw new NotFoundError("WorkflowExecution", executionId);
      return bundle;
    })
    .get(
      "/api/ops/era-stats",
      ({ query }) => {
        const since = query.since ? Number(query.since) : undefined;
        return svc.eraStats({
          sinceMs: since !== undefined && Number.isFinite(since) && since > 0 ? since : undefined,
          scope: query.scope ?? "production",
        });
      },
      {
        query: t.Object({
          since: t.Optional(t.String()),
          scope: t.Optional(
            t.Union([t.Literal("production"), t.Literal("eval"), t.Literal("all")]),
          ),
        }),
      },
    )
    .post(
      "/api/agent-runs/:runId/diagnose",
      ({ params: { runId }, body }) => svc.diagnoseRun(runId, { useAi: body?.useAi }),
      {
        body: t.Optional(
          t.Object({
            useAi: t.Optional(t.Boolean()),
          }),
        ),
      },
    )
    .post(
      "/api/internal/surfaces/lark/heartbeat",
      ({ body }) => {
        svc.ingestLarkHeartbeat(body);
        return { ok: true };
      },
      {
        body: t.Object({
          agentId: t.String(),
          status: t.String(),
          payload: t.Optional(t.Record(t.String(), t.Any())),
          lastError: t.Optional(t.String()),
        }),
      },
    );
}
