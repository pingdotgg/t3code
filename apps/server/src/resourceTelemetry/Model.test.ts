import {
  type DesktopElectronProcessMetric,
  type DesktopHostTelemetrySnapshot,
  type ResourceMonitorProcessSample,
  type ResourceMonitorSnapshotEvent,
  ResourceTelemetryAggregate,
  ResourceTelemetryProcess,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { emptyTelemetryCounters, mergeProcesses, type MergeProcessesResult } from "./Model.ts";

const SERVER_PID = 100;
const BASE_TIME_MS = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-06-17T12:00:00.000Z"));
const encodeProcess = Schema.encodeSync(ResourceTelemetryProcess);
const encodeAggregate = Schema.encodeSync(ResourceTelemetryAggregate);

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

function nativeSnapshot(
  sampledAtUnixMs: number,
  processes: ReadonlyArray<ResourceMonitorProcessSample>,
  sequence = 1,
): ResourceMonitorSnapshotEvent {
  return {
    version: 3,
    type: "snapshot",
    sequence,
    sampledAtUnixMs,
    collectionDurationMicros: 250,
    scannedProcessCount: processes.length,
    retainedProcessCount: processes.length,
    inaccessibleProcessCount: 0,
    processes: [...processes],
  };
}

function electronMetric(
  input: Partial<DesktopElectronProcessMetric> &
    Pick<DesktopElectronProcessMetric, "pid" | "creationTimeMs" | "type">,
): DesktopElectronProcessMetric {
  return {
    cpuPercent: 0,
    idleWakeupsPerSecond: 0,
    workingSetBytes: 1_024,
    peakWorkingSetBytes: 2_048,
    ...input,
  };
}

function desktopSnapshot(
  sampledAtUnixMs: number,
  electronProcesses: ReadonlyArray<DesktopElectronProcessMetric>,
): DesktopHostTelemetrySnapshot {
  const sampledAt = DateTime.makeUnsafe(sampledAtUnixMs);
  return {
    version: 1,
    type: "desktopTelemetry",
    sequence: 1,
    sampledAtUnixMs,
    electronPid: electronProcesses[0]?.pid ?? 10_000,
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
    electronProcesses: [...electronProcesses],
  };
}

function merge(input: {
  readonly native: ResourceMonitorSnapshotEvent;
  readonly desktop?: DesktopHostTelemetrySnapshot;
  readonly previous?: MergeProcessesResult;
  readonly sidecarPid?: number;
}): MergeProcessesResult {
  return mergeProcesses({
    serverPid: SERVER_PID,
    sidecarPid: Option.fromUndefinedOr(input.sidecarPid),
    fallbackSampledAtMs: input.native.sampledAtUnixMs,
    nativeSnapshot: Option.some(input.native),
    desktopSnapshot: Option.fromUndefinedOr(input.desktop),
    previous: input.previous?.previous ?? new Map(),
    counters: input.previous?.counters ?? emptyTelemetryCounters(),
    updatePrevious: true,
  });
}

describe("resource telemetry process model", () => {
  it("builds complete descendant depths and isolates monitor overhead", () => {
    const result = merge({
      sidecarPid: 900,
      native: nativeSnapshot(BASE_TIME_MS, [
        processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 }),
        processSample({ pid: 200, ppid: SERVER_PID, startTimeMs: 2_000 }),
        processSample({ pid: 201, ppid: 200, startTimeMs: 3_000 }),
        processSample({ pid: 202, ppid: 201, startTimeMs: 4_000 }),
        processSample({ pid: 900, ppid: SERVER_PID, startTimeMs: 5_000 }),
      ]),
    });

    expect(result.processes.map((process) => [process.identity.pid, process.depth])).toEqual([
      [100, 0],
      [200, 1],
      [201, 2],
      [202, 3],
      [900, 1],
    ]);
    expect(result.processes.find((process) => process.identity.pid === 900)?.category).toBe(
      "resource-monitor",
    );
    expect(result.groups.backend.processCount).toBe(4);
    expect(result.groups.monitor.processCount).toBe(1);
    expect(result.groups.monitor.processStarts).toBe(1);
    expect(result.groups.allT3.processStarts).toBe(5);
  });

  it("deduplicates Electron metrics and classifies Electron descendants", () => {
    const electronStart = 10_000;
    const result = merge({
      native: nativeSnapshot(BASE_TIME_MS, [
        processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 }),
        processSample({ pid: 300, ppid: 1, startTimeMs: electronStart }),
        processSample({ pid: 301, ppid: 300, startTimeMs: electronStart + 1 }),
        processSample({
          pid: 302,
          ppid: 300,
          startTimeMs: electronStart + 2,
          name: "Electron Helper",
          command: "Electron Helper",
          electronRole: "renderer",
        }),
      ]),
      desktop: desktopSnapshot(BASE_TIME_MS, [
        electronMetric({
          pid: 300,
          creationTimeMs: electronStart + 500,
          type: "Browser",
          name: "electron",
        }),
        electronMetric({
          pid: 301,
          creationTimeMs: electronStart + 500,
          type: "Utility",
          name: "network-service",
        }),
      ]),
    });

    expect(result.processes.filter((process) => process.identity.pid === 300)).toHaveLength(1);
    expect(result.processes.find((process) => process.identity.pid === 300)?.category).toBe(
      "electron-main",
    );
    expect(result.processes.find((process) => process.identity.pid === 301)?.category).toBe(
      "electron-utility",
    );
    expect(result.processes.find((process) => process.identity.pid === 301)?.depth).toBe(1);
    expect(result.processes.find((process) => process.identity.pid === 302)?.category).toBe(
      "electron-renderer",
    );
    expect(result.groups.electron.processCount).toBe(3);
  });

  it("keeps backend descendants out of desktop totals when Electron launches the server", () => {
    const samples = [
      processSample({ pid: 300, ppid: 1, startTimeMs: 1_000, cpuPercent: 2 }),
      processSample({ pid: SERVER_PID, ppid: 300, startTimeMs: 2_000, cpuPercent: 5 }),
      processSample({ pid: 200, ppid: SERVER_PID, startTimeMs: 3_000, cpuPercent: 400 }),
      processSample({ pid: 201, ppid: 200, startTimeMs: 4_000, cpuPercent: 100 }),
      processSample({ pid: 301, ppid: 300, startTimeMs: 3_000, cpuPercent: 3 }),
      processSample({ pid: 900, ppid: SERVER_PID, startTimeMs: 3_000, cpuPercent: 1 }),
    ];
    const desktop = desktopSnapshot(BASE_TIME_MS, [
      electronMetric({ pid: 300, creationTimeMs: 1_000, type: "Browser" }),
    ]);
    const first = merge({
      sidecarPid: 900,
      native: nativeSnapshot(BASE_TIME_MS, samples),
      desktop,
    });
    const result = merge({
      sidecarPid: 900,
      previous: first,
      native: nativeSnapshot(
        BASE_TIME_MS + 1_000,
        samples.map((sample) => ({
          ...sample,
          cpuTimeMs: sample.cpuPercent * 10,
          ioReadBytes: sample.cpuPercent * 100,
          ioWriteBytes: sample.cpuPercent * 200,
        })),
        2,
      ),
      desktop,
    });

    expect(result.processes.find((process) => process.identity.pid === 200)?.category).toBe(
      "server-child",
    );
    expect(result.processes.find((process) => process.identity.pid === 201)?.category).toBe(
      "server-child",
    );
    expect(result.groups.backend).toMatchObject({
      processCount: 3,
      currentCpuPercent: 505,
      cpuTimeMs: 5_050,
      currentRssBytes: 3_072,
      ioReadBytes: 50_500,
      ioWriteBytes: 101_000,
      processStarts: 3,
    });
    expect(result.groups.electron).toMatchObject({
      processCount: 2,
      currentCpuPercent: 5,
      cpuTimeMs: 50,
      currentRssBytes: 2_048,
      ioReadBytes: 500,
      ioWriteBytes: 1_000,
      processStarts: 2,
    });
    expect(result.groups.monitor.processCount).toBe(1);
    expect(result.groups.allT3.currentCpuPercent).toBe(511);
    expect(result.groups.allT3.currentRssBytes).toBe(6_144);
  });

  it("ignores stale Electron metrics after PID reuse", () => {
    const result = merge({
      native: nativeSnapshot(BASE_TIME_MS, [
        processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 }),
        processSample({ pid: 300, ppid: SERVER_PID, startTimeMs: 50_000 }),
      ]),
      desktop: desktopSnapshot(BASE_TIME_MS, [
        electronMetric({
          pid: 300,
          creationTimeMs: 10_000,
          type: "Browser",
        }),
      ]),
    });

    expect(result.processes.find((process) => process.identity.pid === 300)?.category).toBe(
      "server-child",
    );
    expect(result.groups.electron.processCount).toBe(0);
  });

  it("derives cumulative CPU time for synthetic Electron-only processes", () => {
    const first = merge({
      native: nativeSnapshot(BASE_TIME_MS, [
        processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 }),
      ]),
      desktop: desktopSnapshot(BASE_TIME_MS, [
        electronMetric({
          pid: 300,
          creationTimeMs: 10_000,
          type: "Browser",
          cpuPercent: 50,
        }),
      ]),
    });
    const second = merge({
      previous: first,
      native: nativeSnapshot(
        BASE_TIME_MS + 1_000,
        [processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 })],
        2,
      ),
      desktop: desktopSnapshot(BASE_TIME_MS + 1_000, [
        electronMetric({
          pid: 300,
          creationTimeMs: 10_000,
          type: "Browser",
          cpuPercent: 50,
        }),
      ]),
    });

    expect(second.processes.find((process) => process.identity.pid === 300)?.cpuTimeMs).toBe(500);
    expect(second.groups.electron.cpuTimeMs).toBe(500);
  });

  it("uses the native timestamp for native cumulative-counter deltas", () => {
    const first = merge({
      native: nativeSnapshot(BASE_TIME_MS, [
        processSample({
          pid: SERVER_PID,
          ppid: 1,
          startTimeMs: 1_000,
          cpuTimeMs: 1_000,
        }),
      ]),
      desktop: desktopSnapshot(BASE_TIME_MS + 10_000, []),
    });
    const second = merge({
      previous: first,
      native: nativeSnapshot(
        BASE_TIME_MS + 1_000,
        [
          processSample({
            pid: SERVER_PID,
            ppid: 1,
            startTimeMs: 1_000,
            cpuTimeMs: 1_500,
          }),
        ],
        2,
      ),
      desktop: desktopSnapshot(BASE_TIME_MS + 11_000, []),
    });

    expect(second.processes[0]?.cpuPercent).toBe(50);
    expect(second.groups.backend.cpuTimeMs).toBe(500);
  });

  it("does not advance synthetic CPU time when reusing the same desktop sample", () => {
    const metric = electronMetric({
      pid: 300,
      creationTimeMs: 10_000,
      type: "Browser",
      cpuPercent: 50,
    });
    const first = merge({
      native: nativeSnapshot(BASE_TIME_MS, [
        processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 }),
      ]),
      desktop: desktopSnapshot(BASE_TIME_MS, [metric]),
    });
    const second = merge({
      previous: first,
      native: nativeSnapshot(
        BASE_TIME_MS + 1_000,
        [processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 })],
        2,
      ),
      desktop: desktopSnapshot(BASE_TIME_MS, [metric]),
    });

    expect(second.processes.find((process) => process.identity.pid === 300)?.cpuTimeMs).toBe(0);
    expect(second.groups.electron.cpuTimeMs).toBe(0);
  });

  it("does not apply an explicit Electron root to a reused PID", () => {
    const first = mergeProcesses({
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      electronRootPids: new Set([300]),
      fallbackSampledAtMs: BASE_TIME_MS,
      nativeSnapshot: Option.some(
        nativeSnapshot(BASE_TIME_MS, [
          processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 }),
          processSample({ pid: 300, ppid: 1, startTimeMs: 10_000 }),
        ]),
      ),
      desktopSnapshot: Option.some(
        desktopSnapshot(BASE_TIME_MS, [
          electronMetric({
            pid: 300,
            creationTimeMs: 10_000,
            type: "Browser",
          }),
        ]),
      ),
      previous: new Map(),
      counters: emptyTelemetryCounters(),
      updatePrevious: true,
    });
    const reused = mergeProcesses({
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      electronRootPids: new Set([300]),
      fallbackSampledAtMs: BASE_TIME_MS + 1_000,
      nativeSnapshot: Option.some(
        nativeSnapshot(
          BASE_TIME_MS + 1_000,
          [
            processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 }),
            processSample({ pid: 300, ppid: SERVER_PID, startTimeMs: 20_000 }),
          ],
          2,
        ),
      ),
      desktopSnapshot: Option.none(),
      previous: first.previous,
      counters: first.counters,
      updatePrevious: true,
    });

    expect(reused.processes.find((process) => process.identity.pid === 300)?.category).toBe(
      "server-child",
    );
    expect(reused.groups.electron.processCount).toBe(0);
  });

  it("rounds fractional estimated CPU time to contract integers", () => {
    const server = [processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 })];
    const browser = [
      electronMetric({ pid: 300, creationTimeMs: 10_000, type: "Browser", cpuPercent: 2.5 }),
    ];
    const first = merge({
      native: nativeSnapshot(BASE_TIME_MS, server),
      desktop: desktopSnapshot(BASE_TIME_MS, browser),
    });
    const second = merge({
      previous: first,
      native: nativeSnapshot(BASE_TIME_MS + 1_001, server, 2),
      desktop: desktopSnapshot(BASE_TIME_MS + 1_001, browser),
    });

    const electronProcess = second.processes.find((process) => process.identity.pid === 300);
    if (!electronProcess) throw new Error("expected synthetic Electron process");
    expect(encodeProcess(electronProcess).cpuTimeMs).toBe(25);
    expect(encodeAggregate(second.groups.electron).cpuTimeMs).toBe(25);
  });

  it("derives rates from cumulative counters and preserves I/O semantics", () => {
    const first = merge({
      native: nativeSnapshot(BASE_TIME_MS, [
        processSample({
          pid: SERVER_PID,
          ppid: 1,
          startTimeMs: 1_000,
          cpuTimeMs: 1_000,
          ioReadBytes: 10_000,
          ioWriteBytes: 20_000,
          ioSemantics: "all-io",
        }),
      ]),
    });
    const second = merge({
      previous: first,
      native: nativeSnapshot(
        BASE_TIME_MS + 1_000,
        [
          processSample({
            pid: SERVER_PID,
            ppid: 1,
            startTimeMs: 1_000,
            cpuTimeMs: 1_250,
            ioReadBytes: 12_000,
            ioWriteBytes: 23_000,
            ioSemantics: "all-io",
          }),
        ],
        2,
      ),
    });
    const server = second.processes[0]!;

    expect(server.cpuPercent).toBe(25);
    expect(server.ioReadBytesPerSecond).toBe(2_000);
    expect(server.ioWriteBytesPerSecond).toBe(3_000);
    expect(server.ioSemantics).toBe("all-io");
    expect(second.groups.backend.cpuTimeMs).toBe(250);
    expect(second.groups.backend.ioReadBytes).toBe(2_000);
    expect(second.groups.backend.ioWriteBytes).toBe(3_000);
  });

  it("preserves native rates while applying a desktop-only update", () => {
    const first = merge({
      native: nativeSnapshot(BASE_TIME_MS, [
        processSample({
          pid: SERVER_PID,
          ppid: 1,
          startTimeMs: 1_000,
          cpuTimeMs: 1_000,
          ioReadBytes: 10_000,
          ioWriteBytes: 20_000,
        }),
      ]),
    });
    const second = merge({
      previous: first,
      native: nativeSnapshot(
        BASE_TIME_MS + 1_000,
        [
          processSample({
            pid: SERVER_PID,
            ppid: 1,
            startTimeMs: 1_000,
            cpuTimeMs: 1_250,
            ioReadBytes: 12_000,
            ioWriteBytes: 23_000,
          }),
        ],
        2,
      ),
    });
    const desktopOnly = mergeProcesses({
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      fallbackSampledAtMs: BASE_TIME_MS + 1_000,
      nativeSnapshot: Option.some(
        nativeSnapshot(
          BASE_TIME_MS + 1_000,
          [
            processSample({
              pid: SERVER_PID,
              ppid: 1,
              startTimeMs: 1_000,
              cpuTimeMs: 1_250,
              ioReadBytes: 12_000,
              ioWriteBytes: 23_000,
            }),
          ],
          2,
        ),
      ),
      desktopSnapshot: Option.some(desktopSnapshot(BASE_TIME_MS + 1_500, [])),
      previous: second.previous,
      counters: second.counters,
      updatePrevious: false,
    });

    expect(desktopOnly.processes[0]?.cpuPercent).toBe(25);
    expect(desktopOnly.processes[0]?.ioReadBytesPerSecond).toBe(2_000);
    expect(desktopOnly.processes[0]?.ioWriteBytesPerSecond).toBe(3_000);
    expect(desktopOnly.sampledAtMs).toBe(BASE_TIME_MS + 1_500);
  });

  it("resets deltas when counters decrease or the sampling gap is unsafe", () => {
    const first = merge({
      native: nativeSnapshot(BASE_TIME_MS, [
        processSample({
          pid: SERVER_PID,
          ppid: 1,
          startTimeMs: 1_000,
          cpuTimeMs: 1_000,
          ioReadBytes: 10_000,
          ioWriteBytes: 20_000,
        }),
      ]),
    });
    const decreased = merge({
      previous: first,
      native: nativeSnapshot(
        BASE_TIME_MS + 1_000,
        [
          processSample({
            pid: SERVER_PID,
            ppid: 1,
            startTimeMs: 1_000,
            cpuTimeMs: 100,
            ioReadBytes: 100,
            ioWriteBytes: 200,
          }),
        ],
        2,
      ),
    });
    const delayed = merge({
      previous: decreased,
      native: nativeSnapshot(
        BASE_TIME_MS + 90_000,
        [
          processSample({
            pid: SERVER_PID,
            ppid: 1,
            startTimeMs: 1_000,
            cpuTimeMs: 10_000,
            ioReadBytes: 100_000,
            ioWriteBytes: 200_000,
          }),
        ],
        3,
      ),
    });

    expect(decreased.processes[0]?.cpuPercent).toBe(0);
    expect(decreased.processes[0]?.ioReadBytesPerSecond).toBe(0);
    expect(decreased.processes[0]?.ioWriteBytesPerSecond).toBe(0);
    expect(delayed.processes[0]?.cpuPercent).toBe(0);
    expect(delayed.processes[0]?.ioReadBytesPerSecond).toBe(0);
    expect(delayed.processes[0]?.ioWriteBytesPerSecond).toBe(0);
    expect(delayed.groups.backend.cpuTimeMs).toBe(0);
    expect(delayed.groups.backend.ioReadBytes).toBe(0);
    expect(delayed.groups.backend.ioWriteBytes).toBe(0);
  });

  it("treats reused PIDs as an exit plus a new process", () => {
    const first = merge({
      native: nativeSnapshot(BASE_TIME_MS, [
        processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 }),
        processSample({ pid: 200, ppid: SERVER_PID, startTimeMs: 2_000 }),
      ]),
    });
    const second = merge({
      previous: first,
      native: nativeSnapshot(
        BASE_TIME_MS + 1_000,
        [
          processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 }),
          processSample({
            pid: 200,
            ppid: SERVER_PID,
            startTimeMs: 9_000,
            cpuTimeMs: 999,
            ioReadBytes: 999,
            ioWriteBytes: 999,
          }),
        ],
        2,
      ),
    });
    const reused = second.processes.find((process) => process.identity.pid === 200)!;

    expect(reused.identity.startTimeMs).toBe(9_000);
    expect(reused.cpuPercent).toBe(0);
    expect(reused.ioReadBytesPerSecond).toBe(0);
    expect(second.groups.backend.processStarts).toBe(3);
    expect(second.groups.backend.processExits).toBe(1);
  });

  it("keeps a startless Electron root only when its previous sample has the same identity", () => {
    const first = merge({
      native: nativeSnapshot(BASE_TIME_MS, [
        processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 }),
        processSample({ pid: 300, ppid: 1, startTimeMs: 10_000 }),
        processSample({ pid: 301, ppid: 1, startTimeMs: 11_000 }),
      ]),
      desktop: desktopSnapshot(BASE_TIME_MS, [
        electronMetric({ pid: 300, creationTimeMs: 10_000, type: "Browser" }),
      ]),
    });
    const previous = new Map(first.previous);
    using valuesSpy = vi.spyOn(previous, "values");

    const next = (electronStartTimeMs: number) =>
      mergeProcesses({
        serverPid: SERVER_PID,
        sidecarPid: Option.none(),
        fallbackSampledAtMs: BASE_TIME_MS + 1_000,
        nativeSnapshot: Option.some(
          nativeSnapshot(
            BASE_TIME_MS + 1_000,
            [
              processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 }),
              processSample({ pid: 300, ppid: 1, startTimeMs: electronStartTimeMs }),
              processSample({ pid: 301, ppid: 1, startTimeMs: 11_000 }),
            ],
            2,
          ),
        ),
        desktopSnapshot: Option.none(),
        electronRootPids: new Set([300, 301]),
        previous,
        counters: first.counters,
        updatePrevious: true,
      });
    const categoryOf = (result: MergeProcessesResult, pid: number) =>
      result.processes.find((process) => process.identity.pid === pid)?.category;

    const same = next(10_000);
    expect(categoryOf(same, 300)).toBe("electron-main");
    expect(categoryOf(same, 301)).toBe("server-child");
    expect(categoryOf(next(10_500), 300)).toBe("server-child");
    expect(valuesSpy).not.toHaveBeenCalled();
  });
});
