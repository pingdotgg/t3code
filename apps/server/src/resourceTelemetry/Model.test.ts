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

import {
  emptyTelemetryCounters,
  macAgentUsage,
  mergeProcesses,
  processIdentityKey,
  type MergeProcessesResult,
  type ProcessState,
} from "./Model.ts";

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
  it("charges tools to their agent without double counting a shared server or a reused PID", () => {
    const roots = new Map([
      [2, { agent: "claude", threadId: "thread", registeredAt: 1000 }],
      [3, { agent: "codex", registeredAt: 1000 }],
      [4, { agent: "pi", threadId: "stale", registeredAt: 1000 }],
    ]);
    const row = (pid: number, ppid: number, startTimeMs = 1000) => ({
      pid,
      ppid,
      startTimeMicros: startTimeMs * 1000,
      name: "node",
      footprintBytes: 100,
    });
    expect(
      macAgentUsage(roots, [
        row(1, 0),
        row(5, 2),
        { ...row(2, 1), footprintBytes: 75 },
        row(3, 2),
        row(4, 2, 2000),
      ]),
    ).toEqual([
      { agent: "claude", threadId: "thread", memoryBytes: 275, cpuCores: null },
      { agent: "codex", threadId: null, memoryBytes: 100, cpuCores: null },
    ]);
  });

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

  it("matches startless Electron roots by identity key without scanning previous entries", () => {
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

    const previous = new Map<string, ProcessState>(first.previous);
    const electronEntry = first.previous.get(processIdentityKey(300, 10_000))!;
    const nullStart = null as unknown as number;
    const undefinedStart = undefined as unknown as number;
    previous.set(processIdentityKey(400, undefinedStart), {
      ...electronEntry,
      process: {
        ...electronEntry.process,
        identity: { pid: 400, startTimeMs: undefinedStart },
      },
    });
    previous.set(processIdentityKey(401, nullStart), {
      ...electronEntry,
      process: {
        ...electronEntry.process,
        identity: { pid: 401, startTimeMs: nullStart },
      },
    });
    previous.set(processIdentityKey(402, Number.NaN), {
      ...electronEntry,
      process: {
        ...electronEntry.process,
        identity: { pid: 402, startTimeMs: Number.NaN },
      },
    });

    using valuesSpy = vi.spyOn(previous, "values");
    const result = mergeProcesses({
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      fallbackSampledAtMs: BASE_TIME_MS + 1_000,
      nativeSnapshot: Option.some(
        nativeSnapshot(
          BASE_TIME_MS + 1_000,
          [
            processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 }),
            processSample({ pid: 300, ppid: 1, startTimeMs: 10_000 }),
            processSample({ pid: 301, ppid: 1, startTimeMs: 11_000 }),
            processSample({ pid: 302, ppid: 1, startTimeMs: 12_000 }),
            processSample({ pid: 400, ppid: 1, startTimeMs: undefinedStart }),
            processSample({ pid: 401, ppid: 1, startTimeMs: nullStart }),
            processSample({ pid: 402, ppid: 1, startTimeMs: Number.NaN }),
          ],
          2,
        ),
      ),
      desktopSnapshot: Option.none(),
      electronRootPids: new Set([300, 301, 302, 400, 401, 402]),
      previous,
      counters: first.counters,
      updatePrevious: true,
    });

    const categoryOf = (pid: number) =>
      result.processes.find((process) => process.identity.pid === pid)?.category;

    expect(categoryOf(300)).toBe("electron-main");
    expect(categoryOf(301)).toBe("server-child");
    expect(categoryOf(302)).toBe("server-child");
    expect(categoryOf(400)).toBe("electron-main");
    expect(categoryOf(401)).toBe("electron-main");
    expect(categoryOf(402)).toBe("server-child");
    expect(valuesSpy).not.toHaveBeenCalled();

    const mismatched = mergeProcesses({
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      fallbackSampledAtMs: BASE_TIME_MS + 1_000,
      nativeSnapshot: Option.some(
        nativeSnapshot(
          BASE_TIME_MS + 1_000,
          [
            processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 1_000 }),
            processSample({ pid: 300, ppid: 1, startTimeMs: 10_500 }),
            processSample({ pid: 400, ppid: 1, startTimeMs: nullStart }),
            processSample({ pid: 401, ppid: 1, startTimeMs: undefinedStart }),
          ],
          2,
        ),
      ),
      desktopSnapshot: Option.none(),
      electronRootPids: new Set([300, 400, 401]),
      previous,
      counters: first.counters,
      updatePrevious: true,
    });
    const mismatchedCategoryOf = (pid: number) =>
      mismatched.processes.find((process) => process.identity.pid === pid)?.category;

    expect(mismatchedCategoryOf(300)).toBe("server-child");
    expect(mismatchedCategoryOf(400)).toBe("server-child");
    expect(mismatchedCategoryOf(401)).toBe("server-child");
    expect(valuesSpy).not.toHaveBeenCalled();
  });
});
