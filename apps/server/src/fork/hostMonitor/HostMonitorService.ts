import type {
  GetHostMonitorSnapshotInput,
  GetHostMonitorSnapshotResult,
  HostMonitorSnapshot,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { makeLinuxSampler, resolveLinuxHostInfo, type HostSampler } from "./hostMonitor.linux.ts";
import {
  initialHostMonitorState,
  materializeHostMonitorSnapshot,
  reduceHostMonitorSample,
  type HostMonitorState,
  type HostSampleScope,
} from "./hostMonitor.logic.ts";

export const SAMPLE_INTERVAL_MS = 3_000;
export const IDLE_PROCESS_INTERVAL_MS = 30_000;
export const ACTIVE_WINDOW_MS = 15_000;
const WAKE_WAIT_TIMEOUT_MS = 5_000;
const UNSUPPORTED_REASON = "System monitor is only supported on Linux hosts.";

export interface HostMonitorShape {
  readonly getSnapshot: (
    input: GetHostMonitorSnapshotInput,
  ) => Effect.Effect<GetHostMonitorSnapshotResult>;
}

export class HostMonitorService extends Context.Service<HostMonitorService, HostMonitorShape>()(
  "t3/fork/hostMonitor/HostMonitorService",
) {}

const unavailable: HostMonitorShape = {
  getSnapshot: () => Effect.succeed({ kind: "unavailable", reason: UNSUPPORTED_REASON }),
};

/**
 * Samples system vitals every 3 s and process trees every 30 s while idle (switching to 3 s while
 * clients are actively reading snapshots, with a single-flight immediate wake scan when opening
 * after an idle gap). Snapshots are materialized lazily only when `getSnapshot` serves a new version.
 */
export const makeWithSampler = Effect.fn("HostMonitorService.make")(function* (options: {
  readonly sample: HostSampler;
  readonly serverPid: number;
}) {
  const clock = yield* Clock.Clock;
  const scope = yield* Scope.Scope;
  const sampling = yield* Semaphore.make(1);
  let state: HostMonitorState = initialHostMonitorState;
  let activeUntilMonoMs = Number.NEGATIVE_INFINITY;
  let lastVitalsCompletedMonoMs: number | null = null;
  let lastProcessesCompletedMonoMs: number | null = null;
  let inFlightWake: {
    readonly deferred: Deferred.Deferred<void, never>;
    readonly startedMonoMs: number;
  } | null = null;
  let cachedSnapshot: HostMonitorSnapshot | null = null;

  const nowMonotonicMs = (): number => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);

  const runSampleUnlocked = (scope: HostSampleScope): Effect.Effect<void> =>
    options.sample(scope).pipe(
      Effect.map((raw) => {
        const completedMonoMs = nowMonotonicMs();
        state = reduceHostMonitorSample(state, raw, {
          nowEpochMs: clock.currentTimeMillisUnsafe(),
          sampleIntervalMs: SAMPLE_INTERVAL_MS,
          serverPid: options.serverPid,
        });
        if (raw.vitals !== null) lastVitalsCompletedMonoMs = completedMonoMs;
        if (raw.processes !== null && raw.metadataOnly !== true) {
          lastProcessesCompletedMonoMs = completedMonoMs;
        }
      }),
    );

  const periodicTick: Effect.Effect<boolean> = sampling
    .withPermits(1)(
      Effect.suspend(() => {
        const nowMonoMs = nowMonotonicMs();
        const vitalsAge =
          lastVitalsCompletedMonoMs === null
            ? Number.POSITIVE_INFINITY
            : nowMonoMs - lastVitalsCompletedMonoMs;
        if (vitalsAge < SAMPLE_INTERVAL_MS) return Effect.succeed(false);

        const isWarmingUp = state.processSampleCount < 2;
        const isActive = nowMonoMs < activeUntilMonoMs;
        const processesAge =
          lastProcessesCompletedMonoMs === null
            ? Number.POSITIVE_INFINITY
            : nowMonoMs - lastProcessesCompletedMonoMs;
        const processIntervalMs =
          isWarmingUp || isActive ? SAMPLE_INTERVAL_MS : IDLE_PROCESS_INTERVAL_MS;
        const processesDue = processesAge >= processIntervalMs;

        const scope: HostSampleScope = processesDue
          ? isActive
            ? "full"
            : "fullIdle"
          : "vitalsOnly";
        return runSampleUnlocked(scope).pipe(Effect.as(true));
      }),
    )
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Host monitor sample failed", { cause }).pipe(Effect.as(true)),
      ),
    );

  // The sampler runs every few seconds for the server lifetime, so it stays out of traces.
  const periodicLoop = periodicTick.pipe(
    Effect.flatMap((attempted) => {
      const nowMonoMs = nowMonotonicMs();
      const baseMonoMs =
        attempted || lastVitalsCompletedMonoMs === null ? nowMonoMs : lastVitalsCompletedMonoMs;
      const delayMs = Math.max(1, baseMonoMs + SAMPLE_INTERVAL_MS - nowMonoMs);
      return clock.sleep(Duration.millis(delayMs));
    }),
    Effect.forever,
  );

  yield* periodicLoop.pipe(Effect.withTracerEnabled(false), Effect.forkScoped);

  const needsWake = (current: HostMonitorState, nowMonoMs: number, wasActive: boolean): boolean => {
    if (current.vitalsSampleCount < 2 || current.processSampleCount < 2) {
      return false;
    }
    if (!current.processesHaveMetadata) {
      return true;
    }
    const processesAge =
      lastProcessesCompletedMonoMs === null
        ? Number.POSITIVE_INFINITY
        : nowMonoMs - lastProcessesCompletedMonoMs;
    if (!wasActive && processesAge >= SAMPLE_INTERVAL_MS) {
      return true;
    }
    return processesAge >= IDLE_PROCESS_INTERVAL_MS;
  };

  const getInFlightWake = () => inFlightWake;

  const getSnapshot: HostMonitorShape["getSnapshot"] = Effect.fnUntraced(function* (input) {
    const nowMonoMs = nowMonotonicMs();
    const wasActive = nowMonoMs < activeUntilMonoMs;
    activeUntilMonoMs = Math.max(activeUntilMonoMs, nowMonoMs + ACTIVE_WINDOW_MS);

    let wake = getInFlightWake();
    if (wake === null && needsWake(state, nowMonoMs, wasActive)) {
      const deferred = yield* Deferred.make<void, never>();
      wake = getInFlightWake();
      if (wake === null) {
        const startedWake = { deferred, startedMonoMs: nowMonoMs };
        inFlightWake = startedWake;
        wake = startedWake;
        // Run the shared wake scan in the service scope so timing out or disconnecting a caller
        // never aborts the scan or wedges subsequent callers waiting for a usable snapshot.
        yield* sampling
          .withPermits(1)(
            Effect.suspend(() => {
              const wakeMonoMs = nowMonotonicMs();
              if (state.vitalsSampleCount < 2 || state.processSampleCount < 2) return Effect.void;
              const processesAge =
                lastProcessesCompletedMonoMs === null
                  ? Number.POSITIVE_INFINITY
                  : wakeMonoMs - lastProcessesCompletedMonoMs;
              if (processesAge >= SAMPLE_INTERVAL_MS) {
                const vitalsStale =
                  lastVitalsCompletedMonoMs === null ||
                  wakeMonoMs - lastVitalsCompletedMonoMs >= SAMPLE_INTERVAL_MS;
                return runSampleUnlocked(vitalsStale ? "full" : "processesOnly");
              }
              if (!state.processesHaveMetadata) {
                return runSampleUnlocked("metadataOnly");
              }
              return Effect.void;
            }),
          )
          .pipe(
            Effect.withTracerEnabled(false),
            Effect.catchCause((cause) =>
              Effect.logWarning("Host monitor wake sample failed", { cause }),
            ),
            Effect.ensuring(
              Effect.suspend(() => {
                const afterWakeMonoMs = nowMonotonicMs();
                activeUntilMonoMs = Math.max(activeUntilMonoMs, afterWakeMonoMs + ACTIVE_WINDOW_MS);
                if (inFlightWake?.deferred === deferred) inFlightWake = null;
                return Deferred.succeed(deferred, undefined);
              }),
            ),
            Effect.forkIn(scope),
          );
      }
    }

    if (wake !== null) {
      const remainingMs = WAKE_WAIT_TIMEOUT_MS - (nowMonotonicMs() - wake.startedMonoMs);
      if (remainingMs > 0) {
        yield* Deferred.await(wake.deferred).pipe(
          Effect.timeoutOption(Duration.millis(remainingMs)),
        );
      }
    }

    const current = state;
    if (current.vitalsSampleCount < 2 || current.processSampleCount < 2) {
      return { kind: "warmingUp" } satisfies GetHostMonitorSnapshotResult;
    }
    if (input.sinceVersion === current.version) {
      return { kind: "unchanged", version: current.version } satisfies GetHostMonitorSnapshotResult;
    }
    if (cachedSnapshot === null || cachedSnapshot.version !== current.version) {
      cachedSnapshot = materializeHostMonitorSnapshot(current);
    }
    if (cachedSnapshot === null) {
      return { kind: "warmingUp" } satisfies GetHostMonitorSnapshotResult;
    }
    return { kind: "snapshot", snapshot: cachedSnapshot } satisfies GetHostMonitorSnapshotResult;
  });

  return HostMonitorService.of({ getSnapshot });
});

const make = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "linux") {
    return HostMonitorService.of(unavailable);
  }
  const info = yield* resolveLinuxHostInfo();
  return yield* makeWithSampler({
    sample: makeLinuxSampler(info),
    serverPid: process.pid,
  });
});

export const layer = Layer.effect(HostMonitorService, make);

/** Server test layers that do not build this service still answer, as an unavailable host. */
export const orUnavailable = Effect.serviceOption(HostMonitorService).pipe(
  Effect.map(Option.getOrElse(() => HostMonitorService.of(unavailable))),
);
