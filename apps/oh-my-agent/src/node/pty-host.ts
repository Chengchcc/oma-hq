import { existsSync } from "node:fs";
import { type NodePtySessionSummary, SpoolBuffer } from "@chengchenccc/message";
import { checkPathAccess } from "./config.js";
import type { ActiveManagedProcessRef } from "./sysmon.js";

export interface PtyOpenRequest {
  sessionId: string;
  cwd: string;
  cols: number;
  rows: number;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  title?: string;
}

export interface PtyHostCallbacks {
  onData: (sessionId: string, data: string, seq: number) => void;
  onExit: (sessionId: string, code: number | null, signal: string | null) => void;
}

interface ManagedPtySession {
  sessionId: string;
  proc: ReturnType<typeof Bun.spawn>;
  cwd: string;
  title?: string;
  cols: number;
  rows: number;
  createdAt: number;
  alive: boolean;
  spool: SpoolBuffer;
}
const STRIPPED_ENV_KEYS = new Set([
  "BACKEND_AUTH_TOKEN",
  "LARK_APP_SECRET",
  "MOCK_PASSWORD",
  "MCP_ENCRYPTION_KEY",
  "AUTH_PASSWORD_HASH",
]);
/**
 * Native PTY host built directly on Bun.spawn's built-in `terminal` support
 * (no tmux or native addon required). Sessions outlive client disconnects and
 * retain a 1 MiB SpoolBuffer for lossless reconnect replay.
 */
export class NativePtyHost {
  private readonly sessions = new Map<string, ManagedPtySession>();
  private readonly roots: readonly string[];
  private readonly callbacks: PtyHostCallbacks;

  constructor(opts: { roots: readonly string[]; callbacks: PtyHostCallbacks }) {
    this.roots = opts.roots;
    this.callbacks = opts.callbacks;
  }

  open(req: PtyOpenRequest): { pid: number; seq: number; snapshot: string } {
    const existing = this.sessions.get(req.sessionId);
    if (existing?.alive) {
      return {
        pid: existing.proc.pid,
        seq: existing.spool.latestSeq(),
        snapshot: existing.spool.snapshot(),
      };
    }

    const access = checkPathAccess(req.cwd, this.roots, "rw");
    if (!access.allowed) {
      throw new Error(
        access.reason === "read_only_root"
          ? `PTY cwd is inside a read-only (:ro) node root: ${req.cwd}`
          : `PTY cwd is outside node allowed roots: ${req.cwd}`,
      );
    }
    if (!existsSync(req.cwd)) {
      throw new Error(`PTY cwd does not exist: ${req.cwd}`);
    }

    const shell = req.command || process.env.SHELL || "/bin/sh";
    const argv = [shell, ...(req.args ?? [])];
    const cols = Math.max(20, Math.min(400, Math.floor(req.cols || 100)));
    const rows = Math.max(5, Math.min(200, Math.floor(req.rows || 30)));
    const spool = new SpoolBuffer(1024 * 1024);

    const sessionDecoder = new TextDecoder();
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !STRIPPED_ENV_KEYS.has(k)) env[k] = v;
    }
    env.TERM = env.TERM || "xterm-256color";
    if (req.env) {
      for (const [k, v] of Object.entries(req.env)) {
        if (!STRIPPED_ENV_KEYS.has(k)) env[k] = v;
      }
    }

    const proc = Bun.spawn(argv, {
      cwd: req.cwd,
      env,
      terminal: {
        cols,
        rows,
        data: (_term, chunk) => {
          const text =
            typeof chunk === "string" ? chunk : sessionDecoder.decode(chunk, { stream: true });
          if (!text) return;
          const seq = spool.append(text);
          this.callbacks.onData(req.sessionId, text, seq);
        },
      },
    });

    const session: ManagedPtySession = {
      sessionId: req.sessionId,
      proc,
      cwd: req.cwd,
      title: req.title,
      cols,
      rows,
      createdAt: Date.now(),
      alive: true,
      spool,
    };
    this.sessions.set(req.sessionId, session);

    void proc.exited.then((code) => {
      session.alive = false;
      this.callbacks.onExit(req.sessionId, typeof code === "number" ? code : null, proc.signalCode);
    });

    return { pid: proc.pid, seq: spool.latestSeq(), snapshot: "" };
  }

  attach(
    sessionId: string,
    lastSeq = 0,
  ): {
    pid: number;
    seq: number;
    truncated: boolean;
    chunks: Array<{ seq: number; data: string }>;
  } {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`PTY session not found: ${sessionId}`);
    }
    const replay = session.spool.since(lastSeq);
    return {
      pid: session.proc.pid,
      seq: session.spool.latestSeq(),
      truncated: replay.truncated,
      chunks: replay.chunks,
    };
  }

  write(sessionId: string, data: string): void {
    const session = this.sessions.get(sessionId);
    if (!session?.alive || !session.proc.terminal) return;
    session.proc.terminal.write(data);
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const session = this.sessions.get(sessionId);
    if (!session?.alive || !session.proc.terminal) return;
    const safeCols = Math.max(20, Math.min(400, Math.floor(cols)));
    const safeRows = Math.max(5, Math.min(200, Math.floor(rows)));
    session.cols = safeCols;
    session.rows = safeRows;
    session.proc.terminal.resize(safeCols, safeRows);
  }

  kill(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    try {
      session.proc.terminal?.close();
    } catch {
      // ignore already closed terminal
    }
    try {
      session.proc.kill("SIGTERM");
    } catch {
      // ignore already exited
    }
    session.alive = false;
    this.sessions.delete(sessionId);
    return true;
  }

  list(): NodePtySessionSummary[] {
    return [...this.sessions.values()].map((s) => ({
      sessionId: s.sessionId,
      pid: s.proc.pid,
      cwd: s.cwd,
      ...(s.title ? { title: s.title } : {}),
      cols: s.cols,
      rows: s.rows,
      createdAt: s.createdAt,
      alive: s.alive,
      latestSeq: s.spool.latestSeq(),
    }));
  }

  getManagedProcesses(): ActiveManagedProcessRef[] {
    const out: ActiveManagedProcessRef[] = [];
    for (const s of this.sessions.values()) {
      if (!s.alive) continue;
      out.push({
        pid: s.proc.pid,
        kind: "pty",
        label: s.title || s.cwd,
        sessionId: s.sessionId,
        startedAt: s.createdAt,
      });
    }
    return out;
  }

  disposeAll(): void {
    for (const id of [...this.sessions.keys()]) {
      this.kill(id);
    }
  }
}
