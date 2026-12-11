// @effect-diagnostics nodeBuiltinImport:off - only node:perf_hooks exposes the event loop delay histogram, and node:os the load average.
import * as NodeOS from "node:os";
import * as NodePerfHooks from "node:perf_hooks";

import type { ServerEventLoopStall } from "@t3tools/contracts";
import { RotatingFileSink, RotatingFileSinkError } from "@t3tools/shared/logging";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as Metrics from "./Metrics.ts";

// Subtract the histogram's timer resolution; this can undercount stalls by up to RESOLUTION_MS.
const RESOLUTION_MS = 1000;
const STALL_THRESHOLD_MS = 2000;
const SAMPLE_INTERVAL = "30 seconds";
// Without diagnostics, a late 5s timer still explains disconnects at one wakeup per interval.
const LAG_SAMPLE_INTERVAL_MS = 5000;
const STALL_LOG_MAX_BYTES = 256 * 1024;
// Long enough that users felt it. Shorter stalls stay in the log only.
const NOTICEABLE_STALL_MS = 5000;
// Clients show what they get, so an old stall must not explain a new drop.
const NOTICEABLE_STALL_MAX_AGE_MS = 5 * 60_000;

const diagnosticsDemandSources = new Set<string>();
const demandListeners = new Set<() => void>();

export function setDiagnosticsDemand(sourceId: string, enabled: boolean): void {
  const before = diagnosticsDemandSources.size > 0;
  if (enabled) {
    diagnosticsDemandSources.add(sourceId);
  } else {
    diagnosticsDemandSources.delete(sourceId);
  }
  const after = diagnosticsDemandSources.size > 0;
  if (before === after) return;
  for (const listener of demandListeners) {
    try {
      listener();
    } catch {}
  }
}

const EVENT_LOOP_MONITOR_ALWAYS_ENABLED =
  process.env.T3CODE_EVENT_LOOP_MONITOR === "1" || process.env.T3CODE_EVENT_LOOP_MONITOR === "true";

export class EventLoopMonitor extends Context.Reference<{
  /**
   * The latest stall of 5 s or more, if seen in the last 5 minutes. It samples
   * first, so a stall that ended just before a client reconnected is included.
   */
  readonly latestNoticeableStall: Effect.Effect<ServerEventLoopStall | undefined>;
}>("t3/observability/EventLoopMonitor", {
  defaultValue: () => ({ latestNoticeableStall: Effect.undefined }),
}) {}

/** Delay in ns, active time in ms, CPU in µs. */
export interface EventLoopReadings {
  readonly delayMaxNs: number;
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

// Node skips the first gap after a reset, so a stall right at a sample boundary can be missed.
const makeNodeSampler = Effect.gen(function* () {
  const histogram = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const histogram = NodePerfHooks.monitorEventLoopDelay({ resolution: RESOLUTION_MS });
      histogram.enable();
      return histogram;
    }),
    (histogram) => Effect.sync(() => histogram.disable()),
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
      delayMaxNs: histogram.max,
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
    histogram.reset();
    elu = nextElu;
    usage = nextUsage;
    sampledAt = nextSampledAt;
    return readings;
  });
});

const stallMs = ({ delayMaxNs, activeMs }: EventLoopReadings) => {
  const delayMs = Math.round(delayMaxNs / 1e6) - RESOLUTION_MS;
  // libuv clocks run during macOS/Windows sleep; idle poll time distinguishes it from stalls.
  if (delayMs <= STALL_THRESHOLD_MS || activeMs < delayMs) return undefined;
  return delayMs;
};

// Untraced: it runs inside every 30-second tick, which already has the monitor's own span.
const recordGauges = Effect.fnUntraced(function* (readings: EventLoopReadings) {
  const cpuMs = (readings.usage.userCPUTime + readings.usage.systemCPUTime) / 1000;
  yield* Metric.update(Metrics.serverResidentBytes, readings.rssBytes);
  yield* Metric.update(Metrics.serverHeapUsedBytes, readings.heapUsedBytes);
  yield* Metric.update(Metrics.serverEventLoopUtilization, readings.utilization);
  yield* Metric.update(
    Metrics.serverEventLoopDelayMax,
    Math.max(0, Math.round(readings.delayMaxNs / 1e6) - RESOLUTION_MS),
  );
  if (readings.elapsedMs > 0) {
    yield* Metric.update(Metrics.serverCpuUtilization, cpuMs / readings.elapsedMs);
  }
});

const encodeStallLine = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export interface StallLogOptions {
  readonly filePath: string;
  readonly maxBytes: number;
}

const layerWith = (
  makeSampler: Effect.Effect<Effect.Effect<EventLoopReadings>, never, Scope.Scope>,
  stallLog: StallLogOptions,
  alwaysEnabled: boolean,
) =>
  Layer.effect(
    EventLoopMonitor,
    Effect.gen(function* () {
      // Clients sample on connect as well as the timer, and the sampler resets shared state.
      const sampling = yield* Semaphore.make(1);
      const warmedUp = yield* Ref.make(false);
      const latestNoticeableStall = yield* Ref.make<
        { readonly stall: ServerEventLoopStall; readonly detectedAtMs: number } | undefined
      >(undefined);
      const stallSink = yield* Effect.try({
        try: () =>
          new RotatingFileSink({
            filePath: stallLog.filePath,
            maxBytes: stallLog.maxBytes,
            maxFiles: 1,
            throwOnError: true,
          }),
        catch: (cause) =>
          new RotatingFileSinkError({
            operation: "initialize",
            filePath: stallLog.filePath,
            cause,
          }),
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning("event loop stall log unavailable", {
            filePath: stallLog.filePath,
          }).pipe(Effect.as(undefined)),
        ),
      );
      const recordNoticeableStall = (
        now: DateTime.Utc,
        durationMs: number,
        loadAverage: number | undefined,
        cpuCount: number,
      ) =>
        Ref.set(latestNoticeableStall, {
          detectedAtMs: DateTime.toEpochMillis(now),
          stall: {
            detectedAt: DateTime.formatIso(now),
            durationMs,
            ...(loadAverage === undefined
              ? {}
              : { loadAverage: Math.round(loadAverage * 10) / 10 }),
            cpuCount,
          },
        });
      const runTick = Effect.fnUntraced(
        function* (sample: Effect.Effect<EventLoopReadings>) {
          const readings = yield* sample;
          yield* recordGauges(readings);
          const delayMaxMs = stallMs(readings);
          if (delayMaxMs === undefined) return;
          const { utilization, usage, rssBytes, loadAverage, cpuCount } = readings;
          const now = yield* DateTime.now;
          const detectedAt = DateTime.formatIso(now);
          if (delayMaxMs >= NOTICEABLE_STALL_MS) {
            yield* recordNoticeableStall(now, delayMaxMs, loadAverage, cpuCount);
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
          if (stallSink !== undefined) {
            yield* encodeStallLine({ time: detectedAt, ...attributes }).pipe(
              Effect.flatMap((line) =>
                Effect.try({
                  try: () => stallSink.write(`${line}\n`),
                  catch: (cause) =>
                    new RotatingFileSinkError({
                      operation: "write",
                      filePath: stallLog.filePath,
                      cause,
                    }),
                }),
              ),
              Effect.catch(() =>
                Effect.logWarning("event loop stall log write failed", {
                  filePath: stallLog.filePath,
                }),
              ),
            );
          }
        },
        (effect) => sampling.withPermits(1)(effect),
      );

      let activeSample: Effect.Effect<EventLoopReadings> | undefined;
      const wait = Effect.sleep(SAMPLE_INTERVAL);

      if (alwaysEnabled) {
        const sample = yield* makeSampler;
        activeSample = sample;
        // The first sample includes migrations and bootstrap; skip expected startup stalls.
        yield* wait.pipe(
          Effect.andThen(sampling.withPermits(1)(sample)),
          Effect.andThen(Ref.set(warmedUp, true)),
          Effect.andThen(wait.pipe(Effect.andThen(runTick(sample)), Effect.forever)),
          Effect.forkScoped,
        );
      } else {
        // Leave libuv's 1s event-loop histogram disabled when no OTLP metrics endpoint or
        // diagnostics subscriber is active; enable dynamically on diagnostics demand.
        const demandChanges = yield* Queue.sliding<void>(1);
        const onDemandChange = () => {
          Queue.offerUnsafe(demandChanges, undefined);
        };
        demandListeners.add(onDemandChange);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            demandListeners.delete(onDemandChange);
          }),
        );

        const waitUntilDisabled = Effect.gen(function* () {
          while (diagnosticsDemandSources.size > 0) {
            yield* Queue.take(demandChanges);
          }
        });

        yield* Effect.gen(function* () {
          let elu = NodePerfHooks.performance.eventLoopUtilization();
          let sampledAt = NodePerfHooks.performance.now();
          // Like the detailed sampler, skip the first interval's expected startup stalls.
          for (let warm = false; ; warm = true) {
            yield* Effect.sleep(LAG_SAMPLE_INTERVAL_MS);
            const nextElu = NodePerfHooks.performance.eventLoopUtilization();
            const nextSampledAt = NodePerfHooks.performance.now();
            const lagMs = Math.round(nextSampledAt - sampledAt) - LAG_SAMPLE_INTERVAL_MS;
            const { active } = NodePerfHooks.performance.eventLoopUtilization(nextElu, elu);
            elu = nextElu;
            sampledAt = nextSampledAt;
            // The detailed sampler records stalls itself; idle time means the host slept.
            if (!warm || activeSample !== undefined) continue;
            if (lagMs < NOTICEABLE_STALL_MS || active < lagMs) continue;
            yield* Effect.logWarning(`event loop stalled for ${lagMs} ms`);
            yield* recordNoticeableStall(
              yield* DateTime.now,
              lagMs,
              NodeOS.loadavg()[0] || undefined,
              NodeOS.availableParallelism(),
            );
          }
        }).pipe(Effect.forkScoped);

        yield* Effect.gen(function* () {
          while (true) {
            while (diagnosticsDemandSources.size === 0) {
              yield* Queue.take(demandChanges);
            }
            yield* Effect.scoped(
              Effect.gen(function* () {
                const sample = yield* makeSampler;
                activeSample = sample;
                yield* Effect.addFinalizer(() =>
                  Ref.set(warmedUp, false).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        if (activeSample === sample) activeSample = undefined;
                      }),
                    ),
                  ),
                );
                const runSampling = wait.pipe(
                  Effect.andThen(sampling.withPermits(1)(sample)),
                  Effect.andThen(Ref.set(warmedUp, true)),
                  Effect.andThen(wait.pipe(Effect.andThen(runTick(sample)), Effect.forever)),
                );
                yield* Effect.raceFirst(runSampling, waitUntilDisabled);
              }),
            );
          }
        }).pipe(Effect.forkScoped);
      }

      return EventLoopMonitor.of({
        latestNoticeableStall: Effect.gen(function* () {
          const sample = activeSample;
          if (sample !== undefined && (yield* Ref.get(warmedUp))) yield* runTick(sample);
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
    const { serverTracePath, otlpMetricsUrl } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layerWith(
      makeNodeSampler,
      {
        filePath: path.join(path.dirname(serverTracePath), "event-loop-stalls.ndjson"),
        maxBytes: STALL_LOG_MAX_BYTES,
      },
      otlpMetricsUrl !== undefined || EVENT_LOOP_MONITOR_ALWAYS_ENABLED,
    );
  }),
);
