import * as Schema from "effect/Schema";

import {
  NonBlankString,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { VcsListWorktreesInput, VcsWorktreeEntry } from "./git.ts";
import { HostPowerSnapshot } from "./background.ts";
import { DesktopUpdateChannelSchema, DesktopUpdateStateSchema } from "./ipc.ts";

export const RESOURCE_MONITOR_PROTOCOL_VERSION = 3 as const;

export const HostPressureLevel = Schema.Literals(["none", "elevated", "severe"]);
export type HostPressureLevel = typeof HostPressureLevel.Type;

export const HostPressureAgent = Schema.Struct({
  /** Null for a process several threads share, such as a Codex app-server. */
  threadId: Schema.NullOr(ThreadId),
  /** What launched it, such as `claude` or `codex`. */
  agent: TrimmedNonEmptyString,
  memoryBytes: NonNegativeInt,
  /** CPU cores in use, coarsely rounded; null until two samples exist. */
  cpuCores: Schema.NullOr(Schema.Number),
});
export type HostPressureAgent = typeof HostPressureAgent.Type;

export const HOST_PRESSURE_KINDS = ["memory", "disk", "cpu", "io"] as const;
export const HostPressureKind = Schema.Literals(HOST_PRESSURE_KINDS);
export type HostPressureKind = typeof HostPressureKind.Type;

/**
 * When each severe kind became severe, in server epoch milliseconds. A new time means a new
 * episode, so a client's "hide until it clears" ends when the problem does.
 */
export const HostPressureSevereSince = Schema.Struct({
  memory: Schema.optionalKey(NonNegativeInt),
  disk: Schema.optionalKey(NonNegativeInt),
  cpu: Schema.optionalKey(NonNegativeInt),
  io: Schema.optionalKey(NonNegativeInt),
});
export type HostPressureSevereSince = typeof HostPressureSevereSince.Type;

/** Whether work on the machine is stalling, by cause. Busy is not stalling. */
export const HostPressure = Schema.Struct({
  memory: HostPressureLevel,
  /** Runnable work waiting for a CPU. */
  cpu: HostPressureLevel,
  /** Work waiting on storage reads and writes. */
  io: HostPressureLevel,
  /** Free space where T3 keeps its data and worktrees. */
  disk: HostPressureLevel,
  /** Free bytes on the fullest of those volumes, coarsely rounded; null when unreadable. */
  diskFreeBytes: Schema.NullOr(NonNegativeInt),
  /** The largest agents by the resource under pressure; empty while memory and CPU are calm. */
  heaviestAgents: Schema.Array(HostPressureAgent),
  /** Null when macOS reports pressure but T3 is below the alert threshold or cannot be measured. */
  macOSMemory: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        since: NonNegativeInt,
        agentBytes: Schema.NullOr(NonNegativeInt),
      }),
    ),
  ),
  /** Older servers omit it. */
  severeSince: Schema.optionalKey(HostPressureSevereSince),
});
export type HostPressure = typeof HostPressure.Type;

export const CALM_HOST_PRESSURE: HostPressure = {
  memory: "none",
  cpu: "none",
  io: "none",
  disk: "none",
  diskFreeBytes: null,
  heaviestAgents: [],
};

const HOST_PRESSURE_RANK = { none: 0, elevated: 1, severe: 2 } as const;

export function worstHostPressureLevel(pressure: HostPressure): HostPressureLevel {
  return [pressure.memory, pressure.cpu, pressure.io, pressure.disk].reduce((worst, level) =>
    HOST_PRESSURE_RANK[level] > HOST_PRESSURE_RANK[worst] ? level : worst,
  );
}

/** Most actionable first: memory and disk failures end turns, overload only slows them. */
export function severeHostPressureKinds(pressure: HostPressure): ReadonlyArray<HostPressureKind> {
  return HOST_PRESSURE_KINDS.filter((kind) => pressure[kind] === "severe");
}

/** macOS only measures agent memory. Linux ranks by the higher pressure, memory on a tie. */
export function hostPressureRanking(
  pressure: Pick<HostPressure, "cpu" | "memory" | "macOSMemory">,
): "memory" | "cpu" {
  if (pressure.macOSMemory) return "memory";
  return HOST_PRESSURE_RANK[pressure.cpu] > HOST_PRESSURE_RANK[pressure.memory] ? "cpu" : "memory";
}

/** macOS warns before critical pressure can suspend the whole app. */
export function hostPressureWarningKinds(pressure: HostPressure): ReadonlyArray<HostPressureKind> {
  const severe = severeHostPressureKinds(pressure);
  if (pressure.macOSMemory === null) return severe.filter((kind) => kind !== "memory");
  return pressure.macOSMemory && pressure.memory === "elevated" ? ["memory", ...severe] : severe;
}

/** The thread's agent when it is among the heaviest during a warning. */
export function hostPressureCulprit(
  pressure: HostPressure | undefined,
  threadId: ThreadId,
): HostPressureAgent | null {
  if (
    pressure === undefined ||
    (!pressure.macOSMemory && pressure.memory !== "severe" && pressure.cpu !== "severe")
  ) {
    return null;
  }
  return pressure.heaviestAgents.find((agent) => agent.threadId === threadId) ?? null;
}

export const HostDiskSnapshot = Schema.Struct({
  /** Mount point or drive root, such as `/`, `/work`, `/Volumes/External`, or `C:\`. */
  mount: NonBlankString,
  /** Volume label when distinct from the mount path, such as `Samsung T7` or `Windows`. */
  label: Schema.optionalKey(TrimmedNonEmptyString),
  freeBytes: NonNegativeInt,
  totalBytes: NonNegativeInt,
  /** True when T3 Code keeps its data or worktrees on this volume. */
  isT3Storage: Schema.optionalKey(Schema.Boolean),
  /** A Windows drive mounted in WSL can also hold the distro's virtual disk. */
  isWslDrive: Schema.optionalKey(Schema.Boolean),
});
export type HostDiskSnapshot = typeof HostDiskSnapshot.Type;

/** A logical path for a size-only breakdown of this server's configured data directory. */
export const APP_STORAGE_PATH = "~/.t3";

export const HostStorageAnalyzeInput = Schema.Struct({
  /** Search the disk recursively by name. An empty query lists the largest files. */
  search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  offset: Schema.optionalKey(NonNegativeInt),
  mount: NonBlankString,
  path: Schema.optionalKey(NonBlankString),
});
export type HostStorageAnalyzeInput = typeof HostStorageAnalyzeInput.Type;

export const BuildArtifactProfile = Schema.Literals([
  "node",
  "flutter",
  "rust",
  "android",
  "aosp",
  "python",
]);
export type BuildArtifactProfile = typeof BuildArtifactProfile.Type;

export const HostBuildArtifactEntry = Schema.Struct({
  path: NonBlankString,
  name: NonBlankString,
  profile: BuildArtifactProfile,
  projectPath: NonBlankString,
  projectName: NonBlankString,
  sizeBytes: NonNegativeInt,
  /** Project directory modification time in Unix milliseconds. */
  lastModifiedAt: Schema.Number,
});
export type HostBuildArtifactEntry = typeof HostBuildArtifactEntry.Type;

const artifactPaths = Schema.Array(NonBlankString).check(Schema.isMaxLength(500));
export const HostScanBuildArtifactsInput = Schema.Struct({
  roots: Schema.optionalKey(artifactPaths),
  profiles: Schema.Array(BuildArtifactProfile).check(
    Schema.isMaxLength(BuildArtifactProfile.literals.length),
  ),
  maxDepth: Schema.optionalKey(NonNegativeInt),
});
export type HostScanBuildArtifactsInput = typeof HostScanBuildArtifactsInput.Type;

export const HostScanBuildArtifactsResult = Schema.Struct({
  entries: Schema.Array(HostBuildArtifactEntry),
  totalBytes: NonNegativeInt,
  scannedRoots: Schema.Array(NonBlankString),
  truncated: Schema.Boolean,
  skippedCount: NonNegativeInt,
});
export type HostScanBuildArtifactsResult = typeof HostScanBuildArtifactsResult.Type;

export const HostCleanBuildArtifactsInput = Schema.Struct({
  paths: artifactPaths,
  mode: Schema.optionalKey(Schema.Literals(["trash", "permanent"])),
});
export type HostCleanBuildArtifactsInput = typeof HostCleanBuildArtifactsInput.Type;

export const HostCleanBuildArtifactsResult = Schema.Struct({
  deletedPaths: Schema.Array(NonBlankString),
  reclaimedBytes: NonNegativeInt,
  failed: Schema.Array(Schema.Struct({ path: NonBlankString, error: Schema.String })),
});
export type HostCleanBuildArtifactsResult = typeof HostCleanBuildArtifactsResult.Type;

export const HostDevCacheCategory = Schema.Literals([
  "xcode",
  "simulators",
  "android",
  "flutter",
  "node",
  "languages",
  "ai-clis",
  "ai-tools",
  "docker",
]);
export type HostDevCacheCategory = typeof HostDevCacheCategory.Type;
export const HostDevCacheSafety = Schema.Literals(["regenerable", "review"]);
export type HostDevCacheSafety = typeof HostDevCacheSafety.Type;

export const HostDevCacheEntry = Schema.Struct({
  id: NonBlankString,
  category: HostDevCacheCategory,
  label: NonBlankString,
  detail: Schema.String,
  explanation: NonBlankString,
  path: Schema.NullOr(NonBlankString),
  sizeBytes: Schema.NullOr(NonNegativeInt),
  lastModifiedAt: Schema.NullOr(Schema.Number),
  lastUsedAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  unavailable: Schema.optionalKey(Schema.Boolean),
  safety: HostDevCacheSafety,
  actionKind: Schema.Literals([
    "file",
    "simctl-runtime",
    "simctl-device",
    "simctl-unavailable",
    "docker-prune",
  ]),
});
export type HostDevCacheEntry = typeof HostDevCacheEntry.Type;
export const HostScanDevCachesInput = Schema.Struct({
  category: Schema.optionalKey(HostDevCacheCategory),
});
export type HostScanDevCachesInput = typeof HostScanDevCachesInput.Type;
export const HostScanDevCachesResult = Schema.Struct({
  entries: Schema.Array(HostDevCacheEntry),
  partial: Schema.Boolean,
});
export type HostScanDevCachesResult = typeof HostScanDevCachesResult.Type;
export const HostCleanDevCachesInput = Schema.Struct({
  ids: Schema.Array(NonBlankString).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  mode: Schema.Literals(["trash", "permanent"]),
});
export type HostCleanDevCachesInput = typeof HostCleanDevCachesInput.Type;
export const HostCleanDevCachesResult = Schema.Struct({
  deletedIds: Schema.Array(NonBlankString),
  failed: Schema.Array(Schema.Struct({ id: NonBlankString, error: Schema.String })),
});
export type HostCleanDevCachesResult = typeof HostCleanDevCachesResult.Type;

export const HostStorageEntry = Schema.Struct({
  name: NonBlankString,
  path: NonBlankString,
  bytes: NonNegativeInt,
  directory: Schema.Boolean,
  /** Absent on protected entries. Rechecked against the current file before a change. */
  revision: Schema.NullOr(NonBlankString),
});
export type HostStorageEntry = typeof HostStorageEntry.Type;

export const HostStorageAnalysis = Schema.Struct({
  mount: NonBlankString,
  path: NonBlankString,
  parent: Schema.NullOr(NonBlankString),
  totalBytes: NonNegativeInt,
  indexId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  nextOffset: Schema.optionalKey(NonNegativeInt),
  entries: Schema.Array(HostStorageEntry),
  appData: Schema.optionalKey(
    Schema.Struct({
      database: NonNegativeInt,
      attachments: NonNegativeInt,
      logs: NonNegativeInt,
      caches: NonNegativeInt,
      other: NonNegativeInt,
    }),
  ),
  partial: Schema.Boolean,
});
export type HostStorageAnalysis = typeof HostStorageAnalysis.Type;

export const HostStorageMount = Schema.Struct({
  mount: NonBlankString.check(Schema.isMaxLength(4096)),
});
export const HostStorageStartInput = Schema.Struct({
  ...HostStorageMount.fields,
  allDisks: Schema.optionalKey(Schema.Boolean),
  profiles: HostScanBuildArtifactsInput.fields.profiles,
  disk: Schema.Boolean,
});
export type HostStorageStartInput = typeof HostStorageStartInput.Type;

export const HostStorageReport = Schema.Struct({
  startedAt: NonNegativeInt,
  completedAt: NonNegativeInt,
  folder: HostStorageAnalysis,
  profiles: HostStorageStartInput.fields.profiles,
  disk: Schema.Boolean,
  builds: Schema.NullOr(HostScanBuildArtifactsResult),
  dev: Schema.NullOr(HostScanDevCachesResult),
  appData: Schema.NullOr(HostStorageAnalysis),
  incomplete: Schema.Boolean,
  worktrees: Schema.Array(
    Schema.Struct({
      project: Schema.String,
      input: VcsListWorktreesInput,
      entry: VcsWorktreeEntry,
      mount: Schema.NullOr(NonBlankString),
      bytes: Schema.NullOr(NonNegativeInt),
      privateCheckout: Schema.Boolean,
    }),
  ).check(Schema.isMaxLength(500)),
});
export type HostStorageReport = typeof HostStorageReport.Type;

export const HostStorageProgress = Schema.Struct({
  mount: NonBlankString,
  entries: NonNegativeInt,
  bytes: NonNegativeInt,
});
export type HostStorageProgress = typeof HostStorageProgress.Type;

export const HostStorageAnalysisState = Schema.Struct({
  /** While counting entries the host sends only counters, keeping the previous report on disk. */
  progress: Schema.optionalKey(HostStorageProgress),
  startedAt: Schema.NullOr(NonNegativeInt),
  report: Schema.NullOr(HostStorageReport),
  error: Schema.NullOr(Schema.String),
});
export type HostStorageAnalysisState = typeof HostStorageAnalysisState.Type;

export const HostStorageManageInput = Schema.Struct({
  mount: NonBlankString,
  path: NonBlankString,
  revision: NonBlankString,
  action: Schema.Literals(["rename", "move", "trash"]),
  destination: Schema.optionalKey(NonBlankString),
});
export type HostStorageManageInput = typeof HostStorageManageInput.Type;

export class HostStorageError extends Schema.TaggedError<HostStorageError>()("HostStorageError", {
  message: Schema.String,
}) {}

export const HostGpuSnapshot = Schema.Struct({
  name: TrimmedNonEmptyString,
  utilization: Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  usedMemoryBytes: Schema.NullOr(NonNegativeInt),
  totalMemoryBytes: Schema.NullOr(NonNegativeInt),
  temperatureC: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  powerWatts: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  powerLimitWatts: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  clockCoreMhz: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  clockMemoryMhz: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  fanSpeedPercent: Schema.optionalKey(
    Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  ),
});
export type HostGpuSnapshot = typeof HostGpuSnapshot.Type;

export const HostNetworkSnapshot = Schema.Struct({
  iface: TrimmedNonEmptyString,
  rxBytesPerSec: NonNegativeInt,
  txBytesPerSec: NonNegativeInt,
  rxTotalBytes: NonNegativeInt,
  txTotalBytes: NonNegativeInt,
});
export type HostNetworkSnapshot = typeof HostNetworkSnapshot.Type;

export const HostDiskIoSnapshot = Schema.Struct({
  readBytesPerSec: NonNegativeInt,
  writeBytesPerSec: NonNegativeInt,
});
export type HostDiskIoSnapshot = typeof HostDiskIoSnapshot.Type;

export const HostProcessEntry = Schema.Struct({
  pid: NonNegativeInt,
  name: TrimmedNonEmptyString,
  user: Schema.optionalKey(TrimmedNonEmptyString),
  cpuPercent: Schema.Number,
  memoryBytes: NonNegativeInt,
  state: Schema.optionalKey(TrimmedNonEmptyString),
});
export type HostProcessEntry = typeof HostProcessEntry.Type;

export const HostResourcesSnapshot = Schema.Struct({
  sampledAt: NonNegativeInt,
  uptimeSeconds: Schema.optionalKey(NonNegativeInt),
  cpuModel: Schema.optionalKey(TrimmedNonEmptyString),
  gpus: Schema.optionalKey(Schema.Array(HostGpuSnapshot)),
  cpuUtilization: Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  cpuCount: NonNegativeInt,
  /** Per-logical-core utilization (0..1); populated on detailed live monitor reads. */
  cpuCores: Schema.optionalKey(
    Schema.Array(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  ),
  cpuFrequencyMhz: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  cpuTemperatureC: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  loadAverage: Schema.optionalKey(Schema.Tuple([Schema.Number, Schema.Number, Schema.Number])),
  availableMemoryBytes: NonNegativeInt,
  totalMemoryBytes: NonNegativeInt,
  memoryCachedBytes: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  swapUsedBytes: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  swapTotalBytes: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  /** Absent from older servers. */
  diskFreeBytes: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  diskTotalBytes: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  /** Mounted local storage volumes on the host; absent from older servers or when unreadable. */
  disks: Schema.optionalKey(Schema.Array(HostDiskSnapshot)),
  macFullDiskAccess: Schema.optionalKey(Schema.Boolean),
  diskIo: Schema.optionalKey(Schema.NullOr(HostDiskIoSnapshot)),
  network: Schema.optionalKey(Schema.Array(HostNetworkSnapshot)),
  processCount: Schema.optionalKey(NonNegativeInt),
  runningProcessCount: Schema.optionalKey(NonNegativeInt),
  topProcesses: Schema.optionalKey(Schema.Array(HostProcessEntry)),
});
export type HostResourcesSnapshot = typeof HostResourcesSnapshot.Type;

export const ResourceTelemetryIoSemantics = Schema.Literals([
  "storage",
  "logical",
  "all-io",
  "unavailable",
]);
export type ResourceTelemetryIoSemantics = typeof ResourceTelemetryIoSemantics.Type;

export const ResourceTelemetryProcessCategory = Schema.Literals([
  "server",
  "server-child",
  "provider-root",
  "terminal-root",
  "electron-main",
  "electron-renderer",
  "electron-gpu",
  "electron-utility",
  "resource-monitor",
  "unknown-t3",
]);
export type ResourceTelemetryProcessCategory = typeof ResourceTelemetryProcessCategory.Type;

export const ResourceTelemetrySourceStatus = Schema.Literals([
  "starting",
  "healthy",
  "degraded",
  "unavailable",
  "stopped",
]);
export type ResourceTelemetrySourceStatus = typeof ResourceTelemetrySourceStatus.Type;

export const ResourceTelemetryProcessIdentity = Schema.Struct({
  pid: PositiveInt,
  startTimeMs: NonNegativeInt,
});
export type ResourceTelemetryProcessIdentity = typeof ResourceTelemetryProcessIdentity.Type;

export const ResourceMonitorExternalProcess = Schema.Struct({
  pid: PositiveInt,
  startTimeMs: Schema.optionalKey(NonNegativeInt),
});
export type ResourceMonitorExternalProcess = typeof ResourceMonitorExternalProcess.Type;

export const ResourceMonitorCapabilities = Schema.Struct({
  cumulativeCpuTime: Schema.Boolean,
  currentCpuPercent: Schema.Boolean,
  residentMemory: Schema.Boolean,
  virtualMemory: Schema.Boolean,
  ioBytes: Schema.Boolean,
  processStartTime: Schema.Boolean,
  processTree: Schema.Boolean,
  processIdentities: Schema.optionalKey(Schema.Boolean),
  processFootprints: Schema.optionalKey(Schema.Boolean),
});
export type ResourceMonitorCapabilities = typeof ResourceMonitorCapabilities.Type;

export const ResourceMonitorProcessSample = Schema.Struct({
  pid: PositiveInt,
  ppid: NonNegativeInt,
  startTimeMs: NonNegativeInt,
  runTimeMs: NonNegativeInt,
  name: Schema.String,
  command: Schema.String,
  electronRole: Schema.optionalKey(Schema.Literals(["renderer", "gpu"])),
  status: Schema.String,
  cpuPercent: Schema.Number,
  cpuTimeMs: NonNegativeInt,
  residentBytes: NonNegativeInt,
  virtualBytes: NonNegativeInt,
  ioReadBytes: NonNegativeInt,
  ioWriteBytes: NonNegativeInt,
  ioSemantics: Schema.Literals(["storage", "all-io"]),
});
export type ResourceMonitorProcessSample = typeof ResourceMonitorProcessSample.Type;

export const ResourceMonitorConfigureCommand = Schema.Struct({
  version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
  type: Schema.Literal("configure"),
  rootPid: PositiveInt,
  sampleIntervalMs: NonNegativeInt,
  externalProcesses: Schema.Array(ResourceMonitorExternalProcess),
});
export type ResourceMonitorConfigureCommand = typeof ResourceMonitorConfigureCommand.Type;

export const ResourceMonitorSetExternalProcessesCommand = Schema.Struct({
  version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
  type: Schema.Literal("setExternalProcesses"),
  processes: Schema.Array(ResourceMonitorExternalProcess),
});
export type ResourceMonitorSetExternalProcessesCommand =
  typeof ResourceMonitorSetExternalProcessesCommand.Type;

export const ResourceMonitorSampleNowCommand = Schema.Struct({
  version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
  type: Schema.Literal("sampleNow"),
  requestId: TrimmedNonEmptyString,
});
export type ResourceMonitorSampleNowCommand = typeof ResourceMonitorSampleNowCommand.Type;

export const ResourceMonitorProcessTableCommand = Schema.Struct({
  version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
  type: Schema.Literal("processTable"),
  identities: Schema.optionalKey(Schema.Boolean),
  footprints: Schema.optionalKey(Schema.Boolean),
  requestId: TrimmedNonEmptyString,
});
export type ResourceMonitorProcessTableCommand = typeof ResourceMonitorProcessTableCommand.Type;

export const ResourceMonitorSetSampleIntervalCommand = Schema.Struct({
  version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
  type: Schema.Literal("setSampleInterval"),
  sampleIntervalMs: NonNegativeInt,
});
export type ResourceMonitorSetSampleIntervalCommand =
  typeof ResourceMonitorSetSampleIntervalCommand.Type;

export const ResourceMonitorSetStreamingCommand = Schema.Struct({
  version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
  type: Schema.Literal("setStreaming"),
  enabled: Schema.Boolean,
});
export type ResourceMonitorSetStreamingCommand = typeof ResourceMonitorSetStreamingCommand.Type;

export const ResourceMonitorReadHistoryCommand = Schema.Struct({
  version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
  type: Schema.Literal("readHistory"),
  requestId: TrimmedNonEmptyString,
  windowMs: NonNegativeInt,
});
export type ResourceMonitorReadHistoryCommand = typeof ResourceMonitorReadHistoryCommand.Type;

export const ResourceMonitorMemoryPressureCommand = Schema.Struct({
  version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
  type: Schema.Literal("memoryPressure"),
  requestId: TrimmedNonEmptyString,
});
export type ResourceMonitorMemoryPressureCommand = typeof ResourceMonitorMemoryPressureCommand.Type;

export const ResourceMonitorShutdownCommand = Schema.Struct({
  version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
  type: Schema.Literal("shutdown"),
});
export type ResourceMonitorShutdownCommand = typeof ResourceMonitorShutdownCommand.Type;

export const ResourceMonitorCommand = Schema.Union([
  ResourceMonitorConfigureCommand,
  ResourceMonitorSetExternalProcessesCommand,
  ResourceMonitorSetSampleIntervalCommand,
  ResourceMonitorSetStreamingCommand,
  ResourceMonitorSampleNowCommand,
  ResourceMonitorProcessTableCommand,
  ResourceMonitorReadHistoryCommand,
  ResourceMonitorMemoryPressureCommand,
  ResourceMonitorShutdownCommand,
]);
export type ResourceMonitorCommand = typeof ResourceMonitorCommand.Type;

export const ResourceMonitorHelloEvent = Schema.Struct({
  version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
  type: Schema.Literal("hello"),
  sidecarVersion: TrimmedNonEmptyString,
  sidecarPid: PositiveInt,
  platform: TrimmedNonEmptyString,
  arch: TrimmedNonEmptyString,
  capabilities: ResourceMonitorCapabilities,
});
export type ResourceMonitorHelloEvent = typeof ResourceMonitorHelloEvent.Type;

export const ResourceMonitorSnapshotEvent = Schema.Struct({
  version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
  type: Schema.Literal("snapshot"),
  sequence: NonNegativeInt,
  sampledAtUnixMs: NonNegativeInt,
  collectionDurationMicros: NonNegativeInt,
  scannedProcessCount: NonNegativeInt,
  retainedProcessCount: NonNegativeInt,
  inaccessibleProcessCount: NonNegativeInt,
  requestId: Schema.optionalKey(TrimmedNonEmptyString),
  externalProcesses: Schema.optionalKey(Schema.Array(ResourceMonitorExternalProcess)),
  processes: Schema.Array(ResourceMonitorProcessSample),
});
export type ResourceMonitorSnapshotEvent = typeof ResourceMonitorSnapshotEvent.Type;

export const ResourceMonitorProcessTableEntry = Schema.Struct({
  pgid: Schema.optionalKey(NonNegativeInt),
  startTimeMicros: Schema.optionalKey(NonNegativeInt),
  footprintBytes: Schema.optionalKey(NonNegativeInt),
  pid: PositiveInt,
  ppid: NonNegativeInt,
  name: Schema.String,
});
export type ResourceMonitorProcessTableEntry = typeof ResourceMonitorProcessTableEntry.Type;

export const ResourceMonitorProcessTableEvent = Schema.Struct({
  version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
  type: Schema.Literal("processTable"),
  requestId: TrimmedNonEmptyString,
  processes: Schema.Array(ResourceMonitorProcessTableEntry),
});
export type ResourceMonitorProcessTableEvent = typeof ResourceMonitorProcessTableEvent.Type;

export const ResourceMonitorHistoryChunkEvent = Schema.Struct({
  version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
  type: Schema.Literal("historyChunk"),
  requestId: TrimmedNonEmptyString,
  done: Schema.Boolean,
  snapshots: Schema.Array(ResourceMonitorSnapshotEvent),
});
export type ResourceMonitorHistoryChunkEvent = typeof ResourceMonitorHistoryChunkEvent.Type;

export const ResourceMonitorMemoryPressureEvent = Schema.Struct({
  version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
  type: Schema.Literal("memoryPressure"),
  requestId: TrimmedNonEmptyString,
  /** macOS `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical. */
  level: Schema.NullOr(PositiveInt),
});
export type ResourceMonitorMemoryPressureEvent = typeof ResourceMonitorMemoryPressureEvent.Type;

export const ResourceMonitorErrorEvent = Schema.Struct({
  version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
  type: Schema.Literal("error"),
  code: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
  recoverable: Schema.Boolean,
});
export type ResourceMonitorErrorEvent = typeof ResourceMonitorErrorEvent.Type;

export const ResourceMonitorEvent = Schema.Union([
  ResourceMonitorHelloEvent,
  ResourceMonitorSnapshotEvent,
  ResourceMonitorProcessTableEvent,
  ResourceMonitorHistoryChunkEvent,
  ResourceMonitorMemoryPressureEvent,
  ResourceMonitorErrorEvent,
]);
export type ResourceMonitorEvent = typeof ResourceMonitorEvent.Type;

export const DesktopElectronProcessType = Schema.Literals([
  "Browser",
  "Tab",
  "Utility",
  "Zygote",
  "Sandbox helper",
  "GPU",
  "Pepper Plugin",
  "Pepper Plugin Broker",
  "Unknown",
]);
export type DesktopElectronProcessType = typeof DesktopElectronProcessType.Type;

export const DesktopElectronProcessMetric = Schema.Struct({
  pid: PositiveInt,
  creationTimeMs: NonNegativeInt,
  type: DesktopElectronProcessType,
  name: Schema.optionalKey(Schema.String),
  serviceName: Schema.optionalKey(Schema.String),
  cpuPercent: Schema.Number,
  cumulativeCpuSeconds: Schema.optionalKey(Schema.Number),
  idleWakeupsPerSecond: Schema.Number,
  workingSetBytes: NonNegativeInt,
  peakWorkingSetBytes: NonNegativeInt,
});
export type DesktopElectronProcessMetric = typeof DesktopElectronProcessMetric.Type;

const DesktopHostPowerSnapshot = Schema.Struct({
  ...HostPowerSnapshot.fields,
  updatedAt: Schema.DateTimeUtcFromString,
});

export const DesktopHostTelemetrySnapshot = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("desktopTelemetry"),
  sequence: NonNegativeInt,
  sampledAtUnixMs: NonNegativeInt,
  electronPid: PositiveInt,
  power: DesktopHostPowerSnapshot,
  speedLimitPercent: Schema.OptionFromNullOr(Schema.Number),
  electronProcesses: Schema.Array(DesktopElectronProcessMetric),
});
export type DesktopHostTelemetrySnapshot = typeof DesktopHostTelemetrySnapshot.Type;

export const DesktopHostTelemetryHello = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("desktopTelemetryHello"),
  electronPid: PositiveInt,
});
export type DesktopHostTelemetryHello = typeof DesktopHostTelemetryHello.Type;

export const DesktopUpdateRemoteOutcome = Schema.Literals([
  "ready-to-install",
  "up-to-date",
  "failed",
]);
export type DesktopUpdateRemoteOutcome = typeof DesktopUpdateRemoteOutcome.Type;

export const DesktopUpdateStatusReport = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("desktopUpdateStatus"),
  requestId: Schema.optionalKey(TrimmedNonEmptyString),
  preparedRequestId: Schema.optionalKey(TrimmedNonEmptyString),
  outcome: Schema.optionalKey(DesktopUpdateRemoteOutcome),
  reason: Schema.optionalKey(TrimmedNonEmptyString),
  state: DesktopUpdateStateSchema,
});
export type DesktopUpdateStatusReport = typeof DesktopUpdateStatusReport.Type;

export const ShellEnvironmentPatch = Schema.Struct({
  PATH: Schema.optionalKey(Schema.NullOr(Schema.String)),
  ANDROID_HOME: Schema.optionalKey(Schema.NullOr(Schema.String)),
  ANDROID_SDK_ROOT: Schema.optionalKey(Schema.NullOr(Schema.String)),
  DBUS_SESSION_BUS_ADDRESS: Schema.optionalKey(Schema.NullOr(Schema.String)),
  DISPLAY: Schema.optionalKey(Schema.NullOr(Schema.String)),
  LANG: Schema.optionalKey(Schema.NullOr(Schema.String)),
  LC_ALL: Schema.optionalKey(Schema.NullOr(Schema.String)),
  LC_CTYPE: Schema.optionalKey(Schema.NullOr(Schema.String)),
  SSH_AUTH_SOCK: Schema.optionalKey(Schema.NullOr(Schema.String)),
  HOMEBREW_PREFIX: Schema.optionalKey(Schema.NullOr(Schema.String)),
  HOMEBREW_CELLAR: Schema.optionalKey(Schema.NullOr(Schema.String)),
  HOMEBREW_REPOSITORY: Schema.optionalKey(Schema.NullOr(Schema.String)),
  XDG_CONFIG_HOME: Schema.optionalKey(Schema.NullOr(Schema.String)),
  XDG_CURRENT_DESKTOP: Schema.optionalKey(Schema.NullOr(Schema.String)),
  XDG_DATA_HOME: Schema.optionalKey(Schema.NullOr(Schema.String)),
  XDG_RUNTIME_DIR: Schema.optionalKey(Schema.NullOr(Schema.String)),
  XDG_SESSION_DESKTOP: Schema.optionalKey(Schema.NullOr(Schema.String)),
  XDG_SESSION_TYPE: Schema.optionalKey(Schema.NullOr(Schema.String)),
  WAYLAND_DISPLAY: Schema.optionalKey(Schema.NullOr(Schema.String)),
  SSL_CERT_FILE: Schema.optionalKey(Schema.NullOr(Schema.String)),
  SSL_CERT_DIR: Schema.optionalKey(Schema.NullOr(Schema.String)),
  NODE_EXTRA_CA_CERTS: Schema.optionalKey(Schema.NullOr(Schema.String)),
  T3CODE_TELEMETRY_ENABLED: Schema.optionalKey(Schema.NullOr(Schema.String)),
  T3CODE_TELEMETRY_TIER: Schema.optionalKey(Schema.NullOr(Schema.String)),
  DO_NOT_TRACK: Schema.optionalKey(Schema.NullOr(Schema.String)),
  T3CODE_FEATURE_FLAGS: Schema.optionalKey(Schema.NullOr(Schema.String)),
  T3CODE_RELEASE_BASE_URL: Schema.optionalKey(Schema.NullOr(Schema.String)),
  __MISE_DIFF: Schema.optionalKey(Schema.NullOr(Schema.String)),
  JAVA_HOME: Schema.optionalKey(Schema.NullOr(Schema.String)),
  PNPM_HOME: Schema.optionalKey(Schema.NullOr(Schema.String)),
  AZURE_CONFIG_DIR: Schema.optionalKey(Schema.NullOr(Schema.String)),
  GH_CONFIG_DIR: Schema.optionalKey(Schema.NullOr(Schema.String)),
  GLAB_CONFIG_DIR: Schema.optionalKey(Schema.NullOr(Schema.String)),
  FNM_DIR: Schema.optionalKey(Schema.NullOr(Schema.String)),
  FNM_MULTISHELL_PATH: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type ShellEnvironmentPatch = typeof ShellEnvironmentPatch.Type;

export const DesktopShellEnvironmentSnapshot = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("shellEnvironment"),
  /** A login shell answered with a PATH. It can be a fallback shell, not the user's own. */
  discovered: Schema.Boolean,
  /** The user's own login shell answered, so this environment holds its telemetry opt-outs. */
  profileKnown: Schema.optionalKey(Schema.Boolean),
  platform: Schema.String,
  environment: ShellEnvironmentPatch,
});
export type DesktopShellEnvironmentSnapshot = typeof DesktopShellEnvironmentSnapshot.Type;

/** Why Electron reports that the main window's renderer process is gone. */
export const DESKTOP_RENDERER_GONE_REASONS = [
  "abnormal-exit",
  "killed",
  "crashed",
  "oom",
  "launch-failed",
  "integrity-failure",
  "memory-eviction",
] as const;

/** The main window's renderer process died. It carries the reason only. */
export const DesktopRendererGoneReport = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("desktopRendererGone"),
  reason: Schema.Literals(DESKTOP_RENDERER_GONE_REASONS),
});
export type DesktopRendererGoneReport = typeof DesktopRendererGoneReport.Type;

export const DesktopHostTelemetryMessage = Schema.Union([
  DesktopHostTelemetryHello,
  DesktopShellEnvironmentSnapshot,
  DesktopHostTelemetrySnapshot,
  DesktopUpdateStatusReport,
  DesktopRendererGoneReport,
]);
export type DesktopHostTelemetryMessage = typeof DesktopHostTelemetryMessage.Type;

export const DesktopTelemetrySetDiagnosticsDemand = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("setDiagnosticsDemand"),
  enabled: Schema.Boolean,
});
export type DesktopTelemetrySetDiagnosticsDemand = typeof DesktopTelemetrySetDiagnosticsDemand.Type;

export const DesktopTelemetrySetHostPowerIntervals = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("setHostPowerIntervals"),
  activeIntervalMs: PositiveInt,
  idleIntervalMs: PositiveInt,
});
export type DesktopTelemetrySetHostPowerIntervals =
  typeof DesktopTelemetrySetHostPowerIntervals.Type;

/** Runs check/download/quit-and-install without local confirmation; the remote RPC click supplies consent. */
export const DesktopTelemetryRequestDesktopUpdate = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("requestDesktopUpdate"),
  requestId: TrimmedNonEmptyString,
  /** A track switch: move to this channel first, and install only `targetVersion`. */
  channel: Schema.optionalKey(DesktopUpdateChannelSchema),
  targetVersion: Schema.optionalKey(TrimmedNonEmptyString),
});
export type DesktopTelemetryRequestDesktopUpdate = typeof DesktopTelemetryRequestDesktopUpdate.Type;

export const DesktopTelemetryCommitDesktopUpdate = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("commitDesktopUpdate"),
  requestId: TrimmedNonEmptyString,
});
export type DesktopTelemetryCommitDesktopUpdate = typeof DesktopTelemetryCommitDesktopUpdate.Type;

export const DesktopTelemetryCancelDesktopUpdate = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("cancelDesktopUpdate"),
  requestId: TrimmedNonEmptyString,
});
export type DesktopTelemetryCancelDesktopUpdate = typeof DesktopTelemetryCancelDesktopUpdate.Type;

/** The server accepts requests; the desktop treats this as backend readiness. */
export const DesktopTelemetryServerReady = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("serverReady"),
});
export type DesktopTelemetryServerReady = typeof DesktopTelemetryServerReady.Type;

/** Selects the file in the running Explorer; `explorer.exe /select` leaves a process behind per reveal. */
export const DesktopTelemetryRevealItemInFolder = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("revealItemInFolder"),
  path: Schema.NonEmptyString,
});

export const DesktopTelemetryControlMessage = Schema.Union([
  DesktopTelemetryServerReady,
  DesktopTelemetryRevealItemInFolder,
  DesktopTelemetrySetDiagnosticsDemand,
  DesktopTelemetrySetHostPowerIntervals,
  DesktopTelemetryRequestDesktopUpdate,
  DesktopTelemetryCommitDesktopUpdate,
  DesktopTelemetryCancelDesktopUpdate,
]);
export type DesktopTelemetryControlMessage = typeof DesktopTelemetryControlMessage.Type;

export const ResourceTelemetryProcess = Schema.Struct({
  identity: ResourceTelemetryProcessIdentity,
  ppid: NonNegativeInt,
  childPids: Schema.Array(PositiveInt),
  depth: NonNegativeInt,
  name: Schema.String,
  command: Schema.String,
  status: Schema.String,
  category: ResourceTelemetryProcessCategory,
  electronType: Schema.optionalKey(DesktopElectronProcessType),
  electronServiceName: Schema.optionalKey(Schema.String),
  cpuPercent: Schema.Number,
  cpuTimeMs: NonNegativeInt,
  residentBytes: NonNegativeInt,
  peakResidentBytes: NonNegativeInt,
  virtualBytes: NonNegativeInt,
  ioReadBytes: NonNegativeInt,
  ioWriteBytes: NonNegativeInt,
  ioReadBytesPerSecond: Schema.Number,
  ioWriteBytesPerSecond: Schema.Number,
  ioSemantics: ResourceTelemetryIoSemantics,
  idleWakeupsPerSecond: Schema.optionalKey(Schema.Number),
  runTimeMs: NonNegativeInt,
  firstSeenAt: Schema.DateTimeUtc,
  lastSeenAt: Schema.DateTimeUtc,
});
export type ResourceTelemetryProcess = typeof ResourceTelemetryProcess.Type;

export const ResourceTelemetryAggregate = Schema.Struct({
  processCount: NonNegativeInt,
  currentCpuPercent: Schema.Number,
  cpuTimeMs: NonNegativeInt,
  currentRssBytes: NonNegativeInt,
  peakRssBytes: NonNegativeInt,
  ioReadBytes: NonNegativeInt,
  ioWriteBytes: NonNegativeInt,
  ioReadBytesPerSecond: Schema.Number,
  ioWriteBytesPerSecond: Schema.Number,
  processStarts: NonNegativeInt,
  processExits: NonNegativeInt,
});
export type ResourceTelemetryAggregate = typeof ResourceTelemetryAggregate.Type;

export const ResourceTelemetryGroups = Schema.Struct({
  backend: ResourceTelemetryAggregate,
  electron: ResourceTelemetryAggregate,
  monitor: ResourceTelemetryAggregate,
  allT3: ResourceTelemetryAggregate,
});
export type ResourceTelemetryGroups = typeof ResourceTelemetryGroups.Type;

export const ResourceTelemetrySourceHealth = Schema.Struct({
  status: ResourceTelemetrySourceStatus,
  lastSampleAt: Schema.Option(Schema.DateTimeUtc),
  lastError: Schema.Option(TrimmedNonEmptyString),
});
export type ResourceTelemetrySourceHealth = typeof ResourceTelemetrySourceHealth.Type;

export const ResourceTelemetryHealth = Schema.Struct({
  native: ResourceTelemetrySourceHealth,
  desktop: ResourceTelemetrySourceHealth,
  sidecarVersion: Schema.Option(TrimmedNonEmptyString),
  sidecarPid: Schema.Option(PositiveInt),
  restartCount: NonNegativeInt,
  collectionDurationMicros: NonNegativeInt,
  scannedProcessCount: NonNegativeInt,
  retainedProcessCount: NonNegativeInt,
  inaccessibleProcessCount: NonNegativeInt,
});
export type ResourceTelemetryHealth = typeof ResourceTelemetryHealth.Type;

export const ResourceAttributionEntry = Schema.Struct({
  component: TrimmedNonEmptyString,
  operation: TrimmedNonEmptyString,
  logicalReadBytes: NonNegativeInt,
  logicalWriteBytes: NonNegativeInt,
  count: NonNegativeInt,
  durationMs: NonNegativeInt,
});
export type ResourceAttributionEntry = typeof ResourceAttributionEntry.Type;

export const ResourceAttributionSnapshot = Schema.Struct({
  readAt: Schema.DateTimeUtc,
  entries: Schema.Array(ResourceAttributionEntry),
});
export type ResourceAttributionSnapshot = typeof ResourceAttributionSnapshot.Type;

export const ResourceTelemetrySnapshot = Schema.Struct({
  readAt: Schema.DateTimeUtc,
  sampleIntervalMs: NonNegativeInt,
  processes: Schema.Array(ResourceTelemetryProcess),
  groups: ResourceTelemetryGroups,
  power: HostPowerSnapshot,
  speedLimitPercent: Schema.Option(Schema.Number),
  attribution: ResourceAttributionSnapshot,
  health: ResourceTelemetryHealth,
});
export type ResourceTelemetrySnapshot = typeof ResourceTelemetrySnapshot.Type;

export const ResourceTelemetryHistoryInput = Schema.Struct({
  windowMs: NonNegativeInt,
  bucketMs: NonNegativeInt,
  /** Epoch milliseconds cursor; when set inside the window, returns only buckets covering and after it. */
  sinceTimestamp: Schema.optional(NonNegativeInt),
});
export type ResourceTelemetryHistoryInput = typeof ResourceTelemetryHistoryInput.Type;

export const ResourceTelemetryHistoryBucket = Schema.Struct({
  startedAt: Schema.DateTimeUtc,
  endedAt: Schema.DateTimeUtc,
  avgCpuPercent: Schema.Number,
  maxCpuPercent: Schema.Number,
  maxRssBytes: NonNegativeInt,
  ioReadBytes: NonNegativeInt,
  ioWriteBytes: NonNegativeInt,
  maxProcessCount: NonNegativeInt,
});
export type ResourceTelemetryHistoryBucket = typeof ResourceTelemetryHistoryBucket.Type;

export const ResourceTelemetryProcessSummary = Schema.Struct({
  identity: ResourceTelemetryProcessIdentity,
  ppid: NonNegativeInt,
  depth: NonNegativeInt,
  name: Schema.String,
  command: Schema.String,
  category: ResourceTelemetryProcessCategory,
  firstSeenAt: Schema.DateTimeUtc,
  lastSeenAt: Schema.DateTimeUtc,
  currentCpuPercent: Schema.Number,
  avgCpuPercent: Schema.Number,
  maxCpuPercent: Schema.Number,
  cpuTimeMs: NonNegativeInt,
  currentRssBytes: NonNegativeInt,
  peakRssBytes: NonNegativeInt,
  ioReadBytes: NonNegativeInt,
  ioWriteBytes: NonNegativeInt,
  ioSemantics: ResourceTelemetryIoSemantics,
  sampleCount: NonNegativeInt,
});
export type ResourceTelemetryProcessSummary = typeof ResourceTelemetryProcessSummary.Type;

export const ResourceTelemetryHistory = Schema.Struct({
  readAt: Schema.DateTimeUtc,
  windowMs: NonNegativeInt,
  bucketMs: NonNegativeInt,
  sampleIntervalMs: NonNegativeInt,
  retainedSampleCount: NonNegativeInt,
  buckets: Schema.Array(ResourceTelemetryHistoryBucket),
  topProcesses: Schema.Array(ResourceTelemetryProcessSummary),
  health: ResourceTelemetryHealth,
  /** True when `buckets` contains only the recomputed leading boundary and incremental tail for `sinceTimestamp`. */
  incremental: Schema.optional(Schema.Boolean),
});
export type ResourceTelemetryHistory = typeof ResourceTelemetryHistory.Type;

export const ResourceTelemetryRetryResult = Schema.Struct({
  accepted: Schema.Boolean,
  snapshot: ResourceTelemetrySnapshot,
});
export type ResourceTelemetryRetryResult = typeof ResourceTelemetryRetryResult.Type;
