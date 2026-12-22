import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

import {
  NonBlankString,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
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
  /** True when mncode keeps its data or worktrees on this volume. */
  isT3Storage: Schema.optionalKey(Schema.Boolean),
  /** A Windows drive mounted in WSL can also hold the distro's virtual disk. */
  isWslDrive: Schema.optionalKey(Schema.Boolean),
});
export type HostDiskSnapshot = typeof HostDiskSnapshot.Type;

export const HostResourcesSnapshot = Schema.Struct({
  sampledAt: NonNegativeInt,
  cpuUtilization: Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  cpuCount: NonNegativeInt,
  availableMemoryBytes: NonNegativeInt,
  totalMemoryBytes: NonNegativeInt,
  /** Absent from older servers. */
  diskFreeBytes: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  diskTotalBytes: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  /** Mounted local storage volumes on the host; absent from older servers or when unreadable. */
  disks: Schema.optionalKey(Schema.Array(HostDiskSnapshot)),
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
  /** Opt into lossless columnar delta encoding (`bucketColumns`) for `buckets`. */
  compactBuckets: Schema.optionalKey(Schema.Boolean),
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

const ResourceTelemetryHistoryBase = Schema.Struct({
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
  compactBuckets: Schema.optionalKey(Schema.Literal(true)),
});

const ParsedTelemetryJson = Schema.declare((_: unknown): _ is unknown => true, {
  toCodecJson: () => undefined,
});

const isJsonRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const canonicalIsoMs = (value: unknown): number | undefined => {
  if (typeof value !== "string") return undefined;
  const parsed = DateTime.make(value);
  if (parsed._tag !== "Some") return undefined;
  return DateTime.formatIso(parsed.value) === value
    ? DateTime.toEpochMillis(parsed.value)
    : undefined;
};

const encodeProcessColumns = (processes: unknown): Record<string, unknown> | undefined => {
  if (!Array.isArray(processes) || processes.length === 0) return undefined;
  const pid: Array<unknown> = [];
  const startTimeMs: Array<unknown> = [];
  const ppid: Array<unknown> = [];
  const depth: Array<unknown> = [];
  const name: Array<unknown> = [];
  const command: Array<unknown> = [];
  const category: Array<unknown> = [];
  const firstSeenAtMs: Array<number> = [];
  const lastSeenDeltaMs: Array<number> = [];
  const currentCpuPercent: Array<unknown> = [];
  const avgCpuPercent: Array<unknown> = [];
  const maxCpuPercent: Array<unknown> = [];
  const cpuTimeMs: Array<unknown> = [];
  const currentRssBytes: Array<unknown> = [];
  const peakRssBytes: Array<unknown> = [];
  const ioReadBytes: Array<unknown> = [];
  const ioWriteBytes: Array<unknown> = [];
  const ioSemantics: Array<unknown> = [];
  const sampleCount: Array<unknown> = [];
  let prevFirstMs = 0;
  for (let i = 0; i < processes.length; i++) {
    const proc = processes[i];
    if (!isJsonRecord(proc) || !isJsonRecord(proc.identity)) return undefined;
    const first = canonicalIsoMs(proc.firstSeenAt);
    const last = canonicalIsoMs(proc.lastSeenAt);
    if (
      first === undefined ||
      last === undefined ||
      !Number.isSafeInteger(first) ||
      !Number.isSafeInteger(last - first) ||
      (i > 0 && !Number.isSafeInteger(first - prevFirstMs))
    ) {
      return undefined;
    }
    pid.push(proc.identity.pid);
    startTimeMs.push(proc.identity.startTimeMs);
    ppid.push(proc.ppid);
    depth.push(proc.depth);
    name.push(proc.name);
    command.push(proc.command);
    category.push(proc.category);
    firstSeenAtMs.push(i === 0 ? first : first - prevFirstMs);
    lastSeenDeltaMs.push(last - first);
    prevFirstMs = first;
    currentCpuPercent.push(proc.currentCpuPercent);
    avgCpuPercent.push(proc.avgCpuPercent);
    maxCpuPercent.push(proc.maxCpuPercent);
    cpuTimeMs.push(proc.cpuTimeMs);
    currentRssBytes.push(proc.currentRssBytes);
    peakRssBytes.push(proc.peakRssBytes);
    ioReadBytes.push(proc.ioReadBytes);
    ioWriteBytes.push(proc.ioWriteBytes);
    ioSemantics.push(proc.ioSemantics);
    sampleCount.push(proc.sampleCount);
  }
  return {
    pid,
    startTimeMs,
    ppid,
    depth,
    name,
    command,
    category,
    firstSeenAtMs,
    lastSeenDeltaMs,
    currentCpuPercent,
    avgCpuPercent,
    maxCpuPercent,
    cpuTimeMs,
    currentRssBytes,
    peakRssBytes,
    ioReadBytes,
    ioWriteBytes,
    ioSemantics,
    sampleCount,
  };
};

const decodeProcessColumns = (
  cols: Record<string, unknown>,
): Array<Record<string, unknown>> | undefined => {
  const keys = [
    "pid",
    "startTimeMs",
    "ppid",
    "depth",
    "name",
    "command",
    "category",
    "firstSeenAtMs",
    "lastSeenDeltaMs",
    "currentCpuPercent",
    "avgCpuPercent",
    "maxCpuPercent",
    "cpuTimeMs",
    "currentRssBytes",
    "peakRssBytes",
    "ioReadBytes",
    "ioWriteBytes",
    "ioSemantics",
    "sampleCount",
  ] as const;
  for (const key of keys) {
    if (!Array.isArray(cols[key])) return undefined;
  }
  const len = (cols.pid as Array<unknown>).length;
  const processes: Array<Record<string, unknown>> = [];
  let cursorMs = 0;
  for (let i = 0; i < len; i++) {
    const first = Number((cols.firstSeenAtMs as Array<unknown>)[i]);
    const dur = Number((cols.lastSeenDeltaMs as Array<unknown>)[i]);
    cursorMs = i === 0 ? first : cursorMs + first;
    processes.push({
      identity: {
        pid: (cols.pid as Array<unknown>)[i],
        startTimeMs: (cols.startTimeMs as Array<unknown>)[i],
      },
      ppid: (cols.ppid as Array<unknown>)[i],
      depth: (cols.depth as Array<unknown>)[i],
      name: (cols.name as Array<unknown>)[i],
      command: (cols.command as Array<unknown>)[i],
      category: (cols.category as Array<unknown>)[i],
      firstSeenAt: DateTime.formatIso(DateTime.makeUnsafe(cursorMs)),
      lastSeenAt: DateTime.formatIso(DateTime.makeUnsafe(cursorMs + dur)),
      currentCpuPercent: (cols.currentCpuPercent as Array<unknown>)[i],
      avgCpuPercent: (cols.avgCpuPercent as Array<unknown>)[i],
      maxCpuPercent: (cols.maxCpuPercent as Array<unknown>)[i],
      cpuTimeMs: (cols.cpuTimeMs as Array<unknown>)[i],
      currentRssBytes: (cols.currentRssBytes as Array<unknown>)[i],
      peakRssBytes: (cols.peakRssBytes as Array<unknown>)[i],
      ioReadBytes: (cols.ioReadBytes as Array<unknown>)[i],
      ioWriteBytes: (cols.ioWriteBytes as Array<unknown>)[i],
      ioSemantics: (cols.ioSemantics as Array<unknown>)[i],
      sampleCount: (cols.sampleCount as Array<unknown>)[i],
    });
  }
  return processes;
};

const withCompactTelemetryBuckets = <S extends Schema.Top>(schema: S) => {
  const codec = Schema.toCodecJson(schema);
  type Encoded = typeof codec.Encoded;
  return ParsedTelemetryJson.pipe(
    Schema.decodeTo(codec, {
      decode: SchemaGetter.transform((raw: unknown): Encoded => {
        if (!isJsonRecord(raw)) return raw as Encoded;
        let next: Record<string, unknown> = raw;
        if (isJsonRecord(raw.bucketColumns)) {
          const cols = raw.bucketColumns;
          const startedAtMs = cols.startedAtMs;
          const durationMs = cols.durationMs;
          const avgCpuPercent = cols.avgCpuPercent;
          const maxCpuPercent = cols.maxCpuPercent;
          const maxRssBytes = cols.maxRssBytes;
          const ioReadBytes = cols.ioReadBytes;
          const ioWriteBytes = cols.ioWriteBytes;
          const maxProcessCount = cols.maxProcessCount;
          if (
            Array.isArray(startedAtMs) &&
            Array.isArray(durationMs) &&
            Array.isArray(avgCpuPercent) &&
            Array.isArray(maxCpuPercent) &&
            Array.isArray(maxRssBytes) &&
            Array.isArray(ioReadBytes) &&
            Array.isArray(ioWriteBytes) &&
            Array.isArray(maxProcessCount)
          ) {
            const buckets: Array<Record<string, unknown>> = [];
            let cursorMs = 0;
            for (let i = 0; i < startedAtMs.length; i++) {
              const delta = Number(startedAtMs[i]);
              const dur = Number(durationMs[i]);
              cursorMs = i === 0 ? delta : cursorMs + delta;
              buckets.push({
                startedAt: DateTime.formatIso(DateTime.makeUnsafe(cursorMs)),
                endedAt: DateTime.formatIso(DateTime.makeUnsafe(cursorMs + dur)),
                avgCpuPercent: avgCpuPercent[i],
                maxCpuPercent: maxCpuPercent[i],
                maxRssBytes: maxRssBytes[i],
                ioReadBytes: ioReadBytes[i],
                ioWriteBytes: ioWriteBytes[i],
                maxProcessCount: maxProcessCount[i],
              });
            }
            const { bucketColumns: _bucketColumns, ...rest } = next;
            next = { ...rest, buckets };
          }
        }
        if (isJsonRecord(next.processColumns)) {
          const topProcesses = decodeProcessColumns(next.processColumns);
          if (topProcesses !== undefined) {
            const { processColumns: _processColumns, ...rest } = next;
            next = { ...rest, topProcesses };
          }
        }
        return next as Encoded;
      }),
      encode: SchemaGetter.transform((encoded: Encoded): unknown => {
        if (!isJsonRecord(encoded) || encoded.compactBuckets !== true) return encoded;
        const { compactBuckets: _compactBuckets, ...rest } = encoded;
        let next: Record<string, unknown> = rest;
        const buckets = rest.buckets;
        if (Array.isArray(buckets) && buckets.length > 0) {
          const startedAtMs: Array<number> = [];
          const durationMs: Array<number> = [];
          const avgCpuPercent: Array<unknown> = [];
          const maxCpuPercent: Array<unknown> = [];
          const maxRssBytes: Array<unknown> = [];
          const ioReadBytes: Array<unknown> = [];
          const ioWriteBytes: Array<unknown> = [];
          const maxProcessCount: Array<unknown> = [];
          let previousMs = 0;
          let valid = true;
          for (let i = 0; i < buckets.length; i++) {
            const bucket = buckets[i];
            if (!isJsonRecord(bucket)) {
              valid = false;
              break;
            }
            const start = canonicalIsoMs(bucket.startedAt);
            const end = canonicalIsoMs(bucket.endedAt);
            if (
              start === undefined ||
              end === undefined ||
              !Number.isSafeInteger(start) ||
              !Number.isSafeInteger(end - start) ||
              (i > 0 && !Number.isSafeInteger(start - previousMs))
            ) {
              valid = false;
              break;
            }
            startedAtMs.push(i === 0 ? start : start - previousMs);
            durationMs.push(end - start);
            previousMs = start;
            avgCpuPercent.push(bucket.avgCpuPercent);
            maxCpuPercent.push(bucket.maxCpuPercent);
            maxRssBytes.push(bucket.maxRssBytes);
            ioReadBytes.push(bucket.ioReadBytes);
            ioWriteBytes.push(bucket.ioWriteBytes);
            maxProcessCount.push(bucket.maxProcessCount);
          }
          if (valid) {
            const { buckets: _buckets, ...withoutBuckets } = next;
            next = {
              ...withoutBuckets,
              bucketColumns: {
                startedAtMs,
                durationMs,
                avgCpuPercent,
                maxCpuPercent,
                maxRssBytes,
                ioReadBytes,
                ioWriteBytes,
                maxProcessCount,
              },
            };
          }
        }
        const processColumns = encodeProcessColumns(next.topProcesses);
        if (processColumns !== undefined) {
          const { topProcesses: _topProcesses, ...withoutProcesses } = next;
          next = { ...withoutProcesses, processColumns };
        }
        return next;
      }),
    }),
  );
};

export const ResourceTelemetryHistory = withCompactTelemetryBuckets(ResourceTelemetryHistoryBase);
export type ResourceTelemetryHistory = typeof ResourceTelemetryHistory.Type;

export const ResourceTelemetryRetryResult = Schema.Struct({
  accepted: Schema.Boolean,
  snapshot: ResourceTelemetrySnapshot,
});
export type ResourceTelemetryRetryResult = typeof ResourceTelemetryRetryResult.Type;
