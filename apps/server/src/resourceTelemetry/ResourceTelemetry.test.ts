import type { ResourceMonitorEvent, ResourceMonitorProcessSample, ResourceMonitorSnapshotEvent } from "@t2code/contracts/resourceTelemetry";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopTelemetryReceiver from "./DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";
import * as ResourceAttribution from "./ResourceAttribution.ts";
import * as ResourceTelemetry from "./ResourceTelemetry.ts";

// ResourceTelemetry classifies process.pid as the server, so fixture PIDs are
// offsets from it. Fixed PIDs collide whenever the test worker is assigned one.
const SERVER_PID = process.pid;
const CODEX_PID = SERVER_PID + 1;
const ELECTRON_PID = SERVER_PID + 3;
const MONITOR_PID = SERVER_PID + 4;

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

function nativeSnapshot(input: {
  readonly sequence: number;
  readonly sampledAtUnixMs: number;
  readonly childCpuTimeMs: number;
  readonly childWriteBytes: number;
  readonly externalProcesses?: ResourceMonitorSnapshotEvent["externalProcesses"];
}): ResourceMonitorSnapshotEvent {
  const processes = [
    processSample({
      pid: SERVER_PID,
      ppid: 1,
      startTimeMs: 100,
      cpuTimeMs: input.sequence * 10,
    }),
    processSample({
      pid: CODEX_PID,
      ppid: SERVER_PID,
      startTimeMs: 200,
      name: "codex",
      command: "codex app-server",
      cpuTimeMs: input.childCpuTimeMs,
      ioWriteBytes: input.childWriteBytes,
    }),
    processSample({
      pid: ELECTRON_PID,
      ppid: 1,
      startTimeMs: 300,
      name: "electron",
      command: "electron",
      cpuTimeMs: input.sequence * 20,
    }),
    processSample({
      pid: MONITOR_PID,
      ppid: SERVER_PID,
      startTimeMs: 400,
      name: "t2-resource-monitor",
      command: "t2-resource-monitor",
      cpuTimeMs: input.sequence * 5,
    }),
  ];
  return {
    version: 3,
    type: "snapshot",
    sequence: input.sequence,
    sampledAtUnixMs: input.sampledAtUnixMs,
    collectionDurationMicros: 300,
    scannedProcessCount: 80,
    retainedProcessCount: processes.length,
    inaccessibleProcessCount: 1,
    ...(input.externalProcesses === undefined
      ? {}
      : { externalProcesses: input.externalProcesses }),
    processes,
  };
}

function nativeGeneration(
  snapshot: ResourceMonitorSnapshotEvent,
  generation: number,
): NativeTelemetryClient.NativeTelemetrySnapshot {
  return { generation, snapshot };
}

describe("ResourceTelemetry", () => {
  it.effect("rejects buffered snapshots from an earlier sidecar generation", () =>
    Effect.gen(function* () {
      const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
      const stale = nativeSnapshot({
        sequence: 100,
        sampledAtUnixMs: startedAt + 1_000,
        childCpuTimeMs: 100,
        childWriteBytes: 1_000,
      });
      const current = nativeSnapshot({
        sequence: 1,
        sampledAtUnixMs: startedAt + 2_000,
        childCpuTimeMs: 200,
        childWriteBytes: 2_000,
      });
      const nativeSnapshots =
        yield* PubSub.unbounded<NativeTelemetryClient.NativeTelemetrySnapshot>();
      const layerNative = NativeTelemetryClient.layerTest({
        snapshots: Stream.fromPubSub(nativeSnapshots),
        sampleNow: Effect.never,
        health: Effect.succeed({
          status: "healthy",
          hello: Option.none(),
          lastSampleAt: Option.none(),
          lastError: Option.none(),
          restartCount: 1,
          sampleIntervalMs: 1_000,
        }),
      });
      const layerTelemetry = ResourceTelemetry.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerNative,
            DesktopTelemetryReceiver.layerTest(),
            ResourceAttribution.layer,
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const telemetry = yield* ResourceTelemetry.ResourceTelemetry;
        const subscription = yield* telemetry.subscribe;
        const nextSnapshot = yield* Stream.runHead(subscription.changes).pipe(Effect.forkChild);

        yield* PubSub.publish(nativeSnapshots, nativeGeneration(stale, 0));
        yield* Effect.yieldNow;
        expect((yield* telemetry.latest).health.scannedProcessCount).toBe(0);

        yield* PubSub.publish(nativeSnapshots, nativeGeneration(current, 1));
        const received = yield* Fiber.join(nextSnapshot);

        expect(Option.isSome(received)).toBe(true);
        expect(DateTime.toEpochMillis(Option.getOrThrow(received).readAt)).toBe(
          current.sampledAtUnixMs,
        );
      }).pipe(Effect.provide(layerTelemetry));
    }),
  );
});
