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

const stallReading = (delayMaxMs: number, activeMs = delayMaxMs): EventLoopReadings =>
  makeReading({ delayMaxMs, activeMs, utilization: activeMs >= delayMaxMs ? 0.9 : 0.01 });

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
      subscribe: Effect.map(Ref.get(latestSnapshot), (latest) => ({ latest, changes })),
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
  it.effect("suppresses suspend and resume stalls even when activeMs equals delayMaxMs", () =>
    Effect.gen(function* () {
      const { result, analyticsEvents, stallLog } = yield* runWithMonitor(
        {},
        ({ monitor, setReading, publishPower }) =>
          Effect.gen(function* () {
            yield* publishPower(true);
            yield* setReading(stallReading(212_521));
            const duringSuspend = yield* monitor.latestNoticeableStall;

            yield* publishPower(false);
            yield* setReading(stallReading(1_801_995));
            const onResume = yield* monitor.latestNoticeableStall;

            yield* setReading(stallReading(7_200));
            const afterRecovery = yield* monitor.latestNoticeableStall;
            return { duringSuspend, onResume, afterRecovery };
          }),
      );
      assert.isUndefined(result.duringSuspend);
      assert.isUndefined(result.onResume);
      assert.strictEqual(result.afterRecovery?.durationMs, 7_200);
      assert.strictEqual(analyticsEvents.length, 1);
      assert.include(stallLog, '"delayMaxMs":7200');
      assert.notInclude(stallLog, "212521");
      assert.notInclude(stallLog, "1801995");
    }),
  );

  it.effect("recovers from stale or ended desktop telemetry and works standalone", () =>
    Effect.gen(function* () {
      const staleRun = yield* runWithMonitor({}, ({ monitor, setReading, publishPower }) =>
        Effect.gen(function* () {
          yield* publishPower(true);
          yield* publishPower(true, true);
          yield* setReading(stallReading(90_000));
          const affected = yield* monitor.latestNoticeableStall;

          yield* setReading(stallReading(6_500));
          const recovered = yield* monitor.latestNoticeableStall;
          return { affected, recovered };
        }),
      );
      assert.isUndefined(staleRun.result.affected);
      assert.strictEqual(staleRun.result.recovered?.durationMs, 6_500);

      const closedRun = yield* runWithMonitor(
        { initialDesktop: makePowerSnapshot(1, 0, true, false) },
        ({ monitor, setReading, closePowerStream }) =>
          Effect.gen(function* () {
            yield* setReading(stallReading(90_000));
            const whileSuspended = yield* monitor.latestNoticeableStall;

            yield* closePowerStream;
            yield* setReading(makeReading());
            yield* TestClock.adjust("30 seconds");

            yield* setReading(stallReading(6_200));
            const afterClose = yield* monitor.latestNoticeableStall;
            return { whileSuspended, afterClose };
          }),
      );
      assert.isUndefined(closedRun.result.whileSuspended);
      assert.strictEqual(closedRun.result.afterClose?.durationMs, 6_200);

      const standalone = yield* runWithMonitor(
        { withDesktopTelemetry: false },
        ({ monitor, setReading }) =>
          Effect.gen(function* () {
            yield* setReading(stallReading(60_000, 50));
            const pollSleep = yield* monitor.latestNoticeableStall;

            yield* setReading(stallReading(6_100));
            const realStall = yield* monitor.latestNoticeableStall;
            return { pollSleep, realStall };
          }),
      );
      assert.isUndefined(standalone.result.pollSleep);
      assert.strictEqual(standalone.result.realStall?.durationMs, 6_100);
      assert.strictEqual(standalone.analyticsEvents.length, 1);
    }),
  );
});
