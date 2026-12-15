import type {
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

  it.effect(
    "re-seeds once on a sequence gap, coalesces concurrent history reads, and merges trailing live snapshots",
    () =>
      Effect.gen(function* () {
        const streamingEnabled = yield* Deferred.make<void>();
        const readHistoryRequests: Array<string> = [];
        const firstReadRequest = yield* Deferred.make<string>();
        const { layerClient, emit } = yield* makeMockNativeTelemetryLayer(
          "t3code-native-gap-",
          (parsed) =>
            Effect.gen(function* () {
              if (parsed.type === "setStreaming" && parsed.enabled === true) {
                yield* Deferred.succeed(streamingEnabled, undefined).pipe(Effect.ignore);
              }
              if (parsed.type === "readHistory" && typeof parsed.requestId === "string") {
                readHistoryRequests.push(parsed.requestId);
                yield* Deferred.succeed(firstReadRequest, parsed.requestId).pipe(Effect.ignore);
              }
            }),
        );

        yield* TestClock.adjust("1 hour");
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const snap1 = nativeSnapshot({
          sequence: 1,
          sampledAtUnixMs: now - 6_000,
          childCpuTimeMs: 10,
          childWriteBytes: 100,
        });
        const snap2 = nativeSnapshot({
          sequence: 2,
          sampledAtUnixMs: now - 4_000,
          childCpuTimeMs: 20,
          childWriteBytes: 200,
        });
        const snap3 = nativeSnapshot({
          sequence: 3,
          sampledAtUnixMs: now - 2_000,
          childCpuTimeMs: 30,
          childWriteBytes: 300,
        });

        yield* Effect.gen(function* () {
          const client = yield* NativeTelemetryClient.NativeTelemetryClient;
          const healthSub = yield* client.subscribeHealth;
          yield* emit(TEST_HELLO_EVENT);
          yield* healthSub.changes.pipe(
            Stream.filter((health) => health.status === "healthy"),
            Stream.runHead,
          );

          // Deliver sequence 2 without 1 to simulate a gap before streaming enabled.
          const firstLive = yield* client.snapshots.pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Deferred.await(streamingEnabled);
          yield* emit(snap2);
          yield* Fiber.join(firstLive);

          // Two concurrent history reads coalesce into a single sidecar readHistory command.
          const concurrentReads = yield* Effect.all(
            [client.readHistory(60_000), client.readHistory(60_000)],
            { concurrency: "unbounded" },
          ).pipe(Effect.forkChild);

          const requestId = yield* Deferred.await(firstReadRequest);
          // Stream sequence 3 while historyChunk [1, 2] is in flight.
          yield* emit(snap3);
          yield* emit({
            version: 3,
            type: "historyChunk",
            requestId,
            done: true,
            snapshots: [snap1, snap2],
          });

          const [first, second] = yield* Fiber.join(concurrentReads);
          const cachedFollowUp = yield* client.readHistory(60_000);

          expect(readHistoryRequests).toHaveLength(1);
          expect(first.map((snapshot) => snapshot.sequence)).toEqual([1, 2]);
          expect(second.map((snapshot) => snapshot.sequence)).toEqual([1, 2, 3]);
          expect(cachedFollowUp.map((snapshot) => snapshot.sequence)).toEqual([1, 2, 3]);
        }).pipe(Effect.scoped, Effect.provide(layerClient));
      }),
  );

  it.effect(
    "does not promote an empty narrow-window re-seed to full retention and queries wider windows",
    () =>
      Effect.gen(function* () {
        yield* TestClock.adjust("1 hour");
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const olderSnap1 = nativeSnapshot({
          sequence: 1,
          sampledAtUnixMs: nowMs - 10 * 60_000,
          childCpuTimeMs: 100,
          childWriteBytes: 1_000,
        });
        const gapSnap2 = nativeSnapshot({
          sequence: 2,
          sampledAtUnixMs: nowMs - 9 * 60_000,
          childCpuTimeMs: 200,
          childWriteBytes: 2_000,
        });
        const streamingEnabled = yield* Deferred.make<void>();
        const readRequests: Array<{ readonly requestId: string; readonly windowMs: number }> = [];
        const firstNarrowRead = yield* Deferred.make<string>();
        const secondNarrowRead = yield* Deferred.make<string>();
        const wideRead = yield* Deferred.make<string>();
        const { layerClient, emit } = yield* makeMockNativeTelemetryLayer(
          "t3code-native-empty-seed-",
          (command) =>
            Effect.gen(function* () {
              if (command.type === "setStreaming" && command.enabled === true) {
                yield* Deferred.succeed(streamingEnabled, undefined).pipe(Effect.ignore);
              }
              if (
                command.type === "readHistory" &&
                typeof command.requestId === "string" &&
                typeof command.windowMs === "number"
              ) {
                readRequests.push({ requestId: command.requestId, windowMs: command.windowMs });
                if (readRequests.length === 1) {
                  yield* Deferred.succeed(firstNarrowRead, command.requestId).pipe(Effect.ignore);
                } else if (readRequests.length === 2) {
                  yield* Deferred.succeed(secondNarrowRead, command.requestId).pipe(Effect.ignore);
                } else if (readRequests.length === 3) {
                  yield* Deferred.succeed(wideRead, command.requestId).pipe(Effect.ignore);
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

          // Receiving sequence 2 without 1 marks the cache incomplete.
          const firstLive = yield* client.snapshots.pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Deferred.await(streamingEnabled);
          yield* emit(gapSnap2);
          yield* Fiber.join(firstLive);

          // First empty 5m read clears non-contiguous trailing state; second empty 5m read seeds
          // only 5m coverage (never full 60m boot retention).
          const narrowFiber1 = yield* client.readHistory(5 * 60_000).pipe(Effect.forkChild);
          const narrowRequestId1 = yield* Deferred.await(firstNarrowRead);
          yield* emit({
            version: 3,
            type: "historyChunk",
            requestId: narrowRequestId1,
            done: true,
            snapshots: [],
          });
          expect(yield* Fiber.join(narrowFiber1)).toEqual([]);

          const narrowFiber2 = yield* client.readHistory(5 * 60_000).pipe(Effect.forkChild);
          const narrowRequestId2 = yield* Deferred.await(secondNarrowRead);
          yield* emit({
            version: 3,
            type: "historyChunk",
            requestId: narrowRequestId2,
            done: true,
            snapshots: [],
          });
          expect(yield* Fiber.join(narrowFiber2)).toEqual([]);

          // Repeat 5m read hits the cache with zero extra sidecar RPCs.
          expect(yield* client.readHistory(5 * 60_000)).toEqual([]);
          expect(readRequests).toHaveLength(2);

          // Switching to a 15m window must still query the sidecar so older history is not hidden.
          const wideFiber = yield* client.readHistory(15 * 60_000).pipe(Effect.forkChild);
          const wideRequestId = yield* Deferred.await(wideRead);
          yield* emit({
            version: 3,
            type: "historyChunk",
            requestId: wideRequestId,
            done: true,
            snapshots: [olderSnap1, gapSnap2],
          });
          const wideResult = yield* Fiber.join(wideFiber);

          expect(readRequests.map((request) => request.windowMs)).toEqual([
            5 * 60_000,
            5 * 60_000,
            15 * 60_000,
          ]);
          expect(wideResult.map((snapshot) => snapshot.sequence)).toEqual([1, 2]);
          // Now that sequence 1 seeded full boot coverage, 30m hits the cache with zero sidecar reads.
          const widerCached = yield* client.readHistory(30 * 60_000);
          expect(widerCached.map((snapshot) => snapshot.sequence)).toEqual([1, 2]);
          expect(readRequests).toHaveLength(3);
        }).pipe(Effect.scoped, Effect.provide(layerClient));
      }),
  );
});
