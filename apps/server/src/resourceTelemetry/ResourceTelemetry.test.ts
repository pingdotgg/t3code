import type {
  ResourceMonitorEvent,
  ResourceMonitorProcessSample,
  ResourceMonitorSnapshotEvent,
} from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it } from "@effect/vitest";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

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

const isResourceMonitorBinaryNotFound = Schema.is(
  ResourceMonitorBinary.ResourceMonitorBinaryNotFound,
);

function resolveBinary(input: {
  readonly baseDir: string;
  readonly moduleDir: string;
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly linuxLibc?: typeof HostProcess.LinuxLibc.Service;
  readonly fileSystem: FileSystem.FileSystem;
}) {
  const path: Path.Path = {
    ...input.path,
    resolve: (...segments) =>
      input.path.resolve(
        ...(segments[0] === import.meta.dirname
          ? [input.moduleDir, ...segments.slice(1)]
          : segments),
      ),
  };
  const layer = ResourceMonitorBinary.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Path.Path, path),
        Layer.succeed(FileSystem.FileSystem, input.fileSystem),
        Layer.succeed(HostProcess.Platform, input.platform),
        Layer.succeed(HostProcess.Architecture, "x64"),
        Layer.succeed(HostProcess.Environment, {}),
        ...(input.linuxLibc === undefined
          ? []
          : [Layer.succeed(HostProcess.LinuxLibc, input.linuxLibc)]),
      ),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), input.baseDir)),
  );
  return Effect.flatMap(
    ResourceMonitorBinary.ResourceMonitorBinary,
    (binary) => binary.resolve,
  ).pipe(Effect.provide(layer));
}

describe("ResourceMonitorBinary", () => {
  it.effect.each([
    {
      label: "app.asar on POSIX",
      pathLayer: NodePath.layerPosix,
      platform: "linux" as const,
      linuxLibc: "gnu" as const,
      moduleDir: "/opt/T3 Code/resources/app.asar/apps/server/dist",
      expected: "/opt/T3 Code/resources/resource-monitor/t3-resource-monitor",
    },
    {
      label: "server.asar on Windows",
      pathLayer: NodePath.layerWin32,
      platform: "win32" as const,
      moduleDir: "C:\\Program Files\\T3 Code\\resources\\server.asar\\apps\\server\\dist",
      expected: "C:\\Program Files\\T3 Code\\resources\\resource-monitor\\t3-resource-monitor.exe",
    },
  ])("resolves the bundled binary beside $label", (row) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rmb-" });
      const sample = yield* fileSystem.stat(import.meta.filename);
      const path = yield* Path.Path.pipe(Effect.provide(row.pathLayer));
      const resolved = yield* resolveBinary({
        baseDir,
        moduleDir: row.moduleDir,
        path,
        platform: row.platform,
        ...(row.linuxLibc === undefined ? {} : { linuxLibc: row.linuxLibc }),
        fileSystem: FileSystem.makeNoop({
          exists: (candidate) => Effect.succeed(candidate === row.expected),
          stat: () => Effect.succeed({ ...sample, mode: 0o100755 }),
        }),
      });
      expect(resolved).toBe(row.expected);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores a parent resource-monitor binary outside an asar archive", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rmb-" });
      const path = yield* Path.Path.pipe(Effect.provide(NodePath.layerPosix));
      const outside = "/workspace/resource-monitor/t3-resource-monitor";
      const error = yield* Effect.flip(
        resolveBinary({
          baseDir,
          moduleDir: "/workspace/repo/apps/server/dist",
          path,
          platform: "linux",
          linuxLibc: "gnu",
          fileSystem: FileSystem.makeNoop({
            exists: (candidate) => Effect.succeed(candidate === outside),
          }),
        }),
      );
      expect(isResourceMonitorBinaryNotFound(error)).toBe(true);
      if (isResourceMonitorBinaryNotFound(error)) {
        expect(error.candidates).not.toContain(outside);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
