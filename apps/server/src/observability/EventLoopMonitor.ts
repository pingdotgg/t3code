import * as NodeOS from "node:os";
import * as NodePerfHooks from "node:perf_hooks";

import type { DesktopHostTelemetrySnapshot } from "@t3tools/contracts/resourceTelemetry";
import type { ServerEventLoopStall } from "@t3tools/contracts/server";
import { makeAsyncRotatingFileSink } from "@t3tools/shared/logging";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as Metrics from "./Metrics.ts";

// Lag is measured against this timer, so a stall can be undercounted by up to LAG_TIMER_MS.
const LAG_TIMER_MS = 1000;
const STALL_THRESHOLD_MS = 2000;
const SAMPLE_INTERVAL = "30 seconds";
const STALL_LOG_MAX_BYTES = 256 * 1024;
// Long enough that users felt it. Shorter stalls stay in the log only.
const NOTICEABLE_STALL_MS = 5000;
// Clients show what they get, so an old stall must not explain a new drop.
const NOTICEABLE_STALL_MAX_AGE_MS = 5 * 60_000;

export class EventLoopMonitor extends Context.Reference<{
  /**
   * The latest stall of 5 s or more, if seen in the last 5 minutes. It samples
   * first, so a stall that ended just before a client reconnected is included.
   */
  readonly latestNoticeableStall: Effect.Effect<ServerEventLoopStall | undefined>;
}>("t3/observability/EventLoopMonitor", {
  defaultValue: () => ({ latestNoticeableStall: Effect.undefined }),
}) {}

/** Delay and active time in ms, CPU in µs. */
export interface EventLoopReadings {
  readonly delayMaxMs: number;
  readonly activeMs: number;
  readonly utilization: number;
  readonly usage: Pick<
    NodeJS.ResourceUsage,
    | "userCPUTime"
    | "systemCPUTime"
    | "majorPageFault"
    | "minorPageFault"
    | "involuntaryContextSwitches"
  >;
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  /** Wall time the readings cover. */
  readonly elapsedMs: number;
  /** One-minute load average, undefined on Windows. */
  readonly loadAverage: number | undefined;
  readonly cpuCount: number;
}

/**
 * Largest lateness of a fixed timer, with the pending gap included at each take. Node's
 * `monitorEventLoopDelay` drops the first gap after every reset, so a stall spanning a sample,
 * including one a connecting client triggers, never showed in it.
 */
export const makeLagTracker = (timerMs: number, startedAt: number) => {
  let previousAt = startedAt;
  let maxLagMs = 0;
  const tick = (now: number) => {
    maxLagMs = Math.max(maxLagMs, now - previousAt - timerMs);
    previousAt = now;
  };
  return {
    tick,
    take: (now: number) => {
      tick(now);
      const lagMs = maxLagMs;
      maxLagMs = 0;
      return lagMs;
    },
  };
};

const makeNodeSampler = Effect.gen(function* () {
  const lag = makeLagTracker(LAG_TIMER_MS, NodePerfHooks.performance.now());
  yield* Effect.sync(() => lag.tick(NodePerfHooks.performance.now())).pipe(
    Effect.repeat(Schedule.spaced(`${LAG_TIMER_MS} millis`)),
    Effect.forkScoped,
  );
  let elu = NodePerfHooks.performance.eventLoopUtilization();
  let usage = process.resourceUsage();
  let sampledAt = NodePerfHooks.performance.now();

  return Effect.sync(() => {
    const nextElu = NodePerfHooks.performance.eventLoopUtilization();
    const nextUsage = process.resourceUsage();
    const nextSampledAt = NodePerfHooks.performance.now();
    const memory = process.memoryUsage();
    const loop = NodePerfHooks.performance.eventLoopUtilization(nextElu, elu);
    const readings: EventLoopReadings = {
      delayMaxMs: Math.round(lag.take(nextSampledAt)),
      activeMs: loop.active,
      utilization: loop.utilization,
      usage: {
        userCPUTime: nextUsage.userCPUTime - usage.userCPUTime,
        systemCPUTime: nextUsage.systemCPUTime - usage.systemCPUTime,
        majorPageFault: nextUsage.majorPageFault - usage.majorPageFault,
        minorPageFault: nextUsage.minorPageFault - usage.minorPageFault,
        involuntaryContextSwitches:
          nextUsage.involuntaryContextSwitches - usage.involuntaryContextSwitches,
      },
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      elapsedMs: nextSampledAt - sampledAt,
      // Windows has no load average and reports 0, which a running process never sees elsewhere.
      loadAverage: NodeOS.loadavg()[0] || undefined,
      cpuCount: NodeOS.availableParallelism(),
    };
    elu = nextElu;
    usage = nextUsage;
    sampledAt = nextSampledAt;
    return readings;
  });
});

const stallMs = ({ delayMaxMs, activeMs }: EventLoopReadings) => {
  // libuv clocks run during OS sleep; idle poll time catches poll-phase sleep, while desktop
  // suspend telemetry catches freezes outside poll (such as Windows Modern Standby).
  if (delayMaxMs <= STALL_THRESHOLD_MS || activeMs < delayMaxMs) return undefined;
  return delayMaxMs;
};

// Untraced: it runs inside every 30-second tick, which already has the monitor's own span.
const recordGauges = Effect.fnUntraced(function* (readings: EventLoopReadings) {
  const cpuMs = (readings.usage.userCPUTime + readings.usage.systemCPUTime) / 1000;
  yield* Metric.update(Metrics.serverResidentBytes, readings.rssBytes);
  yield* Metric.update(Metrics.serverHeapUsedBytes, readings.heapUsedBytes);
  yield* Metric.update(Metrics.serverEventLoopUtilization, readings.utilization);
  yield* Metric.update(Metrics.serverEventLoopDelayMax, readings.delayMaxMs);
  if (readings.elapsedMs > 0) {
    yield* Metric.update(Metrics.serverCpuUtilization, cpuMs / readings.elapsedMs);
  }
});

const encodeStallLine = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export interface StallLogOptions {
  readonly filePath: string;
  readonly maxBytes: number;
}

interface SuspendState {
  readonly suspended: boolean;
  readonly suspendedInSample: boolean;
  readonly telemetryActive: boolean;
}

export const layerWith = (
  makeSampler: Effect.Effect<Effect.Effect<EventLoopReadings>, never, Scope.Scope>,
  stallLog: StallLogOptions,
) =>
  Layer.effect(
    EventLoopMonitor,
    Effect.gen(function* () {
      const sample = yield* makeSampler;
      const analytics = yield* Effect.serviceOption(AnalyticsService.AnalyticsService);
      const desktopTelemetry = yield* Effect.serviceOption(
        DesktopTelemetryReceiver.DesktopTelemetryReceiver,
      );
      // Clients sample on connect as well as the timer, and the sampler resets shared state.
      const sampling = yield* Semaphore.make(1);
      const warmedUp = yield* Ref.make(false);
      const latestNoticeableStall = yield* Ref.make<
        { readonly stall: ServerEventLoopStall; readonly detectedAtMs: number } | undefined
      >(undefined);
      const suspendState = yield* Ref.make<SuspendState>({
        suspended: false,
        suspendedInSample: false,
        telemetryActive: Option.isSome(desktopTelemetry),
      });
      if (Option.isSome(desktopTelemetry)) {
        const { latest: initialDesktop, changes: desktopChanges } =
          yield* desktopTelemetry.value.subscribe;
        if (
          Option.isSome(initialDesktop) &&
          !initialDesktop.value.power.stale &&
          initialDesktop.value.power.suspended
        ) {
          yield* Ref.set(suspendState, {
            suspended: true,
            suspendedInSample: true,
            telemetryActive: true,
          });
        }
        // Untraced: desktop power snapshots fire periodically alongside normal telemetry.
        const observeDesktopPower = Effect.fnUntraced(function* (
          snapshot: DesktopHostTelemetrySnapshot,
        ) {
          if (snapshot.power.stale) {
            yield* Ref.update(suspendState, (current) => ({
              suspended: false,
              suspendedInSample: current.suspendedInSample || current.suspended,
              telemetryActive: current.telemetryActive,
            }));
            return;
          }
          const nextSuspended = snapshot.power.suspended;
          yield* Ref.update(suspendState, (current) => {
            const transitioning = current.suspended !== nextSuspended;
            return {
              suspended: nextSuspended,
              suspendedInSample: current.suspendedInSample || nextSuspended || transitioning,
              telemetryActive: current.telemetryActive,
            };
          });
        });
        yield* desktopChanges.pipe(
          Stream.runForEach(observeDesktopPower),
          // Clear latched suspension if desktop telemetry stops so stall reporting recovers.
          Effect.ensuring(
            Ref.update(suspendState, (current) => ({
              suspended: false,
              suspendedInSample: current.suspendedInSample,
              telemetryActive: false,
            })),
          ),
          Effect.forkScoped,
        );
      }
      const stallSink = yield* makeAsyncRotatingFileSink({
        filePath: stallLog.filePath,
        maxBytes: stallLog.maxBytes,
        maxFiles: 1,
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning("event loop stall log unavailable", {
            filePath: stallLog.filePath,
          }).pipe(Effect.as(undefined)),
        ),
      );
      const consumeSample = Effect.gen(function* () {
        const readings = yield* sample;
        const active = (yield* Ref.get(suspendState)).telemetryActive;
        const latestSuspended =
          active && Option.isSome(desktopTelemetry)
            ? yield* desktopTelemetry.value.latest.pipe(
                Effect.map(
                  (snapshot) =>
                    Option.isSome(snapshot) &&
                    !snapshot.value.power.stale &&
                    snapshot.value.power.suspended,
                ),
              )
            : false;
        const wasSuspended = yield* Ref.modify(suspendState, (current) => {
          const suspended = current.telemetryActive && (current.suspended || latestSuspended);
          return [
            suspended || current.suspendedInSample,
            {
              suspended,
              suspendedInSample: suspended,
              telemetryActive: current.telemetryActive,
            },
          ] as const;
        });
        return { readings, wasSuspended };
      });
      const tick = Effect.gen(function* () {
        const { readings, wasSuspended } = yield* consumeSample;
        if (wasSuspended) return;
        yield* recordGauges(readings);
        const delayMaxMs = stallMs(readings);
        if (delayMaxMs === undefined) return;
        const { utilization, usage, rssBytes, loadAverage, cpuCount } = readings;
        const now = yield* DateTime.now;
        const detectedAt = DateTime.formatIso(now);
        if (delayMaxMs >= NOTICEABLE_STALL_MS) {
          yield* Ref.set(latestNoticeableStall, {
            detectedAtMs: DateTime.toEpochMillis(now),
            stall: {
              detectedAt,
              durationMs: delayMaxMs,
              ...(loadAverage === undefined
                ? {}
                : { loadAverage: Math.round(loadAverage * 10) / 10 }),
              cpuCount,
            },
          });
        }
        const attributes = {
          delayMaxMs,
          utilization: Math.round(utilization * 100) / 100,
          cpuUserMs: Math.round(usage.userCPUTime / 1000),
          cpuSystemMs: Math.round(usage.systemCPUTime / 1000),
          majorPageFaults: usage.majorPageFault,
          minorPageFaults: usage.minorPageFault,
          involuntaryContextSwitches: usage.involuntaryContextSwitches,
          rssMb: Math.round(rssBytes / 1024 / 1024),
        };
        yield* Effect.logWarning(`event loop stalled for ${delayMaxMs} ms`).pipe(
          Effect.withSpan("server.eventLoop.stall", { root: true, level: "Warn", attributes }),
        );
        // Full only: `record` drops `perf.signal` at Minimal.
        if (Option.isSome(analytics)) {
          yield* analytics.value.record("perf.signal", {
            kind: "event_loop_stall",
            delayMaxMs,
            utilization: attributes.utilization,
            rssMb: attributes.rssMb,
          });
        }
        if (stallSink !== undefined) {
          yield* encodeStallLine({ time: detectedAt, ...attributes }).pipe(
            Effect.flatMap((line) => stallSink.write(`${line}\n`)),
            Effect.catch(() =>
              Effect.logWarning("event loop stall log write failed", {
                filePath: stallLog.filePath,
              }),
            ),
          );
        }
      }).pipe(sampling.withPermits(1));
      const wait = Effect.sleep(SAMPLE_INTERVAL);
      // The first sample includes migrations and bootstrap; skip expected startup stalls.
      yield* wait.pipe(
        Effect.andThen(sampling.withPermits(1)(consumeSample)),
        Effect.andThen(Ref.set(warmedUp, true)),
        Effect.andThen(wait.pipe(Effect.andThen(tick), Effect.forever)),
        Effect.forkScoped,
      );

      return EventLoopMonitor.of({
        latestNoticeableStall: Effect.gen(function* () {
          if (yield* Ref.get(warmedUp)) yield* tick;
          const latest = yield* Ref.get(latestNoticeableStall);
          if (latest === undefined) return undefined;
          const ageMs = DateTime.toEpochMillis(yield* DateTime.now) - latest.detectedAtMs;
          return ageMs <= NOTICEABLE_STALL_MAX_AGE_MS ? latest.stall : undefined;
        }),
      });
    }),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { serverTracePath } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layerWith(makeNodeSampler, {
      filePath: path.join(path.dirname(serverTracePath), "event-loop-stalls.ndjson"),
      maxBytes: STALL_LOG_MAX_BYTES,
    });
  }),
);
