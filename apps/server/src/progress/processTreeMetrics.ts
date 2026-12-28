import * as NodeOS from "node:os";
import type { ProgressResourceUsage } from "@t3tools/contracts/progress";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { aggregateProgressResources } from "@t3tools/shared/progressReporter";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Semaphore from "effect/Semaphore";

const CACHE_MS = 2_000;

// ps and process CPU-time deltas count one fully occupied logical processor as 100%.
export function hostCpuPercent(processPercent: number, logicalCpus: number) {
  return Math.min(100, Math.max(0, processPercent / Math.max(1, logicalCpus)));
}

interface Counters {
  start: string;
  cpuMs: number;
  read: number | null;
  write: number | null;
}

export function parseProcMetrics(stat: string, status: string, io: string) {
  // comm can contain spaces and closing parentheses. The first field after it is state (#3).
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/);
  const start = fields[19];
  const cpuTicks = Number(fields[11]) + Number(fields[12]);
  if (!start || !Number.isFinite(cpuTicks)) return null;
  const rss = /^VmRSS:\s+(\d+)/m.exec(status)?.[1];
  const high = /^VmHWM:\s+(\d+)/m.exec(status)?.[1];
  const threads = /^Threads:\s+(\d+)/m.exec(status)?.[1];
  const read = /^read_bytes:\s+(\d+)/m.exec(io)?.[1];
  const write = /^write_bytes:\s+(\d+)/m.exec(io)?.[1];
  return {
    // Linux exports stat in USER_HZ (100 ticks/sec), independent of the scheduler frequency.
    counters: {
      start,
      cpuMs: cpuTicks * 10,
      read: read ? Number(read) : null,
      write: write ? Number(write) : null,
    },
    usage: {
      memoryBytes: rss ? Number(rss) * 1024 : null,
      peakMemoryBytes: high ? Number(high) * 1024 : null,
      threadCount: threads ? Number(threads) : null,
      processCount: 1,
    },
  };
}

interface ProcessRow {
  usage: ProgressResourceUsage;
  counters?: Counters;
  children: number[];
}

function parseProcessTable(output: string, windows: boolean) {
  const table = new Map<number, ProcessRow>();
  const parents = new Map<number, number>();
  for (const line of output.trim().split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    const [pid, ppid, cpu, rss, threads, read, write] = parts.map(Number);
    if (!pid || ppid == null || cpu == null || rss == null || !Number.isFinite(rss + cpu + ppid))
      continue;
    parents.set(pid, ppid);
    table.set(pid, {
      children: [],
      usage: {
        processCount: 1,
        memoryBytes: windows ? rss : rss * 1024,
        cpuPercent: windows ? null : cpu,
        threadCount: threads ?? null,
      },
      ...(windows
        ? {
            counters: {
              start: parts[7] ?? "",
              cpuMs: cpu / 10000,
              read: read ?? null,
              write: write ?? null,
            },
          }
        : {}),
    });
  }
  for (const [pid, parent] of parents) table.get(parent)?.children.push(pid);
  return table;
}

export const makeProcessTreeSampler = Effect.fn("ProgressReporter.makeProcessTreeSampler")(
  function* () {
    const platform = yield* HostProcess.Platform;
    const logicalCpus = NodeOS.cpus().length || NodeOS.availableParallelism();
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const lock = yield* Semaphore.make(1);
    const cache = new Map<number, { at: number; row: ProcessRow | null }>();
    let table = new Map<number, ProcessRow>();
    let tableAt = -Infinity;

    const processTable = Effect.fn("ProgressReporter.processTable")(function* () {
      const windows = platform === "win32";
      const command = windows
        ? ChildProcess.make(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.KernelModeTime + $_.UserModeTime) $($_.WorkingSetSize) $($_.ThreadCount) $($_.ReadTransferCount) $($_.WriteTransferCount) $($_.CreationDate.Ticks)" }',
            ],
            { stdin: "ignore", stderr: "ignore" },
          )
        : ChildProcess.make("/bin/ps", ["-eo", "pid=,ppid=,pcpu=,rss="], {
            stdin: "ignore",
            stderr: "ignore",
          });
      const output = yield* spawner.string(command).pipe(
        Effect.timeout("1500 millis"),
        Effect.orElseSucceed(() => ""),
      );
      return parseProcessTable(output, windows);
    });

    // Per-process reads share the enclosing sample span. Short-lived children routinely vanish.
    const read = (path: string) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
    const linuxRow = Effect.fnUntraced(function* (pid: number) {
      const dir = `/proc/${pid}`;
      const stat = yield* read(`${dir}/stat`);
      if (!stat) return null;
      const parsed = parseProcMetrics(stat, yield* read(`${dir}/status`), yield* read(`${dir}/io`));
      if (!parsed) return null;
      const tids = yield* fs
        .readDirectory(`${dir}/task`)
        .pipe(Effect.orElseSucceed(() => [String(pid)]));
      const children = yield* Effect.forEach(tids, (tid) => read(`${dir}/task/${tid}/children`), {
        concurrency: 4,
      });
      return {
        ...parsed,
        children: children
          .join(" ")
          .trim()
          .split(/\s+/)
          .map(Number)
          .filter((n) => n > 0),
      };
    });

    return Effect.fn("ProgressReporter.sampleTrees")(function* (roots: ReadonlySet<number>) {
      const now = yield* Clock.currentTimeMillis;
      for (const [pid, entry] of cache) if (now - entry.at > 60_000) cache.delete(pid);
      if (platform !== "linux" && now - tableAt >= CACHE_MS) {
        table = yield* processTable();
        tableAt = now;
      }
      const visited = new Set<number>();
      let pending = [...roots];
      while (pending.length) {
        const batch = pending;
        pending = [];
        yield* Effect.forEach(
          batch,
          (pid) =>
            Effect.gen(function* () {
              if (visited.has(pid)) return;
              visited.add(pid);
              const prev = cache.get(pid);
              let row: ProcessRow | null;
              if (prev && now - prev.at < CACHE_MS) row = prev.row;
              else {
                row = platform === "linux" ? yield* linuxRow(pid) : (table.get(pid) ?? null);
                const before = prev?.row?.counters;
                const after = row?.counters;
                if (row && prev && before && after && before.start === after.start) {
                  const seconds = (now - prev.at) / 1000;
                  const perSecond = (a: number | null, b: number | null) =>
                    a == null || b == null ? null : Math.max(0, (b - a) / seconds);
                  row.usage = {
                    ...row.usage,
                    cpuPercent: Math.max(0, (after.cpuMs - before.cpuMs) / (seconds * 10)),
                    diskReadBytesPerSec: perSecond(before.read, after.read),
                    diskWriteBytesPerSec: perSecond(before.write, after.write),
                  };
                }
                cache.set(pid, { at: now, row });
              }
              if (row) pending.push(...row.children);
            }),
          { concurrency: 6, discard: true },
        );
      }
      const results = new Map<number, ProgressResourceUsage>();
      for (const root of roots) {
        const tree = new Set([root]);
        const rows = [];
        for (const pid of tree) {
          const row = cache.get(pid)?.row;
          if (!row) continue;
          rows.push(row.usage);
          for (const child of row.children) tree.add(child);
        }
        const usage = aggregateProgressResources(rows);
        if (usage)
          results.set(root, {
            ...usage,
            ...(usage.cpuPercent != null
              ? { cpuPercent: hostCpuPercent(usage.cpuPercent, logicalCpus) }
              : {}),
            sampledAt: DateTime.formatIso(DateTime.makeUnsafe(cache.get(root)?.at ?? now)),
            // Individual high-water marks need not have occurred simultaneously.
            peakMemoryBytes:
              rows.length === 1
                ? (usage.peakMemoryBytes ?? usage.memoryBytes ?? null)
                : (usage.memoryBytes ?? null),
          });
      }
      return results;
    }, lock.withPermits(1));
  },
);
