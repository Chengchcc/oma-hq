import { existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { Ed25519PublicKeyEntry } from "@chengchenccc/message";
import { HubServer } from "./server.js";

export const HUB_USAGE = `oma hub - Standalone Zero-DB edge relay & gateway (ADR 0090)

Usage:
  oma hub up [-d] [--host <ip>] [--port <n>] [--hub-id <id>]
             [--manager-pubkey <kid:pubKey>]... [--manager-pubkeys-file <json>]
             [--manager-upstream <url>] [--socket <path>]
                                 start the standalone Hub relay
  oma hub down                   stop a detached Hub daemon
  oma hub status [--json]        show Hub daemon status and health
`;

export interface HubPaths {
  dir: string;
  socketPath: string;
  pidPath: string;
  logPath: string;
}

export function resolveHubPaths(env: NodeJS.ProcessEnv = process.env): HubPaths {
  const base =
    env.OMA_HUB_HOME?.trim() || join(env.OMA_HOME?.trim() || join(homedir(), ".oma"), "hub");
  return {
    dir: base,
    socketPath: join(base, "manager.sock"),
    pidPath: join(base, "hub.pid"),
    logPath: join(base, "hub.log"),
  };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPid(pidPath: string): number | null {
  if (!existsSync(pidPath)) return null;
  const n = Number(readFileSync(pidPath, "utf8").trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parsePubKeyFlag(raw: string): Ed25519PublicKeyEntry | null {
  const colon = raw.indexOf(":");
  if (colon <= 0 || colon === raw.length - 1) return null;
  return { kid: raw.slice(0, colon).trim(), pubKey: raw.slice(colon + 1).trim() };
}

function loadPubKeysFile(path: string): Ed25519PublicKeyEntry[] {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  // ADR 0090 D1/D2 defense-in-depth: refuse any file carrying Manager's private key.
  if (parsed && typeof parsed === "object") {
    const raw = JSON.stringify(parsed);
    if (raw.includes('"privKey"')) {
      throw new Error(
        `Refusing to load "${path}" into Zero-DB Hub: file contains a private key (privKey). Point --manager-pubkeys-file at manager-pubkeys.json instead.`,
      );
    }
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && "publicKeys" in parsed
      ? (parsed as { publicKeys?: unknown }).publicKeys
      : [];
  if (!Array.isArray(list)) return [];
  return list
    .filter((k): k is Ed25519PublicKeyEntry =>
      Boolean(k && typeof k.kid === "string" && typeof k.pubKey === "string"),
    )
    .map((k) => ({ kid: k.kid, pubKey: k.pubKey }));
}

export async function runHubCommand(argv: readonly string[]): Promise<number> {
  if (argv.includes("-h") || argv.includes("--help") || argv.length === 0) {
    process.stdout.write(HUB_USAGE);
    return 0;
  }

  let subcommand = "";
  let detach = false;
  let json = false;
  let host = "127.0.0.1";
  let port = 3100;
  let hubId = hostname();
  let socketPath: string | undefined;
  let managerUpstream: string | undefined;
  let pubKeysFile: string | undefined;
  const pubKeys: Ed25519PublicKeyEntry[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "-d" || arg === "--detach") detach = true;
    else if (arg === "--json") json = true;
    else if (arg === "--host" && argv[i + 1]) host = argv[++i]!;
    else if (arg === "--port" && argv[i + 1]) port = Number(argv[++i]!);
    else if (arg === "--hub-id" && argv[i + 1]) hubId = argv[++i]!;
    else if (arg === "--socket" && argv[i + 1]) socketPath = argv[++i]!;
    else if (arg === "--manager-upstream" && argv[i + 1]) managerUpstream = argv[++i]!;
    else if (arg === "--manager-pubkeys-file" && argv[i + 1]) pubKeysFile = argv[++i]!;
    else if (arg === "--manager-pubkey" && argv[i + 1]) {
      const parsed = parsePubKeyFlag(argv[++i]!);
      if (parsed) pubKeys.push(parsed);
    } else if (!arg.startsWith("-") && !subcommand) {
      subcommand = arg;
    }
  }

  const paths = resolveHubPaths();
  const effectiveSocket = socketPath ?? paths.socketPath;

  if (subcommand === "status") {
    const pid = readPid(paths.pidPath);
    const running = pid !== null && isProcessAlive(pid);
    if (json) {
      process.stdout.write(
        `${JSON.stringify({ running, pid: running ? pid : null, socketPath: effectiveSocket }, null, 2)}\n`,
      );
    } else {
      process.stdout.write(
        `oma hub: ${running ? `running (pid ${pid})` : "stopped"}\n` +
          `socket:  ${effectiveSocket}\n`,
      );
    }
    return 0;
  }

  if (subcommand === "down") {
    const pid = readPid(paths.pidPath);
    if (!pid || !isProcessAlive(pid)) {
      process.stdout.write("oma hub is not running.\n");
      return 0;
    }
    process.kill(pid, "SIGTERM");
    process.stdout.write(`Stopped oma hub (pid ${pid}).\n`);
    return 0;
  }

  if (subcommand === "up") {
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    const existingPid = readPid(paths.pidPath);
    if (existingPid && isProcessAlive(existingPid)) {
      process.stdout.write(`oma hub already running (pid ${existingPid}).\n`);
      return 0;
    }

    if (pubKeysFile) {
      pubKeys.push(...loadPubKeysFile(pubKeysFile));
    }
    if (pubKeys.length === 0) {
      process.stderr.write(
        "Missing Manager Ed25519 public key. Pass --manager-pubkey <kid:pubKey> or --manager-pubkeys-file <path>.\n",
      );
      return 1;
    }

    if (detach) {
      const outFd = openSync(paths.logPath, "a");
      const childArgs = [
        "hub",
        "up",
        "--host",
        host,
        "--port",
        String(port),
        "--hub-id",
        hubId,
        "--socket",
        effectiveSocket,
      ];
      if (managerUpstream) childArgs.push("--manager-upstream", managerUpstream);
      if (pubKeysFile) childArgs.push("--manager-pubkeys-file", pubKeysFile);
      for (const pk of pubKeys) childArgs.push("--manager-pubkey", `${pk.kid}:${pk.pubKey}`);
      const execArgv = process.argv[1]
        ? [process.execPath, process.argv[1], ...childArgs]
        : [process.execPath, ...childArgs];
      const proc = Bun.spawn(execArgv, {
        stdin: "ignore",
        stdout: outFd,
        stderr: outFd,
        detached: true,
      });
      proc.unref();
      process.stdout.write(
        `Started oma hub in background (pid ${proc.pid}, log: ${paths.logPath}).\n`,
      );
      return 0;
    }

    const hub = new HubServer({
      hubId,
      host,
      port,
      managerSocketPath: effectiveSocket,
      pidPath: paths.pidPath,
      managerPubKeys: pubKeys,
      managerHttpUpstream: managerUpstream,
    });
    hub.start();
    process.stderr.write(
      `[oma-hub] listening on ${hub.url} (manager UDS: ${effectiveSocket}, pubKeys: ${pubKeys.length})\n`,
    );

    const shutdownWait = Promise.withResolvers<void>();
    const shutdown = () => {
      hub.stop();
      shutdownWait.resolve();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    await shutdownWait.promise;
    return 0;
  }

  process.stderr.write(`Unknown hub subcommand: ${subcommand}\n\n${HUB_USAGE}`);
  return 1;
}
