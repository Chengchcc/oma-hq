import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { HttpError } from "../../infra/errors.js";
import { openDb } from "../../infra/sqlite/db.js";
import type { NodeGateway } from "../nodes/gateway.js";
import { createArtifactFsAdapter } from "./adapter-fs.js";
import { createSqliteArtifactIndexAdapter } from "./adapter-sqlite-index.js";
import { artifactRoutes } from "./http.js";
import { createArtifactService } from "./service.js";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "artifact-delivery-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("ADR 0089 Phase C / ADR 0090 Phase 4: remote artifact download & cross-node delivery", () => {
  test("remote artifact download forwards via nodeGateway when online and returns 503 Retry-After when offline", async () => {
    const dir = makeTempDir();
    const db = openDb(join(dir, "backend.db"));
    let online = false;
    const remoteBytes = "remote-only artifact content";
    const remoteSha = createHash("sha256").update(Buffer.from(remoteBytes, "utf8")).digest("hex");

    const fakeGateway = {
      isNodeOnline: (id: string) => id === "node_mac" && online,
      artifactGet: async (_nodeId: string, path: string) => ({
        ok: true,
        path,
        contentBase64: Buffer.from(remoteBytes, "utf8").toString("base64"),
        bytes: Buffer.byteLength(remoteBytes, "utf8"),
        sha256: remoteSha,
      }),
    } as unknown as NodeGateway;

    const port = createSqliteArtifactIndexAdapter({
      inner: createArtifactFsAdapter(join(dir, "artifacts")),
      db,
    });
    const service = createArtifactService(port, { db, nodeGateway: fakeGateway });
    const app = new Elysia()
      .onError(({ error, set }) => {
        if (error instanceof HttpError) {
          set.status = error.status;
          return { error: error.message };
        }
        set.status = 500;
        return { error: String(error) };
      })
      .use(artifactRoutes(service));

    // Seed a remote-hosted artifact row (local disk copy must NOT be served when remote node is offline).
    await service.upload({
      folder: "remote",
      filename: "notes.txt",
      content: "stale-local-placeholder",
      nodeId: "node_mac",
      nodePath: "/Users/me/notes.txt",
    });

    // 1. Node offline -> 503 with Retry-After: 2 (never silently falls back to local disk!).
    const offlineRes = await app.handle(
      new Request(
        `http://localhost/api/artifacts/download?url=${encodeURIComponent("artifacts://remote/notes.txt")}`,
      ),
    );
    expect(offlineRes.status).toBe(503);
    expect(offlineRes.headers.get("retry-after")).toBe("2");

    // 2. Node online -> forwards via nodeGateway.artifactGet and returns remote bytes.
    online = true;
    const onlineRes = await app.handle(
      new Request(
        `http://localhost/api/artifacts/download?url=${encodeURIComponent("artifacts://remote/notes.txt")}`,
      ),
    );
    expect(onlineRes.status).toBe(200);
    expect(await onlineRes.json()).toMatchObject({
      content: remoteBytes,
      encoding: "utf8",
      size: Buffer.byteLength(remoteBytes, "utf8"),
    });

    db.close();
  });

  test("deliver() supports local->remote, idempotency reuse, conflict->409, force overwrite, and remote->remote Hub splice", async () => {
    const dir = makeTempDir();
    const db = openDb(join(dir, "backend.db"));

    const remoteFiles = new Map<string, Buffer>();
    let putCalls = 0;
    let spliceCalls = 0;

    const fakeGateway = {
      isNodeOnline: (id: string) => id === "node_a" || id === "node_b",
      artifactPut: async (
        nodeId: string,
        input: { path: string; contentBase64: string; sha256?: string; force?: boolean },
      ) => {
        putCalls += 1;
        const key = `${nodeId}:${input.path}`;
        const buf = Buffer.from(input.contentBase64, "base64");
        const sha = createHash("sha256").update(buf).digest("hex");
        const existing = remoteFiles.get(key);
        if (existing && !input.force) {
          const existingSha = createHash("sha256").update(existing).digest("hex");
          if (existingSha !== sha) {
            return { ok: false, path: input.path, conflict: true, error: "file already exists" };
          }
        }
        remoteFiles.set(key, buf);
        return { ok: true, path: input.path, bytes: buf.byteLength, sha256: sha };
      },
      artifactGet: async () => ({ ok: false, error: "unexpected direct get when splice active" }),
    } as unknown as NodeGateway;

    const port = createSqliteArtifactIndexAdapter({
      inner: createArtifactFsAdapter(join(dir, "artifacts")),
      db,
    });
    const service = createArtifactService(port, {
      db,
      nodeGateway: fakeGateway,
      getLocalAllowedRoots: () => [`${join(dir, "local-copy")}:rw`, `${join(dir, "local-ro")}:ro`],
      spliceTransfer: async (input) => {
        spliceCalls += 1;
        return {
          ok: true,
          bytes: 42,
          sha256: input.expectedSha256 ?? "spliced-sha",
        };
      },
    });
    const app = new Elysia()
      .onError(({ error, set }) => {
        if (error instanceof HttpError) {
          set.status = error.status;
          return { error: error.message };
        }
        set.status = 500;
        return { error: String(error) };
      })
      .use(artifactRoutes(service));

    // Upload a local artifact.
    const meta = await service.upload({
      folder: "builds",
      filename: "app.txt",
      content: "build-v1",
    });

    // 1. First deliver (local -> node_b) succeeds with 201.
    const d1Res = await app.handle(
      new Request("http://localhost/api/artifacts/deliver", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          artifactUrl: meta.url,
          toNode: "node_b",
          destPath: "/srv/deploy/app.txt",
          actor: "tester",
        }),
      }),
    );
    expect(d1Res.status).toBe(201);
    const d1Body = (await d1Res.json()) as {
      delivery: { id: string; status: string; reused?: boolean; bytes: number };
    };
    expect(d1Body.delivery.status).toBe("completed");
    expect(d1Body.delivery.reused).toBeUndefined();
    expect(putCalls).toBe(1);
    expect(remoteFiles.get("node_b:/srv/deploy/app.txt")?.toString("utf8")).toBe("build-v1");

    // 2. Identical second deliver hits idempotency ledger (200, reused: true, no second RPC).
    const d2Res = await app.handle(
      new Request("http://localhost/api/artifacts/deliver", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          artifactUrl: meta.url,
          toNode: "node_b",
          destPath: "/srv/deploy/app.txt",
        }),
      }),
    );
    expect(d2Res.status).toBe(200);
    const d2Body = (await d2Res.json()) as { delivery: { id: string; reused?: boolean } };
    expect(d2Body.delivery.reused).toBe(true);
    expect(d2Body.delivery.id).toBe(d1Body.delivery.id);
    expect(putCalls).toBe(1);

    // 3. New content to same path without force -> 409 conflict; with force=true -> 201 overwrite.
    await service.upload({ folder: "builds", filename: "app.txt", content: "build-v2" });
    const conflictRes = await app.handle(
      new Request("http://localhost/api/artifacts/deliver", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          artifactUrl: meta.url,
          toNode: "node_b",
          destPath: "/srv/deploy/app.txt",
        }),
      }),
    );
    expect(conflictRes.status).toBe(409);

    const forceRes = await app.handle(
      new Request("http://localhost/api/artifacts/deliver", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          artifactUrl: meta.url,
          toNode: "node_b",
          destPath: "/srv/deploy/app.txt",
          force: true,
        }),
      }),
    );
    expect(forceRes.status).toBe(201);
    expect(remoteFiles.get("node_b:/srv/deploy/app.txt")?.toString("utf8")).toBe("build-v2");

    // 4. Offline target node returns 503 with Retry-After: 2.
    const offlineTarget = await app.handle(
      new Request("http://localhost/api/artifacts/deliver", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          artifactUrl: meta.url,
          toNode: "node_offline",
          destPath: "/srv/deploy/app.txt",
        }),
      }),
    );
    expect(offlineTarget.status).toBe(503);
    expect(offlineTarget.headers.get("retry-after")).toBe("2");

    // 5. Remote -> Remote uses Hub spliceTransfer (never calls artifactGet on Manager).
    const remoteMeta = await service.upload({
      folder: "gpu",
      filename: "weights.bin",
      content: "placeholder",
      nodeId: "node_a",
      nodePath: "/data/weights.bin",
    });
    const spliceRes = await app.handle(
      new Request("http://localhost/api/artifacts/deliver", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          artifactUrl: remoteMeta.url,
          toNode: "node_b",
          destPath: "/srv/models/weights.bin",
        }),
      }),
    );
    expect(spliceRes.status).toBe(201);
    expect(spliceCalls).toBe(1);

    // 6. Local -> Local delivery writes inside :rw root and rejects outside roots or :ro root with 403.
    const localDest = join(dir, "local-copy", "app.txt");
    const localDel = await service.deliver({
      artifactUrl: meta.url,
      toNode: "local",
      destPath: localDest,
    });
    expect(localDel.status).toBe("completed");
    expect(readFileSync(localDest, "utf8")).toBe("build-v2");

    const outsideRes = await app.handle(
      new Request("http://localhost/api/artifacts/deliver", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          artifactUrl: meta.url,
          toNode: "local",
          destPath: join(dir, "escape.txt"),
        }),
      }),
    );
    expect(outsideRes.status).toBe(403);

    const roRes = await app.handle(
      new Request("http://localhost/api/artifacts/deliver", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          artifactUrl: meta.url,
          toNode: "local",
          destPath: join(dir, "local-ro", "blocked.txt"),
        }),
      }),
    );
    expect(roRes.status).toBe(403);

    // 7. GET /api/artifacts/deliveries lists recorded audit rows.
    const listRes = await app.handle(
      new Request(
        `http://localhost/api/artifacts/deliveries?targetNode=${encodeURIComponent("node_b")}`,
      ),
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { deliveries: Array<{ targetNode: string }> };
    expect(listBody.deliveries.length).toBeGreaterThanOrEqual(3);
    expect(listBody.deliveries.every((r) => r.targetNode === "node_b")).toBe(true);

    db.close();
  });
});
