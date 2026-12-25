import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type NodeWireFrame,
  parseNodeWireFrame,
  serializeNodeWireFrame,
} from "@chengchenccc/message";
import { generateEd25519KeyPair, signNodeFrame } from "@chengchenccc/message/node";
import { isPathAllowed, resolveNodePaths } from "./config.js";
import { NodeDaemon } from "./daemon.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "oma-node-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("NodeDaemon", () => {
  test("enforces roots allowlist on path checks and ACP/PTY spawn", () => {
    const root = makeTempDir();
    const other = makeTempDir();
    expect(isPathAllowed(root, [root])).toBe(true);
    expect(isPathAllowed(other, [root])).toBe(false);
    expect(isPathAllowed(other, [])).toBe(true);

    const daemon = new NodeDaemon({
      nodeId: "test-node",
      name: "Test Node",
      roots: [root],
      paths: resolveNodePaths({ OMA_NODE_HOME: join(root, ".node") }),
    });
    const replies: NodeWireFrame[] = [];
    daemon.handleFrame(
      {
        type: "acp.spawn",
        streamId: "s-deny",
        harnessKey: "sh",
        argv: ["/bin/sh", "-c", "echo hi"],
        cwd: other,
      },
      (f) => replies.push(f),
    );
    expect(replies[0]?.type).toBe("acp.exit");
    if (replies[0]?.type === "acp.exit") {
      expect(replies[0].error).toContain("outside node allowed roots");
    }
    daemon.stop();
  });

  test("spawns ACP subprocess, bridges NDJSON stdin/stdout, and exits cleanly", async () => {
    const root = makeTempDir();
    const daemon = new NodeDaemon({
      nodeId: "test-acp",
      name: "Test ACP",
      roots: [root],
      paths: resolveNodePaths({ OMA_NODE_HOME: join(root, ".node") }),
    });

    const frames: NodeWireFrame[] = [];
    const exited = Promise.withResolvers<void>();
    daemon.addSink((f) => {
      frames.push(f);
      if (f.type === "acp.exit") exited.resolve();
    });

    daemon.handleFrame(
      {
        type: "acp.spawn",
        streamId: "stream-1",
        harnessKey: "echo",
        argv: [
          process.execPath,
          "-e",
          `process.stdin.setEncoding("utf8"); process.stdin.once("data", (d) => { console.log(JSON.stringify({ echo: JSON.parse(d.trim()) })); process.exit(0); });`,
        ],
        cwd: root,
      },
      (f) => frames.push(f),
    );

    daemon.handleFrame(
      {
        type: "acp.stdin",
        streamId: "stream-1",
        line: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      },
      (f) => frames.push(f),
    );

    await exited.promise;

    expect(frames.some((f) => f.type === "acp.spawned" && f.streamId === "stream-1")).toBe(true);
    const stdoutFrame = frames.find((f) => f.type === "acp.stdout");
    expect(stdoutFrame?.type).toBe("acp.stdout");
    if (stdoutFrame?.type === "acp.stdout") {
      expect(JSON.parse(stdoutFrame.line)).toEqual({
        echo: { jsonrpc: "2.0", id: 1, method: "ping" },
      });
    }
    const exitFrame = frames.find((f) => f.type === "acp.exit");
    expect(exitFrame?.type).toBe("acp.exit");
    if (exitFrame?.type === "acp.exit") {
      expect(exitFrame.code).toBe(0);
    }
    daemon.stop();
  });

  test("NativePtyHost runs PTY command, buffers spool output, and serves UDS clients", async () => {
    const root = makeTempDir();
    const paths = resolveNodePaths({ OMA_NODE_HOME: join(root, ".node") });
    const daemon = new NodeDaemon({
      nodeId: "test-pty",
      name: "Test PTY",
      roots: [root],
      paths,
    });
    daemon.startUds();

    const received: NodeWireFrame[] = [];
    const ptyExited = Promise.withResolvers<void>();
    const decoder = new TextDecoder();
    let buf = "";

    const client = await Bun.connect({
      unix: paths.socketPath,
      socket: {
        data(_s, chunk) {
          buf += decoder.decode(chunk, { stream: true });
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            const parsed = parseNodeWireFrame(line);
            if (parsed) {
              received.push(parsed);
              if (parsed.type === "pty.exit") ptyExited.resolve();
            }
            nl = buf.indexOf("\n");
          }
        },
      },
    });

    client.write(
      `${serializeNodeWireFrame({
        type: "pty.open",
        sessionId: "pty-1",
        cwd: root,
        cols: 80,
        rows: 24,
        command: "/bin/sh",
        args: ["-c", "echo HELLO_FROM_PTY; sleep 0.05"],
      })}\n`,
    );

    await ptyExited.promise;

    expect(received.some((f) => f.type === "node.hello")).toBe(true);
    expect(received.some((f) => f.type === "pty.opened" && f.sessionId === "pty-1")).toBe(true);
    const allData = received
      .filter((f): f is Extract<NodeWireFrame, { type: "pty.data" }> => f.type === "pty.data")
      .map((f) => f.data)
      .join("");
    expect(allData).toContain("HELLO_FROM_PTY");

    // Re-attach replays spool snapshot
    const replay = daemon.ptyHost.attach("pty-1", 0);
    expect(replay.chunks.map((c) => c.data).join("")).toContain("HELLO_FROM_PTY");

    const metrics = daemon.collectMetrics();
    expect(metrics.cpuCount).toBeGreaterThan(0);
    expect(metrics.memTotalMb).toBeGreaterThan(0);

    client.end();
    daemon.stop();
  });

  test("loopback MCP HTTP proxy tunnels requests over mcp.http_req/mcp.http_res frames", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "oma-node-mcp-"));
    const paths = resolveNodePaths({ OMA_NODE_HOME: join(tmpDir, ".node") });
    const daemon = new NodeDaemon({
      nodeId: "node_mcp_test",
      name: "MCP Test",
      roots: [tmpDir],
      paths,
    });
    const unsubscribe = daemon.addSink((frame) => {
      if (frame.type === "mcp.http_req") {
        daemon.handleFrame(
          {
            type: "mcp.http_res",
            reqId: frame.reqId,
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ echoedPath: frame.path, echoedBody: frame.body }),
          },
          () => {},
        );
      }
    });
    try {
      const proxyBase = daemon.ensureMcpProxy();
      const res = await fetch(`${proxyBase}/mcp?tool=ping`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { echoedPath: string; echoedBody: string };
      expect(json.echoedPath).toBe("/mcp?tool=ping");
      expect(json.echoedBody).toContain("tools/list");
    } finally {
      unsubscribe();
      daemon.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("loopback MCP proxy streams SSE chunks via mcp.http_chunk and injects .mcp.json", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "oma-node-sse-"));
    const paths = resolveNodePaths({ OMA_NODE_HOME: join(tmpDir, ".node") });
    const daemon = new NodeDaemon({
      nodeId: "node_sse_test",
      name: "SSE Test",
      roots: [tmpDir],
      paths,
    });
    const unsubscribe = daemon.addSink((frame) => {
      if (frame.type === "mcp.http_req" && frame.path === "/sse") {
        daemon.handleFrame(
          {
            type: "mcp.http_chunk",
            reqId: frame.reqId,
            status: 200,
            headers: { "content-type": "text/event-stream" },
          },
          () => {},
        );
        daemon.handleFrame(
          {
            type: "mcp.http_chunk",
            reqId: frame.reqId,
            chunk: "event: endpoint\ndata: /messages\n\n",
          },
          () => {},
        );
        daemon.handleFrame({ type: "mcp.http_chunk", reqId: frame.reqId, done: true }, () => {});
      }
    });
    try {
      const proxyBase = daemon.ensureMcpProxy();
      daemon.injectRemoteMcpConfig(tmpDir, `${proxyBase}/sse`);
      const mcpJson = JSON.parse(await Bun.file(join(tmpDir, ".mcp.json")).text()) as {
        mcpServers: {
          "product-tools": {
            type: string;
            url: string;
            bearer_token_env_var: string;
            bearerTokenEnv: string;
            headers: Record<string, string>;
            timeoutMs: number;
          };
        };
      };
      expect(mcpJson.mcpServers["product-tools"]).toEqual({
        type: "sse",
        url: `${proxyBase}/sse`,
        bearerTokenEnv: "PRODUCT_TOOLS_RUN_TOKEN",
        bearer_token_env_var: "PRODUCT_TOOLS_RUN_TOKEN",
        headers: { Authorization: "Bearer ${PRODUCT_TOOLS_RUN_TOKEN}" },
        timeoutMs: 30_000,
      });
      daemon.injectRemoteProductToolsManifest(tmpDir, [
        { name: "wiki_list", description: "List wiki" },
      ]);
      const manifest = JSON.parse(
        await Bun.file(join(tmpDir, ".oma", "product-tools.json")).text(),
      ) as Array<{ name: string }>;
      expect(manifest).toEqual([{ name: "wiki_list", description: "List wiki" }]);
      const res = await fetch(`${proxyBase}/sse`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const body = await res.text();
      expect(body).toContain("event: endpoint");
      expect(body).toContain("data: /messages");
    } finally {
      unsubscribe();
      daemon.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("spools acp.stdout with monotonic seq and replays missed lines + exit on rpc.resume", async () => {
    const root = makeTempDir();
    const daemon = new NodeDaemon({
      nodeId: "test-resume",
      name: "Test Resume",
      roots: [root],
      paths: resolveNodePaths({ OMA_NODE_HOME: join(root, ".node") }),
    });

    const liveFrames: NodeWireFrame[] = [];
    const firstSeen = Promise.withResolvers<void>();
    const exited = Promise.withResolvers<void>();

    const unsub = daemon.addSink((f) => {
      liveFrames.push(f);
      if (f.type === "acp.stdout" && f.seq === 1) {
        firstSeen.resolve();
      }
      if (f.type === "acp.exit") {
        exited.resolve();
      }
    });

    daemon.handleFrame(
      {
        type: "acp.spawn",
        streamId: "stream-resume",
        harnessKey: "node",
        argv: [
          process.execPath,
          "-e",
          `console.log(JSON.stringify({ n: 1 })); setTimeout(() => { console.log(JSON.stringify({ n: 2 })); console.log(JSON.stringify({ n: 3 })); process.exit(0); }, 60);`,
        ],
        cwd: root,
      },
      () => {},
    );

    await firstSeen.promise;
    // Simulate link drop before lines 2, 3, and exit arrive.
    unsub();
    await new Promise((r) => setTimeout(r, 150));

    // Reconnect and send rpc.resume after seq 1.
    const replayed: NodeWireFrame[] = [];
    daemon.handleFrame(
      {
        type: "rpc.resume",
        streams: [{ streamId: "stream-resume", lastSeq: 1 }],
      },
      (f) => replayed.push(f),
    );

    const stdouts = replayed.filter(
      (f): f is Extract<NodeWireFrame, { type: "acp.stdout" }> => f.type === "acp.stdout",
    );
    expect(stdouts.map((f) => f.seq)).toEqual([2, 3]);
    expect(stdouts.map((f) => JSON.parse(f.line))).toEqual([{ n: 2 }, { n: 3 }]);
    const exitFrame = replayed.find((f) => f.type === "acp.exit");
    expect(exitFrame?.type).toBe("acp.exit");
    if (exitFrame?.type === "acp.exit") {
      expect(exitFrame.code).toBe(0);
    }
    daemon.stop();
  });

  test("rejects unsigned or tampered acp.spawn/pty.open/git.inspect when managerPubKeys are configured", async () => {
    const root = makeTempDir();
    const kp = generateEd25519KeyPair("mgr-k1");
    const daemon = new NodeDaemon({
      nodeId: "node-signed",
      name: "Signed Node",
      roots: [root],
      paths: resolveNodePaths({ OMA_NODE_HOME: join(root, ".node") }),
      managerPubKeys: [{ kid: kp.kid, pubKey: kp.pubKey }],
    });

    try {
      // 1. Unsigned acp.spawn is rejected with INVALID_SIGNATURE.
      const unsignedReplies: NodeWireFrame[] = [];
      daemon.handleFrame(
        {
          type: "acp.spawn",
          streamId: "s-unsigned",
          harnessKey: "sh",
          argv: ["/bin/sh", "-c", "echo pwned"],
          cwd: root,
        },
        (f) => unsignedReplies.push(f),
      );
      expect(
        unsignedReplies.some((f) => f.type === "node.error" && f.code === "INVALID_SIGNATURE"),
      ).toBe(true);
      expect(
        unsignedReplies.some((f) => f.type === "acp.exit" && f.streamId === "s-unsigned"),
      ).toBe(true);

      // 2. Tampered git.inspect is rejected.
      const signedGit = signNodeFrame(
        { type: "git.inspect", reqId: "g-1", cwd: root },
        { nodeId: "node-signed", keyPair: kp },
      );
      const tamperedGit = { ...signedGit, cwd: "/tmp" };
      const tamperedReplies: NodeWireFrame[] = [];
      daemon.handleFrame(tamperedGit, (f) => tamperedReplies.push(f));
      expect(
        tamperedReplies.some((f) => f.type === "node.error" && f.code === "INVALID_SIGNATURE"),
      ).toBe(true);

      // 3. Validly signed acp.spawn executes and exits cleanly; replaying it is rejected.
      const signedAcp = signNodeFrame(
        {
          type: "acp.spawn",
          streamId: "s-valid",
          harnessKey: "node",
          argv: [process.execPath, "-e", "console.log('{\"ok\":true}')"],
          cwd: root,
        },
        { nodeId: "node-signed", keyPair: kp },
      );
      const liveFrames: NodeWireFrame[] = [];
      const done = Promise.withResolvers<void>();
      daemon.addSink((f) => {
        liveFrames.push(f);
        if (f.type === "acp.exit" && f.streamId === "s-valid") done.resolve();
      });
      daemon.handleFrame(signedAcp, (f) => liveFrames.push(f));
      await done.promise;
      expect(liveFrames.some((f) => f.type === "acp.stdout" && f.line === '{"ok":true}')).toBe(
        true,
      );

      // Replay of the exact same signed frame must be blocked by NonceReplayGuard.
      const replayReplies: NodeWireFrame[] = [];
      daemon.handleFrame(signedAcp, (f) => replayReplies.push(f));
      expect(
        replayReplies.some((f) => f.type === "node.error" && f.code === "INVALID_SIGNATURE"),
      ).toBe(true);
    } finally {
      daemon.stop();
    }
  });

  test("materializes signed skill.sync bundles with cache-hit skip, rejects traversal, and injects node-scoped MCP servers", async () => {
    const root = makeTempDir();
    const kp = generateEd25519KeyPair("mgr-skill");
    const daemon = new NodeDaemon({
      nodeId: "node-skill",
      name: "Skill Node",
      roots: [root],
      paths: resolveNodePaths({ OMA_NODE_HOME: join(root, ".node") }),
      managerPubKeys: [{ kid: kp.kid, pubKey: kp.pubKey }],
    });

    try {
      // 1. First signed skill.sync writes files into skill-cache.
      const sync1 = signNodeFrame(
        {
          type: "skill.sync",
          reqId: "sk-1",
          bundleId: "pack-a",
          contentHash: "hash1234",
          files: [
            { relativePath: "demo/SKILL.md", content: "# Demo Skill\n", encoding: "utf8" },
            { relativePath: "demo/refs/guide.txt", content: "guide body", encoding: "utf8" },
          ],
        },
        { nodeId: "node-skill", keyPair: kp },
      );
      const res1: NodeWireFrame[] = [];
      daemon.handleFrame(sync1, (f) => res1.push(f));
      const syncRes1 = res1.find((f) => f.type === "skill.sync_res");
      expect(syncRes1?.type).toBe("skill.sync_res");
      if (syncRes1?.type === "skill.sync_res") {
        expect(syncRes1.skipped).toBe(false);
        expect(syncRes1.rootPath).toBeTruthy();
        expect(await Bun.file(join(syncRes1.rootPath!, "demo", "SKILL.md")).text()).toBe(
          "# Demo Skill\n",
        );
      }

      // 2. Second signed skill.sync with same hash hits cache (skipped: true).
      const sync2 = signNodeFrame(
        {
          type: "skill.sync",
          reqId: "sk-2",
          bundleId: "pack-a",
          contentHash: "hash1234",
          files: [{ relativePath: "demo/SKILL.md", content: "# Demo Skill\n", encoding: "utf8" }],
        },
        { nodeId: "node-skill", keyPair: kp },
      );
      const res2: NodeWireFrame[] = [];
      daemon.handleFrame(sync2, (f) => res2.push(f));
      const syncRes2 = res2.find((f) => f.type === "skill.sync_res");
      expect(syncRes2?.type).toBe("skill.sync_res");
      if (syncRes2?.type === "skill.sync_res") {
        expect(syncRes2.skipped).toBe(true);
      }

      // 3. Path traversal is rejected.
      const badSync = signNodeFrame(
        {
          type: "skill.sync",
          reqId: "sk-bad",
          bundleId: "pack-bad",
          contentHash: "hash9999",
          files: [{ relativePath: "../../etc/evil", content: "x", encoding: "utf8" }],
        },
        { nodeId: "node-skill", keyPair: kp },
      );
      const resBad: NodeWireFrame[] = [];
      daemon.handleFrame(badSync, (f) => resBad.push(f));
      const syncResBad = resBad.find((f) => f.type === "skill.sync_res");
      expect(syncResBad?.type).toBe("skill.sync_res");
      if (syncResBad?.type === "skill.sync_res") {
        expect(syncResBad.error).toContain("Unsafe skill relative path");
      }

      // 4. Node-scoped mcpServers merge alongside product-tools in <cwd>/.mcp.json.
      daemon.injectRemoteMcpConfig(root, "http://127.0.0.1:45555/sse", {
        "local-db": { type: "stdio", command: "npx", args: ["-y", "local-db-mcp"] },
      });
      const mcpJson = JSON.parse(await Bun.file(join(root, ".mcp.json")).text()) as {
        mcpServers: Record<string, { type: string; command?: string; url?: string }>;
      };
      expect(mcpJson.mcpServers["local-db"]).toEqual({
        type: "stdio",
        command: "npx",
        args: ["-y", "local-db-mcp"],
      });
      expect(mcpJson.mcpServers["product-tools"]?.url).toBe("http://127.0.0.1:45555/sse");
    } finally {
      daemon.stop();
    }
  });

  test("ADR 0089 D9: enforces :ro/:rw root modes on acp/pty/workspace frames", async () => {
    const rwDir = makeTempDir();
    const roDir = makeTempDir();
    // Initialize a small git repo inside the read-only root to verify ro read ops succeed.
    Bun.spawnSync(["git", "init"], { cwd: roDir, stdout: "pipe", stderr: "pipe" });
    Bun.spawnSync(["git", "config", "user.email", "t@example.com"], { cwd: roDir });
    Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: roDir });
    await Bun.write(join(roDir, "README.md"), "hello\n");
    Bun.spawnSync(["git", "add", "."], { cwd: roDir });
    Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: roDir, stdout: "pipe", stderr: "pipe" });
    await Bun.write(join(roDir, "README.md"), "hello world\n");

    const subToDelete = join(rwDir, "scratch-ws");
    await Bun.write(join(subToDelete, "a.txt"), "temp");

    const daemon = new NodeDaemon({
      nodeId: "node-perms",
      name: "Perm Node",
      roots: [`${rwDir}:rw`, `${roDir}:ro`],
      paths: resolveNodePaths({ OMA_NODE_HOME: join(rwDir, ".node") }),
    });

    try {
      // 1. acp.spawn & pty.open are rejected on :ro root.
      const acpReplies: NodeWireFrame[] = [];
      daemon.handleFrame(
        {
          type: "acp.spawn",
          streamId: "ro-acp",
          harnessKey: "sh",
          argv: ["/bin/sh", "-c", "echo no"],
          cwd: roDir,
        },
        (f) => acpReplies.push(f),
      );
      expect(acpReplies[0]?.type).toBe("acp.exit");
      if (acpReplies[0]?.type === "acp.exit") {
        expect(acpReplies[0].error).toContain("read-only (:ro)");
      }

      const ptyReplies: NodeWireFrame[] = [];
      daemon.handleFrame(
        { type: "pty.open", sessionId: "ro-pty", cwd: roDir, cols: 80, rows: 24 },
        (f) => ptyReplies.push(f),
      );
      expect(ptyReplies.some((f) => f.type === "pty.exit" && f.sessionId === "ro-pty")).toBe(true);

      // 2. workspace.status & workspace.diff succeed on :ro root.
      const statusDone =
        Promise.withResolvers<Extract<NodeWireFrame, { type: "workspace.status_res" }>>();
      daemon.handleFrame({ type: "workspace.status", reqId: "st-1", cwd: roDir }, (f) => {
        if (f.type === "workspace.status_res") statusDone.resolve(f);
      });
      const st = await statusDone.promise;
      expect(st.exists).toBe(true);
      expect(st.isGitRepo).toBe(true);
      expect(st.dirtyFiles?.some((l) => l.includes("README.md"))).toBe(true);

      const diffDone =
        Promise.withResolvers<Extract<NodeWireFrame, { type: "workspace.diff_res" }>>();
      daemon.handleFrame({ type: "workspace.diff", reqId: "df-1", cwd: roDir }, (f) => {
        if (f.type === "workspace.diff_res") diffDone.resolve(f);
      });
      const df = await diffDone.promise;
      expect(df.diff).toContain("hello world");

      // 3. workspace.remove is denied on :ro root with READ_ONLY_ROOT, allowed on :rw root.
      const roRmReplies: NodeWireFrame[] = [];
      const roRmDone = Promise.withResolvers<void>();
      daemon.handleFrame({ type: "workspace.remove", reqId: "rm-ro", cwd: roDir }, (f) => {
        roRmReplies.push(f);
        if (f.type === "node.error") roRmDone.resolve();
      });
      await roRmDone.promise;
      expect(roRmReplies.some((f) => f.type === "node.error" && f.code === "READ_ONLY_ROOT")).toBe(
        true,
      );

      const rwRmDone =
        Promise.withResolvers<Extract<NodeWireFrame, { type: "workspace.remove_res" }>>();
      daemon.handleFrame({ type: "workspace.remove", reqId: "rm-rw", cwd: subToDelete }, (f) => {
        if (f.type === "workspace.remove_res") rwRmDone.resolve(f);
      });
      const rwRm = await rwRmDone.promise;
      expect(rwRm.removed).toBe(true);
    } finally {
      daemon.stop();
    }
  });

  test("ADR 0089 Phase C: handles signed artifact.put/get/list/delete with :ro/:rw, sha256, and conflict checks", async () => {
    const rwDir = makeTempDir();
    const roDir = makeTempDir();
    const kp = generateEd25519KeyPair("mgr-art");
    const daemon = new NodeDaemon({
      nodeId: "node-art",
      name: "Artifact Node",
      roots: [`${rwDir}:rw`, `${roDir}:ro`],
      paths: resolveNodePaths({ OMA_NODE_HOME: join(rwDir, ".node") }),
      managerPubKeys: [{ kid: kp.kid, pubKey: kp.pubKey }],
    });

    const targetFile = join(rwDir, "out", "hello.txt");
    const content1 = "version-1";
    const sha1 = createHash("sha256").update(Buffer.from(content1, "utf8")).digest("hex");
    const content2 = "version-2";
    const sha2 = createHash("sha256").update(Buffer.from(content2, "utf8")).digest("hex");

    try {
      // 1. Write to :ro root is denied with READ_ONLY_ROOT.
      const roReplies: NodeWireFrame[] = [];
      daemon.handleFrame(
        signNodeFrame(
          {
            type: "artifact.put",
            reqId: "a-ro",
            path: join(roDir, "blocked.txt"),
            contentBase64: Buffer.from(content1, "utf8").toString("base64"),
            sha256: sha1,
          },
          { nodeId: "node-art", keyPair: kp },
        ),
        (f) => roReplies.push(f),
      );
      expect(roReplies.some((f) => f.type === "node.error" && f.code === "READ_ONLY_ROOT")).toBe(
        true,
      );

      // 2. Tampered bytes against signed sha256 fail with SHA256_MISMATCH.
      const badShaReplies: NodeWireFrame[] = [];
      const signedInit = signNodeFrame(
        { type: "artifact.put", reqId: "a-sha", path: targetFile, sha256: sha1 },
        { nodeId: "node-art", keyPair: kp },
      );
      daemon.handleFrame(
        { ...signedInit, contentBase64: Buffer.from("tampered!", "utf8").toString("base64") },
        (f) => badShaReplies.push(f),
      );
      expect(
        badShaReplies.some((f) => f.type === "node.error" && f.code === "SHA256_MISMATCH"),
      ).toBe(true);

      // 3. Valid signed artifact.put writes bytes and returns sha256.
      const put1Replies: NodeWireFrame[] = [];
      daemon.handleFrame(
        signNodeFrame(
          {
            type: "artifact.put",
            reqId: "a-put1",
            path: targetFile,
            contentBase64: Buffer.from(content1, "utf8").toString("base64"),
            sha256: sha1,
          },
          { nodeId: "node-art", keyPair: kp },
        ),
        (f) => put1Replies.push(f),
      );
      expect(put1Replies[0]).toMatchObject({
        type: "artifact.put_res",
        ok: true,
        sha256: sha1,
        bytes: Buffer.byteLength(content1, "utf8"),
      });

      // 4. Overwriting with different bytes without force returns conflict=true.
      const conflictReplies: NodeWireFrame[] = [];
      daemon.handleFrame(
        signNodeFrame(
          {
            type: "artifact.put",
            reqId: "a-conflict",
            path: targetFile,
            contentBase64: Buffer.from(content2, "utf8").toString("base64"),
            sha256: sha2,
          },
          { nodeId: "node-art", keyPair: kp },
        ),
        (f) => conflictReplies.push(f),
      );
      expect(conflictReplies[0]).toMatchObject({
        type: "artifact.put_res",
        ok: false,
        conflict: true,
      });

      // 5. force=true overwrites cleanly; get + list + delete work.
      const put2Replies: NodeWireFrame[] = [];
      daemon.handleFrame(
        signNodeFrame(
          {
            type: "artifact.put",
            reqId: "a-put2",
            path: targetFile,
            contentBase64: Buffer.from(content2, "utf8").toString("base64"),
            sha256: sha2,
            force: true,
          },
          { nodeId: "node-art", keyPair: kp },
        ),
        (f) => put2Replies.push(f),
      );
      expect(put2Replies[0]).toMatchObject({ type: "artifact.put_res", ok: true, sha256: sha2 });

      const getReplies: NodeWireFrame[] = [];
      daemon.handleFrame(
        signNodeFrame(
          { type: "artifact.get", reqId: "a-get", path: targetFile },
          { nodeId: "node-art", keyPair: kp },
        ),
        (f) => getReplies.push(f),
      );
      expect(getReplies[0]).toMatchObject({
        type: "artifact.get_res",
        ok: true,
        sha256: sha2,
        contentBase64: Buffer.from(content2, "utf8").toString("base64"),
      });

      const listReplies: NodeWireFrame[] = [];
      daemon.handleFrame(
        signNodeFrame(
          { type: "artifact.list", reqId: "a-list", dir: join(rwDir, "out") },
          { nodeId: "node-art", keyPair: kp },
        ),
        (f) => listReplies.push(f),
      );
      expect(listReplies[0]?.type).toBe("artifact.list_res");
      if (listReplies[0]?.type === "artifact.list_res") {
        expect(listReplies[0].entries?.map((e) => e.name)).toEqual(["hello.txt"]);
      }

      const delReplies: NodeWireFrame[] = [];
      daemon.handleFrame(
        signNodeFrame(
          { type: "artifact.delete", reqId: "a-del", path: targetFile },
          { nodeId: "node-art", keyPair: kp },
        ),
        (f) => delReplies.push(f),
      );
      expect(delReplies[0]).toMatchObject({ type: "artifact.delete_res", ok: true, deleted: true });

      // 6. Security regression: symlink inside :rw root pointing outside roots must NOT allow artifact.put escape.
      const outsideDir = makeTempDir();
      const linkInsideRw = join(rwDir, "escape-link");
      symlinkSync(outsideDir, linkInsideRw);
      const escapeReplies: NodeWireFrame[] = [];
      daemon.handleFrame(
        signNodeFrame(
          {
            type: "artifact.put",
            reqId: "a-sym",
            path: join(linkInsideRw, "pwned.txt"),
            contentBase64: Buffer.from("escaped", "utf8").toString("base64"),
          },
          { nodeId: "node-art", keyPair: kp },
        ),
        (f) => escapeReplies.push(f),
      );
      expect(escapeReplies.some((f) => f.type === "node.error" && f.code === "OUTSIDE_ROOTS")).toBe(
        true,
      );

      // 7. Security regression: git flag injection via baseRef must be rejected on workspace.diff.
      const gitInjDone =
        Promise.withResolvers<Extract<NodeWireFrame, { type: "workspace.diff_res" }>>();
      daemon.handleFrame(
        signNodeFrame(
          {
            type: "workspace.diff",
            reqId: "g-inj",
            cwd: roDir,
            baseRef: "--output=/tmp/evil-git-write",
          },
          { nodeId: "node-art", keyPair: kp },
        ),
        (f) => {
          if (f.type === "workspace.diff_res") gitInjDone.resolve(f);
        },
      );
      const gitInj = await gitInjDone.promise;
      expect(gitInj.error).toContain("Invalid git baseRef");
    } finally {
      daemon.stop();
    }
  });
});
