import { Elysia, t } from "elysia";
import { HttpError } from "../../infra/errors.js";
import type { ArtifactService } from "./service.js";

export function artifactRoutes(service: ArtifactService) {
  async function withRetryAfter<T>(
    set: { headers: Record<string, string | number> },
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HttpError && err.status === 503) {
        set.headers["retry-after"] = "2";
      }
      throw err;
    }
  }

  return new Elysia({ prefix: "/api/artifacts" })
    .get(
      "/",
      async ({ query }) => {
        const filter = {
          ...(query.folder ? { folder: String(query.folder) } : {}),
          ...(query.requirementId ? { requirementId: String(query.requirementId) } : {}),
          ...(query.conversationId ? { conversationId: String(query.conversationId) } : {}),
          ...(query.workflowExecutionId
            ? { workflowExecutionId: String(query.workflowExecutionId) }
            : {}),
          ...(query.agentId ? { agentId: String(query.agentId) } : {}),
          ...(query.projectId ? { projectId: String(query.projectId) } : {}),
          ...(query.runId ? { runId: String(query.runId) } : {}),
        };
        return {
          artifacts: await service.list(Object.keys(filter).length > 0 ? filter : undefined),
        };
      },
      {
        query: t.Object({
          folder: t.Optional(t.String()),
          requirementId: t.Optional(t.String()),
          conversationId: t.Optional(t.String()),
          workflowExecutionId: t.Optional(t.String()),
          agentId: t.Optional(t.String()),
          projectId: t.Optional(t.String()),
          runId: t.Optional(t.String()),
        }),
      },
    )
    .get(
      // Must precede "/:url" — that route would swallow "meta" as an id.
      "/meta",
      async ({ query }) => {
        const meta = await service.getMeta(query.url);
        if (!meta) throw new HttpError(`artifact not found: ${query.url}`, 404);
        return { artifact: meta };
      },
      {
        query: t.Object({ url: t.String({ minLength: 1 }) }),
      },
    )
    .get(
      "/download",
      async ({ query, set }) => {
        return withRetryAfter(set, () => service.download(query.url));
      },
      {
        query: t.Object({ url: t.String({ minLength: 1 }) }),
      },
    )
    .get(
      // Raw bytes endpoint for <img src="/api/bff/api/artifacts/raw?url=..."> (precedes "/:url").
      "/raw",
      async ({ query, set }) => {
        const file = await withRetryAfter(set, () => service.download(query.url));
        const bytes =
          file.encoding === "base64"
            ? Buffer.from(file.content, "base64")
            : Buffer.from(file.content, "utf8");
        const isSafeRaster =
          file.mimeType === "image/png" ||
          file.mimeType === "image/jpeg" ||
          file.mimeType === "image/gif" ||
          file.mimeType === "image/webp";
        const headers: Record<string, string> = {
          "content-type": file.mimeType,
          "x-content-type-options": "nosniff",
          "cache-control": "private, max-age=31536000, immutable",
        };
        if (!isSafeRaster && file.mimeType !== "text/plain") {
          headers["content-security-policy"] = "sandbox";
          headers["content-disposition"] = "attachment";
        }
        return new Response(bytes, { status: 200, headers });
      },
      {
        query: t.Object({ url: t.String({ minLength: 1 }) }),
      },
    )
    .get(
      // Must precede "/:url" — that route would swallow "verify" as an id.
      "/verify",
      async ({ query }) => {
        const result = await service.verify(query.url);
        if (!result) throw new HttpError(`artifact not found: ${query.url}`, 404);
        return result;
      },
      {
        query: t.Object({ url: t.String({ minLength: 1 }) }),
      },
    )
    .get(
      // Must precede "/:url" — ADR 0089 Phase C delivery audit log.
      "/deliveries",
      async ({ query }) => {
        const limit = query.limit ? Number(query.limit) : undefined;
        return {
          deliveries: await service.listDeliveries({
            ...(query.resource ? { resource: query.resource } : {}),
            ...(query.targetNode ? { targetNode: query.targetNode } : {}),
            ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
          }),
        };
      },
      {
        query: t.Object({
          resource: t.Optional(t.String()),
          targetNode: t.Optional(t.String()),
          limit: t.Optional(t.String()),
        }),
      },
    )
    .post(
      // Must precede "/:url" — ADR 0089 Phase C explicit cross-node artifact delivery.
      "/deliver",
      async ({ body, set }) => {
        const delivery = await withRetryAfter(set, () =>
          service.deliver({
            artifactUrl: body.artifactUrl,
            toNode: body.toNode,
            destPath: body.destPath,
            force: body.force,
            actor: body.actor,
          }),
        );
        set.status = delivery.reused ? 200 : 201;
        return { delivery };
      },
      {
        body: t.Object({
          artifactUrl: t.String({ minLength: 1 }),
          toNode: t.String({ minLength: 1 }),
          destPath: t.String({ minLength: 1 }),
          force: t.Optional(t.Boolean()),
          actor: t.Optional(t.String()),
        }),
      },
    )
    .get(
      "/:url",
      async ({ params, set }) => {
        const url = decodeURIComponent(params.url);
        return withRetryAfter(set, () => service.download(url));
      },
      {
        params: t.Object({ url: t.String() }),
      },
    )
    .post(
      "/",
      async ({ body, set }) => {
        const meta = await service.upload({
          folder: body.folder,
          filename: body.filename,
          content: body.content,
          encoding: body.encoding,
          source: body.source,
        });
        set.status = 201;
        return meta;
      },
      {
        body: t.Object({
          folder: t.String(),
          filename: t.String(),
          content: t.String(),
          encoding: t.Optional(t.Union([t.Literal("utf8"), t.Literal("base64")])),
          source: t.Optional(
            t.Object({
              runId: t.Optional(t.String()),
              conversationId: t.Optional(t.String()),
              requirementId: t.Optional(t.String()),
              workflowExecutionId: t.Optional(t.String()),
              agentId: t.Optional(t.String()),
              projectId: t.Optional(t.String()),
            }),
          ),
        }),
      },
    )
    .delete(
      "/remove",
      async ({ query }) => {
        const ok = await service.delete(query.url);
        return { ok };
      },
      {
        query: t.Object({ url: t.String({ minLength: 1 }) }),
      },
    )
    .delete(
      "/:url",
      async ({ params }) => {
        const url = decodeURIComponent(params.url);
        const ok = await service.delete(url);
        return { ok };
      },
      {
        params: t.Object({ url: t.String() }),
      },
    );
}
