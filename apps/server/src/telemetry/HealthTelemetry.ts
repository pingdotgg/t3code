// Full-only health events: a server update's result, a server or desktop window that died, and a
// summary of slow operations. None is sent per request: each one is a single event or a count.

import { sendingTelemetryTier, type ServerSelfUpdateOutcome } from "@t3tools/contracts/server";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { gitCommandDuration, rpcRequestDuration } from "../observability/Metrics.ts";
import { RPC_METHOD_NAMES, STREAMING_RPC_METHODS } from "../observability/RpcInstrumentation.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import { OPERATION_NAME } from "./eventProjection.ts";

const SUMMARY_INTERVAL = "6 hours";
const SUMMARY_INTERVAL_MINUTES = 360;
const SLOWEST_OPERATIONS = 10;
// A crash loop sends one event an hour with a count, not one event per crash.
const CRASH_REPORT_INTERVAL_MS = 60 * 60 * 1000;
const OTHER_OPERATION = "other";

const HealthState = Schema.Struct({
  /** Present while a server runs, with whether the level was Full. A clean stop removes it. */
  running: Schema.optionalKey(Schema.Struct({ full: Schema.Boolean })),
  /** Unclean exits at Full that no event has reported yet. */
  uncleanExits: Schema.optionalKey(Schema.Number),
  crashReportedAtMs: Schema.optionalKey(Schema.Number),
  /** The launcher hands over the same update result at every later start. */
  reportedUpdateId: Schema.optionalKey(Schema.String),
});
type HealthState = typeof HealthState.Type;
const HealthStateJson = Schema.fromJsonString(HealthState);
const decodeState = Schema.decodeUnknownEffect(HealthStateJson);
const encodeState = Schema.encodeEffect(HealthStateJson);

/** Bucket upper bounds in milliseconds, and each operation's cumulative count per bucket. */
export interface TimerReading {
  readonly bounds: ReadonlyArray<number>;
  readonly series: ReadonlyMap<string, ReadonlyArray<number>>;
}

/**
 * Reads a timer the server already keeps. `nameOf` maps each label to a name from a closed set, or
 * to undefined to leave it out.
 */
const readTimer = (
  timer: { readonly id: string },
  attribute: string,
  nameOf: (label: string) => string | undefined,
): Effect.Effect<TimerReading> =>
  Effect.map(Metric.snapshot, (snapshots) => {
    const series = new Map<string, Array<number>>();
    let bounds: ReadonlyArray<number> = [];
    for (const snapshot of snapshots) {
      if (snapshot.id !== timer.id || snapshot.type !== "Histogram") continue;
      const { buckets } = snapshot.state;
      bounds = buckets.map(([bound]) => bound);
      const name = nameOf(String(snapshot.attributes?.[attribute] ?? ""));
      if (name === undefined) continue;
      const counts = series.get(name) ?? buckets.map(() => 0);
      buckets.forEach(([, count], index) => (counts[index] = (counts[index] ?? 0) + count));
      series.set(name, counts);
    }
    return { bounds, series };
  });

/**
 * Count, median, 95th percentile and maximum of what ran between two readings, and the slowest
 * operations. Times are bucket upper bounds, so they are coarse. Undefined when nothing ran.
 */
export function summarizeTimer(before: TimerReading | undefined, after: TimerReading) {
  const windows = Array.from(after.series, ([name, counts]) => {
    const earlier = before?.series.get(name);
    return { name, counts: counts.map((count, index) => count - (earlier?.[index] ?? 0)) };
  }).filter(({ counts }) => (counts.at(-1) ?? 0) > 0);
  if (windows.length === 0) return undefined;
  const largestBound = after.bounds.findLast(Number.isFinite) ?? 0;
  const stats = (counts: ReadonlyArray<number>) => {
    const total = counts.at(-1) ?? 0;
    const at = (quantile: number) => {
      const bound = after.bounds[counts.findIndex((count) => count >= total * quantile)];
      return bound !== undefined && Number.isFinite(bound) ? bound : largestBound * 2;
    };
    return { count: total, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1) };
  };
  const all = windows.reduce(
    (sum, { counts }) => sum.map((count, index) => count + (counts[index] ?? 0)),
    after.bounds.map(() => 0),
  );
  return {
    ...stats(all),
    slowest: windows
      .map(({ name, counts }) => ({ name, ...stats(counts) }))
      .toSorted((left, right) => right.p95Ms - left.p95Ms || right.count - left.count)
      .slice(0, SLOWEST_OPERATIONS),
  };
}

export class HealthTelemetry extends Context.Service<
  HealthTelemetry,
  {
    /** Reports the result of a server update, once. */
    readonly updateSettled: (outcome: ServerSelfUpdateOutcome) => Effect.Effect<void>;
  }
>()("t3/telemetry/HealthTelemetry") {}

const make = Effect.gen(function* () {
  const analytics = yield* AnalyticsService.AnalyticsService;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const desktop = yield* Effect.serviceOption(DesktopTelemetryReceiver.DesktopTelemetryReceiver);
  const statePath = path.join(config.stateDir, "telemetry-health.json");
  const stateLock = yield* Semaphore.make(1);

  const isFull = Effect.map(analytics.status, (status) => sendingTelemetryTier(status) === "full");
  const readState = fileSystem.readFileString(statePath).pipe(
    Effect.flatMap(decodeState),
    Effect.orElseSucceed((): HealthState => ({})),
  );
  const updateState = (change: (state: HealthState) => HealthState) =>
    stateLock.withPermits(1)(
      readState.pipe(
        Effect.map(change),
        Effect.flatMap(encodeState),
        Effect.flatMap((contents) => writeFileStringAtomically({ filePath: statePath, contents })),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.ignore,
      ),
    );

  // False once the level is below Full at any time in the current summary window.
  let summaryWindowAtFull = false;
  // Desktop window crashes at Full that no event has reported yet.
  let windowCrashes = 0;

  // A run that left its mark did not stop cleanly. It counts only when the level was Full then
  // and is Full now, so a crash from below Full is never sent after the user chooses Full.
  const full = yield* isFull;
  const now = yield* Clock.currentTimeMillis;
  const previous = yield* readState;
  // The Windows desktop app ends its server with a forced kill, so that server never stops
  // cleanly and leaves no mark: its exits are not counted.
  const marksRun = !(config.mode === "desktop" && (yield* HostProcess.Platform) === "win32");
  const waiting =
    full && marksRun ? (previous.uncleanExits ?? 0) + (previous.running?.full === true ? 1 : 0) : 0;
  const due =
    waiting > 0 &&
    (previous.crashReportedAtMs === undefined ||
      now - previous.crashReportedAtMs >= CRASH_REPORT_INTERVAL_MS);
  const reported =
    due &&
    (yield* analytics.record("app.crashed", {
      surface: "server",
      reason: "unclean_exit",
      count: waiting,
    }));
  // Startup does not wait for the disk sync. Starting at once takes the lock before later updates.
  yield* updateState(({ running: _earlier, ...state }) => ({
    ...state,
    ...(marksRun ? { running: { full } } : {}),
    uncleanExits: reported ? 0 : waiting,
    ...(reported ? { crashReportedAtMs: now } : {}),
  })).pipe(Effect.forkScoped({ startImmediately: true }));
  yield* analytics.statusChanges.pipe(
    Stream.map((status) => sendingTelemetryTier(status) === "full"),
    Stream.changes,
    Stream.runForEach((isFullNow) => {
      if (!isFullNow) {
        summaryWindowAtFull = false;
        windowCrashes = 0;
      }
      return updateState((state) =>
        state.running === undefined
          ? state
          : {
              ...state,
              running: { full: isFullNow },
              uncleanExits: isFullNow ? (state.uncleanExits ?? 0) : 0,
            },
      );
    }),
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() => updateState(({ running: _running, ...state }) => state));

  if (Option.isSome(desktop)) {
    let reportedAtMs = Number.NEGATIVE_INFINITY;
    yield* desktop.value.rendererGone.pipe(
      Stream.runForEach((reason) =>
        Effect.gen(function* () {
          // Counted at Full only, so a crash from below Full is never sent later.
          if (!(yield* isFull)) {
            windowCrashes = 0;
            return;
          }
          windowCrashes += 1;
          const at = yield* Clock.currentTimeMillis;
          if (at - reportedAtMs < CRASH_REPORT_INTERVAL_MS) return;
          // `reason` is that of the newest crash. The count holds the ones since the last event.
          const sent = yield* analytics.record("app.crashed", {
            surface: "desktop_window",
            reason,
            count: windowCrashes,
          });
          if (!sent) return;
          windowCrashes = 0;
          reportedAtMs = at;
        }),
      ),
      Effect.forkScoped,
    );
  }

  const readTimers = Effect.all({
    rpc: readTimer(rpcRequestDuration, "method", (method) =>
      STREAMING_RPC_METHODS.has(method)
        ? undefined
        : RPC_METHOD_NAMES.has(method)
          ? method
          : OTHER_OPERATION,
    ),
    git: readTimer(gitCommandDuration, "operation", (operation) =>
      OPERATION_NAME.test(operation) ? operation : OTHER_OPERATION,
    ),
  });
  yield* Effect.gen(function* () {
    let before = yield* readTimers;
    summaryWindowAtFull = yield* isFull;
    while (true) {
      yield* Effect.sleep(SUMMARY_INTERVAL);
      const after = yield* readTimers;
      // The window that ended was at Full all the time. The next one starts here, and the
      // status stream marks it from now on, also while this summary is prepared.
      const endedAtFull = summaryWindowAtFull;
      summaryWindowAtFull = yield* isFull;
      const rpc = summarizeTimer(before.rpc, after.rpc);
      const git = summarizeTimer(before.git, after.git);
      const databaseBytes = yield* fileSystem.stat(config.dbPath).pipe(
        Effect.map((info) => Number(info.size)),
        Effect.orElseSucceed(() => undefined),
      );
      // A window with any time below Full holds work from when the user had not chosen Full.
      // A drop since the window ended revokes it too. Nothing waits between this check and
      // the record.
      if (endedAtFull && summaryWindowAtFull && (rpc !== undefined || git !== undefined)) {
        yield* analytics.record("server.perf.summary", {
          windowMinutes: SUMMARY_INTERVAL_MINUTES,
          databaseBytes,
          rpcCount: rpc?.count,
          rpcP50Ms: rpc?.p50Ms,
          rpcP95Ms: rpc?.p95Ms,
          rpcMaxMs: rpc?.maxMs,
          rpcSlowest: rpc?.slowest,
          gitCount: git?.count,
          gitP50Ms: git?.p50Ms,
          gitP95Ms: git?.p95Ms,
          gitMaxMs: git?.maxMs,
          gitSlowest: git?.slowest,
        });
      }
      before = after;
    }
  }).pipe(Effect.forkScoped);

  return HealthTelemetry.of({
    updateSettled: Effect.fn("HealthTelemetry.updateSettled")(function* (outcome) {
      if ((yield* readState).reportedUpdateId === outcome.id) return;
      const sent = yield* analytics.record("server.update.settled", {
        status: outcome.status,
        fromVersion: outcome.fromVersion,
        toVersion: outcome.targetVersion,
      });
      // Marked when it is queued, and also below Full, so a result from then is never sent after
      // the user chooses Full. A result that Full could not queue is tried at the next start.
      if (sent || !(yield* isFull)) {
        yield* updateState((state) => ({ ...state, reportedUpdateId: outcome.id }));
      }
    }),
  });
});

export const layer = Layer.effect(HealthTelemetry, make);
