import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { arch, hostname } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
  type Ed25519PublicKeyEntry,
  NODE_CAPABILITIES,
  NODE_DEFAULT_HEARTBEAT_MS,
  NODE_DEFAULT_METRICS_MS,
  NODE_DEFAULT_PONG_TIMEOUT_MS,
  NODE_PROTOCOL_VERSION,
  type NodeWireFrame,
  NonceReplayGuard,
  parseNodeWireFrame,
  type SignableNodeFrame,
  serializeNodeWireFrame,
} from "@chengchenccc/message";
import { verifyNodeFrame } from "@chengchenccc/message/node";
import { omaVersion } from "../version.js";
import { AcpHost } from "./acp-host.js";
import {
  checkPathAccess,
  ensureNodeDir,
  isPathAllowed,
  type NodeLinkConfig,
  type NodePaths,
  normalizeHubWsUrl,
  resolveNodePaths,
} from "./config.js";
import { NativePtyHost } from "./pty-host.js";
import { collectNodeMetrics, detectNodeOs, probeHarnesses } from "./sysmon.js";

export interface NodeDaemonOptions {
  nodeId: string;
  name: string;
  roots: string[];
  maxConcurrentRuns?: number;
  paths?: NodePaths;
  metricsIntervalMs?: number;
  /** ADR 0090 D2: when non-empty, high-risk executable frames (`acp.spawn`, `pty.open`,
   *  `git.inspect`) must carry a valid Manager Ed25519 signature. */
  managerPubKeys?: readonly Ed25519PublicKeyEntry[];
}

type FrameSender = (frame: NodeWireFrame) => void;

/**
 * Core harness-agnostic node runtime (`oma node`).
 * Owns NativePtyHost + AcpHost + SysmonCollector and speaks NodeWireFrame
 * over any transport: local UDS (`node.sock`), `--stdio` (SSH), or outbound
 * Reverse WebSocket (`LinkClient` -> Hub `/ws/node`).
 */
export class NodeDaemon {
  readonly nodeId: string;
  readonly name: string;
  readonly roots: string[];
  readonly maxConcurrentRuns: number;
  readonly paths: NodePaths;
  readonly ptyHost: NativePtyHost;
  readonly acpHost: AcpHost;

  private readonly sinks = new Set<FrameSender>();
  private readonly managerPubKeys: readonly Ed25519PublicKeyEntry[];
  private readonly replayGuard = new NonceReplayGuard();
  private udsServer: ReturnType<typeof Bun.listen> | null = null;
  private metricsTimer: ReturnType<typeof setInterval> | null = null;
  private readonly metricsIntervalMs: number;
  private stopped = false;
  private mcpServer: ReturnType<typeof Bun.serve> | null = null;
  private mcpReqSeq = 0;
  private readonly pendingMcp = new Map<
    string,
    {
      resolve: (res: Response) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly activeMcpStreams = new Map<
    string,
    {
      enqueue: (chunk: Uint8Array) => void;
      close: () => void;
      error: (err: Error) => void;
    }
  >();
  private readonly mcpTextEncoder = new TextEncoder();

  constructor(opts: NodeDaemonOptions) {
    this.nodeId = opts.nodeId;
    this.name = opts.name;
    this.roots = opts.roots;
    this.maxConcurrentRuns = Math.max(1, opts.maxConcurrentRuns ?? 4);
    this.paths = opts.paths ?? resolveNodePaths();
    this.metricsIntervalMs = opts.metricsIntervalMs ?? NODE_DEFAULT_METRICS_MS;
    this.managerPubKeys = opts.managerPubKeys ?? [];

    this.ptyHost = new NativePtyHost({
      roots: this.roots,
      callbacks: {
        onData: (sessionId, data, seq) => {
          this.broadcast({ type: "pty.data", sessionId, data, seq });
        },
        onExit: (sessionId, code, signal) => {
          this.broadcast({ type: "pty.exit", sessionId, code, signal });
        },
      },
    });

    this.acpHost = new AcpHost({
      roots: this.roots,
      maxConcurrentRuns: this.maxConcurrentRuns,
      callbacks: {
        onSpawned: (streamId, pid) => {
          this.broadcast({ type: "acp.spawned", streamId, pid });
        },
        onStdoutLine: (streamId, line, seq) => {
          this.broadcast({ type: "acp.stdout", streamId, line, seq });
        },
        onStderrChunk: (streamId, chunk) => {
          this.broadcast({ type: "acp.stderr", streamId, chunk });
        },
        onExit: (streamId, code, signal, error) => {
          this.broadcast({
            type: "acp.exit",
            streamId,
            code,
            signal,
            ...(error ? { error } : {}),
          });
        },
      },
    });
  }

  buildHelloFrame(): Extract<NodeWireFrame, { type: "node.hello" }> {
    return {
      type: "node.hello",
      protocolVersion: NODE_PROTOCOL_VERSION,
      nodeId: this.nodeId,
      name: this.name,
      hostname: hostname(),
      os: detectNodeOs(),
      arch: arch(),
      version: omaVersion(),
      capabilities: [...NODE_CAPABILITIES],
      harnesses: probeHarnesses(),
      roots: this.roots,
      maxConcurrentRuns: this.maxConcurrentRuns,
    };
  }

  collectMetrics() {
    return collectNodeMetrics({
      targetDir: this.roots[0] || process.cwd(),
      activeProcesses: [
        ...this.acpHost.getManagedProcesses(),
        ...this.ptyHost.getManagedProcesses(),
      ],
    });
  }

  addSink(sender: FrameSender): () => void {
    this.sinks.add(sender);
    return () => {
      this.sinks.delete(sender);
    };
  }

  private broadcast(frame: NodeWireFrame): void {
    for (const sink of this.sinks) {
      try {
        sink(frame);
      } catch {
        // ignore disconnected sink
      }
    }
  }

  private checkCommandSignature(frame: SignableNodeFrame, reply: FrameSender): boolean {
    if (this.managerPubKeys.length === 0) return true;
    const verdict = verifyNodeFrame(frame, {
      expectedNodeId: this.nodeId,
      pubKeys: this.managerPubKeys,
      replayGuard: this.replayGuard,
    });
    if (verdict.ok) return true;
    if (frame.type === "acp.spawn") {
      reply({ type: "acp.exit", streamId: frame.streamId, code: null, error: verdict.reason });
      reply({
        type: "node.error",
        streamId: frame.streamId,
        code: "INVALID_SIGNATURE",
        message: verdict.reason,
      });
    } else if (frame.type === "pty.open") {
      reply({ type: "pty.exit", sessionId: frame.sessionId, code: 1, signal: null });
      reply({
        type: "node.error",
        sessionId: frame.sessionId,
        code: "INVALID_SIGNATURE",
        message: verdict.reason,
      });
    } else if (frame.type === "git.inspect") {
      reply({
        type: "git.inspect_res",
        reqId: frame.reqId,
        isGitRepo: false,
        error: verdict.reason,
      });
      reply({ type: "node.error", code: "INVALID_SIGNATURE", message: verdict.reason });
    } else if (frame.type === "skill.sync") {
      reply({
        type: "skill.sync_res",
        reqId: frame.reqId,
        bundleId: frame.bundleId,
        error: verdict.reason,
      });
      reply({ type: "node.error", code: "INVALID_SIGNATURE", message: verdict.reason });
    } else if (frame.type === "workspace.status") {
      reply({
        type: "workspace.status_res",
        reqId: frame.reqId,
        exists: false,
        isGitRepo: false,
        error: verdict.reason,
      });
      reply({ type: "node.error", code: "INVALID_SIGNATURE", message: verdict.reason });
    } else if (frame.type === "workspace.diff") {
      reply({ type: "workspace.diff_res", reqId: frame.reqId, error: verdict.reason });
      reply({ type: "node.error", code: "INVALID_SIGNATURE", message: verdict.reason });
    } else if (frame.type === "workspace.remove") {
      reply({
        type: "workspace.remove_res",
        reqId: frame.reqId,
        removed: false,
        error: verdict.reason,
      });
      reply({ type: "node.error", code: "INVALID_SIGNATURE", message: verdict.reason });
    } else if (frame.type === "artifact.put") {
      reply({ type: "artifact.put_res", reqId: frame.reqId, ok: false, error: verdict.reason });
      reply({ type: "node.error", code: "INVALID_SIGNATURE", message: verdict.reason });
    } else if (frame.type === "artifact.get") {
      reply({ type: "artifact.get_res", reqId: frame.reqId, ok: false, error: verdict.reason });
      reply({ type: "node.error", code: "INVALID_SIGNATURE", message: verdict.reason });
    } else if (frame.type === "artifact.list") {
      reply({ type: "artifact.list_res", reqId: frame.reqId, ok: false, error: verdict.reason });
      reply({ type: "node.error", code: "INVALID_SIGNATURE", message: verdict.reason });
    } else if (frame.type === "artifact.delete") {
      reply({
        type: "artifact.delete_res",
        reqId: frame.reqId,
        ok: false,
        deleted: false,
        error: verdict.reason,
      });
      reply({ type: "node.error", code: "INVALID_SIGNATURE", message: verdict.reason });
    }
    return false;
  }

  handleFrame(frame: NodeWireFrame, reply: FrameSender): void {
    try {
      switch (frame.type) {
        case "node.ping":
          reply({ type: "node.pong", seq: frame.seq, ts: Date.now() });
          return;
        case "rpc.resume": {
          const resumed = this.acpHost.resume(frame.streams);
          for (const item of resumed) {
            for (const chunk of item.chunks) {
              reply({
                type: "acp.stdout",
                streamId: item.streamId,
                line: chunk.data,
                seq: chunk.seq,
              });
            }
            if (item.exited) {
              reply({
                type: "acp.exit",
                streamId: item.streamId,
                code: item.exited.code,
                signal: item.exited.signal,
              });
            }
          }
          return;
        }
        case "mcp.http_res": {
          const p = this.pendingMcp.get(frame.reqId);
          if (p) {
            clearTimeout(p.timer);
            this.pendingMcp.delete(frame.reqId);
            p.resolve(
              new Response(frame.body, {
                status: frame.status,
                headers: frame.headers,
              }),
            );
          }
          return;
        }
        case "mcp.http_chunk": {
          const pending = this.pendingMcp.get(frame.reqId);
          if (pending && frame.status !== undefined) {
            clearTimeout(pending.timer);
            this.pendingMcp.delete(frame.reqId);
            const reqId = frame.reqId;
            const stream = new ReadableStream<Uint8Array>({
              start: (controller) => {
                this.activeMcpStreams.set(reqId, {
                  enqueue: (bytes) => {
                    try {
                      controller.enqueue(bytes);
                    } catch {
                      // consumer already closed
                    }
                  },
                  close: () => {
                    try {
                      controller.close();
                    } catch {
                      // already closed
                    }
                  },
                  error: (err) => {
                    try {
                      controller.error(err);
                    } catch {
                      // already closed
                    }
                  },
                });
              },
              cancel: () => {
                this.activeMcpStreams.delete(reqId);
                this.broadcast({ type: "mcp.http_cancel", reqId });
              },
            });
            pending.resolve(
              new Response(stream, {
                status: frame.status,
                headers: frame.headers,
              }),
            );
            return;
          }
          const active = this.activeMcpStreams.get(frame.reqId);
          if (!active) return;
          if (frame.chunk) {
            active.enqueue(this.mcpTextEncoder.encode(frame.chunk));
          }
          if (frame.error) {
            this.activeMcpStreams.delete(frame.reqId);
            active.error(new Error(frame.error));
          } else if (frame.done) {
            this.activeMcpStreams.delete(frame.reqId);
            active.close();
          }
          return;
        }
        case "acp.spawn": {
          if (!this.checkCommandSignature(frame, reply)) return;
          let spawnEnv = frame.env;
          const wantsTunnel = Boolean(
            spawnEnv &&
              (spawnEnv.OMA_MCP_TUNNEL === "1" ||
                spawnEnv.PRODUCT_TOOLS_MCP_URL === "__node_tunnel__"),
          );
          if (wantsTunnel) {
            const proxyUrl = this.ensureMcpProxy();
            spawnEnv = { ...spawnEnv, PRODUCT_TOOLS_MCP_URL: `${proxyUrl}/sse` };
            this.injectRemoteMcpConfig(frame.cwd, `${proxyUrl}/sse`, frame.mcpServers);
            if (frame.productToolsManifest && frame.productToolsManifest.length > 0) {
              this.injectRemoteProductToolsManifest(frame.cwd, frame.productToolsManifest);
            }
          } else if (frame.mcpServers && Object.keys(frame.mcpServers).length > 0) {
            this.injectRemoteMcpConfig(frame.cwd, undefined, frame.mcpServers);
          }
          this.acpHost.spawn({
            streamId: frame.streamId,
            harnessKey: frame.harnessKey,
            argv: frame.argv,
            cwd: frame.cwd,
            env: spawnEnv,
            label: frame.label,
          });
          return;
        }
        case "acp.stdin":
          this.acpHost.sendStdin(frame.streamId, frame.line);
          return;
        case "acp.kill":
          this.acpHost.kill(frame.streamId, frame.signal);
          return;
        case "pty.open": {
          if (!this.checkCommandSignature(frame, reply)) return;
          const opened = this.ptyHost.open({
            sessionId: frame.sessionId,
            cwd: frame.cwd,
            cols: frame.cols,
            rows: frame.rows,
            command: frame.command,
            args: frame.args,
            env: frame.env,
            title: frame.title,
          });
          reply({
            type: "pty.opened",
            sessionId: frame.sessionId,
            pid: opened.pid,
            seq: opened.seq,
            ...(opened.snapshot ? { snapshot: opened.snapshot } : {}),
          });
          return;
        }
        case "pty.attach": {
          const replayed = this.ptyHost.attach(frame.sessionId, frame.lastSeq ?? 0);
          const joined = replayed.chunks.map((c) => c.data).join("");
          reply({
            type: "pty.opened",
            sessionId: frame.sessionId,
            pid: replayed.pid,
            seq: replayed.seq,
            ...(joined ? { snapshot: joined } : {}),
          });
          return;
        }
        case "pty.data":
          this.ptyHost.write(frame.sessionId, frame.data);
          return;
        case "pty.resize":
          this.ptyHost.resize(frame.sessionId, frame.cols, frame.rows);
          return;
        case "pty.kill":
          this.ptyHost.kill(frame.sessionId);
          return;
        case "pty.list":
          reply({ type: "pty.list_res", reqId: frame.reqId, sessions: this.ptyHost.list() });
          return;
        case "git.inspect": {
          if (!this.checkCommandSignature(frame, reply)) return;
          void this.handleGitInspect(frame.reqId, frame.cwd, reply);
          return;
        }
        case "skill.sync": {
          if (!this.checkCommandSignature(frame, reply)) return;
          this.handleSkillSync(frame, reply);
          return;
        }
        case "workspace.status": {
          if (!this.checkCommandSignature(frame, reply)) return;
          void this.handleWorkspaceStatus(frame, reply);
          return;
        }
        case "workspace.diff": {
          if (!this.checkCommandSignature(frame, reply)) return;
          void this.handleWorkspaceDiff(frame, reply);
          return;
        }
        case "workspace.remove": {
          if (!this.checkCommandSignature(frame, reply)) return;
          void this.handleWorkspaceRemove(frame, reply);
          return;
        }
        case "artifact.put": {
          if (!this.checkCommandSignature(frame, reply)) return;
          this.handleArtifactPut(frame, reply);
          return;
        }
        case "artifact.get": {
          if (!this.checkCommandSignature(frame, reply)) return;
          this.handleArtifactGet(frame, reply);
          return;
        }
        case "artifact.list": {
          if (!this.checkCommandSignature(frame, reply)) return;
          this.handleArtifactList(frame, reply);
          return;
        }
        case "artifact.delete": {
          if (!this.checkCommandSignature(frame, reply)) return;
          this.handleArtifactDelete(frame, reply);
          return;
        }
        default:
          return;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (frame.type === "acp.spawn") {
        reply({ type: "acp.exit", streamId: frame.streamId, code: null, error: msg });
        return;
      }
      if (frame.type === "pty.open") {
        reply({ type: "pty.exit", sessionId: frame.sessionId, code: 1, signal: null });
      }
      reply({
        type: "node.error",
        ...("streamId" in frame && frame.streamId ? { streamId: frame.streamId } : {}),
        ...("sessionId" in frame && frame.sessionId ? { sessionId: frame.sessionId } : {}),
        code: "NODE_HANDLER_ERROR",
        message: msg,
      });
    }
  }

  private async handleGitInspect(reqId: string, cwd: string, reply: FrameSender): Promise<void> {
    if (!isPathAllowed(cwd, this.roots)) {
      reply({
        type: "git.inspect_res",
        reqId,
        isGitRepo: false,
        error: `Directory is outside node allowed roots: ${cwd}`,
      });
      return;
    }
    if (!existsSync(cwd)) {
      reply({
        type: "git.inspect_res",
        reqId,
        isGitRepo: false,
        error: `Directory does not exist: ${cwd}`,
      });
      return;
    }
    const runGit = async (args: string[]) => {
      const proc = Bun.spawn(["git", ...args], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return { stdout, exitCode };
    };
    try {
      const inside = await runGit(["rev-parse", "--is-inside-work-tree"]);
      if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
        reply({ type: "git.inspect_res", reqId, isGitRepo: false });
        return;
      }
      const [branchRes, statusRes, diffRes] = await Promise.all([
        runGit(["rev-parse", "--abbrev-ref", "HEAD"]),
        runGit(["status", "--porcelain"]),
        runGit(["diff", "HEAD"]),
      ]);
      const dirtyFiles = statusRes.stdout
        .split("\n")
        .map((line) => line.trimEnd())
        .filter((line) => line.length > 0);
      const rawDiff = diffRes.exitCode === 0 ? diffRes.stdout : (await runGit(["diff"])).stdout;
      const MAX_DIFF_CHARS = 100_000;
      const truncated = rawDiff.length > MAX_DIFF_CHARS;
      reply({
        type: "git.inspect_res",
        reqId,
        isGitRepo: true,
        branch: branchRes.exitCode === 0 ? branchRes.stdout.trim() : "HEAD",
        dirtyFiles,
        diff: truncated ? rawDiff.slice(0, MAX_DIFF_CHARS) : rawDiff,
        truncated,
      });
    } catch (err) {
      reply({
        type: "git.inspect_res",
        reqId,
        isGitRepo: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Start listening on local Unix domain socket (`~/.oma/node/node.sock`). */
  startUds(): void {
    ensureNodeDir(this.paths);
    if (existsSync(this.paths.socketPath)) {
      rmSync(this.paths.socketPath, { force: true });
    }
    const buffers = new WeakMap<object, string>();
    const socketSinks = new WeakMap<object, () => void>();
    const decoder = new TextDecoder();

    this.udsServer = Bun.listen({
      unix: this.paths.socketPath,
      socket: {
        open: (socket) => {
          buffers.set(socket, "");
          const send: FrameSender = (frame) => {
            socket.write(`${serializeNodeWireFrame(frame)}\n`);
          };
          socketSinks.set(socket, this.addSink(send));
          send(this.buildHelloFrame());
        },
        data: (socket, chunk) => {
          let buf = (buffers.get(socket) ?? "") + decoder.decode(chunk, { stream: true });
          const send: FrameSender = (frame) => {
            socket.write(`${serializeNodeWireFrame(frame)}\n`);
          };
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) {
              const parsed = parseNodeWireFrame(line);
              if (parsed) this.handleFrame(parsed, send);
            }
            nl = buf.indexOf("\n");
          }
          buffers.set(socket, buf);
        },
        close: (socket) => {
          socketSinks.get(socket)?.();
          socketSinks.delete(socket);
          buffers.delete(socket);
        },
        error: (socket) => {
          socketSinks.get(socket)?.();
          socketSinks.delete(socket);
          buffers.delete(socket);
        },
      },
    });

    writeFileSync(this.paths.pidPath, `${process.pid}\n`, { mode: 0o600 });
    this.startMetricsLoop();
    this.ensureMcpProxy();
  }

  /** Start a loopback-only HTTP proxy that tunnels remote Agent MCP requests
   *  over the existing /ws/node link (`mcp.http_req` / `mcp.http_res`). */
  ensureMcpProxy(): string {
    if (this.mcpServer) return `http://127.0.0.1:${this.mcpServer.port}`;
    this.mcpServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        if (this.sinks.size === 0) {
          return new Response("Node is not connected to Hub", { status: 503 });
        }
        const url = new URL(req.url);
        const reqId = `mcp_${++this.mcpReqSeq}_${Date.now().toString(36)}`;
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          if (k.toLowerCase() !== "host") headers[k] = v;
        });
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.text();
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingMcp.delete(reqId);
            reject(new Error("MCP tunnel request timed out"));
          }, 30_000);
          timer.unref?.();
          this.pendingMcp.set(reqId, { resolve, reject, timer });
          this.broadcast({
            type: "mcp.http_req",
            reqId,
            method: req.method,
            path: `${url.pathname}${url.search}`,
            headers,
            ...(body !== undefined ? { body } : {}),
          });
        }).catch(
          (err) =>
            new Response(err instanceof Error ? err.message : String(err), {
              status: 502,
              headers: { "content-type": "text/plain" },
            }),
        );
      },
    });
    return `http://127.0.0.1:${this.mcpServer.port}`;
  }

  private async runGitCmd(cwd: string, args: string[]) {
    const proc = Bun.spawn(["git", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { stdout, exitCode };
  }

  /** Reject git flags (`--output=...`), rev ranges (`..`), reflog syntax (`@{`), and whitespace. */
  private isSafeGitRef(ref: string): boolean {
    if (!ref || ref.length > 200) return false;
    if (ref.startsWith("-") || ref.includes("..") || ref.includes("@{") || ref.includes("//")) {
      return false;
    }
    if (ref.endsWith(".lock") || ref.endsWith("/")) return false;
    return /^[A-Za-z0-9._/-]+$/.test(ref);
  }

  /** ADR 0089 D8/D9: read-only workspace status (`ro` and `rw` roots allowed). */
  private async handleWorkspaceStatus(
    frame: Extract<NodeWireFrame, { type: "workspace.status" }>,
    reply: FrameSender,
  ): Promise<void> {
    const access = checkPathAccess(frame.cwd, this.roots, "ro");
    if (!access.allowed) {
      reply({
        type: "workspace.status_res",
        reqId: frame.reqId,
        exists: false,
        isGitRepo: false,
        error: `Directory is outside node allowed roots: ${frame.cwd}`,
      });
      return;
    }
    if (!existsSync(frame.cwd)) {
      reply({ type: "workspace.status_res", reqId: frame.reqId, exists: false, isGitRepo: false });
      return;
    }
    try {
      const inside = await this.runGitCmd(frame.cwd, ["rev-parse", "--is-inside-work-tree"]);
      if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
        reply({ type: "workspace.status_res", reqId: frame.reqId, exists: true, isGitRepo: false });
        return;
      }
      const [branchRes, statusRes] = await Promise.all([
        this.runGitCmd(frame.cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
        this.runGitCmd(frame.cwd, ["status", "--porcelain"]),
      ]);
      const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : "HEAD";
      const dirtyFiles = statusRes.stdout
        .split("\n")
        .map((l) => l.trimEnd())
        .filter((l) => l.length > 0);
      let ahead = 0;
      let behind = 0;
      if (frame.baseRef) {
        if (!this.isSafeGitRef(frame.baseRef)) {
          reply({
            type: "workspace.status_res",
            reqId: frame.reqId,
            exists: true,
            isGitRepo: true,
            error: `Invalid git baseRef: ${frame.baseRef}`,
          });
          return;
        }
        const rev = await this.runGitCmd(frame.cwd, [
          "rev-list",
          "--left-right",
          "--count",
          `${frame.baseRef}...HEAD`,
          "--",
        ]);
        if (rev.exitCode === 0) {
          const [b, a] = rev.stdout.trim().split(/\s+/).map(Number);
          behind = Number.isFinite(b) ? b! : 0;
          ahead = Number.isFinite(a) ? a! : 0;
        }
      }
      reply({
        type: "workspace.status_res",
        reqId: frame.reqId,
        exists: true,
        isGitRepo: true,
        branch,
        ahead,
        behind,
        dirtyFiles,
      });
    } catch (err) {
      reply({
        type: "workspace.status_res",
        reqId: frame.reqId,
        exists: true,
        isGitRepo: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** ADR 0089 D8/D9: read-only workspace diff (`ro` and `rw` roots allowed). */
  private async handleWorkspaceDiff(
    frame: Extract<NodeWireFrame, { type: "workspace.diff" }>,
    reply: FrameSender,
  ): Promise<void> {
    const access = checkPathAccess(frame.cwd, this.roots, "ro");
    if (!access.allowed) {
      reply({
        type: "workspace.diff_res",
        reqId: frame.reqId,
        error: `Directory is outside node allowed roots: ${frame.cwd}`,
      });
      return;
    }
    if (!existsSync(frame.cwd)) {
      reply({
        type: "workspace.diff_res",
        reqId: frame.reqId,
        error: `Directory does not exist: ${frame.cwd}`,
      });
      return;
    }
    try {
      if (frame.baseRef && !this.isSafeGitRef(frame.baseRef)) {
        reply({
          type: "workspace.diff_res",
          reqId: frame.reqId,
          error: `Invalid git baseRef: ${frame.baseRef}`,
        });
        return;
      }
      const diffArgs = frame.baseRef
        ? ["diff", `${frame.baseRef}...HEAD`, "--"]
        : ["diff", "HEAD", "--"];
      const res = await this.runGitCmd(frame.cwd, diffArgs);
      const rawDiff =
        res.exitCode === 0 ? res.stdout : (await this.runGitCmd(frame.cwd, ["diff"])).stdout;
      const MAX_DIFF_CHARS = 180_000;
      const truncated = rawDiff.length > MAX_DIFF_CHARS;
      reply({
        type: "workspace.diff_res",
        reqId: frame.reqId,
        diff: truncated ? rawDiff.slice(0, MAX_DIFF_CHARS) : rawDiff,
        truncated,
      });
    } catch (err) {
      reply({
        type: "workspace.diff_res",
        reqId: frame.reqId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** ADR 0089 D8/D9: remove a workspace directory (write op — strictly requires `:rw` root!). */
  private async handleWorkspaceRemove(
    frame: Extract<NodeWireFrame, { type: "workspace.remove" }>,
    reply: FrameSender,
  ): Promise<void> {
    const access = checkPathAccess(frame.cwd, this.roots, "rw");
    if (!access.allowed) {
      const code = access.reason === "read_only_root" ? "READ_ONLY_ROOT" : "OUTSIDE_ROOTS";
      const message =
        access.reason === "read_only_root"
          ? `Workspace removal denied: ${frame.cwd} is inside a read-only (:ro) root`
          : `Directory is outside node allowed roots: ${frame.cwd}`;
      reply({ type: "workspace.remove_res", reqId: frame.reqId, removed: false, error: message });
      reply({ type: "node.error", code, message });
      return;
    }
    try {
      if (!existsSync(frame.cwd)) {
        reply({ type: "workspace.remove_res", reqId: frame.reqId, removed: false });
        return;
      }
      rmSync(frame.cwd, { recursive: true, force: true });
      reply({ type: "workspace.remove_res", reqId: frame.reqId, removed: true });
    } catch (err) {
      reply({
        type: "workspace.remove_res",
        reqId: frame.reqId,
        removed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** ADR 0089 Phase C / ADR 0090 Phase 4: write artifact bytes into a `:rw` root with
   *  mandatory SHA-256 verification (when declared) and conflict guard unless `force=true`. */
  private handleArtifactPut(
    frame: Extract<NodeWireFrame, { type: "artifact.put" }>,
    reply: FrameSender,
  ): void {
    const access = checkPathAccess(frame.path, this.roots, "rw");
    if (!access.allowed) {
      const code = access.reason === "read_only_root" ? "READ_ONLY_ROOT" : "OUTSIDE_ROOTS";
      const message =
        access.reason === "read_only_root"
          ? `Artifact write denied: ${frame.path} is inside a read-only (:ro) root`
          : `Artifact path is outside node allowed roots: ${frame.path}`;
      reply({ type: "artifact.put_res", reqId: frame.reqId, ok: false, error: message });
      reply({ type: "node.error", code, message });
      return;
    }
    if (typeof frame.contentBase64 !== "string") {
      reply({
        type: "artifact.put_res",
        reqId: frame.reqId,
        ok: false,
        error: "Missing contentBase64 payload on artifact.put",
      });
      return;
    }
    try {
      const buf = Buffer.from(frame.contentBase64, "base64");
      const actualSha256 = createHash("sha256").update(buf).digest("hex");
      if (frame.sha256 && frame.sha256.toLowerCase() !== actualSha256) {
        const message = `Artifact sha256 mismatch (expected ${frame.sha256}, actual ${actualSha256})`;
        reply({ type: "artifact.put_res", reqId: frame.reqId, ok: false, error: message });
        reply({ type: "node.error", code: "SHA256_MISMATCH", message });
        return;
      }
      if (existsSync(frame.path) && !frame.force) {
        const existingBuf = readFileSync(frame.path);
        const existingSha256 = createHash("sha256").update(existingBuf).digest("hex");
        if (existingSha256 === actualSha256) {
          reply({
            type: "artifact.put_res",
            reqId: frame.reqId,
            ok: true,
            path: frame.path,
            bytes: existingBuf.byteLength,
            sha256: existingSha256,
          });
          return;
        }
        reply({
          type: "artifact.put_res",
          reqId: frame.reqId,
          ok: false,
          path: frame.path,
          conflict: true,
          error: `Destination file already exists with different content: ${frame.path}`,
        });
        return;
      }
      mkdirSync(dirname(frame.path), { recursive: true, mode: 0o700 });
      writeFileSync(frame.path, buf);
      reply({
        type: "artifact.put_res",
        reqId: frame.reqId,
        ok: true,
        path: frame.path,
        bytes: buf.byteLength,
        sha256: actualSha256,
      });
    } catch (err) {
      reply({
        type: "artifact.put_res",
        reqId: frame.reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** ADR 0089 Phase C: read artifact bytes from a `:ro` or `:rw` root. */
  private handleArtifactGet(
    frame: Extract<NodeWireFrame, { type: "artifact.get" }>,
    reply: FrameSender,
  ): void {
    const access = checkPathAccess(frame.path, this.roots, "ro");
    if (!access.allowed) {
      reply({
        type: "artifact.get_res",
        reqId: frame.reqId,
        ok: false,
        error: `Artifact path is outside node allowed roots: ${frame.path}`,
      });
      return;
    }
    if (!existsSync(frame.path)) {
      reply({
        type: "artifact.get_res",
        reqId: frame.reqId,
        ok: false,
        error: `Artifact file not found: ${frame.path}`,
      });
      return;
    }
    try {
      const st = statSync(frame.path);
      if (!st.isFile()) {
        reply({
          type: "artifact.get_res",
          reqId: frame.reqId,
          ok: false,
          error: `Artifact path is not a regular file: ${frame.path}`,
        });
        return;
      }
      const buf = readFileSync(frame.path);
      const sha256 = createHash("sha256").update(buf).digest("hex");
      reply({
        type: "artifact.get_res",
        reqId: frame.reqId,
        ok: true,
        path: frame.path,
        contentBase64: buf.toString("base64"),
        bytes: buf.byteLength,
        sha256,
      });
    } catch (err) {
      reply({
        type: "artifact.get_res",
        reqId: frame.reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** ADR 0089 Phase C: list directory entries inside a `:ro` or `:rw` root. */
  private handleArtifactList(
    frame: Extract<NodeWireFrame, { type: "artifact.list" }>,
    reply: FrameSender,
  ): void {
    const access = checkPathAccess(frame.dir, this.roots, "ro");
    if (!access.allowed) {
      reply({
        type: "artifact.list_res",
        reqId: frame.reqId,
        ok: false,
        error: `Directory is outside node allowed roots: ${frame.dir}`,
      });
      return;
    }
    if (!existsSync(frame.dir)) {
      reply({ type: "artifact.list_res", reqId: frame.reqId, ok: true, entries: [] });
      return;
    }
    try {
      const names = readdirSync(frame.dir);
      const entries = names.map((name) => {
        const full = join(frame.dir, name);
        const st = statSync(full);
        return {
          name,
          path: full,
          size: st.size,
          isDir: st.isDirectory(),
          updatedAt: Math.round(st.mtimeMs),
        };
      });
      reply({ type: "artifact.list_res", reqId: frame.reqId, ok: true, entries });
    } catch (err) {
      reply({
        type: "artifact.list_res",
        reqId: frame.reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** ADR 0089 Phase C: delete an artifact file inside a `:rw` root. */
  private handleArtifactDelete(
    frame: Extract<NodeWireFrame, { type: "artifact.delete" }>,
    reply: FrameSender,
  ): void {
    const access = checkPathAccess(frame.path, this.roots, "rw");
    if (!access.allowed) {
      const code = access.reason === "read_only_root" ? "READ_ONLY_ROOT" : "OUTSIDE_ROOTS";
      const message =
        access.reason === "read_only_root"
          ? `Artifact delete denied: ${frame.path} is inside a read-only (:ro) root`
          : `Artifact path is outside node allowed roots: ${frame.path}`;
      reply({
        type: "artifact.delete_res",
        reqId: frame.reqId,
        ok: false,
        deleted: false,
        error: message,
      });
      reply({ type: "node.error", code, message });
      return;
    }
    try {
      if (!existsSync(frame.path)) {
        reply({ type: "artifact.delete_res", reqId: frame.reqId, ok: true, deleted: false });
        return;
      }
      rmSync(frame.path, { force: true });
      reply({ type: "artifact.delete_res", reqId: frame.reqId, ok: true, deleted: true });
    } catch (err) {
      reply({
        type: "artifact.delete_res",
        reqId: frame.reqId,
        ok: false,
        deleted: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** ADR 0089 D6: materialize Hub skill bundle into `<nodeDir>/skill-cache/<bundleId>/<hash>`
   *  with content-hash deduplication and strict relative-path traversal checks. */
  private handleSkillSync(
    frame: Extract<NodeWireFrame, { type: "skill.sync" }>,
    reply: FrameSender,
  ): void {
    const safeSeg = (raw: string) => raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "bundle";
    const cacheBase = resolve(this.paths.dir, "skill-cache");
    const rootPath = resolve(cacheBase, safeSeg(frame.bundleId), safeSeg(frame.contentHash));
    if (!rootPath.startsWith(`${cacheBase}${sep}`)) {
      reply({
        type: "skill.sync_res",
        reqId: frame.reqId,
        bundleId: frame.bundleId,
        error: "Invalid skill bundle target path",
      });
      return;
    }

    const markerPath = join(rootPath, ".sync-complete");
    const reset = frame.reset !== false;
    const commit = frame.commit !== false;
    try {
      if (reset && existsSync(markerPath)) {
        const existingHash = readFileSync(markerPath, "utf8").trim();
        if (existingHash === frame.contentHash) {
          reply({
            type: "skill.sync_res",
            reqId: frame.reqId,
            bundleId: frame.bundleId,
            rootPath,
            skipped: true,
          });
          return;
        }
      }
      if (reset && existsSync(rootPath)) {
        rmSync(rootPath, { recursive: true, force: true });
      }
      mkdirSync(rootPath, { recursive: true, mode: 0o700 });

      for (const file of frame.files) {
        const rel = file.relativePath.replace(/\\/g, "/");
        if (
          !rel ||
          rel.startsWith("/") ||
          rel.split("/").some((seg) => !seg || seg === "." || seg === "..")
        ) {
          throw new Error(`Unsafe skill relative path: ${file.relativePath}`);
        }
        const dest = resolve(rootPath, rel);
        if (!dest.startsWith(`${rootPath}${sep}`)) {
          throw new Error(`Skill path escapes bundle root: ${file.relativePath}`);
        }
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        const payload =
          file.encoding === "base64" ? Buffer.from(file.content, "base64") : file.content;
        writeFileSync(dest, payload, { mode: 0o600 });
      }

      if (commit) {
        writeFileSync(markerPath, `${frame.contentHash}\n`, { mode: 0o600 });
      }
      reply({
        type: "skill.sync_res",
        reqId: frame.reqId,
        bundleId: frame.bundleId,
        rootPath,
        skipped: false,
      });
    } catch (err) {
      reply({
        type: "skill.sync_res",
        reqId: frame.reqId,
        bundleId: frame.bundleId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Merge node-scoped MCP servers (ADR 0089 D3) and the local loopback SSE proxy into
   *  `<cwd>/.mcp.json` so any ACP harness running on this Node reaches both Hub `product-tools`
   *  and this machine's own private stdio/sse MCP servers. */
  injectRemoteMcpConfig(
    cwd: string,
    sseUrl?: string,
    extraServers?: Readonly<Record<string, Record<string, unknown>>>,
  ): void {
    if (!isPathAllowed(cwd, this.roots, "rw") || !existsSync(cwd)) return;
    const mcpPath = join(cwd, ".mcp.json");
    let existing: { mcpServers?: Record<string, unknown>; [k: string]: unknown } = {};
    if (existsSync(mcpPath)) {
      try {
        const parsed = JSON.parse(readFileSync(mcpPath, "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          existing = parsed as { mcpServers?: Record<string, unknown>; [k: string]: unknown };
        }
      } catch {
        existing = {};
      }
    }
    const mergedServers: Record<string, unknown> = {
      ...(existing.mcpServers ?? {}),
      ...(extraServers ?? {}),
      ...(sseUrl
        ? {
            "product-tools": {
              type: "sse",
              url: sseUrl,
              bearerTokenEnv: "PRODUCT_TOOLS_RUN_TOKEN",
              bearer_token_env_var: "PRODUCT_TOOLS_RUN_TOKEN",
              headers: { Authorization: "Bearer ${PRODUCT_TOOLS_RUN_TOKEN}" },
              timeoutMs: 30_000,
            },
          }
        : {}),
    };
    const next = {
      ...existing,
      mcpServers: mergedServers,
    };
    writeFileSync(mcpPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  }

  /** Write `<cwd>/.oma/product-tools.json` so a remote `oma --mode acp` child
   *  discovers Hub product tools over the local loopback SSE MCP proxy. */
  injectRemoteProductToolsManifest(cwd: string, manifest: readonly unknown[]): void {
    if (!isPathAllowed(cwd, this.roots, "rw") || !existsSync(cwd)) return;
    const omaDir = join(cwd, ".oma");
    mkdirSync(omaDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(omaDir, "product-tools.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
      mode: 0o600,
    });
  }

  startMetricsLoop(): void {
    if (this.metricsTimer) return;
    this.metricsTimer = setInterval(() => {
      if (this.stopped || this.sinks.size === 0) return;
      this.broadcast({ type: "node.metrics", metrics: this.collectMetrics() });
    }, this.metricsIntervalMs);
    this.metricsTimer.unref?.();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.metricsTimer) {
      clearInterval(this.metricsTimer);
      this.metricsTimer = null;
    }
    this.acpHost.disposeAll();
    this.ptyHost.disposeAll();
    for (const [id, p] of this.pendingMcp) {
      clearTimeout(p.timer);
      p.reject(new Error("Node daemon stopped"));
      this.pendingMcp.delete(id);
    }
    if (this.mcpServer) {
      this.mcpServer.stop(true);
      this.mcpServer = null;
    }
    if (this.udsServer) {
      this.udsServer.stop(true);
      this.udsServer = null;
    }
    if (existsSync(this.paths.socketPath)) {
      rmSync(this.paths.socketPath, { force: true });
    }
    if (existsSync(this.paths.pidPath)) {
      rmSync(this.paths.pidPath, { force: true });
    }
  }
}

export interface LinkClientOptions {
  daemon: NodeDaemon;
  config: NodeLinkConfig;
  onStatusChange?: (connected: boolean, detail?: string) => void;
  /** Optional override for ping watchdog timeout (ms); defaults to hello_ack.pongTimeoutMs. */
  pongTimeoutMs?: number;
}

/**
 * Outbound Reverse WebSocket bridge (`oma link up`).
 * Connects from any NAT/Wi-Fi laptop to Hub `/ws/node` with exponential backoff
 * (1s -> 30s), performs `node.hello` handshake, enforces a Hub-ping watchdog,
 * and relays NodeWireFrame bidirectionally.
 */
export class LinkClient {
  private readonly daemon: NodeDaemon;
  private readonly config: NodeLinkConfig;
  private readonly onStatusChange?: (connected: boolean, detail?: string) => void;
  private readonly pongTimeoutOverrideMs?: number;
  private ws: WebSocket | null = null;
  private removeSink: (() => void) | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private metricsTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private lastHubPingAt = 0;
  private backoffMs = 1_000;
  private closed = false;

  constructor(opts: LinkClientOptions) {
    this.daemon = opts.daemon;
    this.config = opts.config;
    this.onStatusChange = opts.onStatusChange;
    this.pongTimeoutOverrideMs = opts.pongTimeoutMs;
  }

  start(): void {
    this.closed = false;
    this.connect();
  }

  stop(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.metricsTimer) {
      clearInterval(this.metricsTimer);
      this.metricsTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.removeSink?.();
    this.removeSink = null;
    if (this.ws) {
      try {
        this.ws.close(1000, "client stop");
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private connect(): void {
    if (this.closed) return;
    const url = normalizeHubWsUrl(this.config.hubUrl, this.config.nodeId, this.config.nodeToken);
    const ws = new WebSocket(url);
    this.ws = ws;

    const send: FrameSender = (frame) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serializeNodeWireFrame(frame));
      }
    };

    ws.onopen = () => {
      this.backoffMs = 1_000;
      this.removeSink?.();
      this.removeSink = this.daemon.addSink(send);
      send(this.daemon.buildHelloFrame());
    };

    ws.onmessage = (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      const frame = parseNodeWireFrame(raw);
      if (!frame) return;
      if (frame.type === "node.hello_ack") {
        if (!frame.accepted) {
          this.onStatusChange?.(false, frame.reason || "rejected by hub");
          this.stop();
          return;
        }
        this.onStatusChange?.(true, `connected (v${frame.protocolVersion})`);
        this.lastHubPingAt = Date.now();
        send({ type: "node.metrics", metrics: this.daemon.collectMetrics() });
        clearInterval(this.metricsTimer ?? undefined);
        const interval = Math.max(5_000, frame.metricsMs || NODE_DEFAULT_METRICS_MS);
        this.metricsTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            send({ type: "node.metrics", metrics: this.daemon.collectMetrics() });
          }
        }, interval);
        this.metricsTimer.unref?.();

        clearInterval(this.watchdogTimer ?? undefined);
        const timeoutMs =
          this.pongTimeoutOverrideMs ??
          frame.pongTimeoutMs ??
          Math.max(
            NODE_DEFAULT_PONG_TIMEOUT_MS,
            (frame.heartbeatMs || NODE_DEFAULT_HEARTBEAT_MS) * 2,
          );
        const checkMs = Math.max(50, Math.min(5_000, Math.floor(timeoutMs / 3)));
        this.watchdogTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN && Date.now() - this.lastHubPingAt > timeoutMs) {
            try {
              ws.close(4008, "hub ping timeout");
            } catch {
              // ignore
            }
          }
        }, checkMs);
        this.watchdogTimer.unref?.();
        return;
      }
      if (frame.type === "node.ping") {
        this.lastHubPingAt = Date.now();
      }
      this.daemon.handleFrame(frame, send);
    };

    ws.onclose = (ev) => {
      this.removeSink?.();
      this.removeSink = null;
      if (this.metricsTimer) {
        clearInterval(this.metricsTimer);
        this.metricsTimer = null;
      }
      if (this.watchdogTimer) {
        clearInterval(this.watchdogTimer);
        this.watchdogTimer = null;
      }
      this.onStatusChange?.(false, `closed (${ev.code})`);
      if (ev.code === 4002) {
        this.stop();
        return;
      }
      if (!this.closed) {
        this.scheduleReconnect();
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(30_000, this.backoffMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }
}
