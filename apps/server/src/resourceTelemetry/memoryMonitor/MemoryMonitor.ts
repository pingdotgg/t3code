import * as NodeOS from "node:os";

import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  MemoryHostSummary,
  MemoryInspectHostResult,
  MemoryInspectRun,
  MemoryInspectThread,
  MemoryStopRunMcpResult,
} from "@t3tools/contracts/memoryMonitor";
import type {
  HostPressureAgentMemory,
  HostPressureLevel,
} from "@t3tools/contracts/resourceTelemetry";
import type { MemoryMonitorMode } from "@t3tools/contracts/settings";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as DesktopControl from "../../desktopControl/DesktopControl.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { AGENT_THREAD_ENV } from "../../preview/PortScanner.ts";
import * as MacProcessEnvironment from "../../process/macProcessEnvironment.ts";
import { forkParked } from "../../serverActivation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as HostResources from "../HostResources.ts";
import * as ResourceTelemetry from "../ResourceTelemetry.ts";
import {
  buildAgentMemorySnapshots,
  buildRecommendations,
  type BuiltRun,
  type BuiltThreadMemory,
  commandLineArgs,
  evaluateMemoryAlerts,
  isAutoStoppableMemoryRunKind,
  formatGiB,
  MemoryHistoryTracker,
  type ProcessSample,
  toHostPressureAgentMemory,
} from "./MemoryMonitorModel.ts";

const MONITOR_INTERVAL = Duration.seconds(5);
const idempotencyId = (input: {
  readonly threadId: string;
  readonly runId: string;
  readonly idempotencyKey?: string | undefined;
}) => `${input.threadId}\u0000${input.runId}\u0000${input.idempotencyKey}`;
const OVERLAY_STALE_MS = 10_000;
const IDEMPOTENCY_TTL_MS = 10 * 60_000;
const IDEMPOTENCY_MAX_ENTRIES = 64;
const KILL_GRACE = Duration.seconds(3);

const LIBRARY = "t3-macos-process-environment";
const PROC_PIDTBSDINFO = 3;
const BSDINFO_BYTES = 136;
const BSDINFO_PPID = 16;
const BSDINFO_START_SECONDS = 120;
const BSDINFO_START_MICROS = 128;
const RUSAGE_INFO_V2 = 2;
const RUSAGE_BYTES = 256;
const RUSAGE_FOOTPRINT = 72;
const SWAPUSAGE_BYTES = 32;
const MAX_PIDS = 16_384;

export interface HostMemoryReading {
  readonly totalBytes: number;
  readonly availableBytes: number;
  readonly swapTotalBytes: number | null;
  readonly swapUsedBytes: number | null;
  readonly pressure: HostPressureLevel;
}

export interface MemoryMonitorProbesShape {
  readonly sampleHost: Effect.Effect<HostMemoryReading>;
  readonly sampleProcesses: Effect.Effect<ReadonlyArray<ProcessSample>>;
  /** Live start times by pid; a pid that is gone or unreadable is absent. */
  readonly readStartTimes: (
    pids: ReadonlyArray<number>,
  ) => Effect.Effect<ReadonlyMap<number, number>>;
  readonly signalProcess: (pid: number, signal: "SIGTERM" | "SIGKILL") => boolean;
}

export const MemoryMonitorProbes = Context.Reference<
  Effect.Effect<MemoryMonitorProbesShape | undefined>
>("t3/resourceTelemetry/memoryMonitor/MemoryMonitorProbes", {
  defaultValue: () => Effect.undefined,
});

export interface ThreadPressureOverlay {
  readonly agent: string;
  readonly memoryBytes: number;
  readonly memory: HostPressureAgentMemory;
  readonly memoryWarned: boolean;
}

export interface MemoryMonitorThreads {
  readonly titles: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlyMap<ThreadId, string>>;
  readonly notify: (note: {
    readonly key: string;
    readonly threadId: ThreadId;
    readonly text: string;
  }) => Effect.Effect<void>;
  readonly pingPill: (text: string) => Effect.Effect<void>;
}

export class MemoryMonitor extends Context.Service<
  MemoryMonitor,
  {
    readonly inspect: (input: {
      readonly threadId?: ThreadId | undefined;
      readonly detail?: "concise" | "full" | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<MemoryInspectHostResult>;
    readonly stopRun: (input: {
      readonly threadId: ThreadId;
      readonly runId: string;
      readonly reason?: string | undefined;
      readonly idempotencyKey?: string | undefined;
      readonly notifyThread?: boolean | undefined;
    }) => Effect.Effect<MemoryStopRunMcpResult>;
    readonly pressureOverlay: Effect.Effect<ReadonlyMap<ThreadId, ThreadPressureOverlay>>;
    readonly pressureOverlayChanges: Stream.Stream<void>;
  }
>()("t3/resourceTelemetry/memoryMonitor/MemoryMonitor") {}

function parseMeminfo(text: string): {
  readonly totalBytes: number;
  readonly availableBytes: number;
  readonly swapTotalBytes: number | null;
  readonly swapUsedBytes: number | null;
} | null {
  const kb = (key: string) => {
    const match = new RegExp(`^${key}:\\s+(\\d+)\\s+kB$`, "m").exec(text)?.[1];
    return match === undefined ? null : Number(match) * 1024;
  };
  const totalBytes = kb("MemTotal");
  const availableBytes = kb("MemAvailable");
  if (totalBytes === null || availableBytes === null) return null;
  const swapTotalBytes = kb("SwapTotal");
  const swapFreeBytes = kb("SwapFree");
  const swapUsedBytes =
    swapTotalBytes !== null && swapFreeBytes !== null
      ? Math.max(0, swapTotalBytes - swapFreeBytes)
      : null;
  return { totalBytes, availableBytes, swapTotalBytes, swapUsedBytes };
}

/** Zero-spawn in-process macOS reader with reused buffers; only reads launch/footprint under agent roots. */
const makeMacProbes = Effect.fn("MemoryMonitor.makeMacProbes")(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "darwin") return undefined;
  const binding = yield* MacProcessEnvironment.NativeBinding;
  if (binding === null) return undefined;
  const { processes: agents } = yield* AgentScope;
  const { DataType, load } = binding;
  const pidBuffer = Buffer.alloc(4 * MAX_PIDS);
  const infoBuffer = Buffer.alloc(BSDINFO_BYTES);
  const usageBuffer = Buffer.alloc(RUSAGE_BYTES);
  const valueBuffer = Buffer.alloc(8);
  const swapBuffer = Buffer.alloc(SWAPUSAGE_BYTES);
  const sizeBuffer = Buffer.alloc(8);
  const launchOutput = Buffer.allocUnsafe(1024 * 1024);

  const cachedInfo = new Map<
    number,
    {
      readonly ppid: number;
      readonly startedAtMicros: number;
      args?: ReadonlyArray<string>;
      threadId?: string | undefined;
    }
  >();
  const unreadable = new Set<number>();

  const readIntSysctl = (name: string) => {
    sizeBuffer.writeBigUInt64LE(4n);
    const result = load({
      library: LIBRARY,
      funcName: "sysctlbyname",
      retType: DataType.I32,
      paramsType: [
        DataType.String,
        DataType.U8Array,
        DataType.U8Array,
        DataType.BigInt,
        DataType.BigInt,
      ],
      paramsValue: [name, valueBuffer, sizeBuffer, 0n, 0n],
    });
    return result === 0 ? valueBuffer.readInt32LE(0) : undefined;
  };

  const readSwapUsage = () => {
    sizeBuffer.writeBigUInt64LE(BigInt(SWAPUSAGE_BYTES));
    const result = load({
      library: LIBRARY,
      funcName: "sysctlbyname",
      retType: DataType.I32,
      paramsType: [
        DataType.String,
        DataType.U8Array,
        DataType.U8Array,
        DataType.BigInt,
        DataType.BigInt,
      ],
      paramsValue: ["vm.swapusage", swapBuffer, sizeBuffer, 0n, 0n],
    });
    if (result !== 0) return { swapTotalBytes: null, swapUsedBytes: null };
    return {
      swapTotalBytes: Number(swapBuffer.readBigUInt64LE(0)),
      swapUsedBytes: Number(swapBuffer.readBigUInt64LE(16)),
    };
  };

  const readInfo = (pid: number) => {
    const read = load({
      library: LIBRARY,
      funcName: "proc_pidinfo",
      retType: DataType.I32,
      paramsType: [DataType.I32, DataType.I32, DataType.U64, DataType.U8Array, DataType.I32],
      paramsValue: [pid, PROC_PIDTBSDINFO, 0, infoBuffer, BSDINFO_BYTES],
    });
    if (read !== BSDINFO_BYTES) return undefined;
    return {
      ppid: infoBuffer.readUInt32LE(BSDINFO_PPID),
      startedAtMicros:
        Number(infoBuffer.readBigUInt64LE(BSDINFO_START_SECONDS)) * 1_000_000 +
        Number(infoBuffer.readBigUInt64LE(BSDINFO_START_MICROS)),
    };
  };

  const readFootprint = (pid: number) => {
    const result = load({
      library: LIBRARY,
      funcName: "proc_pid_rusage",
      retType: DataType.I32,
      paramsType: [DataType.I32, DataType.I32, DataType.U8Array],
      paramsValue: [pid, RUSAGE_INFO_V2, usageBuffer],
    });
    return result === 0 ? Number(usageBuffer.readBigUInt64LE(RUSAGE_FOOTPRINT)) : 0;
  };

  const mib = Buffer.alloc(12);
  mib.writeInt32LE(1, 0);
  mib.writeInt32LE(49, 4);
  const readLaunch = (pid: number) => {
    mib.writeInt32LE(pid, 8);
    sizeBuffer.writeBigUInt64LE(BigInt(launchOutput.byteLength));
    const result = load({
      library: LIBRARY,
      funcName: "sysctl",
      retType: DataType.I32,
      paramsType: [
        DataType.U8Array,
        DataType.U32,
        DataType.U8Array,
        DataType.U8Array,
        DataType.BigInt,
        DataType.BigInt,
      ],
      paramsValue: [mib, 3, launchOutput, sizeBuffer, 0n, 0n],
    });
    if (result !== 0) return undefined;
    return MacProcessEnvironment.parseMacProcessLaunch(
      launchOutput,
      Number(sizeBuffer.readBigUInt64LE(0)),
      AGENT_THREAD_ENV,
    );
  };

  const shape: MemoryMonitorProbesShape = {
    sampleHost: Effect.sync(() => {
      const totalBytes = NodeOS.totalmem();
      const level = readIntSysctl("kern.memorystatus_level");
      const pressureCode = readIntSysctl("kern.memorystatus_vm_pressure_level");
      const availableBytes =
        level === undefined ? NodeOS.freemem() : Math.round((totalBytes * level) / 100);
      const pressure: HostPressureLevel =
        pressureCode === undefined
          ? "none"
          : pressureCode >= 4
            ? "severe"
            : pressureCode >= 2
              ? "elevated"
              : "none";
      const { swapTotalBytes, swapUsedBytes } = readSwapUsage();
      return { totalBytes, availableBytes, swapTotalBytes, swapUsedBytes, pressure };
    }),
    sampleProcesses: Effect.sync(() => {
      const roots = agents?.roots;
      if (roots === undefined || roots.size === 0) return [];
      const count = load({
        library: LIBRARY,
        funcName: "proc_listallpids",
        retType: DataType.I32,
        paramsType: [DataType.U8Array, DataType.I32],
        paramsValue: [pidBuffer, pidBuffer.length],
      });
      if (count <= 0) return [];
      const live = new Set<number>();
      for (let i = 0; i < Math.min(count, MAX_PIDS); i++) {
        const pid = pidBuffer.readInt32LE(i * 4);
        if (pid > 0) live.add(pid);
      }
      for (const pid of cachedInfo.keys()) if (!live.has(pid)) cachedInfo.delete(pid);
      for (const pid of unreadable) if (!live.has(pid)) unreadable.delete(pid);
      for (const pid of live) {
        if (cachedInfo.has(pid) || unreadable.has(pid)) continue;
        const info = readInfo(pid);
        if (info === undefined) unreadable.add(pid);
        else cachedInfo.set(pid, info);
      }

      const children = new Map<number, number[]>();
      for (const [pid, info] of cachedInfo) {
        const siblings = children.get(info.ppid);
        if (siblings === undefined) children.set(info.ppid, [pid]);
        else siblings.push(pid);
      }

      // Only read footprints and argv for processes inside live agent subtrees.
      const relevant = new Set<number>();
      for (const [rootPid, root] of roots) {
        const info = cachedInfo.get(rootPid);
        if (info === undefined || info.startedAtMicros / 1000 > root.registeredAt) continue;
        const stack = [rootPid];
        while (stack.length > 0) {
          const current = stack.pop()!;
          if (relevant.has(current)) continue;
          relevant.add(current);
          for (const child of children.get(current) ?? []) stack.push(child);
        }
      }

      const samples: Array<ProcessSample> = [];
      for (const pid of relevant) {
        const entry = cachedInfo.get(pid);
        if (entry === undefined) continue;
        if (entry.args === undefined) {
          const launch = readLaunch(pid);
          entry.args = launch?.args ?? [];
          entry.threadId = launch?.value;
        }
        samples.push({
          pid,
          ppid: entry.ppid,
          startedAtMicros: entry.startedAtMicros,
          memoryBytes: readFootprint(pid),
          args: entry.args,
          threadId: entry.threadId,
        });
      }
      return samples;
    }),
    readStartTimes: (pids) =>
      Effect.sync(
        () =>
          new Map(
            pids.flatMap((pid) => {
              const info = readInfo(pid);
              return info === undefined ? [] : [[pid, info.startedAtMicros] as const];
            }),
          ),
      ),
    signalProcess: (pid, signal) => {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    },
  };
  return shape;
});

const makeFallbackProbes = Effect.fn("MemoryMonitor.makeFallbackProbes")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const hostResources = yield* Effect.serviceOption(HostResources.HostResources);
  const telemetry = yield* Effect.serviceOption(ResourceTelemetry.ResourceTelemetry);

  const shape: MemoryMonitorProbesShape = {
    sampleHost: Effect.gen(function* () {
      const pressureSnapshot = Option.isSome(hostResources)
        ? yield* hostResources.value.readPressure.pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      const pressure = pressureSnapshot?.memory ?? "none";
      if (platform === "linux") {
        const parsed = parseMeminfo(
          yield* fs.readFileString("/proc/meminfo").pipe(Effect.orElseSucceed(() => "")),
        );
        if (parsed !== null) return { ...parsed, pressure };
      }
      if (Option.isSome(hostResources)) {
        const snapshot = yield* hostResources.value.read.pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (snapshot !== undefined) {
          return {
            totalBytes: snapshot.totalMemoryBytes,
            availableBytes: snapshot.availableMemoryBytes,
            swapTotalBytes: null,
            swapUsedBytes: null,
            pressure,
          };
        }
      }
      return {
        totalBytes: NodeOS.totalmem(),
        availableBytes: NodeOS.freemem(),
        swapTotalBytes: null,
        swapUsedBytes: null,
        pressure,
      };
    }),
    sampleProcesses: Effect.gen(function* () {
      if (Option.isNone(telemetry)) return [];
      const snapshot = yield* telemetry.value.latest.pipe(Effect.orElseSucceed(() => undefined));
      if (snapshot === undefined) return [];
      return snapshot.processes.map((entry): ProcessSample => ({
        pid: entry.identity.pid,
        ppid: entry.ppid,
        startedAtMicros: entry.identity.startTimeMs * 1_000,
        memoryBytes: entry.residentBytes,
        args: commandLineArgs(entry.command || entry.name || "process"),
      }));
    }),
    readStartTimes: Effect.fn("MemoryMonitor.readFallbackStartTimes")(function* (pids) {
      if (Option.isNone(telemetry)) return new Map<number, number>();
      const snapshot = yield* telemetry.value.refresh.pipe(Effect.orElseSucceed(() => undefined));
      const wanted = new Set(pids);
      return new Map(
        (snapshot?.processes ?? []).flatMap((entry) =>
          wanted.has(entry.identity.pid)
            ? [[entry.identity.pid, entry.identity.startTimeMs * 1_000] as const]
            : [],
        ),
      );
    }),
    signalProcess: (pid, signal) => {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    },
  };
  return shape;
});

interface SampledState {
  readonly sampledAt: number;
  readonly host: MemoryHostSummary;
  readonly threads: ReadonlyArray<BuiltThreadMemory>;
  readonly tracked: ReturnType<MemoryHistoryTracker["recordThreads"]>;
}

const make = Effect.fn("makeMemoryMonitor")(function* (
  probes: MemoryMonitorProbesShape,
  threadsService: MemoryMonitorThreads,
) {
  const { processes: agents } = yield* AgentScope;
  const settings = yield* ServerSettingsService;
  // Stop requests answer at once; escalation and the thread note must outlive their fiber.
  const monitorScope = yield* Effect.scope;

  const tracker = new MemoryHistoryTracker();
  const overlayChanges = yield* PubSub.sliding<void>(4);
  const lastWarnByThread = new Map<string, { readonly at: number; readonly bytes: number }>();
  const idempotencyCache = new Map<
    string,
    { readonly at: number; readonly result: MemoryStopRunMcpResult }
  >();
  let lastPillAt = 0;
  let lastAutoStopAt = 0;
  let latest: SampledState | undefined;

  const currentMode = settings.getSettings.pipe(
    Effect.map((value) => value.memoryMonitorMode),
    Effect.orElseSucceed((): MemoryMonitorMode => "off"),
  );

  const sampleNow = Effect.fn("MemoryMonitor.sampleNow")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const [hostRaw, processSamples] = yield* Effect.all([
      probes.sampleHost,
      probes.sampleProcesses,
    ]);
    const trend = tracker.recordHost({
      at: now,
      availableBytes: hostRaw.availableBytes,
      swapUsedBytes: hostRaw.swapUsedBytes,
    });
    const host: MemoryHostSummary = {
      totalBytes: hostRaw.totalBytes,
      availableBytes: hostRaw.availableBytes,
      usedBytes: Math.max(0, hostRaw.totalBytes - hostRaw.availableBytes),
      swapTotalBytes: hostRaw.swapTotalBytes,
      swapUsedBytes: hostRaw.swapUsedBytes,
      pressure: hostRaw.pressure,
      trend,
    };
    const roots = agents?.roots ?? new Map();
    const threads = buildAgentMemorySnapshots(roots, processSamples);
    const tracked = tracker.recordThreads(threads, host, now);
    latest = { sampledAt: now, host, threads, tracked };
    return latest;
  });

  // A pid whose start time changed (or can't be read) belongs to another process now.
  const signalVerified = Effect.fnUntraced(function* (
    targets: BuiltRun["pids"],
    signal: "SIGTERM" | "SIGKILL",
  ) {
    const live = yield* probes.readStartTimes(targets.map((target) => target.pid));
    let signaled = 0;
    for (const target of targets) {
      if (live.get(target.pid) !== target.startedAtMicros) continue;
      if (probes.signalProcess(target.pid, signal)) signaled++;
    }
    return signaled;
  });

  const stopRun: MemoryMonitor["Service"]["stopRun"] = Effect.fn("MemoryMonitor.stopRun")(
    function* (input) {
      const now = yield* Clock.currentTimeMillis;
      if (input.idempotencyKey !== undefined) {
        for (const [key, entry] of idempotencyCache) {
          if (now - entry.at > IDEMPOTENCY_TTL_MS) idempotencyCache.delete(key);
        }
        const prior = idempotencyCache.get(idempotencyId(input));
        if (prior !== undefined) {
          return { ...prior.result, deduplicated: true };
        }
      }

      const state = yield* sampleNow();
      const threadBucket = state.threads.find((entry) => entry.threadId === input.threadId);
      const run = threadBucket?.runs.find((candidate) => candidate.runId === input.runId);
      if (threadBucket === undefined || run === undefined) {
        return {
          stopped: false,
          runId: input.runId,
          threadId: input.threadId,
          message: `No active run has id '${input.runId}' on thread '${input.threadId}'. Call memory_inspect_host to see current run IDs.`,
        };
      }
      if (!run.stoppable) {
        return {
          stopped: false,
          runId: run.runId,
          threadId: input.threadId,
          label: run.label,
          message: `Run '${run.label}' is a ${run.kind} process and cannot be stopped here. Use Force stop on the thread instead.`,
        };
      }

      // Signal root first so it cannot respawn workers, then children.
      if ((yield* signalVerified(run.pids, "SIGTERM")) === 0) {
        return {
          stopped: false,
          runId: run.runId,
          threadId: input.threadId,
          label: run.label,
          message: `Run '${run.label}' had already exited before it could be stopped.`,
        };
      }

      // Escalate verified survivors to SIGKILL after the grace window so a stuck test runner frees RAM.
      yield* Effect.forkIn(
        Effect.sleep(KILL_GRACE).pipe(Effect.andThen(signalVerified(run.pids, "SIGKILL"))),
        monitorScope,
      );

      const sizeText = formatGiB(run.memoryBytes);
      const actionNote =
        input.reason !== undefined
          ? `Stopped ${run.label} (${sizeText}): ${input.reason}.`
          : `Stopped ${run.label} (${sizeText}).`;
      tracker.recordAction(threadBucket.key, actionNote);
      yield* PubSub.publish(overlayChanges, undefined);

      if (input.notifyThread !== false) {
        const why = input.reason ?? "memory limit";
        yield* Effect.forkIn(
          threadsService.notify({
            key: `memory-stop:${run.runId}`,
            threadId: input.threadId,
            text: `The Hub stopped \`${run.label}\` (${sizeText}) because of ${why}. Re-run with fewer workers (e.g. \`--maxWorkers=2\`), target only changed files, or cap Node memory (\`NODE_OPTIONS=--max-old-space-size=4096\`).`,
          }),
          monitorScope,
        );
      }

      const result: MemoryStopRunMcpResult = {
        stopped: true,
        runId: run.runId,
        threadId: input.threadId,
        label: run.label,
        freedBytesEstimate: run.memoryBytes,
        message: actionNote,
      };
      if (input.idempotencyKey !== undefined) {
        idempotencyCache.set(idempotencyId(input), { at: now, result });
        while (idempotencyCache.size > IDEMPOTENCY_MAX_ENTRIES) {
          const oldest = idempotencyCache.keys().next().value;
          if (oldest === undefined) break;
          idempotencyCache.delete(oldest);
        }
      }
      return result;
    },
  );

  const inspect: MemoryMonitor["Service"]["inspect"] = Effect.fn("MemoryMonitor.inspect")(
    function* (input) {
      const state = yield* sampleNow();
      const mode = yield* currentMode;
      const limit = Math.max(1, Math.min(20, input.limit ?? 8));
      const full = input.detail === "full";

      const filtered =
        input.threadId === undefined
          ? state.threads
          : state.threads.filter((entry) => entry.threadId === input.threadId);
      const shown = filtered.slice(0, limit);
      const threadIds = shown.flatMap((entry) => (entry.threadId === null ? [] : [entry.threadId]));
      const titles = yield* threadsService.titles(threadIds);

      const toInspectRun = (
        run: BuiltRun,
        runGrowth: ReadonlyMap<string, number | null>,
      ): MemoryInspectRun => ({
        runId: run.runId,
        threadId: run.threadId,
        kind: run.kind,
        label: run.label,
        memoryBytes: run.memoryBytes,
        growthBytesPerMinute: runGrowth.get(run.runId) ?? null,
        startedAt: run.startedAt,
        stoppable: run.stoppable,
        processCount: Math.max(1, run.pids.length),
        ...(full ? { processes: run.processes } : {}),
      });

      const threads: Array<MemoryInspectThread> = shown.map((entry) => {
        const meta = state.tracked.get(entry.key);
        const runGrowth = meta?.runGrowth ?? new Map<string, number | null>();
        return {
          threadId: entry.threadId,
          title: entry.threadId === null ? null : (titles.get(entry.threadId) ?? null),
          agent: entry.agent,
          memoryBytes: entry.memoryBytes,
          growthBytesPerMinute: meta?.growthBytesPerMinute ?? null,
          since: meta?.since ?? null,
          warned: meta?.warned ?? false,
          ...(meta?.lastAction === undefined ? {} : { lastAction: meta.lastAction }),
          runs: entry.runs.slice(0, full ? 8 : 4).map((run) => toInspectRun(run, runGrowth)),
        };
      });

      const allCommands = filtered
        .flatMap((entry) => {
          const runGrowth =
            state.tracked.get(entry.key)?.runGrowth ?? new Map<string, number | null>();
          return entry.runs.map((run) => toInspectRun(run, runGrowth));
        })
        .toSorted((a, b) => b.memoryBytes - a.memoryBytes);
      const topCommands = allCommands.slice(0, limit);

      const queueEnabled = yield* settings.getSettings.pipe(
        Effect.map((value) => value.heavyRunQueueEnabled),
        Effect.orElseSucceed(() => false),
      );
      const recommendations = buildRecommendations({
        host: state.host,
        topCommands,
        heavyRunQueueEnabled: queueEnabled,
      });

      return {
        sampledAt: state.sampledAt,
        mode,
        host: state.host,
        threads,
        topCommands,
        truncated: filtered.length > shown.length || allCommands.length > topCommands.length,
        recommendations: [...recommendations],
      };
    },
  );

  const pressureOverlay: MemoryMonitor["Service"]["pressureOverlay"] = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const rootsCount = agents?.roots.size ?? 0;
    if (rootsCount === 0) return new Map();
    const state =
      latest !== undefined && now - latest.sampledAt <= OVERLAY_STALE_MS
        ? latest
        : yield* sampleNow();
    const overlay = new Map<ThreadId, ThreadPressureOverlay>();
    for (const thread of state.threads) {
      if (thread.threadId === null) continue;
      const meta = state.tracked.get(thread.key);
      if (meta === undefined) continue;
      overlay.set(thread.threadId, {
        agent: thread.agent,
        memoryBytes: thread.memoryBytes,
        memoryWarned: meta.warned,
        memory: toHostPressureAgentMemory({
          since: meta.since ?? state.sampledAt,
          growthBytesPerMinute: meta.growthBytesPerMinute,
          runs: thread.runs,
          runGrowth: meta.runGrowth,
          lastAction: meta.lastAction,
        }),
      });
    }
    return overlay;
  });

  const monitorTick = Effect.fnUntraced(function* (mode: MemoryMonitorMode) {
    if ((agents?.roots.size ?? 0) === 0) return;
    const state = yield* sampleNow();
    const candidates = state.threads.flatMap((entry) => {
      if (entry.threadId === null) return [];
      const meta = state.tracked.get(entry.key);
      return [
        {
          key: entry.key,
          threadId: entry.threadId,
          memoryBytes: entry.memoryBytes,
          growthBytesPerMinute: meta?.growthBytesPerMinute ?? null,
          topRun: entry.runs[0],
          heaviestStoppable: entry.runs.find((run) => run.stoppable),
          heaviestAutoStoppable: entry.runs.find(
            (run) => run.stoppable && isAutoStoppableMemoryRunKind(run.kind),
          ),
        },
      ];
    });
    const decision = evaluateMemoryAlerts({
      mode,
      now: state.sampledAt,
      host: state.host,
      threads: candidates,
      cooldowns: { lastWarnByThread, lastPillAt, lastAutoStopAt },
    });

    for (const candidate of decision.warnThreads) {
      lastWarnByThread.set(candidate.key, { at: state.sampledAt, bytes: candidate.memoryBytes });
      const top = candidate.topRun;
      const growthNote =
        candidate.growthBytesPerMinute !== null && candidate.growthBytesPerMinute > 100 * 1024 ** 2
          ? `, growing ${formatGiB(candidate.growthBytesPerMinute)}/min`
          : "";
      const swapNote =
        state.host.swapUsedBytes !== null && state.host.swapTotalBytes !== null
          ? `, swap ${formatGiB(state.host.swapUsedBytes)}/${formatGiB(state.host.swapTotalBytes)}`
          : "";
      const actionSummary = `Warned thread: ${top?.label ?? "agent"} at ${formatGiB(candidate.memoryBytes)}${growthNote}.`;
      tracker.markWarned(candidate.key, actionSummary);
      yield* PubSub.publish(overlayChanges, undefined);
      const stopHint =
        candidate.heaviestStoppable !== undefined
          ? ` Call \`memory_stop_run(runId: "${candidate.heaviestStoppable.runId}")\` to stop \`${candidate.heaviestStoppable.label}\`, or `
          : " ";
      yield* Effect.forkChild(
        threadsService.notify({
          key: `memory-warn:${candidate.threadId}:${Math.floor(state.sampledAt / 60_000)}`,
          threadId: candidate.threadId,
          text: `Memory warning: this thread is using ${formatGiB(candidate.memoryBytes)}${growthNote} (top: \`${top?.label ?? "agent"}\`; machine has ${formatGiB(state.host.availableBytes)} free${swapNote}).${stopHint}call \`memory_inspect_host\` to see the full tree, and cut workers (\`--maxWorkers=2\`) or cap Node heap (\`NODE_OPTIONS=--max-old-space-size=4096\`).`,
        }),
      );
    }

    if (decision.autoStop !== null) {
      lastAutoStopAt = state.sampledAt;
      const { threadId, run } = decision.autoStop;
      yield* Effect.logWarning("Memory monitor stopping runaway agent run under severe pressure", {
        threadId,
        runId: run.runId,
        label: run.label,
        memoryBytes: run.memoryBytes,
      });
      const outcome = yield* stopRun({
        threadId,
        runId: run.runId,
        reason: `critical host memory pressure (${formatGiB(state.host.availableBytes)} free)`,
        notifyThread: true,
      });
      if (outcome.stopped) {
        lastPillAt = state.sampledAt;
        yield* Effect.forkChild(
          threadsService.pingPill(
            `[Memory monitor] Stopped \`${run.label}\` (${formatGiB(run.memoryBytes)}) on thread ${threadId} under critical memory pressure (${formatGiB(state.host.availableBytes)} free).`,
          ),
        );
      }
      return;
    }

    if (decision.escalateToPill) {
      lastPillAt = state.sampledAt;
      const top = state.threads[0];
      const topRun = top?.runs[0];
      const swapNote =
        state.host.swapUsedBytes !== null && state.host.swapTotalBytes !== null
          ? `, swap ${formatGiB(state.host.swapUsedBytes)}/${formatGiB(state.host.swapTotalBytes)}`
          : "";
      yield* Effect.forkChild(
        threadsService.pingPill(
          `[Memory monitor] Serious memory pressure (${state.host.pressure}, ${formatGiB(state.host.availableBytes)} free${swapNote}). Top user: ${top?.threadId ?? top?.agent ?? "unknown"} using ${formatGiB(top?.memoryBytes ?? 0)} (\`${topRun?.label ?? "agent"}\`). Call \`memory_inspect_host\` to inspect or \`memory_stop_run\` to stop it.`,
        ),
      );
    }
  });

  const enabledModes = Stream.unwrap(
    Effect.gen(function* () {
      const changes = yield* settings.subscribeChanges;
      const initial = yield* currentMode;
      return Stream.concat(
        Stream.succeed(initial),
        Stream.map(changes, (value) => value.memoryMonitorMode),
      );
    }),
  ).pipe(Stream.changes);

  yield* forkParked(
    enabledModes.pipe(
      Stream.switchMap((mode) =>
        mode === "off"
          ? Stream.empty
          : Stream.fromEffectDrain(
              monitorTick(mode).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Memory monitor scan failed", { cause }),
                ),
                Effect.repeat(Schedule.spaced(MONITOR_INTERVAL)),
              ),
            ),
      ),
      Stream.runDrain,
      Effect.catchCause((cause) => Effect.logWarning("Memory monitor stopped", { cause })),
    ),
  );

  return MemoryMonitor.of({
    inspect,
    stopRun,
    pressureOverlay,
    pressureOverlayChanges: Stream.fromPubSub(overlayChanges),
  });
});

const hubThreads = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launcher = yield* Effect.serviceOption(DesktopControl.DesktopLauncher);
  const service: MemoryMonitorThreads = {
    titles: Effect.fn("MemoryMonitor.titles")(function* (threadIds) {
      if (threadIds.length === 0) return new Map();
      const empty: Record<ThreadId, string> = {};
      const record = yield* threads
        .getThreadTitles(threadIds)
        .pipe(Effect.orElseSucceed(() => empty));
      return new Map(
        threadIds.flatMap((id) => {
          const title = record[id];
          return title === undefined ? [] : ([[id, title]] as const);
        }),
      );
    }),
    notify: Effect.fn("MemoryMonitor.notify")(
      function* (note) {
        const shell = yield* threads.getThreadShell(note.threadId);
        if (shell === null || shell.activeRunId === null) return;
        const { providerSessions } = yield* threads.getThreadRecords(note.threadId, [
          "providerSessions",
        ]);
        const turns = providerSessions.at(-1)?.capabilities.turns;
        if (
          turns?.supportsActiveSteering !== true ||
          turns.activeSteeringInterruptsTools === true
        ) {
          return;
        }
        yield* threads.sendToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(note.key),
          threadId: note.threadId,
          messageId: MessageId.make(note.key),
          text: note.text,
          attachments: [],
          mode: "steer",
          createdBy: "system",
          creationSource: "server",
        });
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Memory monitor could not warn thread", { cause }),
      ),
    ),
    pingPill: Effect.fn("MemoryMonitor.pingPill")(
      function* (text) {
        if (Option.isNone(launcher)) return;
        yield* launcher.value.pingPill(text);
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Memory monitor could not notify Tandem pill", { cause }),
      ),
    ),
  };
  return service;
});

export const layerWithThreads = <R>(makeThreads: Effect.Effect<MemoryMonitorThreads, never, R>) =>
  Layer.effect(
    MemoryMonitor,
    Effect.gen(function* () {
      const injected = yield* yield* MemoryMonitorProbes;
      const probes = injected ?? (yield* makeMacProbes()) ?? (yield* makeFallbackProbes());
      return yield* make(probes, yield* makeThreads);
    }),
  );

export const layer = layerWithThreads(hubThreads);
