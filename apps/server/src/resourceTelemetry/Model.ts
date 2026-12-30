import { hostCpuPercent } from "./hostCpu.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  HostPressureAgent,
  DesktopElectronProcessMetric,
  DesktopHostTelemetrySnapshot,
  ResourceMonitorProcessSample,
  ResourceMonitorProcessTableEntry,
  ResourceMonitorSnapshotEvent,
  ResourceTelemetryAggregate,
  ResourceTelemetryProcess,
  ResourceTelemetryProcessCategory,
} from "@t3tools/contracts/resourceTelemetry";
import type { AgentProcess } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

export const MAX_DELTA_INTERVAL_MS = 30_000;
const ELECTRON_IDENTITY_TOLERANCE_MS = 2_000;
const SCRIPT_RUNTIME = /^(?:node|bun|deno)(?:\.exe)?$/;
const PROVIDER_GROUPS = [
  [/codex/, "codex"],
  [/claude/, "claude"],
  [/cursor/, "cursor"],
  [/opencode/, "opencode"],
  [/grok/, "grok"],
  [/copilot/, "copilot"],
  [/antigravity|gemini/, "antigravity"],
] as const;

function matchProviderGroup(label: string) {
  return PROVIDER_GROUPS.find(([pattern]) => pattern.test(label))?.[1];
}

export function providerProcessGroup(name: string, command: string) {
  const lowerName = name.toLowerCase();
  // A script provider has a runtime name. For other processes the name alone determines the group.
  const label = SCRIPT_RUNTIME.test(lowerName) ? command.toLowerCase() : lowerName;
  return matchProviderGroup(label);
}

export function macAgentUsage(
  roots: ReadonlyMap<number, AgentProcess>,
  processes: ReadonlyArray<ResourceMonitorProcessTableEntry>,
): ReadonlyArray<HostPressureAgent> {
  const children = new Map<number, ResourceMonitorProcessTableEntry[]>();
  const agentRoots: ResourceMonitorProcessTableEntry[] = [];
  for (const process of processes) {
    const root = roots.get(process.pid);
    // A reused PID may now be a tool of another live agent.
    if (
      root &&
      process.startTimeMicros !== undefined &&
      Math.floor(process.startTimeMicros / 1000) <= root.registeredAt
    ) {
      agentRoots.push(process);
    } else {
      const siblings = children.get(process.ppid) ?? [];
      siblings.push(process);
      children.set(process.ppid, siblings);
    }
  }

  const totals = new Map<string, HostPressureAgent>();
  for (const root of agentRoots) {
    const { agent, threadId } = roots.get(root.pid)!;
    const key = threadId === undefined ? `shared:${agent}` : `thread:${threadId}`;
    let memoryBytes = totals.get(key)?.memoryBytes ?? 0;
    const tree = [root];
    for (const process of tree) {
      memoryBytes += process.footprintBytes ?? 0;
      for (const child of children.get(process.pid) ?? []) {
        tree.push(child);
      }
    }
    totals.set(key, {
      agent,
      threadId: threadId === undefined ? null : ThreadId.make(threadId),
      memoryBytes,
      cpuCores: null,
    });
  }
  return [...totals.values()].filter((agent) => agent.memoryBytes > 0);
}

export interface ProcessState {
  readonly process: ResourceTelemetryProcess;
  readonly sampledAtMs: number;
}

export interface GroupCounters {
  readonly cpuTimeMs: number;
  readonly ioReadBytes: number;
  readonly ioWriteBytes: number;
  readonly processStarts: number;
  readonly processExits: number;
}

export interface TelemetryCounters {
  readonly backend: GroupCounters;
  readonly electron: GroupCounters;
  readonly monitor: GroupCounters;
  readonly allT3: GroupCounters;
}

export interface ProcessDelta {
  readonly identityKey: string;
  readonly category: ResourceTelemetryProcessCategory;
  readonly cpuTimeMs: number;
  readonly ioReadBytes: number;
  readonly ioWriteBytes: number;
  readonly process: ResourceTelemetryProcess;
}

export interface MergeProcessesInput {
  readonly serverPid: number;
  readonly sidecarPid: Option.Option<number>;
  readonly fallbackSampledAtMs: number;
  readonly nativeSnapshot: Option.Option<ResourceMonitorSnapshotEvent>;
  readonly desktopSnapshot: Option.Option<DesktopHostTelemetrySnapshot>;
  readonly electronRootPids?: ReadonlySet<number>;
  readonly electronRootStartTimes?: ReadonlyMap<number, number>;
  readonly previous: ReadonlyMap<string, ProcessState>;
  readonly counters: TelemetryCounters;
  readonly updatePrevious: boolean;
  readonly accumulateCounters?: boolean;
}

export interface MergeProcessesResult {
  readonly sampledAtMs: number;
  readonly processes: ReadonlyArray<ResourceTelemetryProcess>;
  readonly previous: ReadonlyMap<string, ProcessState>;
  readonly counters: TelemetryCounters;
  readonly groups: {
    readonly backend: ResourceTelemetryAggregate;
    readonly electron: ResourceTelemetryAggregate;
    readonly monitor: ResourceTelemetryAggregate;
    readonly allT3: ResourceTelemetryAggregate;
  };
  readonly deltas: ReadonlyArray<ProcessDelta>;
}

const emptyGroupCounters = (): GroupCounters => ({
  cpuTimeMs: 0,
  ioReadBytes: 0,
  ioWriteBytes: 0,
  processStarts: 0,
  processExits: 0,
});

export const emptyTelemetryCounters = (): TelemetryCounters => ({
  backend: emptyGroupCounters(),
  electron: emptyGroupCounters(),
  monitor: emptyGroupCounters(),
  allT3: emptyGroupCounters(),
});

export function processIdentityKey(pid: number, startTimeMs: number): string {
  return `${pid}:${startTimeMs}`;
}

function finiteNonNegative(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

export function categoryGroup(
  category: ResourceTelemetryProcessCategory,
): "backend" | "electron" | "monitor" {
  if (category === "resource-monitor") return "monitor";
  if (category.startsWith("electron-")) return "electron";
  return "backend";
}

function electronCategory(metric: DesktopElectronProcessMetric): ResourceTelemetryProcessCategory {
  switch (metric.type) {
    case "Browser":
      return "electron-main";
    case "Tab":
      return "electron-renderer";
    case "GPU":
      return "electron-gpu";
    default:
      return "electron-utility";
  }
}

function inferredElectronCategory(
  process: ResourceMonitorProcessSample,
): ResourceTelemetryProcessCategory {
  if (process.electronRole === "renderer") return "electron-renderer";
  if (process.electronRole === "gpu") return "electron-gpu";
  const command = process.command.toLowerCase();
  if (command.includes("--type=renderer")) return "electron-renderer";
  if (command.includes("--type=gpu-process")) return "electron-gpu";
  return "electron-utility";
}

function matchElectronMetric(
  process: ResourceMonitorProcessSample,
  metricsByPid: ReadonlyMap<number, DesktopElectronProcessMetric>,
): DesktopElectronProcessMetric | undefined {
  const metric = metricsByPid.get(process.pid);
  if (!metric) return undefined;
  return Math.abs(metric.creationTimeMs - process.startTimeMs) <= ELECTRON_IDENTITY_TOLERANCE_MS
    ? metric
    : undefined;
}

function syntheticNativeSample(
  metric: DesktopElectronProcessMetric,
  sampledAtMs: number,
  previous: ProcessState | undefined,
): ResourceMonitorProcessSample {
  const cpuTimeMs =
    metric.cumulativeCpuSeconds !== undefined
      ? Math.max(0, Math.round(metric.cumulativeCpuSeconds * 1_000))
      : previous
        ? previous.process.cpuTimeMs +
          Math.max(0, Math.round(((sampledAtMs - previous.sampledAtMs) * metric.cpuPercent) / 100))
        : 0;
  return {
    pid: metric.pid,
    ppid: 0,
    startTimeMs: metric.creationTimeMs,
    runTimeMs: Math.max(0, sampledAtMs - metric.creationTimeMs),
    name: metric.name ?? metric.serviceName ?? metric.type,
    command: metric.name ?? metric.serviceName ?? metric.type,
    status: "Running",
    cpuPercent: metric.cpuPercent,
    cpuTimeMs,
    residentBytes: metric.workingSetBytes,
    virtualBytes: 0,
    ioReadBytes: 0,
    ioWriteBytes: 0,
    ioSemantics: "storage",
  };
}

function processDepths(
  childrenByParent: ReadonlyMap<number, ReadonlyArray<number>>,
  roots: ReadonlySet<number>,
): ReadonlyMap<number, number> {
  const depths = new Map<number, number>();
  const queuePids: number[] = [];
  const queueDepths: number[] = [];
  for (const pid of roots) {
    queuePids.push(pid);
    queueDepths.push(0);
  }
  for (let index = 0; index < queuePids.length; index += 1) {
    const currentPid = queuePids[index]!;
    if (depths.has(currentPid)) continue;
    const currentDepth = queueDepths[index]!;
    depths.set(currentPid, currentDepth);
    const children = childrenByParent.get(currentPid);
    if (children === undefined) continue;
    const childDepth = currentDepth + 1;
    for (const childPid of children) {
      if (!depths.has(childPid)) {
        queuePids.push(childPid);
        queueDepths.push(childDepth);
      }
    }
  }
  return depths;
}

function isElectronDescendant(
  pid: number,
  processesByPid: ReadonlyMap<number, ResourceMonitorProcessSample>,
  electronPids: ReadonlySet<number>,
  serverPid: number,
): boolean {
  const visited = new Set<number>();
  let currentPid = pid;
  while (!visited.has(currentPid)) {
    visited.add(currentPid);
    // The backend's children belong to the backend even when Electron launched it.
    if (currentPid === serverPid) return false;
    if (electronPids.has(currentPid)) return true;
    const current = processesByPid.get(currentPid);
    if (!current || current.ppid <= 0 || current.ppid === currentPid) return false;
    currentPid = current.ppid;
  }
  return false;
}

function hasElectronAncestor(
  process: ResourceMonitorProcessSample,
  processesByPid: ReadonlyMap<number, ResourceMonitorProcessSample>,
  electronPids: ReadonlySet<number>,
): boolean {
  const visited = new Set<number>();
  let currentPid = process.ppid;
  while (currentPid > 0 && !visited.has(currentPid)) {
    visited.add(currentPid);
    if (electronPids.has(currentPid)) return true;
    const current = processesByPid.get(currentPid);
    if (!current || current.ppid === currentPid) return false;
    currentPid = current.ppid;
  }
  return false;
}

function orderProcessTree(
  deltas: ReadonlyArray<ProcessDelta>,
  childrenByParent: ReadonlyMap<number, ReadonlyArray<number>>,
  rootPids: ReadonlyArray<number>,
): {
  readonly processes: ReadonlyArray<ResourceTelemetryProcess>;
  readonly deltas: ReadonlyArray<ProcessDelta>;
} {
  const entriesByPid = new Map<number, ProcessDelta>();
  for (const entry of deltas) {
    entriesByPid.set(entry.process.identity.pid, entry);
  }

  const orderedProcesses: ResourceTelemetryProcess[] = [];
  const orderedDeltas: ProcessDelta[] = [];
  const visited = new Set<number>();
  const visit = (entry: ProcessDelta): void => {
    const pid = entry.process.identity.pid;
    if (visited.has(pid)) return;
    visited.add(pid);
    orderedProcesses.push(entry.process);
    orderedDeltas.push(entry);
    const childPids = childrenByParent.get(pid);
    if (childPids === undefined) return;
    for (const childPid of childPids) {
      const child = entriesByPid.get(childPid);
      if (child) visit(child);
    }
  };

  for (const rootPid of rootPids) {
    const root = entriesByPid.get(rootPid);
    if (root) visit(root);
  }
  if (orderedProcesses.length < deltas.length) {
    for (const entry of deltas.toSorted(
      (left, right) =>
        left.process.depth - right.process.depth ||
        left.process.identity.pid - right.process.identity.pid,
    )) {
      visit(entry);
    }
  }
  return { processes: orderedProcesses, deltas: orderedDeltas };
}

function delta(input: {
  readonly current: number;
  readonly previous: number;
  readonly elapsedMs: number;
}): number {
  if (
    input.elapsedMs <= 0 ||
    input.elapsedMs > MAX_DELTA_INTERVAL_MS ||
    input.current < input.previous
  ) {
    return 0;
  }
  return input.current - input.previous;
}

function incrementCounters(counters: GroupCounters, update: Partial<GroupCounters>): GroupCounters {
  return {
    cpuTimeMs: counters.cpuTimeMs + (update.cpuTimeMs ?? 0),
    ioReadBytes: counters.ioReadBytes + (update.ioReadBytes ?? 0),
    ioWriteBytes: counters.ioWriteBytes + (update.ioWriteBytes ?? 0),
    processStarts: counters.processStarts + (update.processStarts ?? 0),
    processExits: counters.processExits + (update.processExits ?? 0),
  };
}

function applyLifecycleCounters(input: {
  readonly counters: TelemetryCounters;
  readonly deltas: ReadonlyArray<ProcessDelta>;
  readonly current: ReadonlyMap<string, ProcessState>;
  readonly previous: ReadonlyMap<string, ProcessState>;
}): TelemetryCounters {
  let backend = input.counters.backend;
  let electron = input.counters.electron;
  let monitor = input.counters.monitor;
  let allT3 = input.counters.allT3;
  for (const processDelta of input.deltas) {
    const group = categoryGroup(processDelta.category);
    switch (group) {
      case "backend":
        backend = incrementCounters(backend, processDelta);
        break;
      case "electron":
        electron = incrementCounters(electron, processDelta);
        break;
      case "monitor":
        monitor = incrementCounters(monitor, processDelta);
        break;
    }
    allT3 = incrementCounters(allT3, processDelta);
  }

  for (const [identityKey, current] of input.current) {
    if (input.previous.has(identityKey)) continue;
    const group = categoryGroup(current.process.category);
    switch (group) {
      case "backend":
        backend = incrementCounters(backend, { processStarts: 1 });
        break;
      case "electron":
        electron = incrementCounters(electron, { processStarts: 1 });
        break;
      case "monitor":
        monitor = incrementCounters(monitor, { processStarts: 1 });
        break;
    }
    allT3 = incrementCounters(allT3, { processStarts: 1 });
  }

  for (const [identityKey, previous] of input.previous) {
    if (input.current.has(identityKey)) continue;
    const group = categoryGroup(previous.process.category);
    switch (group) {
      case "backend":
        backend = incrementCounters(backend, { processExits: 1 });
        break;
      case "electron":
        electron = incrementCounters(electron, { processExits: 1 });
        break;
      case "monitor":
        monitor = incrementCounters(monitor, { processExits: 1 });
        break;
    }
    allT3 = incrementCounters(allT3, { processExits: 1 });
  }

  return { backend, electron, monitor, allT3 };
}

function aggregate(
  processes: ReadonlyArray<ResourceTelemetryProcess>,
  counters: GroupCounters,
): ResourceTelemetryAggregate {
  return {
    processCount: processes.length,
    currentCpuPercent: Math.min(
      100,
      processes.reduce((total, process) => total + process.cpuPercent, 0),
    ),
    cpuTimeMs: counters.cpuTimeMs,
    currentRssBytes: processes.reduce((total, process) => total + process.residentBytes, 0),
    peakRssBytes: processes.reduce((total, process) => total + process.peakResidentBytes, 0),
    ioReadBytes: counters.ioReadBytes,
    ioWriteBytes: counters.ioWriteBytes,
    ioReadBytesPerSecond: processes.reduce(
      (total, process) => total + process.ioReadBytesPerSecond,
      0,
    ),
    ioWriteBytesPerSecond: processes.reduce(
      (total, process) => total + process.ioWriteBytesPerSecond,
      0,
    ),
    processStarts: counters.processStarts,
    processExits: counters.processExits,
  };
}

// Older monitors include arguments in command. Expose only names and fixed provider labels.
function processCommandLabel(name: string, command: string): string {
  return SCRIPT_RUNTIME.test(name.toLowerCase())
    ? (matchProviderGroup(command.toLowerCase()) ?? name)
    : name;
}

const FIXED_COMMAND_LABELS: ReadonlySet<string> = new Set(
  PROVIDER_GROUPS.map(([, label]) => label),
);

/** Current monitors send the process name or a fixed provider label, never a command line. */
export function isFixedCommandLabel(name: string, command: string): boolean {
  return command === name || FIXED_COMMAND_LABELS.has(command);
}

/** Counter deltas and the normalized row for one process whose tree placement is already known. */
export function sampleProcessDelta(input: {
  readonly process: ResourceMonitorProcessSample;
  readonly identityKey: string;
  readonly previous: ProcessState | undefined;
  readonly counterSampledAtMs: number;
  readonly sampledAt: DateTime.Utc;
  readonly category: ResourceTelemetryProcessCategory;
  readonly childPids: ReadonlyArray<number>;
  readonly depth: number;
  readonly command: string;
  readonly electronMetric: DesktopElectronProcessMetric | undefined;
  readonly updatePrevious: boolean;
}): ProcessDelta {
  const { process, previous, electronMetric } = input;
  const elapsedMs = previous ? input.counterSampledAtMs - previous.sampledAtMs : 0;
  const cpuTimeDelta = previous
    ? delta({
        current: process.cpuTimeMs,
        previous: previous.process.cpuTimeMs,
        elapsedMs,
      })
    : 0;
  const ioReadDelta = previous
    ? delta({
        current: process.ioReadBytes,
        previous: previous.process.ioReadBytes,
        elapsedMs,
      })
    : 0;
  const ioWriteDelta = previous
    ? delta({
        current: process.ioWriteBytes,
        previous: previous.process.ioWriteBytes,
        elapsedMs,
      })
    : 0;
  const firstSeenAt = previous?.process.firstSeenAt ?? input.sampledAt;
  const preservePreviousRates = !input.updatePrevious && previous !== undefined;
  const cpuPercent = preservePreviousRates
    ? previous.process.cpuPercent
    : hostCpuPercent(
        previous && elapsedMs > 0 && elapsedMs <= MAX_DELTA_INTERVAL_MS
          ? (cpuTimeDelta / elapsedMs) * 100
          : finiteNonNegative(process.cpuPercent),
      );
  const normalizedProcess: ResourceTelemetryProcess = {
    identity: {
      pid: process.pid,
      startTimeMs: process.startTimeMs,
    },
    ppid: process.ppid,
    childPids: input.childPids,
    depth: input.depth,
    name: process.name,
    command: input.command,
    status: process.status,
    category: input.category,
    cpuPercent: finiteNonNegative(cpuPercent),
    cpuTimeMs: process.cpuTimeMs,
    residentBytes: process.residentBytes,
    peakResidentBytes: Math.max(
      process.residentBytes,
      electronMetric?.peakWorkingSetBytes ?? 0,
      previous?.process.peakResidentBytes ?? 0,
    ),
    virtualBytes: process.virtualBytes,
    ioReadBytes: process.ioReadBytes,
    ioWriteBytes: process.ioWriteBytes,
    ioReadBytesPerSecond: preservePreviousRates
      ? previous.process.ioReadBytesPerSecond
      : elapsedMs > 0
        ? finiteNonNegative((ioReadDelta * 1_000) / elapsedMs)
        : 0,
    ioWriteBytesPerSecond: preservePreviousRates
      ? previous.process.ioWriteBytesPerSecond
      : elapsedMs > 0
        ? finiteNonNegative((ioWriteDelta * 1_000) / elapsedMs)
        : 0,
    ioSemantics: process.ioSemantics,
    runTimeMs: process.runTimeMs,
    firstSeenAt,
    lastSeenAt: input.sampledAt,
    ...(electronMetric
      ? {
          electronType: electronMetric.type,
          ...(electronMetric.serviceName
            ? { electronServiceName: electronMetric.serviceName }
            : {}),
          idleWakeupsPerSecond: electronMetric.idleWakeupsPerSecond,
        }
      : {}),
  };
  return {
    identityKey: input.identityKey,
    category: input.category,
    cpuTimeMs: cpuTimeDelta,
    ioReadBytes: ioReadDelta,
    ioWriteBytes: ioWriteDelta,
    process: normalizedProcess,
  };
}

export function mergeProcesses(input: MergeProcessesInput): MergeProcessesResult {
  const nativeProcesses = Option.match(input.nativeSnapshot, {
    onNone: () => [] as ReadonlyArray<ResourceMonitorProcessSample>,
    onSome: (snapshot) => snapshot.processes,
  });
  const electronMetrics = Option.match(input.desktopSnapshot, {
    onNone: () => [] as ReadonlyArray<DesktopElectronProcessMetric>,
    onSome: (snapshot) => snapshot.electronProcesses,
  });
  const sampledAtMs = Option.match(input.nativeSnapshot, {
    onNone: () =>
      Option.match(input.desktopSnapshot, {
        onNone: () => input.fallbackSampledAtMs,
        onSome: (snapshot) => snapshot.sampledAtUnixMs,
      }),
    onSome: (native) =>
      Option.match(input.desktopSnapshot, {
        onNone: () => native.sampledAtUnixMs,
        onSome: (desktop) => Math.max(native.sampledAtUnixMs, desktop.sampledAtUnixMs),
      }),
  });
  const nativeSampledAtMs = Option.map(
    input.nativeSnapshot,
    (snapshot) => snapshot.sampledAtUnixMs,
  );
  const desktopSampledAtMs = Option.map(
    input.desktopSnapshot,
    (snapshot) => snapshot.sampledAtUnixMs,
  );
  const sampledAt = DateTime.makeUnsafe(sampledAtMs);
  const nativeCounterSampledAtMs = Option.getOrElse(nativeSampledAtMs, () => sampledAtMs);
  const desktopCounterSampledAtMs = Option.getOrElse(desktopSampledAtMs, () => sampledAtMs);
  const hasElectronMetrics = electronMetrics.length > 0;
  const nativeProcessPids = hasElectronMetrics ? new Set<number>() : undefined;
  const processesByPid = new Map<number, ResourceMonitorProcessSample>();
  for (const process of nativeProcesses) {
    nativeProcessPids?.add(process.pid);
    processesByPid.set(process.pid, process);
  }
  const metricsByPid = new Map<number, DesktopElectronProcessMetric>();
  for (const metric of electronMetrics) {
    const nativeProcess = processesByPid.get(metric.pid);
    if (!nativeProcess) {
      processesByPid.set(
        metric.pid,
        syntheticNativeSample(
          metric,
          desktopCounterSampledAtMs,
          input.previous.get(processIdentityKey(metric.pid, metric.creationTimeMs)),
        ),
      );
      metricsByPid.set(metric.pid, metric);
      continue;
    }
    if (
      Math.abs(metric.creationTimeMs - nativeProcess.startTimeMs) <= ELECTRON_IDENTITY_TOLERANCE_MS
    ) {
      metricsByPid.set(metric.pid, metric);
    }
  }
  const processes = [...processesByPid.values()];
  const requestedElectronRootPids = input.electronRootPids;
  const explicitElectronRootPids = new Set<number>();
  if (requestedElectronRootPids) {
    for (const pid of requestedElectronRootPids) {
      const process = processesByPid.get(pid);
      if (!process) continue;
      const expectedStartTime = input.electronRootStartTimes?.get(pid);
      if (expectedStartTime !== undefined) {
        if (Math.abs(process.startTimeMs - expectedStartTime) <= ELECTRON_IDENTITY_TOLERANCE_MS) {
          explicitElectronRootPids.add(pid);
        }
        continue;
      }
      if (metricsByPid.has(pid)) {
        explicitElectronRootPids.add(pid);
        continue;
      }
      const previous = input.previous.get(processIdentityKey(pid, process.startTimeMs));
      if (previous?.process.category === "electron-main") {
        explicitElectronRootPids.add(pid);
      }
    }
  }
  const electronPids = new Set<number>(metricsByPid.keys());
  for (const pid of explicitElectronRootPids) {
    electronPids.add(pid);
  }
  let rootPids: number[];
  if (electronPids.size === 0) {
    rootPids = [input.serverPid];
  } else {
    const inferredElectronRootPids: number[] = [];
    for (const pid of electronPids) {
      if (explicitElectronRootPids.has(pid)) continue;
      const process = processesByPid.get(pid);
      if (process === undefined || !hasElectronAncestor(process, processesByPid, electronPids)) {
        inferredElectronRootPids.push(pid);
      }
    }
    if (inferredElectronRootPids.length > 1) {
      inferredElectronRootPids.sort((left, right) => left - right);
    }
    rootPids = [input.serverPid];
    const seenRoots = new Set<number>(rootPids);
    for (const pid of explicitElectronRootPids) {
      if (!seenRoots.has(pid)) {
        seenRoots.add(pid);
        rootPids.push(pid);
      }
    }
    for (const pid of inferredElectronRootPids) {
      if (!seenRoots.has(pid)) {
        seenRoots.add(pid);
        rootPids.push(pid);
      }
    }
  }
  const childrenByParent = new Map<number, number[]>();
  for (const process of processes) {
    const children = childrenByParent.get(process.ppid);
    if (children === undefined) {
      childrenByParent.set(process.ppid, [process.pid]);
    } else {
      children.push(process.pid);
    }
  }
  for (const children of childrenByParent.values()) {
    if (children.length > 1) {
      children.sort((left, right) => left - right);
    }
  }
  const roots = new Set(rootPids);
  const depths = processDepths(childrenByParent, roots);

  const nextPrevious = new Map<string, ProcessState>();
  const processDeltas: ProcessDelta[] = [];
  for (const process of processes) {
    const identityKey = processIdentityKey(process.pid, process.startTimeMs);
    const counterSampledAtMs =
      nativeProcessPids === undefined || nativeProcessPids.has(process.pid)
        ? nativeCounterSampledAtMs
        : desktopCounterSampledAtMs;
    const electronMetric = hasElectronMetrics
      ? matchElectronMetric(process, metricsByPid)
      : undefined;
    const category: ResourceTelemetryProcessCategory =
      process.pid === input.serverPid
        ? "server"
        : Option.contains(input.sidecarPid, process.pid)
          ? "resource-monitor"
          : explicitElectronRootPids.has(process.pid)
            ? "electron-main"
            : electronMetric
              ? electronCategory(electronMetric)
              : isElectronDescendant(process.pid, processesByPid, electronPids, input.serverPid)
                ? inferredElectronCategory(process)
                : "server-child";
    const processDelta = sampleProcessDelta({
      process,
      identityKey,
      previous: input.previous.get(identityKey),
      counterSampledAtMs,
      sampledAt,
      category,
      childPids: childrenByParent.get(process.pid) ?? [],
      depth: depths.get(process.pid) ?? 0,
      command: processCommandLabel(process.name, process.command),
      electronMetric,
      updatePrevious: input.updatePrevious,
    });
    nextPrevious.set(identityKey, {
      process: processDelta.process,
      sampledAtMs: counterSampledAtMs,
    });
    processDeltas.push(processDelta);
  }
  const { processes: ordered, deltas: orderedDeltas } = orderProcessTree(
    processDeltas,
    childrenByParent,
    rootPids,
  );

  const counters =
    input.updatePrevious && input.accumulateCounters !== false
      ? applyLifecycleCounters({
          counters: input.counters,
          deltas: orderedDeltas,
          current: nextPrevious,
          previous: input.previous,
        })
      : input.counters;
  const backendProcesses: ResourceTelemetryProcess[] = [];
  const electronProcesses: ResourceTelemetryProcess[] = [];
  const monitorProcesses: ResourceTelemetryProcess[] = [];
  for (const process of ordered) {
    switch (categoryGroup(process.category)) {
      case "backend":
        backendProcesses.push(process);
        break;
      case "electron":
        electronProcesses.push(process);
        break;
      case "monitor":
        monitorProcesses.push(process);
        break;
    }
  }

  return {
    sampledAtMs,
    processes: ordered,
    previous: input.updatePrevious ? nextPrevious : input.previous,
    counters,
    groups: {
      backend: aggregate(backendProcesses, counters.backend),
      electron: aggregate(electronProcesses, counters.electron),
      monitor: aggregate(monitorProcesses, counters.monitor),
      allT3: aggregate(ordered, counters.allT3),
    },
    deltas: orderedDeltas,
  };
}
