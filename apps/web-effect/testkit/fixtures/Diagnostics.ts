import type {
  ResourceTelemetryAggregate,
  ResourceTelemetryHealth,
  ResourceTelemetryHistory,
  ResourceTelemetryProcess,
  ResourceTelemetrySnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import type {
  ServerProcessDiagnosticsResult,
  ServerProcessResourceHistoryResult,
  ServerTraceDiagnosticsResult,
} from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

// One machine's diagnostics as its server reports them: a healthy native monitor in a browser
// session, its process tree, recent traces and resource history; shared by the fake server and
// the memory settings APIs.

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

export const resourceTelemetrySnapshot: ResourceTelemetrySnapshot = {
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

export const resourceTelemetryHistory = ({
  windowMs,
  bucketMs,
}: {
  readonly windowMs: number;
  readonly bucketMs: number;
}): ResourceTelemetryHistory => ({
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
});

export const processDiagnostics: ServerProcessDiagnosticsResult = {
  serverPid: 4242,
  readAt: MEMORY_AT,
  processCount: 1,
  totalRssBytes: 256 * 1024 ** 2,
  totalCpuPercent: 3.5,
  processes: [
    {
      pid: 4243,
      startTimeMs: 1,
      ppid: 4242,
      pgid: Option.none(),
      status: "S",
      cpuPercent: 3.5,
      rssBytes: 256 * 1024 ** 2,
      elapsed: "01:00",
      command: "node codex app-server",
      depth: 0,
      childPids: [],
    },
  ],
  error: Option.none(),
};

export const traceDiagnostics: ServerTraceDiagnosticsResult = {
  traceFilePath: "/home/user/.t3/userdata/logs/server.trace.ndjson",
  scannedFilePaths: ["/home/user/.t3/userdata/logs/server.trace.ndjson"],
  readAt: MEMORY_AT,
  recordCount: 120,
  parseErrorCount: 0,
  firstSpanAt: Option.some(MEMORY_AT),
  lastSpanAt: Option.some(MEMORY_AT),
  failureCount: 1,
  interruptionCount: 0,
  slowSpanThresholdMs: 1000,
  slowSpanCount: 2,
  logLevelCounts: {},
  topSpansByCount: [
    {
      name: "ws.request",
      count: 100,
      failureCount: 1,
      totalDurationMs: 1200,
      averageDurationMs: 12,
      maxDurationMs: 900,
    },
  ],
  slowestSpans: [],
  commonFailures: [],
  latestFailures: [
    {
      name: "ws.request",
      cause: "Timed out",
      durationMs: 900,
      endedAt: MEMORY_AT,
      traceId: "trace-1",
      spanId: "span-1",
    },
  ],
  latestWarningAndErrorLogs: [],
  partialFailure: Option.none(),
  error: Option.none(),
};

export const processResourceHistory = ({
  windowMs,
  bucketMs,
}: {
  readonly windowMs: number;
  readonly bucketMs: number;
}): ServerProcessResourceHistoryResult => ({
  readAt: MEMORY_AT,
  windowMs,
  bucketMs,
  sampleIntervalMs: 10_000,
  retainedSampleCount: 6,
  totalCpuSecondsApprox: 42,
  buckets: [10, 30, 20].map((cpu, index) => ({
    startedAt: DateTime.add(MEMORY_AT, { milliseconds: index * bucketMs }),
    endedAt: DateTime.add(MEMORY_AT, { milliseconds: (index + 1) * bucketMs }),
    avgCpuPercent: cpu,
    maxCpuPercent: cpu + 5 + index,
    maxRssBytes: 200 * 1024 ** 2,
    maxProcessCount: 1,
  })),
  topProcesses: [
    {
      processKey: "4243",
      pid: 4243,
      ppid: 4242,
      command: "node codex app-server",
      depth: 0,
      isServerRoot: false,
      firstSeenAt: MEMORY_AT,
      lastSeenAt: MEMORY_AT,
      currentCpuPercent: 3,
      avgCpuPercent: 12,
      maxCpuPercent: 40,
      cpuSecondsApprox: 30,
      currentRssBytes: 128 * 1024 ** 2,
      maxRssBytes: 256 * 1024 ** 2,
      sampleCount: 6,
    },
  ],
  error: Option.none(),
});
