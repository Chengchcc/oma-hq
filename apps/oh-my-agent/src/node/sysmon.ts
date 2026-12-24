import { readFileSync } from "node:fs";
import { cpus, freemem, loadavg, platform, totalmem } from "node:os";
import type {
  NodeHarnessInfo,
  NodeManagedProcessInfo,
  NodeOs,
  NodeProblem,
  NodeSysMetrics,
} from "@chengchenccc/message";

const PROBE_HARNESSES: ReadonlyArray<{ key: string; command: string }> = [
  { key: "claude", command: "claude" },
  { key: "codex", command: "codex" },
  { key: "omp", command: "omp" },
  { key: "pi", command: "pi" },
  { key: "opencode", command: "opencode" },
  { key: "oma", command: "oma" },
];

export interface ActiveManagedProcessRef {
  pid: number;
  kind: "acp" | "pty";
  label: string;
  sessionId: string;
  startedAt: number;
}

export function detectNodeOs(): NodeOs {
  const p = platform();
  if (p === "darwin") return "darwin";
  if (p === "win32") return "win32";
  return "linux";
}

export function probeHarnesses(): NodeHarnessInfo[] {
  return PROBE_HARNESSES.map((entry) => {
    const resolved = Bun.which(entry.command);
    return {
      key: entry.key,
      command: entry.command,
      available: Boolean(resolved),
    };
  });
}

function readMemMb(): { totalMb: number; usedMb: number; pct: number } {
  const totalBytes = totalmem();
  const totalMb = Math.max(1, Math.round(totalBytes / (1024 * 1024)));

  if (platform() === "linux") {
    try {
      const meminfo = readFileSync("/proc/meminfo", "utf8");
      const availMatch = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
      if (availMatch?.[1]) {
        const availMb = Math.round(Number(availMatch[1]) / 1024);
        const usedMb = Math.max(0, totalMb - availMb);
        return { totalMb, usedMb, pct: Math.min(100, Math.round((usedMb / totalMb) * 1000) / 10) };
      }
    } catch {
      // fall through to os.freemem()
    }
  }

  const freeMb = Math.round(freemem() / (1024 * 1024));
  const usedMb = Math.max(0, totalMb - freeMb);
  return { totalMb, usedMb, pct: Math.min(100, Math.round((usedMb / totalMb) * 1000) / 10) };
}

function readDiskGb(targetDir: string): { freeGb: number; totalGb: number; pct: number } {
  try {
    const res = Bun.spawnSync(["df", "-k", targetDir], { stdout: "pipe", stderr: "pipe" });
    if (res.exitCode !== 0) return { freeGb: 0, totalGb: 0, pct: 0 };
    const lines = res.stdout.toString("utf8").trim().split(/\r?\n/);
    const dataLine = lines[lines.length - 1] ?? "";
    const parts = dataLine.trim().split(/\s+/);
    const totalKb = Number(parts[1] ?? 0);
    const availKb = Number(parts[3] ?? 0);
    if (!Number.isFinite(totalKb) || totalKb <= 0) return { freeGb: 0, totalGb: 0, pct: 0 };
    const totalGb = Math.round((totalKb / (1024 * 1024)) * 10) / 10;
    const freeGb = Math.round((availKb / (1024 * 1024)) * 10) / 10;
    const usedKb = Math.max(0, totalKb - availKb);
    const pct = Math.min(100, Math.round((usedKb / totalKb) * 1000) / 10);
    return { freeGb, totalGb, pct };
  } catch {
    return { freeGb: 0, totalGb: 0, pct: 0 };
  }
}

function readProcessStats(pids: readonly number[]): Map<number, { rssMb: number; cpuPct: number }> {
  const out = new Map<number, { rssMb: number; cpuPct: number }>();
  if (pids.length === 0) return out;
  try {
    const res = Bun.spawnSync(["ps", "-o", "pid=,rss=,pcpu=", "-p", pids.join(",")], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) return out;
    const text = res.stdout.toString("utf8");
    for (const line of text.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const pid = Number(parts[0]);
      const rssKb = Number(parts[1]);
      const cpu = Number(parts[2]);
      if (Number.isFinite(pid) && pid > 0) {
        out.set(pid, {
          rssMb: Math.round((rssKb / 1024) * 10) / 10,
          cpuPct: Number.isFinite(cpu) ? Math.round(cpu * 10) / 10 : 0,
        });
      }
    }
  } catch {
    // non-fatal on restricted environments
  }
  return out;
}

export function collectNodeMetrics(opts: {
  targetDir?: string;
  activeProcesses: readonly ActiveManagedProcessRef[];
}): NodeSysMetrics {
  const now = Date.now();
  const cpuCount = Math.max(1, cpus().length);
  const [raw1, raw5, raw15] = loadavg();
  const load1 = Math.round((raw1 ?? 0) * 100) / 100;
  const load5 = Math.round((raw5 ?? 0) * 100) / 100;
  const load15 = Math.round((raw15 ?? 0) * 100) / 100;
  const cpuPct = Math.min(100, Math.round((load1 / cpuCount) * 1000) / 10);

  const mem = readMemMb();
  const disk = readDiskGb(opts.targetDir || process.cwd());

  const pids = opts.activeProcesses.map((p) => p.pid).filter((pid) => pid > 0);
  const procStats = readProcessStats(pids);
  const managedProcesses: NodeManagedProcessInfo[] = opts.activeProcesses.map((ref) => {
    const st = procStats.get(ref.pid);
    return {
      pid: ref.pid,
      kind: ref.kind,
      label: ref.label,
      sessionId: ref.sessionId,
      rssMb: st?.rssMb ?? 0,
      cpuPct: st?.cpuPct ?? 0,
      uptimeSec: Math.max(0, Math.floor((now - ref.startedAt) / 1000)),
    };
  });

  const problems: NodeProblem[] = [];
  if (disk.totalGb > 0 && (disk.freeGb < 2 || disk.pct > 92)) {
    problems.push({
      code: "low_disk",
      severity: disk.freeGb < 1 ? "error" : "warn",
      message: `Low disk space: ${disk.freeGb} GB free (${disk.pct}% used)`,
    });
  }
  if (mem.pct > 90) {
    problems.push({
      code: "high_mem",
      severity: mem.pct > 96 ? "error" : "warn",
      message: `High memory pressure: ${mem.usedMb}/${mem.totalMb} MB (${mem.pct}%)`,
    });
  }
  if (load1 > cpuCount * 2) {
    problems.push({
      code: "high_load",
      severity: "warn",
      message: `High CPU load: ${load1} across ${cpuCount} cores`,
    });
  }

  let activeAcp = 0;
  let activePty = 0;
  for (const p of opts.activeProcesses) {
    if (p.kind === "acp") activeAcp += 1;
    else activePty += 1;
  }

  return {
    ts: now,
    cpuCount,
    load1,
    load5,
    load15,
    cpuPct,
    memTotalMb: mem.totalMb,
    memUsedMb: mem.usedMb,
    memPct: mem.pct,
    diskFreeGb: disk.freeGb,
    diskTotalGb: disk.totalGb,
    diskPct: disk.pct,
    batteryPct: null,
    batteryCharging: null,
    activeAcp,
    activePty,
    managedProcesses,
    problems,
  };
}
