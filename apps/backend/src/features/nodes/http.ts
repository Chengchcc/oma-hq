import { Elysia, t } from "elysia";
import { NotFoundError } from "../../infra/domain-errors.js";
import type { NodeGateway, NodeSocketLike } from "./gateway.js";
import type { NodeService } from "./service.js";

export interface NodeRoutesOptions {
  publicHubUrl?: () => string;
  /** ADR 0090 D3: mint a short-lived Ed25519-signed PTY splice ticket for standalone Hub. */
  signPtyTicket?: (opts: {
    terminalId: string;
    nodeId: string;
    sessionId: string;
    ttlMs?: number;
  }) => string;
}

export function nodeRoutes(service: NodeService, gateway: NodeGateway, opts?: NodeRoutesOptions) {
  return new Elysia()
    .get("/api/nodes", () => ({
      nodes: gateway.listNodesWithLive(),
    }))
    .get("/api/nodes/public-keys", () => ({
      publicKeys: service.getManagerPublicKeys(),
    }))
    .get("/api/nodes/:id", ({ params }) => {
      const rec = service.getNode(params.id);
      if (!rec) throw new NotFoundError("Node", params.id);
      const live = gateway.getNodeLive(rec.nodeId);
      return {
        node: {
          ...rec,
          status: live.connected ? "online" : "offline",
          live,
        },
        history: gateway.getMetricsHistory(rec.nodeId),
      };
    })
    .get("/api/nodes/:id/metrics", ({ params }) => {
      const rec = service.getNode(params.id);
      if (!rec) throw new NotFoundError("Node", params.id);
      return {
        nodeId: rec.nodeId,
        live: gateway.getNodeLive(rec.nodeId),
        history: gateway.getMetricsHistory(rec.nodeId),
      };
    })
    .post(
      "/api/nodes/pairing-tokens",
      ({ body, request }) => {
        const origin =
          opts?.publicHubUrl?.() ||
          request.headers.get("x-forwarded-origin") ||
          new URL(request.url).origin;
        return service.createPairingToken({
          label: body?.label,
          hubPublicUrl: origin,
        });
      },
      {
        body: t.Optional(
          t.Object({
            label: t.Optional(t.String()),
          }),
        ),
      },
    )
    .post(
      "/api/nodes/pair",
      ({ body }) => {
        return service.pairNode({
          token: body.token,
          name: body.name,
          hostname: body.hostname,
          os: body.os,
          arch: body.arch,
          version: body.version,
          roots: body.roots,
          harnesses: body.harnesses,
          maxConcurrentRuns: body.maxConcurrentRuns,
        });
      },
      {
        body: t.Object({
          token: t.String({ minLength: 1 }),
          name: t.String({ minLength: 1 }),
          hostname: t.Optional(t.String()),
          os: t.Optional(t.Union([t.Literal("linux"), t.Literal("darwin"), t.Literal("win32")])),
          arch: t.Optional(t.String()),
          version: t.Optional(t.String()),
          roots: t.Optional(t.Array(t.String())),
          harnesses: t.Optional(
            t.Array(
              t.Object({
                key: t.String(),
                command: t.String(),
                available: t.Boolean(),
                version: t.Optional(t.String()),
              }),
            ),
          ),
          maxConcurrentRuns: t.Optional(t.Number()),
        }),
      },
    )
    .patch(
      "/api/nodes/:id",
      ({ params, body }) => {
        const updated = service.updateNode(params.id, {
          name: body.name,
          roots: body.roots,
          maxConcurrentRuns: body.maxConcurrentRuns,
        });
        const live = gateway.getNodeLive(updated.nodeId);
        return {
          node: { ...updated, status: live.connected ? "online" : "offline", live },
        };
      },
      {
        body: t.Object({
          name: t.Optional(t.String()),
          roots: t.Optional(t.Array(t.String())),
          maxConcurrentRuns: t.Optional(t.Number()),
        }),
      },
    )
    .post("/api/nodes/:id/revoke", ({ params }) => {
      gateway.disconnectNode(params.id, "revoked by operator", 4002);
      const updated = service.revokeNode(params.id);
      return { node: updated };
    })
    .post(
      "/api/nodes/:id/pty-ticket",
      ({ params, body, set }) => {
        const rec = service.getNode(params.id);
        if (!rec) throw new NotFoundError("Node", params.id);
        if (!opts?.signPtyTicket) {
          set.status = 501;
          return { error: "PTY ticket signing is not configured" };
        }
        const ttlMs = 60_000;
        const ticket = opts.signPtyTicket({
          terminalId: body.terminalId,
          nodeId: rec.nodeId,
          sessionId: body.sessionId ?? body.terminalId,
          ttlMs,
        });
        return { ticket, expiresInMs: ttlMs };
      },
      {
        body: t.Object({
          terminalId: t.String({ minLength: 1 }),
          sessionId: t.Optional(t.String({ minLength: 1 })),
        }),
      },
    )
    .delete("/api/nodes/:id", ({ params }) => {
      gateway.disconnectNode(params.id, "deleted by operator", 4002);
      service.deleteNode(params.id);
      return { deleted: true, nodeId: params.id };
    })
    .ws("/ws/node", {
      query: t.Object({
        nodeId: t.String(),
        token: t.String(),
      }),
      open(ws) {
        const { nodeId, token } = ws.data.query;
        const authed = service.authenticateNode(nodeId, token);
        if (!authed) {
          ws.close(4001, "unauthorized node");
          return;
        }
        // Store a stable NodeSocketLike adapter on `ws.data` because Elysia creates a fresh
        // wrapper object for `open()` vs `close()`, which otherwise broke `conn.socket === socket`
        // identity checks in `gateway.handleSocketClose()`.
        const adapter: NodeSocketLike = {
          send: (data) => ws.send(data),
          close: (code, reason) => ws.close(code, reason),
        };
        (ws.data as Record<string, unknown>).__nodeSocket = adapter;
        gateway.handleSocketOpen(nodeId, adapter);
      },
      message(ws, message) {
        const { nodeId } = ws.data.query;
        const raw = typeof message === "string" ? message : JSON.stringify(message);
        gateway.handleSocketMessage(nodeId, raw);
      },
      close(ws, code, reason) {
        const { nodeId } = ws.data.query;
        const adapter = (ws.data as Record<string, unknown>).__nodeSocket as
          | NodeSocketLike
          | undefined;
        if (adapter) {
          gateway.handleSocketClose(nodeId, adapter, reason || `code ${code}`);
        }
      },
    });
}
