import type {
  DesktopHostTelemetrySnapshot,
  ResourceMonitorProcessSample,
  ResourceMonitorSnapshotEvent,
  ResourceTelemetryHealth,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { buildResourceTelemetryHistory } from "./ResourceTelemetryHistory.ts";

const SERVER_PID = 100;
const ELECTRON_PID = 200;
const CHILD_PID = 300;
const STARTED_AT_MS = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-06-17T12:00:00.000Z"));

function processSample(
  input: Partial<ResourceMonitorProcessSample> &
    Pick<ResourceMonitorProcessSample, "pid" | "ppid" | "startTimeMs">,
): ResourceMonitorProcessSample {
  return {
    runTimeMs: 1_000,
    name: `process-${input.pid}`,
    command: `process-${input.pid}`,
    status: "Running",
    cpuPercent: 0,
    cpuTimeMs: 0,
    residentBytes: 1_024,
    virtualBytes: 2_048,
    ioReadBytes: 0,
    ioWriteBytes: 0,
    ioSemantics: "storage",
    ...input,
  };
}

function snapshot(
  sequence: number,
  sampledAtUnixMs: number,
  childCpuTimeMs: number,
  childWriteBytes: number,
  options?: {
    readonly externalProcesses?: ResourceMonitorSnapshotEvent["externalProcesses"];
  },
): ResourceMonitorSnapshotEvent {
  const processes = [
    processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 10 }),
    processSample({
      pid: ELECTRON_PID,
      ppid: 1,
      startTimeMs: 20,
      name: "electron",
      command: "electron",
    }),
    processSample({
      pid: CHILD_PID,
      ppid: SERVER_PID,
      startTimeMs: 30,
      name: "codex",
      command: "codex app-server --label example",
      cpuTimeMs: childCpuTimeMs,
      ioWriteBytes: childWriteBytes,
    }),
  ];
  const externalProcesses =
    options && "externalProcesses" in options ? options.externalProcesses : [];
  return {
    version: 3,
    type: "snapshot",
    sequence,
    sampledAtUnixMs,
    collectionDurationMicros: 100,
    scannedProcessCount: processes.length,
    retainedProcessCount: processes.length,
    inaccessibleProcessCount: 0,
    ...(externalProcesses === undefined ? {} : { externalProcesses }),
    processes,
  };
}

const health: ResourceTelemetryHealth = {
  native: {
    status: "healthy",
    lastSampleAt: Option.none(),
    lastError: Option.none(),
  },
  desktop: {
    status: "healthy",
    lastSampleAt: Option.none(),
    lastError: Option.none(),
  },
  sidecarVersion: Option.some("0.1.0"),
  sidecarPid: Option.some(400),
  restartCount: 0,
  collectionDurationMicros: 100,
  scannedProcessCount: 3,
  retainedProcessCount: 3,
  inaccessibleProcessCount: 0,
};

function desktopSnapshot(): DesktopHostTelemetrySnapshot {
  const sampledAt = DateTime.makeUnsafe(STARTED_AT_MS + 1_000);
  return {
    version: 1,
    type: "desktopTelemetry",
    sequence: 1,
    sampledAtUnixMs: STARTED_AT_MS + 1_000,
    electronPid: ELECTRON_PID,
    power: {
      source: "electron-main",
      idle: "false",
      idleSeconds: 0,
      locked: "false",
      suspended: false,
      onBattery: "false",
      lowPowerMode: "unknown",
      thermalState: "nominal",
      stale: false,
      updatedAt: sampledAt,
    },
    speedLimitPercent: Option.none(),
    electronProcesses: [
      {
        pid: ELECTRON_PID,
        creationTimeMs: 20,
        type: "Browser",
        cpuPercent: 999,
        idleWakeupsPerSecond: 999,
        workingSetBytes: 999_999,
        peakWorkingSetBytes: 999_999,
      },
    ],
  };
}

describe("buildResourceTelemetryHistory", () => {
  it("replays native snapshots on demand without applying current Electron metrics", () => {
    const history = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(STARTED_AT_MS + 2_000),
      windowMs: 10_000,
      bucketMs: 10_000,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.some(400),
      desktopSnapshot: Option.some(desktopSnapshot()),
      snapshots: [
        snapshot(1, STARTED_AT_MS, 100, 1_000, { externalProcesses: undefined }),
        snapshot(2, STARTED_AT_MS + 1_000, 350, 5_000, { externalProcesses: undefined }),
      ],
      health,
    });

    const child = history.topProcesses.find((process) => process.identity.pid === CHILD_PID);
    const electron = history.topProcesses.find((process) => process.identity.pid === ELECTRON_PID);
    expect(child?.sampleCount).toBe(2);
    expect(child).toMatchObject({ name: "codex", command: "codex" });
    expect(child?.cpuTimeMs).toBe(250);
    expect(child?.ioWriteBytes).toBe(4_000);
    expect(electron?.category).toBe("electron-main");
    expect(electron?.currentRssBytes).toBe(1_024);
    expect(history.buckets.reduce((total, bucket) => total + bucket.ioWriteBytes, 0)).toBe(4_000);
  });

  it("uses observed RSS for the history-window peak instead of the lifetime process peak", () => {
    const first = snapshot(1, STARTED_AT_MS, 100, 1_000);
    const second = snapshot(2, STARTED_AT_MS + 1_000, 200, 2_000);
    const history = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(STARTED_AT_MS + 2_000),
      windowMs: 10_000,
      bucketMs: 10_000,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: [
        {
          ...first,
          processes: first.processes.map((process) =>
            process.pid === CHILD_PID
              ? { ...process, residentBytes: 2_000, peakResidentBytes: 50_000 }
              : process,
          ),
        },
        {
          ...second,
          processes: second.processes.map((process) =>
            process.pid === CHILD_PID
              ? { ...process, residentBytes: 3_000, peakResidentBytes: 60_000 }
              : process,
          ),
        },
      ],
      health,
    });

    expect(
      history.topProcesses.find((process) => process.identity.pid === CHILD_PID)?.peakRssBytes,
    ).toBe(3_000);
  });

  it("retains cumulative baselines while a process is absent from an intermediate sample", () => {
    const first = snapshot(1, STARTED_AT_MS, 100, 1_000);
    const absent = snapshot(2, STARTED_AT_MS + 1_000, 0, 0);
    const returned = snapshot(3, STARTED_AT_MS + 2_000, 350, 5_000);
    const history = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(STARTED_AT_MS + 3_000),
      windowMs: 10_000,
      bucketMs: 10_000,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: [
        first,
        {
          ...absent,
          processes: absent.processes.filter((process) => process.pid !== CHILD_PID),
        },
        returned,
      ],
      health,
    });

    const child = history.topProcesses.find((process) => process.identity.pid === CHILD_PID);
    expect(child?.cpuTimeMs).toBe(250);
    expect(child?.ioWriteBytes).toBe(4_000);
  });

  it("uses the preceding sample as a baseline without attributing pre-window deltas", () => {
    const readAtMs = STARTED_AT_MS + 10_000;
    const history = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(readAtMs),
      windowMs: 5_000,
      bucketMs: 5_000,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: [
        snapshot(1, STARTED_AT_MS, 100, 1_000),
        snapshot(2, STARTED_AT_MS + 5_000, 600, 6_000),
        snapshot(3, readAtMs + 1_000, 10_000, 20_000),
      ],
      health,
    });

    const child = history.topProcesses.find((process) => process.identity.pid === CHILD_PID);
    expect(child?.sampleCount).toBe(1);
    expect(child?.cpuTimeMs).toBe(0);
    expect(child?.ioWriteBytes).toBe(0);
    expect(history.buckets.reduce((total, bucket) => total + bucket.ioWriteBytes, 0)).toBe(0);
    expect(
      history.buckets.every((bucket) => DateTime.toEpochMillis(bucket.startedAt) <= readAtMs),
    ).toBe(true);
  });

  it("prorates a cumulative delta that crosses the history window boundary", () => {
    const readAtMs = STARTED_AT_MS + 10_000;
    const history = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(readAtMs),
      windowMs: 5_000,
      bucketMs: 5_000,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: [
        snapshot(1, STARTED_AT_MS, 100, 1_000),
        snapshot(2, STARTED_AT_MS + 7_500, 850, 8_500),
      ],
      health,
    });

    const child = history.topProcesses.find((process) => process.identity.pid === CHILD_PID);
    expect(child?.cpuTimeMs).toBe(250);
    expect(child?.ioWriteBytes).toBe(2_500);
    expect(history.buckets.reduce((total, bucket) => total + bucket.ioWriteBytes, 0)).toBe(2_500);
  });

  it("replays the Electron root identity recorded with each native sample", () => {
    const oldElectron = snapshot(1, STARTED_AT_MS, 100, 1_000);
    const restartedElectron = snapshot(2, STARTED_AT_MS + 1_000, 200, 2_000);
    const history = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(STARTED_AT_MS + 2_000),
      windowMs: 10_000,
      bucketMs: 10_000,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: [
        {
          ...oldElectron,
          externalProcesses: [{ pid: ELECTRON_PID, startTimeMs: 20 }],
        },
        {
          ...restartedElectron,
          externalProcesses: [{ pid: 201, startTimeMs: 40 }],
          processes: [
            ...restartedElectron.processes.filter((process) => process.pid !== ELECTRON_PID),
            processSample({
              pid: ELECTRON_PID,
              ppid: SERVER_PID,
              startTimeMs: 999,
              name: "reused",
              command: "unrelated process",
            }),
            processSample({
              pid: 201,
              ppid: 1,
              startTimeMs: 40,
              name: "electron",
              command: "electron",
            }),
          ],
        },
      ],
      health,
    });

    expect(
      history.topProcesses.find(
        (process) => process.identity.pid === ELECTRON_PID && process.identity.startTimeMs === 20,
      )?.category,
    ).toBe("electron-main");
    expect(
      history.topProcesses.find(
        (process) => process.identity.pid === ELECTRON_PID && process.identity.startTimeMs === 999,
      ),
    ).toMatchObject({ category: "server-child", command: "reused" });
    expect(history.topProcesses.find((process) => process.identity.pid === 201)?.category).toBe(
      "electron-main",
    );
  });

  it("slices incremental buckets with recomputed leading boundary and matches consecutive full windows", () => {
    const bucketMs = 10_000;
    const windowMs = 60_000;
    const firstReadAtMs = STARTED_AT_MS + 63_000;
    const secondReadAtMs = STARTED_AT_MS + 68_000;
    const initialSnapshots = [
      snapshot(1, STARTED_AT_MS + 4_000, 100, 1_000),
      snapshot(2, STARTED_AT_MS + 9_000, 400, 5_000),
      snapshot(3, STARTED_AT_MS + 35_000, 600, 8_000),
      snapshot(4, STARTED_AT_MS + 61_000, 900, 11_000),
    ];
    const nextSnapshots = [...initialSnapshots, snapshot(5, STARTED_AT_MS + 66_000, 1_250, 15_000)];

    const first = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(firstReadAtMs),
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: initialSnapshots,
      health,
    });
    expect(first.incremental).toBeUndefined();
    const lastStartedAtMs = DateTime.toEpochMillis(
      first.buckets[first.buckets.length - 1]!.startedAt,
    );

    const delta = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(secondReadAtMs),
      windowMs,
      bucketMs,
      sinceTimestamp: lastStartedAtMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: nextSnapshots,
      health,
    });
    expect(delta.incremental).toBe(true);
    // Sends only the recomputed leading partial bucket [8s, 10s) plus the trailing bucket [60s, 68s].
    expect(delta.buckets).toHaveLength(2);
    expect(delta.legacyBackendBuckets).toHaveLength(2);
    expect(DateTime.toEpochMillis(delta.buckets[0]!.startedAt)).toBe(STARTED_AT_MS + 8_000);
    expect(DateTime.toEpochMillis(delta.buckets[0]!.endedAt)).toBe(STARTED_AT_MS + 10_000);
    expect(DateTime.toEpochMillis(delta.buckets[1]!.startedAt)).toBe(lastStartedAtMs);
    expect(DateTime.toEpochMillis(delta.buckets[1]!.endedAt)).toBe(secondReadAtMs);

    const fullAtSecond = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(secondReadAtMs),
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: nextSnapshots,
      health,
    });
    expect(delta.buckets[0]).toEqual(fullAtSecond.buckets[0]);
    expect(delta.buckets[1]).toEqual(fullAtSecond.buckets[fullAtSecond.buckets.length - 1]);
    expect(delta.legacyBackendBuckets[0]).toEqual(fullAtSecond.legacyBackendBuckets[0]);
    expect(delta.legacyBackendBuckets[1]).toEqual(
      fullAtSecond.legacyBackendBuckets[fullAtSecond.legacyBackendBuckets.length - 1],
    );
    // Leading bucket changed from [3s, 10s) (full delta 4_000) to [8s, 10s) (prorated delta 800).
    expect(first.buckets[0]!.ioWriteBytes).toBe(4_000);
    expect(delta.buckets[0]!.ioWriteBytes).toBe(800);
  });

  it("recomputes a prorated interior boundary bucket when a sample gap crosses windowStartMs", () => {
    const bucketMs = 10_000;
    const windowMs = 60_000;
    const firstReadAtMs = STARTED_AT_MS + 63_000;
    const secondReadAtMs = STARTED_AT_MS + 68_000;
    // Gap from 5s to 12s crosses the second read's windowStartMs (8s), prorating the [10s, 20s) delta.
    const snapshots = [
      snapshot(1, STARTED_AT_MS + 5_000, 100, 1_000),
      snapshot(2, STARTED_AT_MS + 12_000, 800, 8_000),
      snapshot(3, STARTED_AT_MS + 61_000, 1_000, 10_000),
      snapshot(4, STARTED_AT_MS + 66_000, 1_300, 13_000),
    ];

    const first = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(firstReadAtMs),
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: snapshots.slice(0, 3),
      health,
    });
    const lastStartedAtMs = DateTime.toEpochMillis(
      first.buckets[first.buckets.length - 1]!.startedAt,
    );

    const delta = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(secondReadAtMs),
      windowMs,
      bucketMs,
      sinceTimestamp: lastStartedAtMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots,
      health,
    });
    const fullAtSecond = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(secondReadAtMs),
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots,
      health,
    });

    expect(delta.incremental).toBe(true);
    // Leading [8s, 10s), prorated [10s, 20s), and trailing [60s, 68s].
    expect(delta.buckets).toEqual([
      fullAtSecond.buckets[0],
      fullAtSecond.buckets[1],
      fullAtSecond.buckets[fullAtSecond.buckets.length - 1],
    ]);
    // Prorated write delta in [10s, 20s) drops from 7_000 to 4_000.
    expect(first.buckets[1]!.ioWriteBytes).toBe(7_000);
    expect(delta.buckets[1]!.ioWriteBytes).toBe(4_000);
  });

  it("includes interior buckets whose per-process baselines aged out before an absent preceding snapshot", () => {
    const bucketMs = 2_000;
    const windowMs = 14_000;
    const firstReadAtMs = STARTED_AT_MS + 16_500;
    const secondReadAtMs = STARTED_AT_MS + 18_500;
    const withoutChild = (sample: ResourceMonitorSnapshotEvent): ResourceMonitorSnapshotEvent => ({
      ...sample,
      processes: sample.processes.filter((process) => process.pid !== CHILD_PID),
    });
    const snapshots = [
      snapshot(1, STARTED_AT_MS + 2_000, 100, 1_000),
      withoutChild(snapshot(2, STARTED_AT_MS + 4_000, 0, 0)),
      withoutChild(snapshot(3, STARTED_AT_MS + 5_000, 0, 0)),
      snapshot(4, STARTED_AT_MS + 6_000, 350, 5_000),
      snapshot(5, STARTED_AT_MS + 10_000, 450, 6_000),
      snapshot(6, STARTED_AT_MS + 14_000, 550, 7_000),
      snapshot(7, STARTED_AT_MS + 16_000, 650, 8_000),
      snapshot(8, STARTED_AT_MS + 18_000, 750, 9_000),
    ];

    const first = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(firstReadAtMs),
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: snapshots.slice(0, 7),
      health,
    });
    const lastStartedAtMs = DateTime.toEpochMillis(
      first.buckets[first.buckets.length - 1]!.startedAt,
    );

    const mergeBuckets = (
      previous: typeof first.buckets,
      incoming: typeof first.buckets,
      windowStartMs: number,
    ) => {
      const bySlot = new Map<number, (typeof first.buckets)[number]>();
      for (const bucket of incoming) {
        const startMs = DateTime.toEpochMillis(bucket.startedAt);
        bySlot.set(Math.floor(startMs / bucketMs) * bucketMs, bucket);
      }
      for (const bucket of previous) {
        const startMs = DateTime.toEpochMillis(bucket.startedAt);
        if (startMs < windowStartMs) continue;
        const slot = Math.floor(startMs / bucketMs) * bucketMs;
        if (!bySlot.has(slot)) {
          bySlot.set(slot, bucket);
        }
      }
      return [...bySlot.values()].toSorted(
        (left, right) =>
          DateTime.toEpochMillis(left.startedAt) - DateTime.toEpochMillis(right.startedAt),
      );
    };

    for (const secondSnapshots of [snapshots, snapshots.slice(1)]) {
      const delta = buildResourceTelemetryHistory({
        readAt: DateTime.makeUnsafe(secondReadAtMs),
        windowMs,
        bucketMs,
        sinceTimestamp: lastStartedAtMs,
        sampleIntervalMs: 1_000,
        serverPid: SERVER_PID,
        sidecarPid: Option.none(),
        desktopSnapshot: Option.none(),
        snapshots: secondSnapshots,
        health,
      });
      const fullAtSecond = buildResourceTelemetryHistory({
        readAt: DateTime.makeUnsafe(secondReadAtMs),
        windowMs,
        bucketMs,
        sampleIntervalMs: 1_000,
        serverPid: SERVER_PID,
        sidecarPid: Option.none(),
        desktopSnapshot: Option.none(),
        snapshots: secondSnapshots,
        health,
      });

      const sixSecondFirst = first.buckets.find(
        (bucket) => DateTime.toEpochMillis(bucket.startedAt) === STARTED_AT_MS + 6_000,
      );
      const sixSecondDelta = delta.buckets.find(
        (bucket) => DateTime.toEpochMillis(bucket.startedAt) === STARTED_AT_MS + 6_000,
      );
      expect(sixSecondFirst?.ioWriteBytes).toBe(4_000);
      expect(delta.incremental).toBe(true);
      expect(sixSecondDelta?.ioWriteBytes).toBe(0);
      expect(mergeBuckets(first.buckets, delta.buckets, secondReadAtMs - windowMs)).toEqual(
        fullAtSecond.buckets,
      );
      expect(
        mergeBuckets(
          first.legacyBackendBuckets,
          delta.legacyBackendBuckets,
          secondReadAtMs - windowMs,
        ),
      ).toEqual(fullAtSecond.legacyBackendBuckets);
    }
  });

  it("clears stale interior buckets when native history is lost, restarted, evicted, or discontinuous", () => {
    const bucketMs = 10_000;
    const windowMs = 60_000;
    const firstReadAtMs = STARTED_AT_MS + 63_000;
    const secondReadAtMs = STARTED_AT_MS + 68_000;
    const secondWindowStartMs = secondReadAtMs - windowMs;
    const returningChildPid = CHILD_PID + 1;
    const withProcess = (
      sample: ResourceMonitorSnapshotEvent,
      extra: ResourceMonitorProcessSample,
    ): ResourceMonitorSnapshotEvent => ({
      ...sample,
      processes: [...sample.processes, extra],
    });
    const withChildRss = (
      sample: ResourceMonitorSnapshotEvent,
      residentBytes: number,
    ): ResourceMonitorSnapshotEvent => ({
      ...sample,
      processes: sample.processes.map((process) =>
        process.pid === CHILD_PID ? { ...process, residentBytes, cpuPercent: 25 } : process,
      ),
    });
    const initialSnapshots = [
      withChildRss(snapshot(1, STARTED_AT_MS + 4_000, 100, 1_000), 4_096),
      withChildRss(snapshot(2, STARTED_AT_MS + 9_000, 300, 3_000), 4_096),
      withChildRss(snapshot(3, STARTED_AT_MS + 15_000, 500, 5_000), 8_192),
      withProcess(
        withChildRss(snapshot(4, STARTED_AT_MS + 25_000, 700, 7_000), 8_192),
        processSample({
          pid: returningChildPid,
          ppid: SERVER_PID,
          startTimeMs: 40,
          cpuTimeMs: 100,
          ioWriteBytes: 1_000,
          residentBytes: 2_048,
        }),
      ),
      withChildRss(snapshot(5, STARTED_AT_MS + 31_000, 900, 9_000), 16_384),
      withChildRss(snapshot(6, STARTED_AT_MS + 35_000, 1_100, 11_000), 4_096),
      withProcess(
        withChildRss(snapshot(7, STARTED_AT_MS + 45_000, 1_300, 13_000), 4_096),
        processSample({
          pid: returningChildPid,
          ppid: SERVER_PID,
          startTimeMs: 40,
          cpuTimeMs: 350,
          ioWriteBytes: 5_000,
          residentBytes: 2_048,
        }),
      ),
      withProcess(
        withChildRss(snapshot(8, STARTED_AT_MS + 55_000, 1_500, 15_000), 4_096),
        processSample({
          pid: returningChildPid,
          ppid: SERVER_PID,
          startTimeMs: 40,
          cpuTimeMs: 450,
          ioWriteBytes: 6_000,
          residentBytes: 2_048,
        }),
      ),
      withProcess(
        withChildRss(snapshot(9, STARTED_AT_MS + 61_000, 1_700, 17_000), 4_096),
        processSample({
          pid: returningChildPid,
          ppid: SERVER_PID,
          startTimeMs: 40,
          cpuTimeMs: 550,
          ioWriteBytes: 7_000,
          residentBytes: 2_048,
        }),
      ),
    ];
    const nextSample = withProcess(
      withChildRss(snapshot(10, STARTED_AT_MS + 66_000, 1_900, 19_000), 4_096),
      processSample({
        pid: returningChildPid,
        ppid: SERVER_PID,
        startTimeMs: 40,
        cpuTimeMs: 650,
        ioWriteBytes: 8_000,
        residentBytes: 2_048,
      }),
    );

    const first = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(firstReadAtMs),
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: initialSnapshots,
      health,
    });
    const lastStartedAtMs = DateTime.toEpochMillis(
      first.buckets[first.buckets.length - 1]!.startedAt,
    );
    expect(first.buckets.every((bucket) => bucket.maxRssBytes > 0 && bucket.ioWriteBytes > 0)).toBe(
      true,
    );

    const applyResponse = (
      previous: typeof first.buckets,
      incoming: typeof first.buckets,
      incremental: boolean | undefined,
    ) => {
      if (incremental !== true) {
        return incoming;
      }
      const bySlot = new Map<number, (typeof first.buckets)[number]>();
      for (const bucket of incoming) {
        const startMs = DateTime.toEpochMillis(bucket.startedAt);
        bySlot.set(Math.floor(startMs / bucketMs) * bucketMs, bucket);
      }
      for (const bucket of previous) {
        const startMs = DateTime.toEpochMillis(bucket.startedAt);
        if (startMs < secondWindowStartMs) continue;
        const slot = Math.floor(startMs / bucketMs) * bucketMs;
        if (!bySlot.has(slot)) {
          bySlot.set(slot, bucket);
        }
      }
      return [...bySlot.values()].toSorted(
        (left, right) =>
          DateTime.toEpochMillis(left.startedAt) - DateTime.toEpochMillis(right.startedAt),
      );
    };

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly secondSnapshots: ReadonlyArray<ResourceMonitorSnapshotEvent>;
      readonly expectedIncremental: boolean | undefined;
    }> = [
      {
        name: "total history loss",
        secondSnapshots: [],
        expectedIncremental: undefined,
      },
      {
        name: "sidecar restart after sinceTimestamp",
        secondSnapshots: [withChildRss(snapshot(1, STARTED_AT_MS + 66_000, 100, 1_000), 4_096)],
        expectedIncremental: undefined,
      },
      {
        name: "ring-buffer prefix eviction into interior",
        secondSnapshots: [...initialSnapshots.slice(5), nextSample],
        expectedIncremental: true,
      },
      {
        name: "pruned interior sequence discontinuity",
        secondSnapshots: [
          ...initialSnapshots.slice(0, 2),
          ...initialSnapshots.slice(5),
          nextSample,
        ],
        expectedIncremental: undefined,
      },
      {
        name: "mid-bucket suffix truncation",
        secondSnapshots: initialSnapshots.slice(0, 5),
        expectedIncremental: true,
      },
      {
        name: "trailing interior truncation",
        secondSnapshots: [initialSnapshots[5]!],
        expectedIncremental: undefined,
      },
    ];

    for (const testCase of cases) {
      const delta = buildResourceTelemetryHistory({
        readAt: DateTime.makeUnsafe(secondReadAtMs),
        windowMs,
        bucketMs,
        sinceTimestamp: lastStartedAtMs,
        sampleIntervalMs: 1_000,
        serverPid: SERVER_PID,
        sidecarPid: Option.none(),
        desktopSnapshot: Option.none(),
        snapshots: testCase.secondSnapshots,
        health,
      });
      const fullAtSecond = buildResourceTelemetryHistory({
        readAt: DateTime.makeUnsafe(secondReadAtMs),
        windowMs,
        bucketMs,
        sampleIntervalMs: 1_000,
        serverPid: SERVER_PID,
        sidecarPid: Option.none(),
        desktopSnapshot: Option.none(),
        snapshots: testCase.secondSnapshots,
        health,
      });

      expect(delta.incremental, testCase.name).toBe(testCase.expectedIncremental);
      expect(applyResponse(first.buckets, delta.buckets, delta.incremental), testCase.name).toEqual(
        fullAtSecond.buckets,
      );
      expect(
        applyResponse(first.legacyBackendBuckets, delta.legacyBackendBuckets, delta.incremental),
        testCase.name,
      ).toEqual(fullAtSecond.legacyBackendBuckets);
    }
  });

  it("keeps steady-state incremental reads compact when native history starts inside the leading bucket", () => {
    const bucketMs = 10_000;
    const windowMs = 60_000;
    const firstReadAtMs = STARTED_AT_MS + 63_000;
    const secondReadAtMs = STARTED_AT_MS + 68_000;
    const allSnapshots = [
      snapshot(1, STARTED_AT_MS + 3_500, 100, 1_000),
      snapshot(2, STARTED_AT_MS + 8_500, 200, 2_000),
      snapshot(3, STARTED_AT_MS + 15_000, 300, 3_000),
      snapshot(4, STARTED_AT_MS + 25_000, 400, 4_000),
      snapshot(5, STARTED_AT_MS + 35_000, 500, 5_000),
      snapshot(6, STARTED_AT_MS + 45_000, 600, 6_000),
      snapshot(7, STARTED_AT_MS + 55_000, 700, 7_000),
      snapshot(8, STARTED_AT_MS + 61_000, 800, 8_000),
      snapshot(9, STARTED_AT_MS + 66_000, 900, 9_000),
    ];

    const first = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(firstReadAtMs),
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: allSnapshots.slice(0, 8),
      health,
    });
    const lastStartedAtMs = DateTime.toEpochMillis(
      first.buckets[first.buckets.length - 1]!.startedAt,
    );

    // Native readHistory returns only snapshots >= windowStartMs (8_000), omitting 3_500.
    const secondWindowSnapshots = allSnapshots.slice(1);
    const delta = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(secondReadAtMs),
      windowMs,
      bucketMs,
      sinceTimestamp: lastStartedAtMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: secondWindowSnapshots,
      health,
    });
    const fullAtSecond = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(secondReadAtMs),
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: secondWindowSnapshots,
      health,
    });

    expect(delta.incremental).toBe(true);
    expect(delta.buckets).toEqual([
      fullAtSecond.buckets[0],
      fullAtSecond.buckets[fullAtSecond.buckets.length - 1],
    ]);
    expect(delta.legacyBackendBuckets).toEqual([
      fullAtSecond.legacyBackendBuckets[0],
      fullAtSecond.legacyBackendBuckets[fullAtSecond.legacyBackendBuckets.length - 1],
    ]);
  });

  it("falls back to a full window when sinceTimestamp is outside [windowStart, readAt]", () => {
    const readAtMs = STARTED_AT_MS + 60_000;
    const windowMs = 30_000;
    const bucketMs = 10_000;
    const samples = [
      snapshot(1, STARTED_AT_MS + 35_000, 100, 1_000),
      snapshot(2, STARTED_AT_MS + 55_000, 300, 4_000),
    ];

    for (const sinceTimestamp of [STARTED_AT_MS + 10_000, readAtMs + 1_000]) {
      const history = buildResourceTelemetryHistory({
        readAt: DateTime.makeUnsafe(readAtMs),
        windowMs,
        bucketMs,
        sinceTimestamp,
        sampleIntervalMs: 1_000,
        serverPid: SERVER_PID,
        sidecarPid: Option.none(),
        desktopSnapshot: Option.none(),
        snapshots: samples,
        health,
      });
      expect(history.incremental).toBeUndefined();
      expect(history.buckets).toHaveLength(3);
    }
  });

  it("returns a full response when snapshots omit externalProcesses and desktop identity reclassifies an interior bucket", () => {
    const bucketMs = 10_000;
    const windowMs = 60_000;
    const firstReadAtMs = STARTED_AT_MS + 63_000;
    const secondReadAtMs = STARTED_AT_MS + 68_000;
    const withElectronWriteBytes = (
      sample: ResourceMonitorSnapshotEvent,
      ioWriteBytes: number,
    ): ResourceMonitorSnapshotEvent => ({
      ...sample,
      processes: sample.processes.map((process) =>
        process.pid === ELECTRON_PID ? { ...process, ioWriteBytes } : process,
      ),
    });
    const buildSnapshots = (
      externalProcesses: ResourceMonitorSnapshotEvent["externalProcesses"],
    ) => [
      withElectronWriteBytes(
        snapshot(1, STARTED_AT_MS + 4_000, 0, 0, { externalProcesses }),
        1_000,
      ),
      withElectronWriteBytes(
        snapshot(2, STARTED_AT_MS + 9_000, 0, 0, { externalProcesses }),
        1_000,
      ),
      withElectronWriteBytes(
        snapshot(3, STARTED_AT_MS + 15_000, 0, 0, { externalProcesses }),
        1_000,
      ),
      withElectronWriteBytes(
        snapshot(4, STARTED_AT_MS + 25_000, 0, 0, { externalProcesses }),
        5_000,
      ),
      withElectronWriteBytes(
        snapshot(5, STARTED_AT_MS + 61_000, 0, 0, { externalProcesses }),
        5_000,
      ),
      withElectronWriteBytes(
        snapshot(6, STARTED_AT_MS + 66_000, 0, 0, { externalProcesses }),
        5_000,
      ),
    ];

    const legacySnapshots = buildSnapshots(undefined);
    const firstLegacy = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(firstReadAtMs),
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: legacySnapshots.slice(0, 5),
      health,
    });
    const lastStartedAtMs = DateTime.toEpochMillis(
      firstLegacy.buckets[firstLegacy.buckets.length - 1]!.startedAt,
    );
    const twentySecondFirst = firstLegacy.legacyBackendBuckets.find(
      (bucket) => DateTime.toEpochMillis(bucket.startedAt) === STARTED_AT_MS + 20_000,
    );
    expect(twentySecondFirst?.ioWriteBytes).toBe(4_000);

    const reclassified = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(secondReadAtMs),
      windowMs,
      bucketMs,
      sinceTimestamp: lastStartedAtMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.some(desktopSnapshot()),
      snapshots: legacySnapshots,
      health,
    });
    const fullReclassified = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(secondReadAtMs),
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.some(desktopSnapshot()),
      snapshots: legacySnapshots,
      health,
    });
    expect(reclassified.incremental).toBeUndefined();
    expect(reclassified.buckets).toEqual(fullReclassified.buckets);
    expect(reclassified.legacyBackendBuckets).toEqual(fullReclassified.legacyBackendBuckets);
    expect(
      reclassified.legacyBackendBuckets.find(
        (bucket) => DateTime.toEpochMillis(bucket.startedAt) === STARTED_AT_MS + 20_000,
      )?.ioWriteBytes,
    ).toBe(0);

    const clearedDesktop = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(secondReadAtMs),
      windowMs,
      bucketMs,
      sinceTimestamp: lastStartedAtMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: legacySnapshots,
      health,
    });
    expect(clearedDesktop.incremental).toBeUndefined();
    expect(clearedDesktop.legacyBackendBuckets).toHaveLength(fullReclassified.buckets.length);

    // Even when only the preceding baseline snapshot omits externalProcesses, in-window snapshots
    // with pid-only externalProcesses inherit its classification.
    const mixedSnapshots = [
      legacySnapshots[0]!,
      ...buildSnapshots([{ pid: ELECTRON_PID }]).slice(1),
    ];
    const mixedSecond = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(secondReadAtMs),
      windowMs,
      bucketMs,
      sinceTimestamp: lastStartedAtMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.some(desktopSnapshot()),
      snapshots: mixedSnapshots,
      health,
    });
    expect(mixedSecond.incremental).toBeUndefined();
    expect(
      mixedSecond.legacyBackendBuckets.find(
        (bucket) => DateTime.toEpochMillis(bucket.startedAt) === STARTED_AT_MS + 20_000,
      )?.ioWriteBytes,
    ).toBe(0);

    // Explicit empty externalProcesses records no desktop roots, so desktopSnapshot changes cannot
    // reclassify historical buckets and incremental slicing stays enabled.
    const explicitEmptySnapshots = buildSnapshots([]);
    const explicitDelta = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(secondReadAtMs),
      windowMs,
      bucketMs,
      sinceTimestamp: lastStartedAtMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.some(desktopSnapshot()),
      snapshots: explicitEmptySnapshots,
      health,
    });
    const fullExplicit = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(secondReadAtMs),
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.some(desktopSnapshot()),
      snapshots: explicitEmptySnapshots,
      health,
    });
    expect(explicitDelta.incremental).toBe(true);
    expect(explicitDelta.buckets).toEqual([
      fullExplicit.buckets[0],
      fullExplicit.buckets[fullExplicit.buckets.length - 1],
    ]);
    expect(explicitDelta.legacyBackendBuckets).toEqual([
      fullExplicit.legacyBackendBuckets[0],
      fullExplicit.legacyBackendBuckets[fullExplicit.legacyBackendBuckets.length - 1],
    ]);
  });

  it("summarizes per-process deltas from the preceding baseline and splits a reused PID", () => {
    const windowMs = 20_000;
    const bucketMs = 10_000;
    const readAtMs = STARTED_AT_MS + 30_000;
    const precedingAtMs = STARTED_AT_MS + 5_000;
    const firstInWindowAtMs = STARTED_AT_MS + 15_000;
    const secondInWindowAtMs = STARTED_AT_MS + 25_000;

    const makeSnap = (
      sequence: number,
      sampledAtUnixMs: number,
      processes: ReadonlyArray<ResourceMonitorProcessSample>,
    ): ResourceMonitorSnapshotEvent => ({
      version: 3,
      type: "snapshot",
      sequence,
      sampledAtUnixMs,
      collectionDurationMicros: 100,
      scannedProcessCount: processes.length,
      retainedProcessCount: processes.length,
      inaccessibleProcessCount: 0,
      externalProcesses: [],
      processes: [...processes],
    });

    const preceding = makeSnap(1, precedingAtMs, [
      processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 10 }),
      processSample({
        pid: CHILD_PID,
        ppid: SERVER_PID,
        startTimeMs: 30,
        cpuTimeMs: 100,
        cpuPercent: 90,
        residentBytes: 99_999,
        ioWriteBytes: 1_000,
      }),
    ]);
    const inWindow1 = makeSnap(2, firstInWindowAtMs, [
      processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 10 }),
      processSample({
        pid: CHILD_PID,
        ppid: SERVER_PID,
        startTimeMs: 30,
        cpuTimeMs: 300,
        cpuPercent: 2,
        residentBytes: 2_048,
        ioWriteBytes: 3_000,
      }),
    ]);
    const inWindow2 = makeSnap(3, secondInWindowAtMs, [
      processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 10 }),
      processSample({
        pid: CHILD_PID,
        ppid: SERVER_PID,
        startTimeMs: 99,
        cpuTimeMs: 50,
        cpuPercent: 5,
        residentBytes: 4_096,
        ioWriteBytes: 500,
      }),
    ]);

    const history = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(readAtMs),
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: [preceding, inWindow1, inWindow2],
      health,
    });

    const originalChild = history.topProcesses.find(
      (process) => process.identity.pid === CHILD_PID && process.identity.startTimeMs === 30,
    );
    const reusedChild = history.topProcesses.find(
      (process) => process.identity.pid === CHILD_PID && process.identity.startTimeMs === 99,
    );

    expect(originalChild).toMatchObject({
      sampleCount: 1,
      firstSeenAt: DateTime.makeUnsafe(precedingAtMs),
      lastSeenAt: DateTime.makeUnsafe(firstInWindowAtMs),
      cpuTimeMs: 100,
      ioWriteBytes: 1_000,
      peakRssBytes: 2_048,
      maxCpuPercent: 2,
    });
    expect(reusedChild).toMatchObject({
      sampleCount: 1,
      firstSeenAt: DateTime.makeUnsafe(secondInWindowAtMs),
      lastSeenAt: DateTime.makeUnsafe(secondInWindowAtMs),
      cpuTimeMs: 0,
      ioWriteBytes: 0,
      peakRssBytes: 4_096,
    });
  });

  it("recomputes an incremental bucket past the 30s horizon when a startless Electron root appears", () => {
    const bucketMs = 10_000;
    const windowMs = 60_000;
    const secondReadAtMs = STARTED_AT_MS + 68_000;
    const makeElectronSnap = (
      sequence: number,
      sampledAtUnixMs: number,
      includeElectron: boolean,
      electronWriteBytes: number,
    ): ResourceMonitorSnapshotEvent => {
      const processes = [
        processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 10 }),
        ...(includeElectron
          ? [
              processSample({
                pid: ELECTRON_PID,
                ppid: 1,
                startTimeMs: 20,
                name: "electron",
                command: "electron",
                ioWriteBytes: electronWriteBytes,
              }),
            ]
          : []),
      ];
      return {
        version: 3,
        type: "snapshot",
        sequence,
        sampledAtUnixMs,
        collectionDurationMicros: 100,
        scannedProcessCount: processes.length,
        retainedProcessCount: processes.length,
        inaccessibleProcessCount: 0,
        externalProcesses: includeElectron ? [{ pid: ELECTRON_PID }] : [],
        processes,
      };
    };

    const snapshots = [
      makeElectronSnap(1, STARTED_AT_MS + 4_000, false, 0),
      makeElectronSnap(2, STARTED_AT_MS + 9_000, false, 0),
      makeElectronSnap(3, STARTED_AT_MS + 45_000, true, 1_000),
      makeElectronSnap(4, STARTED_AT_MS + 61_000, true, 3_000),
      makeElectronSnap(5, STARTED_AT_MS + 66_000, true, 5_000),
    ];

    const delta = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(secondReadAtMs),
      windowMs,
      bucketMs,
      sinceTimestamp: STARTED_AT_MS + 60_000,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots,
      health,
    });
    const full = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(secondReadAtMs),
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots,
      health,
    });

    expect(delta.incremental).toBe(true);
    const fortySecondDelta = delta.buckets.find(
      (bucket) => DateTime.toEpochMillis(bucket.startedAt) === STARTED_AT_MS + 40_000,
    );
    const fortySecondFull = full.buckets.find(
      (bucket) => DateTime.toEpochMillis(bucket.startedAt) === STARTED_AT_MS + 40_000,
    );
    expect(fortySecondDelta).toBeDefined();
    expect(fortySecondDelta).toEqual(fortySecondFull);
    expect(
      delta.legacyBackendBuckets.find(
        (bucket) => DateTime.toEpochMillis(bucket.startedAt) === STARTED_AT_MS + 40_000,
      ),
    ).toEqual(
      full.legacyBackendBuckets.find(
        (bucket) => DateTime.toEpochMillis(bucket.startedAt) === STARTED_AT_MS + 40_000,
      ),
    );
  });
});

describe("buildResourceTelemetryHistory tree replay", () => {
  const GIT_PID = 302;
  const ELECTRON_ROOT = { pid: ELECTRON_PID, startTimeMs: ELECTRON_PID * 100 };
  const read = (
    snapshots: ReadonlyArray<ResourceMonitorSnapshotEvent>,
    readAtMs: number,
    sinceTimestamp?: number,
  ) =>
    buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(readAtMs),
      windowMs: 60_000,
      bucketMs: 10_000,
      sinceTimestamp,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.some(400),
      desktopSnapshot: Option.some(desktopSnapshot()),
      snapshots,
      health,
    });

  // Server -> node provider -> shell -> git, plus an Electron root with a renderer.
  function treeSnapshot(
    sequence: number,
    change: (process: ResourceMonitorProcessSample) => ResourceMonitorProcessSample = (p) => p,
    options: Parameters<typeof snapshot>[4] = { externalProcesses: [ELECTRON_ROOT] },
  ): ResourceMonitorSnapshotEvent {
    const tree: ReadonlyArray<readonly [pid: number, ppid: number, name: string]> = [
      [SERVER_PID, 1, "t3"],
      [ELECTRON_PID, 1, "electron"],
      [ELECTRON_PID + 1, ELECTRON_PID, "renderer"],
      [CHILD_PID, SERVER_PID, "node"],
      [CHILD_PID + 1, CHILD_PID, "zsh"],
      [GIT_PID, CHILD_PID + 1, "git"],
    ];
    const processes = tree.map(([pid, ppid, name]) =>
      change(
        processSample({
          pid,
          ppid,
          startTimeMs: pid * 100,
          name,
          command: name === "node" ? "codex" : name,
          cpuTimeMs: sequence * (pid % 7) * 40,
          residentBytes: pid * 1_000 + sequence,
          ioReadBytes: sequence * pid,
          ioWriteBytes: sequence * 2 * pid,
        }),
      ),
    );
    return {
      ...snapshot(sequence, STARTED_AT_MS + sequence * 1_000, 0, 0, options),
      processes,
    };
  }

  it("reuses the tree layout for unchanged samples without re-walking parent links", () => {
    let parentLinkReads = 0;
    const counted = ({ ppid, ...rest }: ResourceMonitorProcessSample) => ({
      ...rest,
      get ppid() {
        parentLinkReads += 1;
        return ppid;
      },
    });
    const snapshots = Array.from({ length: 60 }, (_, index) => treeSnapshot(index + 1, counted));
    read(snapshots.slice(0, 1), STARTED_AT_MS + 1_500);
    const firstSampleReads = parentLinkReads;
    parentLinkReads = 0;
    read(snapshots, STARTED_AT_MS + 60_500);
    const readsPerUnchangedSample = (parentLinkReads - firstSampleReads) / (snapshots.length - 1);
    expect(
      readsPerUnchangedSample,
      "parent links re-walked per unchanged process tree sample",
    ).toBeLessThanOrEqual(2 * snapshots[0]!.processes.length);
  });

  it("matches a full merge of every sample across tree changes", () => {
    const update =
      (pid: number, fields: Partial<ResourceMonitorProcessSample>) => (sequence: number) =>
        treeSnapshot(sequence, (process) =>
          process.pid === pid ? { ...process, ...fields } : process,
        );
    const roots =
      (externalProcesses: ResourceMonitorSnapshotEvent["externalProcesses"]) =>
      (sequence: number) =>
        treeSnapshot(sequence, undefined, { externalProcesses });
    const withProcesses =
      (edit: (processes: ResourceMonitorProcessSample[]) => ResourceMonitorProcessSample[]) =>
      (sequence: number) => {
        const sample = treeSnapshot(sequence);
        return { ...sample, processes: edit([...sample.processes]) };
      };
    const base = (sequence: number) => treeSnapshot(sequence);
    // Runs of three samples, each change between unchanged runs so one field must invalidate the
    // layout, and a 40s gap before the last run.
    const runs = [
      base,
      update(CHILD_PID, { cpuTimeMs: 5 }),
      base,
      update(GIT_PID, { startTimeMs: 9_999 }),
      base,
      update(ELECTRON_PID + 1, { ppid: SERVER_PID }),
      base,
      update(CHILD_PID, { command: "claude" }),
      base,
      update(GIT_PID, { name: "git-remote-https" }),
      base,
      update(ELECTRON_PID + 1, { command: "renderer --type=renderer" }),
      base,
      update(ELECTRON_PID + 1, { electronRole: "gpu" }),
      base,
      withProcesses((processes) => processes.filter((process) => process.pid !== GIT_PID)),
      base,
      roots([]),
      base,
      roots([{ pid: ELECTRON_PID, startTimeMs: 50_000 }]),
      base,
      roots([{ pid: ELECTRON_PID }]),
      roots(undefined),
      base,
      withProcesses((processes) => [...processes, { ...processes[5]!, ppid: 1, startTimeMs: 1 }]),
      base,
    ];
    const snapshots = runs.flatMap((run, runIndex) =>
      [1, 2, 3].map((offset) => {
        const sample = run(runIndex * 3 + offset);
        const gapMs = runIndex === runs.length - 1 ? 40_000 : 0;
        return { ...sample, sampledAtUnixMs: sample.sampledAtUnixMs + gapMs };
      }),
    );
    // A repeated identical server row changes no output but leaves no layout to reuse.
    const fullMerge = snapshots.map((sample) => ({
      ...sample,
      processes: [...sample.processes, sample.processes[0]!],
    }));
    // Read as each run ends, while its last sample still sets every process's latest fields.
    for (const readAtMs of snapshots
      .filter((_, index) => index % 3 === 2)
      .map((sample) => sample.sampledAtUnixMs + 500)) {
      for (const sinceTimestamp of [undefined, readAtMs - 10_000]) {
        expect(read(snapshots, readAtMs, sinceTimestamp)).toEqual(
          read(fullMerge, readAtMs, sinceTimestamp),
        );
      }
    }
  });
});
