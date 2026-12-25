import { existsSync, openSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import {
  type Ed25519PublicKeyEntry,
  formatNodeRootSpec,
  parseNodeRootSpec,
  parseNodeWireFrame,
  serializeNodeWireFrame,
} from "@chengchenccc/message";
import {
  clearLinkConfig,
  ensureNodeDir,
  loadLinkConfig,
  resolveNodePaths,
  saveLinkConfig,
} from "./config.js";
import { LinkClient, NodeDaemon } from "./daemon.js";
import { collectNodeMetrics, detectNodeOs, probeHarnesses } from "./sysmon.js";

export const NODE_USAGE = `oma node - Local harness-agnostic execution node (ACP + PTY + Sysmon)

Usage:
  oma node up [-d] [--root <dir>]... [--name <name>] [--max-runs <n>]
                                 start the local node daemon (UDS ~/.oma/node/node.sock)
  oma node --stdio [--root <dir>]...
                                 run NDJSON node bridge directly over stdin/stdout (for SSH)
  oma node down                  stop a detached node daemon
  oma node ls [--json]           list PTY sessions hosted by the local node
  oma node status [--json]       show daemon status, detected harnesses, and host metrics
  oma node doctor [--json]       check local harnesses, PTY support, and link configuration
`;

export const ATTACH_USAGE = `oma attach - Attach local terminal to a PTY hosted by \`oma node\`

Usage:
  oma attach [terminalId]        attach to one session (or the only running one)
                                 detach without killing the PTY: Ctrl-]
`;

export const LINK_USAGE = `oma link - Connect this machine's node to an OmaHQ Hub

Usage:
  oma link pair --hub <url> --token <token> [--name <name>] [--root <dir>]...
                                 exchange a one-time pairing token and start linking
  oma link up [-d]               connect this machine to the paired Hub over Reverse WS
  oma link down [--forget]       stop the linked node daemon (incl. hosted PTYs/ACP);
                                 --forget also clears saved credentials
  oma link status [--json]       show pairing info and local node state

To drop only the Hub link while keeping local PTYs alive, revoke the machine
in the Hub (/system/machines).
`;

function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readDaemonPid(pidPath: string): number | null {
  if (!existsSync(pidPath)) return null;
  const raw = Number(readFileSync(pidPath, "utf8").trim());
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

function parseFlagValues(argv: readonly string[]): {
  subcommand: string;
  detach: boolean;
  stdio: boolean;
  json: boolean;
  forget: boolean;
  hub?: string;
  token?: string;
  name?: string;
  maxRuns?: number;
  roots: string[];
} {
  let subcommand = "";
  let detach = false;
  let stdio = false;
  let json = false;
  let forget = false;
  let hub: string | undefined;
  let token: string | undefined;
  let name: string | undefined;
  let maxRuns: number | undefined;
  const roots: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "-d" || arg === "--detach") {
      detach = true;
    } else if (arg === "--stdio") {
      stdio = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--forget") {
      forget = true;
    } else if (arg === "--hub" && argv[i + 1]) {
      hub = argv[++i]!;
    } else if (arg === "--token" && argv[i + 1]) {
      token = argv[++i]!;
    } else if (arg === "--name" && argv[i + 1]) {
      name = argv[++i]!;
    } else if (arg === "--max-runs" && argv[i + 1]) {
      const n = Number(argv[++i]!);
      if (Number.isFinite(n) && n > 0) maxRuns = Math.floor(n);
    } else if (arg === "--root" && argv[i + 1]) {
      const spec = parseNodeRootSpec(argv[++i]!);
      roots.push(formatNodeRootSpec({ path: resolve(spec.path), mode: spec.mode }));
    } else if (!arg.startsWith("-") && !subcommand) {
      subcommand = arg;
    }
  }

  return { subcommand, detach, stdio, json, forget, hub, token, name, maxRuns, roots };
}

function spawnDetached(args: string[], logPath: string): number {
  const outFd = openSync(logPath, "a");
  const execArgv = process.argv[1]
    ? [process.execPath, process.argv[1], ...args]
    : [process.execPath, ...args];
  const proc = Bun.spawn(execArgv, {
    stdin: "ignore",
    stdout: outFd,
    stderr: outFd,
    detached: true,
  });
  proc.unref();
  return proc.pid;
}

async function runStdioBridge(daemon: NodeDaemon): Promise<number> {
  const send = (frame: Parameters<typeof serializeNodeWireFrame>[0]) => {
    process.stdout.write(`${serializeNodeWireFrame(frame)}\n`);
  };
  const removeSink = daemon.addSink(send);
  send(daemon.buildHelloFrame());
  daemon.startMetricsLoop();

  const decoder = new TextDecoder();
  const reader = Bun.stdin.stream().getReader();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const parsed = parseNodeWireFrame(line);
          if (parsed) daemon.handleFrame(parsed, send);
        }
        nl = buf.indexOf("\n");
      }
    }
  } finally {
    reader.releaseLock();
    removeSink();
    daemon.stop();
  }
  return 0;
}

export async function runNodeCommand(argv: readonly string[]): Promise<number> {
  const flags = parseFlagValues(argv);
  const paths = resolveNodePaths();

  if (argv.includes("-h") || argv.includes("--help") || (!flags.subcommand && !flags.stdio)) {
    process.stdout.write(NODE_USAGE);
    return 0;
  }

  if (flags.stdio) {
    const linkCfg = loadLinkConfig(paths);
    const daemon = new NodeDaemon({
      nodeId: linkCfg?.nodeId || `ssh-${hostname()}`,
      name: flags.name || linkCfg?.name || hostname(),
      roots: flags.roots.length > 0 ? flags.roots : (linkCfg?.roots ?? []),
      maxConcurrentRuns: flags.maxRuns ?? linkCfg?.maxConcurrentRuns ?? 4,
      paths,
    });
    return runStdioBridge(daemon);
  }

  if (flags.subcommand === "status" || flags.subcommand === "doctor") {
    const pid = readDaemonPid(paths.pidPath);
    const running = pid !== null && isProcessAlive(pid);
    const linkCfg = loadLinkConfig(paths);
    const harnesses = probeHarnesses();
    const metrics = collectNodeMetrics({
      targetDir: linkCfg?.roots[0] || process.cwd(),
      activeProcesses: [],
    });
    let udsReachable = false;
    let activePtyCount = 0;
    if (running) {
      try {
        const sessions = await queryNodePtyList(paths.socketPath);
        udsReachable = true;
        activePtyCount = sessions.filter((s) => s.alive).length;
      } catch {
        udsReachable = false;
      }
    }
    let hubHealth: { ok: boolean; status?: number; latencyMs?: number; error?: string } | null =
      null;
    if (flags.subcommand === "doctor" && linkCfg) {
      const t0 = Date.now();
      try {
        const res = await fetch(`${linkCfg.hubUrl.replace(/\/+$/, "")}/health`, {
          signal: AbortSignal.timeout(5_000),
        });
        hubHealth = { ok: res.ok, status: res.status, latencyMs: Date.now() - t0 };
      } catch (err) {
        hubHealth = {
          ok: false,
          latencyMs: Date.now() - t0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    const payload = {
      running,
      pid: running ? pid : null,
      socketPath: paths.socketPath,
      udsReachable,
      activePtyCount,
      os: detectNodeOs(),
      harnesses,
      link: linkCfg
        ? {
            hubUrl: linkCfg.hubUrl,
            nodeId: linkCfg.nodeId,
            name: linkCfg.name,
            roots: linkCfg.roots,
          }
        : null,
      ...(hubHealth ? { hubHealth } : {}),
      metrics,
    };
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      const avail = harnesses
        .filter((h) => h.available)
        .map((h) => h.key)
        .join(", ");
      const hubLine = hubHealth
        ? `hub:      ${hubHealth.ok ? `healthy (HTTP ${hubHealth.status}, ${hubHealth.latencyMs}ms)` : `unreachable (${hubHealth.error ?? `HTTP ${hubHealth.status}`})`}\n`
        : "";
      process.stdout.write(
        `oma node: ${running ? `running (pid ${pid}, uds=${udsReachable ? "ok" : "err"}, ptys=${activePtyCount})` : "stopped"}\n` +
          `socket:   ${paths.socketPath}\n` +
          `harnesses: ${avail || "(none found on PATH)"}\n` +
          `link:     ${linkCfg ? `${linkCfg.name} -> ${linkCfg.hubUrl}` : "(not paired)"}\n` +
          hubLine +
          `host:     CPU ${metrics.cpuPct}% · RAM ${metrics.memUsedMb}/${metrics.memTotalMb} MB · Disk ${metrics.diskFreeGb} GB free\n`,
      );
    }
    return 0;
  }

  if (flags.subcommand === "down") {
    const pid = readDaemonPid(paths.pidPath);
    if (!pid || !isProcessAlive(pid)) {
      process.stdout.write("oma node is not running.\n");
      return 0;
    }
    process.kill(pid, "SIGTERM");
    process.stdout.write(`Stopped oma node (pid ${pid}).\n`);
    return 0;
  }
  if (flags.subcommand === "ls") {
    return runNodeListPty(paths.socketPath, flags.json);
  }

  if (flags.subcommand === "up") {
    ensureNodeDir(paths);
    const existingPid = readDaemonPid(paths.pidPath);
    if (existingPid && isProcessAlive(existingPid)) {
      process.stdout.write(`oma node already running (pid ${existingPid}).\n`);
      return 0;
    }
    if (flags.detach) {
      const childArgs = ["node", "up"];
      if (flags.name) childArgs.push("--name", flags.name);
      if (flags.maxRuns) childArgs.push("--max-runs", String(flags.maxRuns));
      for (const r of flags.roots) childArgs.push("--root", r);
      const childPid = spawnDetached(childArgs, paths.logPath);
      process.stdout.write(
        `Started oma node in background (pid ${childPid}, log: ${paths.logPath}).\n`,
      );
      return 0;
    }

    const linkCfg = loadLinkConfig(paths);
    const daemon = new NodeDaemon({
      nodeId: linkCfg?.nodeId || "local",
      name: flags.name || linkCfg?.name || hostname(),
      roots: flags.roots.length > 0 ? flags.roots : (linkCfg?.roots ?? []),
      maxConcurrentRuns: flags.maxRuns ?? linkCfg?.maxConcurrentRuns ?? 4,
      paths,
      ...(linkCfg?.managerPubKeys && linkCfg.managerPubKeys.length > 0
        ? { managerPubKeys: linkCfg.managerPubKeys }
        : {}),
    });
    daemon.startUds();

    const linkClient = linkCfg
      ? new LinkClient({
          daemon,
          config: linkCfg,
          onStatusChange: (connected, detail) => {
            process.stderr.write(
              `[oma-node] hub link ${connected ? "online" : "offline"}${detail ? `: ${detail}` : ""}\n`,
            );
          },
        })
      : null;
    linkClient?.start();

    process.stderr.write(
      `[oma-node] listening on ${paths.socketPath}${linkCfg ? ` (linked to ${linkCfg.hubUrl})` : ""}\n`,
    );

    const shutdownWait = Promise.withResolvers<void>();
    const shutdown = () => {
      linkClient?.stop();
      daemon.stop();
      shutdownWait.resolve();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    await shutdownWait.promise;
    return 0;
  }

  process.stderr.write(`Unknown node subcommand: ${flags.subcommand}\n\n${NODE_USAGE}`);
  return 1;
}

export async function runLinkCommand(argv: readonly string[]): Promise<number> {
  const flags = parseFlagValues(argv);
  const paths = resolveNodePaths();

  if (argv.includes("-h") || argv.includes("--help") || !flags.subcommand) {
    process.stdout.write(LINK_USAGE);
    return 0;
  }

  if (flags.subcommand === "status") {
    const linkCfg = loadLinkConfig(paths);
    const pid = readDaemonPid(paths.pidPath);
    const running = pid !== null && isProcessAlive(pid);
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify({ paired: Boolean(linkCfg), running, pid: running ? pid : null, link: linkCfg ? { hubUrl: linkCfg.hubUrl, nodeId: linkCfg.nodeId, name: linkCfg.name, roots: linkCfg.roots } : null }, null, 2)}\n`,
      );
    } else if (!linkCfg) {
      process.stdout.write("Not paired. Run: oma link pair --hub <url> --token <token>\n");
    } else {
      process.stdout.write(
        `Paired node: ${linkCfg.name} (${linkCfg.nodeId})\n` +
          `Hub:         ${linkCfg.hubUrl}\n` +
          `Roots:       ${linkCfg.roots.length > 0 ? linkCfg.roots.join(", ") : "(unrestricted)"}\n` +
          `Daemon:      ${running ? `running (pid ${pid})` : "stopped (run 'oma link up')"}\n`,
      );
    }
    return 0;
  }

  if (flags.subcommand === "down") {
    const pid = readDaemonPid(paths.pidPath);
    if (pid && isProcessAlive(pid)) {
      process.kill(pid, "SIGTERM");
      process.stdout.write(
        `Stopped linked oma node daemon (pid ${pid}) — hosted PTYs/ACP stopped too.\n`,
      );
    } else {
      process.stdout.write("oma node daemon is not running.\n");
    }
    if (flags.forget) {
      clearLinkConfig(paths);
      process.stdout.write("Cleared saved hub pairing credentials.\n");
    }
    return 0;
  }

  if (flags.subcommand === "pair") {
    if (!flags.hub || !flags.token) {
      process.stderr.write("Missing required flags: --hub <url> --token <token>\n");
      return 1;
    }
    const base = flags.hub.trim().replace(/\/+$/, "");
    const nodeName = flags.name || hostname();
    const res = await fetch(`${base}/api/nodes/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: flags.token,
        name: nodeName,
        hostname: hostname(),
        os: detectNodeOs(),
        arch: process.arch,
        roots: flags.roots,
        harnesses: probeHarnesses(),
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      process.stderr.write(`Pairing failed (${res.status}): ${body}\n`);
      return 1;
    }
    const data = (await res.json()) as {
      nodeId: string;
      nodeToken: string;
      name?: string;
      managerPubKeys?: Ed25519PublicKeyEntry[];
    };
    saveLinkConfig(paths, {
      hubUrl: base,
      nodeId: data.nodeId,
      nodeToken: data.nodeToken,
      name: data.name || nodeName,
      roots: flags.roots,
      maxConcurrentRuns: flags.maxRuns ?? 4,
      pairedAt: Date.now(),
      ...(Array.isArray(data.managerPubKeys) && data.managerPubKeys.length > 0
        ? { managerPubKeys: data.managerPubKeys }
        : {}),
    });
    process.stdout.write(
      `Paired "${data.name || nodeName}" (${data.nodeId}) with ${base}.\n` +
        `Credentials saved to ${paths.linkConfigPath}\n`,
    );
    return runNodeCommand(flags.detach ? ["up", "-d"] : ["up"]);
  }

  if (flags.subcommand === "up") {
    const linkCfg = loadLinkConfig(paths);
    if (!linkCfg) {
      process.stderr.write("Not paired yet. Run: oma link pair --hub <url> --token <token>\n");
      return 1;
    }
    return runNodeCommand(flags.detach ? ["up", "-d"] : ["up"]);
  }

  process.stderr.write(`Unknown link subcommand: ${flags.subcommand}\n\n${LINK_USAGE}`);
  return 1;
}

async function queryNodePtyList(socketPath: string): Promise<
  Array<{
    sessionId: string;
    pid: number;
    cwd: string;
    title?: string;
    cols: number;
    rows: number;
    alive: boolean;
  }>
> {
  const reqId = `ls_${Date.now().toString(36)}`;
  return new Promise((resolve, reject) => {
    let buf = "";
    const decoder = new TextDecoder();
    const timer = setTimeout(() => reject(new Error("Timed out waiting for oma node")), 5_000);
    timer.unref?.();
    Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) {
          socket.write(`${serializeNodeWireFrame({ type: "pty.list", reqId })}\n`);
        },
        data(socket, chunk) {
          buf += decoder.decode(chunk, { stream: true });
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            const frame = line ? parseNodeWireFrame(line) : null;
            if (frame?.type === "pty.list_res" && frame.reqId === reqId) {
              clearTimeout(timer);
              socket.end();
              resolve(frame.sessions);
              return;
            }
            nl = buf.indexOf("\n");
          }
        },
        error(_s, err) {
          clearTimeout(timer);
          reject(err);
        },
      },
    }).catch((err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function runNodeListPty(socketPath: string, asJson: boolean): Promise<number> {
  try {
    const sessions = await queryNodePtyList(socketPath);
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ sessions }, null, 2)}\n`);
      return 0;
    }
    if (sessions.length === 0) {
      process.stdout.write("No active PTY sessions on local oma node.\n");
      return 0;
    }
    for (const s of sessions) {
      const label = s.title ? `${s.title} (${s.cwd})` : s.cwd;
      process.stdout.write(
        `${s.sessionId}  pid=${s.pid}  ${s.cols}x${s.rows}  ${s.alive ? "running" : "exited"}  ${label}\n`,
      );
    }
    return 0;
  } catch (err) {
    process.stderr.write(
      `Failed to query local oma node (${socketPath}): ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }
}

/** Interactive local terminal attach (`oma attach [terminalId]`). Detach with Ctrl-]. */
export async function runAttachCommand(argv: readonly string[]): Promise<number> {
  if (argv.includes("-h") || argv.includes("--help")) {
    process.stdout.write(ATTACH_USAGE);
    return 0;
  }
  const paths = resolveNodePaths();
  const targetArg = argv.find((a) => !a.startsWith("-"));
  let sessions: Awaited<ReturnType<typeof queryNodePtyList>>;
  try {
    sessions = await queryNodePtyList(paths.socketPath);
  } catch (err) {
    process.stderr.write(
      `Local oma node is not reachable (${paths.socketPath}). Start it with \`oma node up -d\`.\n` +
        `Detail: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }
  const alive = sessions.filter((s) => s.alive);
  if (alive.length === 0) {
    process.stderr.write("No running PTY sessions to attach. Open one in /coding first.\n");
    return 1;
  }
  const target = targetArg
    ? alive.find((s) => s.sessionId === targetArg || s.sessionId.startsWith(targetArg))
    : alive.length === 1
      ? alive[0]
      : undefined;
  if (!target) {
    process.stdout.write("Multiple PTY sessions running — specify one:\n");
    for (const s of alive) {
      process.stdout.write(`  oma attach ${s.sessionId}   # ${s.title || s.cwd}\n`);
    }
    return 1;
  }

  const sessionId = target.sessionId;
  process.stderr.write(
    `[oma attach] attached to ${sessionId} (${target.cwd}) — press Ctrl-] to detach\r\n`,
  );

  return new Promise<number>((resolve) => {
    let buf = "";
    const decoder = new TextDecoder();
    let finished = false;
    let sockRef: { write: (d: string) => void; end: () => void } | null = null;

    const cleanup = (code: number, note?: string) => {
      if (finished) return;
      finished = true;
      process.off("SIGWINCH", onResize);
      process.stdin.off("data", onStdin);
      if (process.stdin.isTTY) {
        try {
          process.stdin.setRawMode(false);
        } catch {
          // ignore
        }
      }
      process.stdin.pause();
      try {
        sockRef?.end();
      } catch {
        // ignore
      }
      if (note) process.stderr.write(`\r\n[oma attach] ${note}\r\n`);
      resolve(code);
    };

    const onResize = () => {
      if (!sockRef) return;
      sockRef.write(
        `${serializeNodeWireFrame({
          type: "pty.resize",
          sessionId,
          cols: process.stdout.columns || 120,
          rows: process.stdout.rows || 36,
        })}\n`,
      );
    };

    const onStdin = (chunk: Buffer) => {
      // Ctrl-] (0x1d) detaches cleanly without killing the remote/local PTY.
      if (chunk.includes(0x1d)) {
        cleanup(0, "detached (PTY still running)");
        return;
      }
      sockRef?.write(
        `${serializeNodeWireFrame({ type: "pty.data", sessionId, data: chunk.toString("utf8") })}\n`,
      );
    };

    Bun.connect({
      unix: paths.socketPath,
      socket: {
        open(socket) {
          sockRef = socket;
          if (process.stdin.isTTY) {
            process.stdin.setRawMode(true);
            process.stdin.resume();
          }
          process.stdin.on("data", onStdin);
          process.on("SIGWINCH", onResize);
          socket.write(
            `${serializeNodeWireFrame({
              type: "pty.open",
              sessionId,
              cwd: target.cwd,
              cols: process.stdout.columns || 120,
              rows: process.stdout.rows || 36,
            })}\n`,
          );
        },
        data(_socket, chunk) {
          buf += decoder.decode(chunk, { stream: true });
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            const frame = line ? parseNodeWireFrame(line) : null;
            if (frame?.type === "pty.opened" && frame.sessionId === sessionId && frame.snapshot) {
              process.stdout.write(frame.snapshot);
            } else if (frame?.type === "pty.data" && frame.sessionId === sessionId) {
              process.stdout.write(frame.data);
            } else if (frame?.type === "pty.exit" && frame.sessionId === sessionId) {
              cleanup(0, `PTY exited (code ${frame.code ?? "null"})`);
              return;
            }
            nl = buf.indexOf("\n");
          }
        },
        close() {
          cleanup(0, "disconnected");
        },
        error(_s, err) {
          cleanup(1, `socket error: ${err.message}`);
        },
      },
    }).catch((err) => {
      cleanup(1, `connect failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  });
}
