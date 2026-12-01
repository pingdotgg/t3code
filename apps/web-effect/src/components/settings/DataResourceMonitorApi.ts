import {
  WS_METHODS,
  type ResourceTelemetryAggregate,
  type ResourceTelemetryHistory,
  type ResourceTelemetryHistoryInput,
  type ResourceTelemetryHealth,
  type ResourceTelemetryProcess,
  type ResourceTelemetrySnapshot,
  type ServerProcessSignal,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as Environments from "../../services/Environments.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";

export class ResourceMonitorRequestError extends Schema.TaggedError<ResourceMonitorRequestError>()(
  "ResourceMonitorRequestError",
  {
    operation: Schema.Literals(["resourceTelemetry", "resourceTelemetryHistory", "retry"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Resource monitor operation '${this.operation}' failed`;
  }
}

/** Raised by both the resource monitor and SettingsDataApi.signalProcess. */
export class ProcessSignalError extends Schema.TaggedError<ProcessSignalError>()(
  "ProcessSignalError",
  {
    pid: Schema.Number,
    signal: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not send ${this.signal} to process ${this.pid}`;
  }
}

/** The Diagnostics resource monitor's half of SettingsDataApi: apps/web's resource telemetry. */
export interface DataResourceMonitorApi {
  /** Live native snapshots; the server samples only while someone follows this. */
  readonly resourceTelemetry: Stream.Stream<ResourceTelemetrySnapshot, ResourceMonitorRequestError>;
  readonly resourceTelemetryHistory: (
    input: ResourceTelemetryHistoryInput,
  ) => Effect.Effect<
    ResourceTelemetryHistory,
    ResourceMonitorRequestError | Environments.ClientError
  >;
  readonly retryResourceTelemetry: Effect.Effect<
    void,
    ResourceMonitorRequestError | Environments.ClientError
  >;
  /** `message` is the server's reason when it did not signal the process. */
  readonly sendProcessSignal: (input: {
    readonly pid: number;
    readonly startTimeMs: number;
    readonly signal: ServerProcessSignal;
  }) => Effect.Effect<
    { readonly signaled: boolean; readonly message: string | null },
    ProcessSignalError | Environments.ClientError
  >;
}

export const make = Effect.map(T3Rpc.T3Rpc, (rpc): DataResourceMonitorApi => ({
  resourceTelemetry: rpc
    .follow((client) => client[WS_METHODS.subscribeResourceTelemetry]({}))
    .pipe(
      Stream.mapError(
        (cause) => new ResourceMonitorRequestError({ operation: "resourceTelemetry", cause }),
      ),
    ),
  resourceTelemetryHistory: Effect.fn("SettingsDataApi.resourceTelemetryHistory")(
    function* (input) {
      const client = yield* rpc.client;
      return yield* client[WS_METHODS.serverGetResourceTelemetryHistory](input).pipe(
        Effect.mapError(
          (cause) =>
            new ResourceMonitorRequestError({ operation: "resourceTelemetryHistory", cause }),
        ),
      );
    },
  ),
  retryResourceTelemetry: Effect.gen(function* () {
    const client = yield* rpc.client;
    yield* client[WS_METHODS.serverRetryResourceTelemetry]({}).pipe(
      Effect.mapError((cause) => new ResourceMonitorRequestError({ operation: "retry", cause })),
    );
  }),
  sendProcessSignal: Effect.fn("SettingsDataApi.sendProcessSignal")(function* (input) {
    const client = yield* rpc.client;
    const result = yield* client[WS_METHODS.serverSignalProcess](input).pipe(
      Effect.mapError(
        (cause) => new ProcessSignalError({ pid: input.pid, signal: input.signal, cause }),
      ),
    );
    return { signaled: result.signaled, message: Option.getOrNull(result.message) };
  }),
}));

const MEMORY_AT = DateTime.makeUnsafe("2026-11-25T22:00:00.000Z");

const aggregate = (
  processCount: number,
  cpu: number,
  rss: number,
  write = 0,
): ResourceTelemetryAggregate => ({
  processCount,
  currentCpuPercent: cpu,
  cpuTimeMs: 7_480,
  currentRssBytes: rss,
  peakRssBytes: Math.round(rss * 1.2),
  ioReadBytes: 0,
  ioWriteBytes: write * 60,
  ioReadBytesPerSecond: 0,
  ioWriteBytesPerSecond: write,
  processStarts: processCount,
  processExits: 0,
});

const memoryProcess = (
  pid: number,
  ppid: number,
  depth: number,
  name: string,
  category: ResourceTelemetryProcess["category"],
  childPids: ReadonlyArray<number> = [],
): ResourceTelemetryProcess => ({
  identity: { pid, startTimeMs: 1 },
  ppid,
  childPids,
  depth,
  name,
  command: `${name} --memory`,
  status: "S",
  category,
  cpuPercent: 1.5,
  cpuTimeMs: 3_000,
  residentBytes: 128 * 1024 ** 2,
  peakResidentBytes: 160 * 1024 ** 2,
  virtualBytes: 512 * 1024 ** 2,
  ioReadBytes: 0,
  ioWriteBytes: 4096,
  ioReadBytesPerSecond: 0,
  ioWriteBytesPerSecond: 0,
  ioSemantics: "storage",
  runTimeMs: 60_000,
  firstSeenAt: MEMORY_AT,
  lastSeenAt: MEMORY_AT,
});

const memoryHealth: ResourceTelemetryHealth = {
  native: { status: "healthy", lastSampleAt: Option.some(MEMORY_AT), lastError: Option.none() },
  desktop: {
    status: "unavailable",
    lastSampleAt: Option.none(),
    lastError: Option.some("Desktop telemetry is unavailable in 'web' mode."),
  },
  sidecarVersion: Option.some("0.3.0"),
  sidecarPid: Option.some(4250),
  restartCount: 0,
  collectionDurationMicros: 820,
  scannedProcessCount: 412,
  retainedProcessCount: 3,
  inaccessibleProcessCount: 0,
};

const memorySnapshot: ResourceTelemetrySnapshot = {
  readAt: MEMORY_AT,
  sampleIntervalMs: 1_000,
  processes: [
    memoryProcess(4242, 1, 0, "t3-server", "server", [4243]),
    memoryProcess(4243, 4242, 1, "codex", "provider-root", [4244]),
    memoryProcess(4244, 4243, 2, "rg", "server-child"),
  ],
  groups: {
    backend: aggregate(3, 4.5, 384 * 1024 ** 2, 2048),
    electron: aggregate(0, 0, 0),
    monitor: aggregate(1, 0.5, 16 * 1024 ** 2),
    allT3: aggregate(4, 5, 400 * 1024 ** 2, 2048),
  },
  power: {
    source: "unknown",
    idle: "unknown",
    idleSeconds: null,
    locked: "unknown",
    suspended: false,
    onBattery: "unknown",
    lowPowerMode: "unknown",
    thermalState: "unknown",
    stale: false,
    updatedAt: MEMORY_AT,
  },
  speedLimitPercent: Option.none(),
  attribution: {
    readAt: MEMORY_AT,
    entries: [
      {
        component: "sqlite",
        operation: "event-append",
        logicalReadBytes: 0,
        logicalWriteBytes: 8192,
        count: 12,
        durationMs: 40,
      },
    ],
  },
  health: memoryHealth,
};

/** Play-test data: a healthy native monitor in a browser session, as apps/web shows it. */
export const memory: DataResourceMonitorApi = {
  resourceTelemetry: Stream.make(memorySnapshot),
  resourceTelemetryHistory: ({ windowMs, bucketMs }) =>
    Effect.succeed({
      readAt: MEMORY_AT,
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      retainedSampleCount: Math.round(windowMs / 1_000),
      buckets: [10, 30, 20].map((cpu, index) => ({
        startedAt: DateTime.add(MEMORY_AT, { milliseconds: index * bucketMs }),
        endedAt: DateTime.add(MEMORY_AT, { milliseconds: (index + 1) * bucketMs }),
        avgCpuPercent: cpu,
        maxCpuPercent: cpu + 5,
        maxRssBytes: 200 * 1024 ** 2,
        ioReadBytes: 1024,
        ioWriteBytes: 4096,
        maxProcessCount: 3,
      })),
      topProcesses: [
        {
          identity: { pid: 4243, startTimeMs: 1 },
          ppid: 4242,
          depth: 1,
          name: "codex",
          command: "codex app-server",
          category: "provider-root",
          firstSeenAt: MEMORY_AT,
          lastSeenAt: MEMORY_AT,
          currentCpuPercent: 3,
          avgCpuPercent: 12,
          maxCpuPercent: 40,
          cpuTimeMs: 30_000,
          currentRssBytes: 128 * 1024 ** 2,
          peakRssBytes: 256 * 1024 ** 2,
          ioReadBytes: 0,
          ioWriteBytes: 4096,
          ioSemantics: "storage",
          sampleCount: Math.round(windowMs / 1_000),
        },
      ],
      health: memoryHealth,
    }),
  retryResourceTelemetry: Effect.void,
  sendProcessSignal: () => Effect.succeed({ signaled: true, message: null }),
};
