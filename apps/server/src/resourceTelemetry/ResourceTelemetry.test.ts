import type {
  DesktopHostTelemetrySnapshot,
  ResourceMonitorEvent,
  ResourceMonitorProcessSample,
  ResourceMonitorSnapshotEvent,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as DesktopTelemetryReceiver from "./DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";
import * as ResourceAttribution from "./ResourceAttribution.ts";
import * as ResourceMonitorBinary from "./ResourceMonitorBinary.ts";
import * as ResourceTelemetry from "./ResourceTelemetry.ts";

// ResourceTelemetry classifies process.pid as the server, so fixture PIDs are
// offsets from it. Fixed PIDs collide whenever the test worker is assigned one.
const SERVER_PID = process.pid;
const CODEX_PID = SERVER_PID + 1;
const SHORT_LIVED_CHILD_PID = SERVER_PID + 2;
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
      name: "t3-resource-monitor",
      command: "t3-resource-monitor",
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

const TEST_HELLO_EVENT: ResourceMonitorEvent = {
  version: 3,
  type: "hello",
  sidecarVersion: "0.1.0",
  sidecarPid: MONITOR_PID,
  platform: "darwin",
  arch: "arm64",
  capabilities: {
    cumulativeCpuTime: true,
    currentCpuPercent: true,
    residentMemory: true,
    virtualMemory: true,
    ioBytes: true,
    processStartTime: true,
    processTree: true,
  },
};

function nativeGeneration(
  snapshot: ResourceMonitorSnapshotEvent,
  generation: number,
): NativeTelemetryClient.NativeTelemetrySnapshot {
  return { generation, snapshot };
}

function desktopSnapshot(sampledAtUnixMs: number): DesktopHostTelemetrySnapshot {
  const sampledAt = DateTime.makeUnsafe(sampledAtUnixMs);
  return {
    version: 1,
    type: "desktopTelemetry",
    sequence: 1,
    sampledAtUnixMs,
    electronPid: ELECTRON_PID,
    power: {
      source: "electron-main",
      idle: "false",
      idleSeconds: 2,
      locked: "false",
      suspended: false,
      onBattery: "true",
      lowPowerMode: "unknown",
      thermalState: "fair",
      stale: false,
      updatedAt: sampledAt,
    },
    speedLimitPercent: Option.some(90),
    electronProcesses: [
      {
        pid: ELECTRON_PID,
        creationTimeMs: 300,
        type: "Browser",
        name: "electron",
        cpuPercent: 2,
        cumulativeCpuSeconds: 0.02,
        idleWakeupsPerSecond: 3,
        workingSetBytes: 4_096,
        peakWorkingSetBytes: 8_192,
      },
    ],
  };
}

describe("ResourceTelemetry", () => {
  it.effect("replays churning history and retains baselines for returning processes", () =>
    Effect.gen(function* () {
      const readAtMs = DateTime.toEpochMillis(yield* DateTime.now);
      const sampleCount = 100;
      const samples = Array.from({ length: sampleCount }, (_, index) => {
        const sample = nativeSnapshot({
          sequence: index + 1,
          sampledAtUnixMs: readAtMs - (sampleCount - index) * 1_000,
          childCpuTimeMs: index * 10,
          childWriteBytes: index * 100,
        });
        const processes = sample.processes
          .filter((entry) => entry.pid === SERVER_PID || entry.pid === CODEX_PID)
          .map((entry) =>
            entry.pid === CODEX_PID
              ? { ...entry, startTimeMs: index }
              : { ...entry, ioWriteBytes: index * 100 },
          );
        if (index === 0 || index === 2) {
          processes.push(
            processSample({
              pid: SHORT_LIVED_CHILD_PID,
              ppid: SERVER_PID,
              startTimeMs: 500,
              cpuTimeMs: index === 0 ? 100 : 350,
              ioWriteBytes: index === 0 ? 1_000 : 5_000,
            }),
          );
        }
        return { ...sample, processes };
      });
      const layerTelemetry = ResourceTelemetry.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NativeTelemetryClient.layerTest({ readHistory: () => Effect.succeed(samples) }),
            DesktopTelemetryReceiver.layerTest(),
            ResourceAttribution.layer,
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const telemetry = yield* ResourceTelemetry.ResourceTelemetry;
        const history = yield* telemetry.readHistory({
          windowMs: sampleCount * 1_000,
          bucketMs: 10_000,
        });

        expect(history.topProcesses).toHaveLength(sampleCount + 2);
        expect(
          history.topProcesses.find((entry) => entry.identity.pid === SERVER_PID),
        ).toMatchObject({
          sampleCount,
          cpuTimeMs: (sampleCount - 1) * 10,
          ioWriteBytes: (sampleCount - 1) * 100,
        });
        const children = history.topProcesses.filter((entry) => entry.identity.pid === CODEX_PID);
        expect(children).toHaveLength(sampleCount);
        for (const child of children) {
          expect(child).toMatchObject({ sampleCount: 1, cpuTimeMs: 0, ioWriteBytes: 0 });
        }
        expect(
          history.topProcesses.find((entry) => entry.identity.pid === SHORT_LIVED_CHILD_PID),
        ).toMatchObject({
          sampleCount: 2,
          cpuTimeMs: 250,
          ioWriteBytes: 4_000,
        });
        expect(Math.max(...history.buckets.map((bucket) => bucket.maxProcessCount))).toBe(3);
        expect(history.buckets.reduce((total, bucket) => total + bucket.ioWriteBytes, 0)).toBe(
          (sampleCount - 1) * 100 + 4_000,
        );
      }).pipe(Effect.provide(layerTelemetry));
    }),
  );

  it.effect(
    "attributes an initial Electron root from the identity recorded by the native snapshot",
    () =>
      Effect.gen(function* () {
        const sampledAtUnixMs = DateTime.toEpochMillis(yield* DateTime.now);
        const sample = nativeSnapshot({
          sequence: 1,
          sampledAtUnixMs,
          childCpuTimeMs: 100,
          childWriteBytes: 1_000,
          externalProcesses: [{ pid: ELECTRON_PID, startTimeMs: 300 }],
        });
        const desktop = {
          ...desktopSnapshot(sampledAtUnixMs),
          electronProcesses: [],
        };
        const layerNative = NativeTelemetryClient.layerTest({
          sampleNow: Effect.succeed(nativeGeneration(sample, 0)),
          health: Effect.succeed({
            status: "healthy",
            hello: Option.none(),
            lastSampleAt: Option.none(),
            lastError: Option.none(),
            restartCount: 0,
            sampleIntervalMs: 1_000,
          }),
        });
        const layerDesktop = DesktopTelemetryReceiver.layerTest({
          latest: Effect.succeedSome(desktop),
        });
        const layerTelemetry = ResourceTelemetry.layer.pipe(
          Layer.provide(Layer.mergeAll(layerNative, layerDesktop, ResourceAttribution.layer)),
        );

        const snapshot = yield* Effect.gen(function* () {
          const telemetry = yield* ResourceTelemetry.ResourceTelemetry;
          return yield* telemetry.refresh;
        }).pipe(Effect.provide(layerTelemetry));

        expect(
          snapshot.processes.find((entry) => entry.identity.pid === ELECTRON_PID)?.category,
        ).toBe("electron-main");
        expect(snapshot.groups.electron.processStarts).toBe(1);
        expect(snapshot.groups.backend.processStarts).toBe(3);
      }),
  );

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

  it.effect("atomically subscribes while a desktop update is being rebuilt", () =>
    Effect.gen(function* () {
      const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
      const nextDesktopSnapshot = desktopSnapshot(startedAt + 1_000);
      const desktopChanges = yield* PubSub.unbounded<DesktopHostTelemetrySnapshot>();
      const rebuildStarted = yield* Deferred.make<void>();
      const finishRebuild = yield* Deferred.make<void>();
      const attributionReads = yield* Ref.make(0);
      const layerAttribution = Layer.succeed(
        ResourceAttribution.ResourceAttribution,
        ResourceAttribution.ResourceAttribution.of({
          record: () => Effect.void,
          snapshot: Ref.updateAndGet(attributionReads, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.void
                : Deferred.succeed(rebuildStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(finishRebuild)),
                  ),
            ),
            Effect.andThen(
              Effect.succeed({
                readAt: DateTime.makeUnsafe(startedAt),
                entries: [],
              }),
            ),
          ),
        }),
      );
      const layerNative = NativeTelemetryClient.layerTest({
        sampleNow: Effect.never,
        health: Effect.succeed({
          status: "healthy",
          hello: Option.none(),
          lastSampleAt: Option.none(),
          lastError: Option.none(),
          restartCount: 0,
          sampleIntervalMs: 1_000,
        }),
      });
      const layerDesktop = DesktopTelemetryReceiver.layerTest({
        changes: Stream.fromPubSub(desktopChanges),
      });
      const layerTelemetry = ResourceTelemetry.layer.pipe(
        Layer.provide(Layer.mergeAll(layerNative, layerDesktop, layerAttribution)),
      );

      yield* Effect.gen(function* () {
        const telemetry = yield* ResourceTelemetry.ResourceTelemetry;
        yield* Effect.yieldNow;
        yield* PubSub.publish(desktopChanges, nextDesktopSnapshot);
        yield* Deferred.await(rebuildStarted);

        const subscriptionFiber = yield* telemetry.subscribe.pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(finishRebuild, undefined);
        const subscription = yield* Fiber.join(subscriptionFiber);

        expect(DateTime.toEpochMillis(subscription.latest.readAt)).toBe(
          nextDesktopSnapshot.sampledAtUnixMs,
        );
        expect(subscription.latest.power).toEqual(nextDesktopSnapshot.power);
      }).pipe(Effect.provide(layerTelemetry));
    }),
  );

  const makeMockNativeTelemetryLayer = (
    prefix: string,
    onCommand: (command: Record<string, unknown>) => Effect.Effect<void>,
  ) =>
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const stdoutQueue = yield* Queue.unbounded<Uint8Array>();
      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const emit = (event: ResourceMonitorEvent) =>
        Queue.offer(stdoutQueue, encoder.encode(`${JSON.stringify(event)}\n`));

      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(MONITOR_PID),
            exitCode: Deferred.await(exitDeferred),
            exitStatus: Deferred.await(exitDeferred).pipe(
              Effect.map((code) => ({ _tag: "Exited" as const, code })),
            ),
            isRunning: Effect.succeed(true),
            kill: () =>
              Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
            unref: Effect.succeed(Effect.void),
            stdin: Sink.forEach((chunk: Uint8Array) =>
              Effect.gen(function* () {
                for (const line of decoder.decode(chunk).split("\n")) {
                  if (line.trim().length === 0) continue;
                  const parsed = JSON.parse(line) as Record<string, unknown>;
                  yield* onCommand(parsed);
                }
              }),
            ),
            stdout: Stream.fromQueue(stdoutQueue),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );

      let draw = 0;
      const layerClient = NativeTelemetryClient.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ResourceMonitorBinary.ResourceMonitorBinary, {
              resolve: Effect.succeed("/fake/t3-resource-monitor"),
            }),
            ServerConfig.layerTest(process.cwd(), { prefix }),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.succeed(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => new Uint8Array(size).fill(++draw)),
            ),
          ),
        ),
        Layer.provide(NodeServices.layer),
      );

      return { layerClient, emit };
    });

  it.effect(
    "serves contiguous streamed snapshots from NativeTelemetryClient cache without sidecar replays",
    () =>
      Effect.gen(function* () {
        const streamingEnabled = yield* Deferred.make<void>();
        const commands: Array<Record<string, unknown>> = [];
        const { layerClient, emit } = yield* makeMockNativeTelemetryLayer(
          "t3code-native-ring-",
          (parsed) =>
            Effect.gen(function* () {
              commands.push(parsed);
              if (parsed.type === "setStreaming" && parsed.enabled === true) {
                yield* Deferred.succeed(streamingEnabled, undefined).pipe(Effect.ignore);
              }
            }),
        );

        yield* TestClock.adjust("1 hour");
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const snap1 = nativeSnapshot({
          sequence: 1,
          sampledAtUnixMs: now - 10_000,
          childCpuTimeMs: 10,
          childWriteBytes: 100,
        });
        const snap2: ResourceMonitorSnapshotEvent = {
          ...nativeSnapshot({
            sequence: 2,
            sampledAtUnixMs: now - 2_000,
            childCpuTimeMs: 20,
            childWriteBytes: 200,
          }),
          requestId: "sample-now-1",
        };

        yield* Effect.gen(function* () {
          const client = yield* NativeTelemetryClient.NativeTelemetryClient;
          const healthSub = yield* client.subscribeHealth;
          yield* emit(TEST_HELLO_EVENT);
          yield* healthSub.changes.pipe(
            Stream.filter((health) => health.status === "healthy"),
            Stream.runHead,
          );

          const liveSub = yield* client.snapshots.pipe(
            Stream.take(2),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Deferred.await(streamingEnabled);
          yield* emit(snap1);
          yield* emit(snap2);
          yield* Fiber.join(liveSub);

          const full = yield* client.readHistory(60_000);
          const narrow = yield* client.readHistory(5_000);

          expect(full.map((snapshot) => snapshot.sequence)).toEqual([1, 2]);
          expect(full[1]?.requestId).toBeUndefined();
          expect(narrow.map((snapshot) => snapshot.sequence)).toEqual([2]);
          expect(commands.filter((command) => command.type === "readHistory")).toHaveLength(0);
          const setStreamingIdx = commands.findIndex(
            (command) => command.type === "setStreaming" && command.enabled === true,
          );
          const setIntervalIdx = commands.findIndex(
            (command) => command.type === "setSampleInterval",
          );
          expect(setStreamingIdx).toBeGreaterThanOrEqual(0);
          expect(setStreamingIdx).toBeLessThan(setIntervalIdx);
        }).pipe(Effect.scoped, Effect.provide(layerClient));
      }),
  );

  it.effect("reseeds the history ring with one shared sidecar read after a sequence gap", () =>
    Effect.gen(function* () {
      const streamingEnabled = yield* Deferred.make<void>();
      const requestedWindows: Array<unknown> = [];
      const historyRequest = yield* Deferred.make<string>();
      yield* TestClock.adjust("1 hour");
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const [snap1, snap2, snap3, snap4] = [600_000, 4_000, 2_000, 1_000].map((age, index) =>
        nativeSnapshot({
          sequence: index + 1,
          sampledAtUnixMs: now - age,
          childCpuTimeMs: (index + 1) * 10,
          childWriteBytes: (index + 1) * 100,
        }),
      );
      const { layerClient, emit } = yield* makeMockNativeTelemetryLayer(
        "t3code-native-gap-",
        (parsed): Effect.Effect<void> =>
          Effect.gen(function* () {
            if (parsed.type === "setStreaming" && parsed.enabled === true) {
              yield* Deferred.succeed(streamingEnabled, undefined).pipe(Effect.ignore);
            }
            if (parsed.type === "readHistory" && typeof parsed.requestId === "string") {
              requestedWindows.push(parsed.windowMs);
              // Hold the first response until both reads are underway; answer any extra at once.
              if (requestedWindows.length === 1) {
                yield* Deferred.succeed(historyRequest, parsed.requestId);
              } else {
                yield* emit({
                  version: 3,
                  type: "historyChunk",
                  requestId: parsed.requestId,
                  done: true,
                  snapshots: [snap1!, snap2!, snap3!],
                });
              }
            }
          }),
      );

      yield* Effect.gen(function* () {
        const client = yield* NativeTelemetryClient.NativeTelemetryClient;
        const healthSub = yield* client.subscribeHealth;
        yield* emit(TEST_HELLO_EVENT);
        yield* healthSub.changes.pipe(
          Stream.filter((health) => health.status === "healthy"),
          Stream.runHead,
        );

        const seen = yield* Queue.unbounded<number>();
        yield* client.snapshots.pipe(
          Stream.runForEach((snapshot) => Queue.offer(seen, snapshot.snapshot.sequence)),
          Effect.forkChild,
        );
        yield* Deferred.await(streamingEnabled);
        yield* emit(snap1!);
        yield* emit(snap3!);
        expect([yield* Queue.take(seen), yield* Queue.take(seen)]).toEqual([1, 3]);

        const reads = yield* Effect.all(
          [client.readHistory(60_000), client.readHistory(15 * 60_000)],
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild);
        const requestId = yield* Deferred.await(historyRequest);
        yield* Effect.yieldNow;
        yield* emit({
          version: 3,
          type: "historyChunk",
          requestId,
          done: true,
          snapshots: [snap1!, snap2!, snap3!],
        });
        const [narrow, wide] = yield* Fiber.join(reads);
        yield* emit(snap4!);
        expect(yield* Queue.take(seen)).toBe(4);
        const cached = yield* client.readHistory(60_000);

        expect(narrow.map((snapshot) => snapshot.sequence)).toEqual([2, 3]);
        expect(wide.map((snapshot) => snapshot.sequence)).toEqual([1, 2, 3]);
        expect(cached.map((snapshot) => snapshot.sequence)).toEqual([2, 3, 4]);
        expect(requestedWindows).toEqual([60 * 60_000]);
      }).pipe(Effect.scoped, Effect.provide(layerClient));
    }),
  );
});
