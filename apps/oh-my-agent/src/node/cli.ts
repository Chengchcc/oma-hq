import { existsSync, openSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { parseNodeWireFrame, serializeNodeWireFrame } from "@chengchenccc/message";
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
  oma node status [--json]       show daemon status, detected harnesses, and host metrics
  oma node doctor [--json]       check local harnesses, PTY support, and link configuration
`;

export const LINK_USAGE = `oma link - Connect this machine's node to an OmaHQ Hub

Usage:
  oma link pair --hub <url> --token <token> [--name <name>] [--root <dir>]...
                                 exchange a one-time pairing token and start linking
  oma link up [-d]               connect this machine to the paired Hub over Reverse WS
  oma link down                  stop link / unpair (--forget clears saved credentials)
  oma link status [--json]       show pairing info and local node state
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
      roots.push(resolve(argv[++i]!));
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
    const payload = {
      running,
      pid: running ? pid : null,
      socketPath: paths.socketPath,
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
      metrics,
    };
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      const avail = harnesses
        .filter((h) => h.available)
        .map((h) => h.key)
        .join(", ");
      process.stdout.write(
        `oma node: ${running ? `running (pid ${pid})` : "stopped"}\n` +
          `socket:   ${paths.socketPath}\n` +
          `harnesses: ${avail || "(none found on PATH)"}\n` +
          `link:     ${linkCfg ? `${linkCfg.name} -> ${linkCfg.hubUrl}` : "(not paired)"}\n` +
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
      process.stdout.write(`Stopped oma link daemon (pid ${pid}).\n`);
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
    };
    saveLinkConfig(paths, {
      hubUrl: base,
      nodeId: data.nodeId,
      nodeToken: data.nodeToken,
      name: data.name || nodeName,
      roots: flags.roots,
      maxConcurrentRuns: flags.maxRuns ?? 4,
      pairedAt: Date.now(),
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
