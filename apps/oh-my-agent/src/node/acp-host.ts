import { existsSync } from "node:fs";
import { SpoolBuffer } from "@chengchenccc/message";
import { checkPathAccess } from "./config.js";
import type { ActiveManagedProcessRef } from "./sysmon.js";

const ACP_SPOOL_MAX_BYTES = 512 * 1024;
const EXITED_SPOOL_TTL_MS = 90_000;

export interface AcpSpawnRequest {
  streamId: string;
  harnessKey: string;
  argv: string[];
  cwd: string;
  env?: Record<string, string>;
  label?: string;
}

export interface AcpHostCallbacks {
  onSpawned: (streamId: string, pid: number) => void;
  onStdoutLine: (streamId: string, line: string, seq: number) => void;
  onStderrChunk: (streamId: string, chunk: string) => void;
  onExit: (streamId: string, code: number | null, signal: string | null, error?: string) => void;
}

interface ManagedAcpProc {
  streamId: string;
  harnessKey: string;
  label: string;
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  startedAt: number;
  alive: boolean;
  spool: SpoolBuffer;
}

interface ExitedAcpSpool {
  spool: SpoolBuffer;
  code: number | null;
  signal: string | null;
  exitedAt: number;
}

export interface AcpResumeResult {
  streamId: string;
  truncated: boolean;
  chunks: Array<{ seq: number; data: string }>;
  exited?: { code: number | null; signal: string | null };
}

/**
 * Harness-agnostic ACP subprocess host. Spawns any configured harness
 * (claude / codex / omp / pi / opencode / oma) with line-framed NDJSON stdio
 * bridged onto NodeWireFrame (`acp.stdin` / `acp.stdout` / `acp.stderr`).
 */
export class AcpHost {
  private readonly procs = new Map<string, ManagedAcpProc>();
  private readonly exitedSpools = new Map<string, ExitedAcpSpool>();
  private readonly roots: readonly string[];
  private readonly maxConcurrentRuns: number;
  private readonly callbacks: AcpHostCallbacks;

  constructor(opts: {
    roots: readonly string[];
    maxConcurrentRuns?: number;
    callbacks: AcpHostCallbacks;
  }) {
    this.roots = opts.roots;
    this.maxConcurrentRuns = Math.max(1, opts.maxConcurrentRuns ?? 4);
    this.callbacks = opts.callbacks;
  }

  spawn(req: AcpSpawnRequest): number {
    if (this.procs.size >= this.maxConcurrentRuns) {
      throw new Error(
        `Node concurrent ACP limit (${this.maxConcurrentRuns}) reached; cannot spawn ${req.harnessKey}`,
      );
    }
    if (!req.argv || req.argv.length === 0) {
      throw new Error("acp.spawn requires a non-empty argv");
    }
    const access = checkPathAccess(req.cwd, this.roots, "rw");
    if (!access.allowed) {
      throw new Error(
        access.reason === "read_only_root"
          ? `ACP cwd is inside a read-only (:ro) node root: ${req.cwd}`
          : `ACP cwd is outside node allowed roots: ${req.cwd}`,
      );
    }
    if (!existsSync(req.cwd)) {
      throw new Error(`ACP cwd does not exist: ${req.cwd}`);
    }

    const stripped = new Set([
      "BACKEND_AUTH_TOKEN",
      "LARK_APP_SECRET",
      "MOCK_PASSWORD",
      "MCP_ENCRYPTION_KEY",
      "AUTH_PASSWORD_HASH",
    ]);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !stripped.has(k)) env[k] = v;
    }
    if (req.env) {
      for (const [k, v] of Object.entries(req.env)) {
        if (!stripped.has(k)) env[k] = v;
      }
    }
    const proc = Bun.spawn(req.argv, {
      cwd: req.cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    const managed: ManagedAcpProc = {
      streamId: req.streamId,
      harnessKey: req.harnessKey,
      label: req.label || req.harnessKey,
      proc,
      startedAt: Date.now(),
      alive: true,
      spool: new SpoolBuffer(ACP_SPOOL_MAX_BYTES),
    };
    this.procs.set(req.streamId, managed);
    this.exitedSpools.delete(req.streamId);
    this.callbacks.onSpawned(req.streamId, proc.pid);

    void this.pumpStdout(managed);
    void this.pumpStderr(managed);
    void proc.exited.then((code) => {
      managed.alive = false;
      this.procs.delete(req.streamId);
      const exitCode = typeof code === "number" ? code : null;
      this.pruneExitedSpools();
      this.exitedSpools.set(req.streamId, {
        spool: managed.spool,
        code: exitCode,
        signal: proc.signalCode,
        exitedAt: Date.now(),
      });
      this.callbacks.onExit(req.streamId, exitCode, proc.signalCode);
    });

    return proc.pid;
  }

  sendStdin(streamId: string, line: string): void {
    const managed = this.procs.get(streamId);
    if (!managed?.alive) return;
    const payload = line.endsWith("\n") ? line : `${line}\n`;
    managed.proc.stdin.write(payload);
    void managed.proc.stdin.flush();
  }

  kill(streamId: string, signal: "SIGTERM" | "SIGKILL" = "SIGTERM"): boolean {
    const managed = this.procs.get(streamId);
    if (!managed) return false;
    try {
      managed.proc.kill(signal);
    } catch {
      // already exited
    }
    return true;
  }

  getManagedProcesses(): ActiveManagedProcessRef[] {
    const out: ActiveManagedProcessRef[] = [];
    for (const p of this.procs.values()) {
      if (!p.alive) continue;
      out.push({
        pid: p.proc.pid,
        kind: "acp",
        label: p.label,
        sessionId: p.streamId,
        startedAt: p.startedAt,
      });
    }
    return out;
  }

  resume(streams: ReadonlyArray<{ streamId: string; lastSeq: number }>): AcpResumeResult[] {
    this.pruneExitedSpools();
    const results: AcpResumeResult[] = [];
    for (const req of streams) {
      const active = this.procs.get(req.streamId);
      if (active) {
        const replayed = active.spool.since(req.lastSeq);
        results.push({
          streamId: req.streamId,
          truncated: replayed.truncated,
          chunks: replayed.chunks,
        });
        continue;
      }
      const exited = this.exitedSpools.get(req.streamId);
      if (exited) {
        const replayed = exited.spool.since(req.lastSeq);
        results.push({
          streamId: req.streamId,
          truncated: replayed.truncated,
          chunks: replayed.chunks,
          exited: { code: exited.code, signal: exited.signal },
        });
      }
    }
    return results;
  }

  disposeAll(): void {
    for (const id of [...this.procs.keys()]) {
      this.kill(id, "SIGTERM");
    }
    this.exitedSpools.clear();
  }

  private pruneExitedSpools(): void {
    const cutoff = Date.now() - EXITED_SPOOL_TTL_MS;
    for (const [id, entry] of this.exitedSpools) {
      if (entry.exitedAt < cutoff) {
        this.exitedSpools.delete(id);
      }
    }
  }

  private async pumpStdout(managed: ManagedAcpProc): Promise<void> {
    const reader = managed.proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl >= 0) {
          const line = buffer.slice(0, nl).replace(/\r$/, "");
          buffer = buffer.slice(nl + 1);
          if (line.length > 0) {
            const seq = managed.spool.append(line);
            this.callbacks.onStdoutLine(managed.streamId, line, seq);
          }
          nl = buffer.indexOf("\n");
        }
      }
      const tail = (buffer + decoder.decode()).trim();
      if (tail.length > 0) {
        const seq = managed.spool.append(tail);
        this.callbacks.onStdoutLine(managed.streamId, tail, seq);
      }
    } catch {
      // stream closed on kill/exit
    } finally {
      reader.releaseLock();
    }
  }

  private async pumpStderr(managed: ManagedAcpProc): Promise<void> {
    const reader = managed.proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        if (text) this.callbacks.onStderrChunk(managed.streamId, text);
      }
    } catch {
      // stream closed
    } finally {
      reader.releaseLock();
    }
  }
}
