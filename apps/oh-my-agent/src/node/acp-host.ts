import { existsSync } from "node:fs";
import { isPathAllowed } from "./config.js";
import type { ActiveManagedProcessRef } from "./sysmon.js";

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
  onStdoutLine: (streamId: string, line: string) => void;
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
}

/**
 * Harness-agnostic ACP subprocess host. Spawns any configured harness
 * (claude / codex / omp / pi / opencode / oma) with line-framed NDJSON stdio
 * bridged onto NodeWireFrame (`acp.stdin` / `acp.stdout` / `acp.stderr`).
 */
export class AcpHost {
  private readonly procs = new Map<string, ManagedAcpProc>();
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
    if (!isPathAllowed(req.cwd, this.roots)) {
      throw new Error(`ACP cwd is outside node allowed roots: ${req.cwd}`);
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
    };
    this.procs.set(req.streamId, managed);
    this.callbacks.onSpawned(req.streamId, proc.pid);

    void this.pumpStdout(managed);
    void this.pumpStderr(managed);
    void proc.exited.then((code) => {
      managed.alive = false;
      this.procs.delete(req.streamId);
      this.callbacks.onExit(req.streamId, typeof code === "number" ? code : null, proc.signalCode);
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

  disposeAll(): void {
    for (const id of [...this.procs.keys()]) {
      this.kill(id, "SIGTERM");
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
            this.callbacks.onStdoutLine(managed.streamId, line);
          }
          nl = buffer.indexOf("\n");
        }
      }
      const tail = (buffer + decoder.decode()).trim();
      if (tail.length > 0) {
        this.callbacks.onStdoutLine(managed.streamId, tail);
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
