import * as HostProcess from "@t3tools/shared/HostProcess";
import { ProviderProcessRoots, type SharedProcessRoot } from "@t3tools/shared/ProviderProcessRoots";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../processRunner.ts";

const PS_TIMEOUT = Duration.seconds(5);
// PowerShell starts slowly on a cold host.
const WINDOWS_QUERY_TIMEOUT = Duration.seconds(15);
const PS_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
// Sweeps visit every open task within milliseconds; one query serves them all. Stall
// thresholds are minutes, and a PowerShell CIM query is too heavy to repeat every tick.
const SNAPSHOT_TTL_MS = 5_000;
const WINDOWS_SNAPSHOT_TTL_MS = 60_000;
const SAMPLE_RETENTION_MS = 30 * 60_000;
const LABEL_CHARS = 160;
// An idle provider's heartbeat burns a little CPU; only sustained use counts as work.
const MIN_CPU_SHARE = 0.01;

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly cpuMs: number;
  readonly command: string;
}

export interface ProcessEvidence {
  /** The last time the process tree used meaningful CPU, when it has been seen to. */
  readonly progressAtMs: number | undefined;
  /** The newest leaf descendant that started after the first sample, likely the running command. */
  readonly command: { readonly label: string; readonly sinceMs: number } | undefined;
}

export interface ProcessSample extends ProcessEvidence {
  readonly atMs: number;
  readonly cpuByPid: ReadonlyMap<number, number>;
  readonly firstSeenByPid: ReadonlyMap<number, number>;
  /** Processes in the first sample: the provider's own helpers, such as MCP servers. */
  readonly baselinePids: ReadonlySet<number>;
}

/** Parses `ps` cumulative CPU time: `[DD-][[HH:]MM:]SS[.cc]`. */
export function parseCpuTimeMs(text: string): number | undefined {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text);
  if (match === null) return undefined;
  const [, days, hours, minutes, seconds] = match;
  return Math.round(
    (Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3_600 + Number(minutes) * 60) * 1000 +
      Number(seconds) * 1000,
  );
}

/** Parses `ps -A -o pid=,ppid=,time=,command=`; unreadable lines are skipped. */
export function parseProcessTable(text: string): ReadonlyArray<ProcessRow> {
  const rows: Array<ProcessRow> = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (match === null) continue;
    const cpuMs = parseCpuTimeMs(match[3]!);
    if (cpuMs === undefined) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), cpuMs, command: match[4]!.trim() });
  }
  return rows;
}

// Lines of `pid ppid cpuMs commandLine`; a null command line prints as empty.
const WINDOWS_PROCESS_QUERY =
  "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, [int64][math]::Round(([decimal]$_.UserModeTime + [decimal]$_.KernelModeTime) / 10000), $_.CommandLine }";

/** Parses the output of WINDOWS_PROCESS_QUERY; unreadable lines are skipped. */
export function parseWindowsProcessTable(text: string): ReadonlyArray<ProcessRow> {
  const rows: Array<ProcessRow> = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+) (\d+) (\d+)\s?(.*)$/.exec(line);
    if (match === null) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      cpuMs: Number(match[3]),
      command: match[4]!.trim(),
    });
  }
  return rows;
}

/** The roots that are still running and everything beneath them. */
export function processTree(
  rows: ReadonlyArray<ProcessRow>,
  rootPids: ReadonlyArray<number>,
): ReadonlyArray<ProcessRow> {
  const children = new Map<number, Array<ProcessRow>>();
  const byPid = new Map<number, ProcessRow>();
  for (const row of rows) {
    byPid.set(row.pid, row);
    children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
  }
  const tree = new Map<number, ProcessRow>();
  const pending = rootPids.flatMap((pid) => byPid.get(pid) ?? []);
  for (let row = pending.pop(); row !== undefined; row = pending.pop()) {
    if (tree.has(row.pid)) continue;
    tree.set(row.pid, row);
    pending.push(...(children.get(row.pid) ?? []));
  }
  return [...tree.values()];
}

export type ProcessVariables = ReadonlyMap<string, string>;

/** Reads `/proc/<pid>/environ`, whose entries are NUL-separated. */
export function parseProcEnvironment(raw: string, names: ReadonlySet<string>): ProcessVariables {
  const variables = new Map<string, string>();
  for (const entry of raw.split("\0")) {
    const at = entry.indexOf("=");
    const name = entry.slice(0, at);
    if (at > 0 && names.has(name) && !variables.has(name)) variables.set(name, entry.slice(at + 1));
  }
  return variables;
}

/** Reads `ps -E -o pid=,command=`, which appends each process's environment to its arguments. */
export function parsePsEnvironment(
  text: string,
  names: ReadonlySet<string>,
): ReadonlyMap<number, ProcessVariables> {
  const processes = new Map<number, ProcessVariables>();
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s(.*)$/.exec(line);
    if (match === null) continue;
    const variables = new Map<string, string>();
    for (const token of match[2]!.split(/\s+/)) {
      const at = token.indexOf("=");
      const name = token.slice(0, at);
      if (at > 0 && names.has(name) && !variables.has(name))
        variables.set(name, token.slice(at + 1));
    }
    processes.set(Number(match[1]), variables);
  }
  return processes;
}

/** Strict descendants of the roots, which a shared server's roots must not be counted as. */
function descendantsOf(
  rows: ReadonlyArray<ProcessRow>,
  rootPids: ReadonlyArray<number>,
): ReadonlyArray<ProcessRow> {
  const roots = new Set(rootPids);
  return processTree(rows, rootPids).filter((row) => !roots.has(row.pid));
}

/**
 * The processes under a shared server that carry this thread's marker. A marker claimed by
 * another thread, or missing from a process, leaves that process unattributed.
 */
export function markedTree(
  rows: ReadonlyArray<ProcessRow>,
  mine: ReadonlyArray<SharedProcessRoot>,
  variablesByPid: ReadonlyMap<number, ProcessVariables>,
  claims: ReadonlyArray<SharedProcessRoot & { readonly threadId: string }>,
  threadId: string,
): ReadonlyArray<ProcessRow> {
  const marked = new Map<number, ProcessRow>();
  for (const root of mine) {
    const contested = claims.some(
      (claim) =>
        claim.threadId !== threadId &&
        claim.variable === root.variable &&
        claim.value === root.value,
    );
    if (contested) continue;
    for (const row of descendantsOf(rows, [root.pid])) {
      if (variablesByPid.get(row.pid)?.get(root.variable) === root.value) marked.set(row.pid, row);
    }
  }
  return [...marked.values()];
}

const truncate = (text: string) =>
  text.length > LABEL_CHARS ? `${text.slice(0, LABEL_CHARS - 1)}…` : text;

/**
 * Compares a tree with the previous sample. New CPU time spent by any process, including one
 * that appeared since, counts as progress when it reaches MIN_CPU_SHARE of a core. `baseline`
 * names the first sample's own helper processes, which never label a command; by default that
 * is the whole first tree.
 */
export function advanceProcessSample(
  previous: ProcessSample | undefined,
  tree: ReadonlyArray<ProcessRow>,
  rootPids: ReadonlyArray<number>,
  nowMs: number,
  baseline?: ReadonlySet<number>,
): ProcessSample {
  const cpuByPid = new Map(tree.map((row) => [row.pid, row.cpuMs]));
  const firstSeenByPid = new Map(
    tree.map((row) => [row.pid, previous?.firstSeenByPid.get(row.pid) ?? nowMs]),
  );
  const baselinePids = previous?.baselinePids ?? baseline ?? new Set(cpuByPid.keys());
  let progressAtMs = previous?.progressAtMs;
  if (previous !== undefined) {
    let usedMs = 0;
    for (const [pid, cpuMs] of cpuByPid) {
      usedMs += Math.max(0, cpuMs - (previous.cpuByPid.get(pid) ?? 0));
    }
    if (usedMs > 0 && usedMs >= MIN_CPU_SHARE * (nowMs - previous.atMs)) progressAtMs = nowMs;
  }
  const parents = new Set(tree.map((row) => row.ppid));
  const roots = new Set(rootPids);
  let newest: ProcessRow | undefined;
  for (const row of tree) {
    if (roots.has(row.pid) || baselinePids.has(row.pid) || parents.has(row.pid)) continue;
    if (row.command === "") continue;
    const seen = firstSeenByPid.get(row.pid)!;
    const best = newest === undefined ? undefined : firstSeenByPid.get(newest.pid)!;
    if (newest === undefined || seen > best! || (seen === best && row.pid > newest.pid)) {
      newest = row;
    }
  }
  return {
    atMs: nowMs,
    cpuByPid,
    firstSeenByPid,
    baselinePids,
    progressAtMs,
    command:
      newest === undefined
        ? undefined
        : { label: truncate(newest.command), sinceMs: firstSeenByPid.get(newest.pid)! },
  };
}

export class DelegatedTaskProcessEvidence extends Context.Service<
  DelegatedTaskProcessEvidence,
  {
    /** OS-level evidence for a thread's provider process tree, or undefined when there is none. */
    readonly observe: (
      threadId: string,
      nowMs: number,
    ) => Effect.Effect<ProcessEvidence | undefined>;
  }
>()("t3/orchestration-v2/DelegatedTaskProcessEvidence") {}

interface Snapshot {
  readonly seq: number;
  readonly atMs: number;
  readonly rows: ReadonlyArray<ProcessRow> | undefined;
  /** Markers of the processes under shared servers; undefined where they cannot be read. */
  readonly variables: ReadonlyMap<number, ProcessVariables> | undefined;
}

// A shared server's tool shells are few; a runaway tree is not worth reading.
const MAX_VARIABLE_READS = 512;

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const runner = yield* ProcessRunner.ProcessRunner;
  const roots = yield* ProviderProcessRoots;
  const fileSystem = yield* FileSystem.FileSystem;
  const refreshLock = yield* Semaphore.make(1);
  let snapshot: Snapshot | undefined;
  const samples = new Map<string, ProcessSample & { readonly seq: number }>();

  const hostEnvironment = yield* HostProcess.Environment;
  const snapshotTtlMs = platform === "win32" ? WINDOWS_SNAPSHOT_TTL_MS : SNAPSHOT_TTL_MS;
  const parseTable = platform === "win32" ? parseWindowsProcessTable : parseProcessTable;
  const readTable = runner
    .run(
      platform === "win32"
        ? {
            command: windowsPowerShellPath(hostEnvironment),
            args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PROCESS_QUERY],
            timeout: WINDOWS_QUERY_TIMEOUT,
            maxOutputBytes: PS_MAX_OUTPUT_BYTES,
          }
        : {
            command: "ps",
            args: ["-A", "-ww", "-o", "pid=,ppid=,time=,command="],
            timeout: PS_TIMEOUT,
            maxOutputBytes: PS_MAX_OUTPUT_BYTES,
          },
    )
    .pipe(
      Effect.map((result) =>
        result.code !== null && result.code !== 0 ? undefined : parseTable(result.stdout),
      ),
      Effect.catchCause(() => Effect.undefined),
    );

  // A process keeps its launch environment, so it is read once while its pid stays put.
  const variableCache = new Map<
    number,
    { readonly ppid: number; readonly names: string; readonly variables: ProcessVariables }
  >();

  const readVariables = Effect.fn("DelegatedTaskProcessEvidence.readVariables")(function* (
    rows: ReadonlyArray<ProcessRow>,
  ) {
    const shared = roots.allShared();
    if (platform === "win32") return undefined;
    if (shared.length === 0) {
      variableCache.clear();
      return new Map<number, ProcessVariables>();
    }
    const nameSet = new Set(shared.map((root) => root.variable));
    const names = [...nameSet].toSorted().join(",");
    const candidates = descendantsOf(
      rows,
      shared.map((root) => root.pid),
    ).slice(0, MAX_VARIABLE_READS);
    const live = new Set(candidates.map((row) => row.pid));
    for (const pid of variableCache.keys()) if (!live.has(pid)) variableCache.delete(pid);
    const unread = candidates.filter((row) => {
      const cached = variableCache.get(row.pid);
      return cached === undefined || cached.ppid !== row.ppid || cached.names !== names;
    });
    const parentOf = new Map(unread.map((row) => [row.pid, row.ppid]));
    const remember = (pid: number, variables: ProcessVariables) => {
      const ppid = parentOf.get(pid);
      if (ppid !== undefined) variableCache.set(pid, { ppid, names, variables });
    };
    if (unread.length > 0 && platform === "linux") {
      yield* Effect.forEach(
        unread,
        (row) =>
          fileSystem.readFileString(`/proc/${row.pid}/environ`).pipe(
            Effect.map((raw) => remember(row.pid, parseProcEnvironment(raw, nameSet))),
            Effect.ignore,
          ),
        { concurrency: 16, discard: true },
      );
    } else if (unread.length > 0) {
      const read = yield* runner
        .run({
          command: "ps",
          args: ["-E", "-ww", "-o", "pid=,command=", "-p", unread.map((row) => row.pid).join(",")],
          timeout: PS_TIMEOUT,
          maxOutputBytes: PS_MAX_OUTPUT_BYTES,
        })
        .pipe(
          Effect.map((result) =>
            result.code !== null && result.code !== 0
              ? undefined
              : parsePsEnvironment(result.stdout, nameSet),
          ),
          Effect.catchCause(() => Effect.undefined),
        );
      for (const [pid, variables] of read ?? []) remember(pid, variables);
    }
    return new Map(
      candidates.flatMap((row) => {
        const cached = variableCache.get(row.pid);
        return cached === undefined ? [] : [[row.pid, cached.variables] as const];
      }),
    );
  });

  const currentSnapshot = (nowMs: number) =>
    refreshLock.withPermits(1)(
      Effect.gen(function* () {
        if (snapshot !== undefined && nowMs - snapshot.atMs < snapshotTtlMs) return snapshot;
        const rows = yield* readTable;
        const variables = rows === undefined ? undefined : yield* readVariables(rows);
        snapshot = { seq: (snapshot?.seq ?? 0) + 1, atMs: nowMs, rows, variables };
        for (const [threadId, sample] of samples) {
          if (nowMs - sample.atMs > SAMPLE_RETENTION_MS) samples.delete(threadId);
        }
        return snapshot;
      }),
    );

  const observe: DelegatedTaskProcessEvidence["Service"]["observe"] = Effect.fn(
    "DelegatedTaskProcessEvidence.observe",
  )(function* (threadId, nowMs) {
    const rootPids = roots.rootsOf(threadId);
    const commandPids = roots.commandsOf(threadId);
    const sharedRoots = roots.sharedRootsOf(threadId);
    if (rootPids.length === 0 && commandPids.length === 0 && sharedRoots.length === 0) {
      samples.delete(threadId);
      return undefined;
    }
    const current = yield* currentSnapshot(nowMs);
    if (current.rows === undefined) return undefined;
    const attributable = current.variables !== undefined;
    if (rootPids.length === 0 && commandPids.length === 0 && !attributable) return undefined;
    const previous = samples.get(threadId);
    if (previous?.seq === current.seq) return previous;
    const providerTree = processTree(current.rows, rootPids);
    const tree = new Map(
      [
        ...providerTree,
        ...processTree(current.rows, commandPids),
        ...(current.variables === undefined
          ? []
          : markedTree(current.rows, sharedRoots, current.variables, roots.allShared(), threadId)),
      ].map((row) => [row.pid, row]),
    );
    const next = {
      ...advanceProcessSample(
        previous,
        [...tree.values()],
        rootPids,
        current.atMs,
        new Set(providerTree.map((row) => row.pid)),
      ),
      seq: current.seq,
    };
    samples.set(threadId, next);
    return next;
  });

  return DelegatedTaskProcessEvidence.of({ observe });
});

export const layer = Layer.effect(DelegatedTaskProcessEvidence, make);
