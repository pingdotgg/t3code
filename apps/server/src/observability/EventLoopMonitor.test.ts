import * as NodeServices from "@effect/platform-node/NodeServices";
import type { DesktopHostTelemetrySnapshot } from "@t3tools/contracts/resourceTelemetry";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import {
  EventLoopMonitor,
  layerWith,
  makeLagTracker,
  type EventLoopReadings,
} from "./EventLoopMonitor.ts";

const makeReading = (overrides: Partial<EventLoopReadings> = {}): EventLoopReadings => ({
  delayMaxMs: 0,
  activeMs: 0,
  utilization: 0,
  usage: {
    userCPUTime: 50_000,
    systemCPUTime: 20_000,
    majorPageFault: 0,
    minorPageFault: 0,
    involuntaryContextSwitches: 0,
  },
  rssBytes: 256 * 1024 * 1024,
  heapUsedBytes: 64 * 1024 * 1024,
  elapsedMs: 30_000,
  loadAverage: undefined,
  cpuCount: 8,
  ...overrides,
});

const makePowerSnapshot = (
  sequence: number,
  sampledAtUnixMs: number,
  suspended: boolean,
  stale = false,
): DesktopHostTelemetrySnapshot => ({
  version: 1,
  type: "desktopTelemetry",
  sequence,
  sampledAtUnixMs,
  electronPid: 1234,
  power: {
    source: "electron-main",
    idle: suspended ? "true" : "false",
    idleSeconds: suspended ? 60 : 0,
    locked: suspended ? "true" : "false",
    suspended,
    onBattery: "false",
    lowPowerMode: "false",
    thermalState: "nominal",
    stale,
    updatedAt: DateTime.makeUnsafe(sampledAtUnixMs),
  },
  speedLimitPercent: Option.none(),
  electronProcesses: [],
});

interface PowerItem {
  readonly snapshot: DesktopHostTelemetrySnapshot;
  readonly processed: Deferred.Deferred<void>;
}

const runWithMonitor = <A, E, R>(
  options: {
    readonly withDesktopTelemetry?: boolean;
    readonly initialDesktop?: DesktopHostTelemetrySnapshot;
  },
  run: (harness: {
    readonly monitor: Effect.Success<typeof EventLoopMonitor>;
    readonly setReading: (reading: EventLoopReadings) => Effect.Effect<void>;
    readonly publishPower: (suspended: boolean, stale?: boolean) => Effect.Effect<void>;
    readonly closePowerStream: Effect.Effect<void>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    yield* fileSystem.makeDirectory(stateDir, { recursive: true });
    const logPath = path.join(stateDir, "event-loop-stalls.ndjson");
    const nextReading = yield* Ref.make(makeReading());
    const latestSnapshot = yield* Ref.make<Option.Option<DesktopHostTelemetrySnapshot>>(
      Option.fromNullishOr(options.initialDesktop),
    );
    const powerQueue = yield* Queue.unbounded<PowerItem | undefined>();
    const streamClosed = yield* Deferred.make<void>();
    const sequence = yield* Ref.make(options.initialDesktop?.sequence ?? 0);
    const analyticsEvents: Array<readonly [string, unknown]> = [];
    const analyticsLayer = Layer.succeed(
      AnalyticsService.AnalyticsService,
      makeTestAnalytics((event, properties) =>
        Effect.sync(() => {
          analyticsEvents.push([event, properties]);
          return true;
        }),
      ),
    );
    // Signal `processed` on the next pull so callers wait deterministically for each snapshot.
    const changes = Stream.unfold(undefined as Deferred.Deferred<void> | undefined, (previous) =>
      Effect.gen(function* () {
        if (previous !== undefined) yield* Deferred.succeed(previous, undefined);
        const item = yield* Queue.take(powerQueue);
        if (item === undefined) {
          yield* Deferred.succeed(streamClosed, undefined);
          return undefined;
        }
        return [item.snapshot, item.processed] as const;
      }),
    );
    const desktopLayer = DesktopTelemetryReceiver.layerTest({
      latest: Ref.get(latestSnapshot),
      subscribe: Effect.map(Ref.get(latestSnapshot), (latest) => ({
        latest,
        changes,
      })),
    });
    const baseLayer = layerWith(Effect.succeed(Ref.get(nextReading)), {
      filePath: logPath,
      maxBytes: 256 * 1024,
    }).pipe(Layer.provide(analyticsLayer));
    const monitorLayer =
      options.withDesktopTelemetry === false
        ? baseLayer
        : baseLayer.pipe(Layer.provide(desktopLayer));

    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(monitorLayer);
        const monitor = yield* Effect.provide(EventLoopMonitor, context);
        // Complete warm-up so subsequent samples are evaluated normally.
        yield* TestClock.adjust("30 seconds");
        const publishPower = Effect.fnUntraced(function* (suspended: boolean, stale = false) {
          const seq = yield* Ref.updateAndGet(sequence, (n) => n + 1);
          const at = DateTime.toEpochMillis(yield* DateTime.now);
          const snapshot = makePowerSnapshot(seq, at, suspended, stale);
          yield* Ref.set(latestSnapshot, Option.some(snapshot));
          const processed = yield* Deferred.make<void>();
          yield* Queue.offer(powerQueue, { snapshot, processed });
          yield* Deferred.await(processed);
        });
        const closePowerStream = Queue.offer(powerQueue, undefined).pipe(
          Effect.andThen(Deferred.await(streamClosed)),
        );
        return yield* run({
          monitor,
          setReading: (reading) => Ref.set(nextReading, reading),
          publishPower,
          closePowerStream,
        });
      }),
    );
    // Scope exit closes and flushes the async rotating file sink before checking disk output.
    const stallLog = yield* fileSystem.readFileString(logPath).pipe(Effect.orElseSucceed(() => ""));
    return { result, analyticsEvents, stallLog };
  }).pipe(Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-elmon-" })));

describe("makeLagTracker", () => {
  it("reports a stall that starts right after an on-demand sample", () => {
    const lag = makeLagTracker(1_000, 0);
    for (let now = 1_000; now <= 20_000; now += 1_000) lag.tick(now);
    // A connecting client samples, then the loop blocks until the scheduled sample runs.
    assert.strictEqual(lag.take(20_000), 0);
    assert.strictEqual(lag.take(35_200), 14_200);
    lag.tick(35_210);
    assert.strictEqual(lag.take(36_000), 0);
  });
});

it.layer(NodeServices.layer)("EventLoopMonitor", (it) => {
  it.effect("ignores a sleep/standby sample even when libuv counts the gap as active time", () =>
    Effect.gen(function* () {
      const { result, analyticsEvents, stallLog } = yield* runWithMonitor(
        {},
        ({ monitor, setReading, publishPower }) =>
          Effect.gen(function* () {
            // Windows Modern Standby freezes outside poll, so libuv reports activeMs == delayMaxMs.
            yield* publishPower(true);
            yield* publishPower(false);
            yield* setReading(
              makeReading({
                delayMaxMs: 1_801_995,
                activeMs: 1_801_995,
                utilization: 0.99,
                elapsedMs: 1_802_000,
              }),
            );
            return yield* monitor.latestNoticeableStall;
          }),
      );
      assert.isUndefined(result);
      assert.deepStrictEqual(analyticsEvents, []);
      assert.strictEqual(stallLog, "");
    }),
  );

  it.effect("suppresses samples while suspended and on resume, then resumes normal reporting", () =>
    Effect.gen(function* () {
      const { result, analyticsEvents, stallLog } = yield* runWithMonitor(
        {},
        ({ monitor, setReading, publishPower }) =>
          Effect.gen(function* () {
            yield* publishPower(true);
            yield* setReading(
              makeReading({ delayMaxMs: 212_521, activeMs: 212_521, utilization: 0.97 }),
            );
            const duringSuspend = yield* monitor.latestNoticeableStall;

            yield* publishPower(false);
            yield* setReading(
              makeReading({ delayMaxMs: 47_774, activeMs: 47_774, utilization: 0.9 }),
            );
            const onResume = yield* monitor.latestNoticeableStall;

            yield* setReading(
              makeReading({ delayMaxMs: 7_200, activeMs: 7_200, utilization: 0.8 }),
            );
            const afterRecovery = yield* monitor.latestNoticeableStall;
            return { duringSuspend, onResume, afterRecovery };
          }),
      );
      assert.isUndefined(result.duringSuspend);
      assert.isUndefined(result.onResume);
      assert.isDefined(result.afterRecovery);
      assert.strictEqual(result.afterRecovery.durationMs, 7_200);
      assert.strictEqual(analyticsEvents.length, 1);
      assert.include(stallLog, '"delayMaxMs":7200');
      assert.notInclude(stallLog, "212521");
      assert.notInclude(stallLog, "47774");
    }),
  );

  it.effect(
    "clears latched suspension on stale watchdog snapshots and recovers if telemetry ends",
    () =>
      Effect.gen(function* () {
        // Stale snapshot while suspended suppresses the affected sample, then resumes reporting.
        const staleWhileSuspended = yield* runWithMonitor(
          {},
          ({ monitor, setReading, publishPower }) =>
            Effect.gen(function* () {
              yield* publishPower(true);
              yield* publishPower(true, true);
              yield* setReading(
                makeReading({ delayMaxMs: 90_000, activeMs: 90_000, utilization: 1 }),
              );
              const affectedSample = yield* monitor.latestNoticeableStall;

              yield* setReading(
                makeReading({ delayMaxMs: 6_500, activeMs: 6_500, utilization: 0.8 }),
              );
              const recovered = yield* monitor.latestNoticeableStall;
              return { affectedSample, recovered };
            }),
        );
        assert.isUndefined(staleWhileSuspended.result.affectedSample);
        assert.isDefined(staleWhileSuspended.result.recovered);
        assert.strictEqual(staleWhileSuspended.result.recovered.durationMs, 6_500);

        const closedRun = yield* runWithMonitor(
          { initialDesktop: makePowerSnapshot(1, 0, true, false) },
          ({ monitor, setReading, closePowerStream }) =>
            Effect.gen(function* () {
              yield* setReading(
                makeReading({ delayMaxMs: 90_000, activeMs: 90_000, utilization: 1 }),
              );
              const whileSuspended = yield* monitor.latestNoticeableStall;

              yield* closePowerStream;
              // Advance one interval so the closed stream's ensuring runs and drains the window.
              yield* setReading(makeReading());
              yield* TestClock.adjust("30 seconds");

              yield* setReading(
                makeReading({ delayMaxMs: 6_200, activeMs: 6_200, utilization: 0.8 }),
              );
              const afterClose = yield* monitor.latestNoticeableStall;
              return { whileSuspended, afterClose };
            }),
        );
        assert.isUndefined(closedRun.result.whileSuspended);
        assert.isDefined(closedRun.result.afterClose);
        assert.strictEqual(closedRun.result.afterClose.durationMs, 6_200);
      }),
  );

  it.effect("keeps working without DesktopTelemetryReceiver in standalone server mode", () =>
    Effect.gen(function* () {
      const { result, analyticsEvents, stallLog } = yield* runWithMonitor(
        { withDesktopTelemetry: false },
        ({ monitor, setReading }) =>
          Effect.gen(function* () {
            // Existing idle-poll sleep guard still filters poll-phase sleep.
            yield* setReading(makeReading({ delayMaxMs: 60_000, activeMs: 50, utilization: 0.01 }));
            const pollSleep = yield* monitor.latestNoticeableStall;

            yield* setReading(
              makeReading({ delayMaxMs: 6_100, activeMs: 6_100, utilization: 0.9 }),
            );
            const realStall = yield* monitor.latestNoticeableStall;
            return { pollSleep, realStall };
          }),
      );
      assert.isUndefined(result.pollSleep);
      assert.isDefined(result.realStall);
      assert.strictEqual(result.realStall.durationMs, 6_100);
      assert.strictEqual(analyticsEvents.length, 1);
      assert.include(stallLog, '"delayMaxMs":6100');
    }),
  );
});
