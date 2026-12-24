import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type NodeWireFrame,
  parseNodeWireFrame,
  serializeNodeWireFrame,
} from "@chengchenccc/message";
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
});
