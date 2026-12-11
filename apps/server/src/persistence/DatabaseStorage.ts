import { DatabaseReclaimError, type DatabaseStorageStatus } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveHostCliCommand } from "../cli/invocation.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import {
  compactV8HeapWhenQuiet,
  isProviderBusyTurnsActive,
  REAL_CLOCK_EPOCH_THRESHOLD_MS,
  registerPostWriteCompactListener,
} from "./idleHeapCompaction.ts";
import { forkParked } from "../serverActivation.ts";

// Bound each reclaim pass to one minute of churn.
const RECLAIM_PAGES_PER_PASS = 1024;
const RECLAIM_FREELIST_CHECK_STRIDE = 64;
const COMPACTION_INTERVAL = Duration.hours(6);
const FIRST_COMPACTION_MIN_DELAY = Duration.minutes(10);
const POST_STARTUP_HEAP_COMPACT_DELAY = Duration.seconds(12);
const RECLAIM_ACTIVE_INTERVAL = Duration.seconds(2);

export class DatabaseStorage extends Context.Service<
  DatabaseStorage,
  {
    /** Return free pages to the filesystem on databases with incremental auto_vacuum. */
    readonly reclaim: Effect.Effect<void>;
    /** Current file accounting, re-published after each maintenance pass. Null until first read. */
    readonly status: Stream.Stream<DatabaseStorageStatus | null>;
    /** Checks free space, then stops the server; its shutdown runs the offline repair. */
    readonly requestReclaim: Effect.Effect<void, DatabaseReclaimError>;
  }
>()("t3/persistence/DatabaseStorage") {}

/** Stops this server so its desktop app or background service starts it again; null when run by hand. */
export const ServerRestart = Context.Reference<Effect.Effect<void> | null>(
  "t3/persistence/DatabaseStorage/ServerRestart",
  { defaultValue: () => null },
);

const formatGiB = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const statusRef = yield* SubscriptionRef.make<DatabaseStorageStatus | null>(null);
  const reclaimWake = yield* Queue.sliding<void>(1);
  let statusSubscribers = 0;
  const restart = yield* ServerRestart;
  const reclaimFiles = DatabaseMaintenance.reclaimFiles(path, config.dbPath);
  let reclaimFailureLoaded = false;
  let reclaimFailure: string | undefined;
  const loadReclaimFailure = Effect.suspend(() =>
    reclaimFailureLoaded
      ? Effect.void
      : fs.readFileString(reclaimFiles.failure).pipe(
          Effect.option,
          Effect.map((value) => {
            reclaimFailure = Option.getOrUndefined(value);
            reclaimFailureLoaded = true;
          }),
        ),
  );

  // The notice shows host-shell quoting verbatim; desktop needs its launcher because t3 is absent from PATH.
  // Defer resolving PATH/launcher until first status publish or reclaim request so layer build stays fast.
  const hostCliContext = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const getCompactCommand = yield* Effect.cached(
    resolveHostCliCommand("doctor", ["--base-dir", config.baseDir]).pipe(
      Effect.map(({ command }) => command),
      Effect.provide(hostCliContext),
    ),
  );
  // doctor --base-dir targets userdata, not implicit dev homes; suppress status to avoid touching the live install.
  const doctorTargetsThisDatabase =
    path.resolve(config.dbPath) ===
    path.resolve(config.baseDir, "userdata", path.basename(config.dbPath));
  // Only VACUUM changes these, and doctor refuses to VACUUM while a server has the database open.
  let layout:
    | {
        readonly pageSize: number;
        readonly autoVacuum: number;
        readonly incrementalVacuum: boolean;
      }
    | undefined;
  const readLayout = Effect.suspend(() =>
    layout !== undefined
      ? Effect.succeed(layout)
      : Effect.gen(function* () {
          const size = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
          const mode = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
          const autoVacuum = mode[0]?.auto_vacuum ?? 0;
          layout = {
            pageSize: size[0]?.page_size ?? 0,
            autoVacuum,
            incrementalVacuum: autoVacuum === 2,
          };
          return layout;
        }),
  );
  const readPages = Effect.gen(function* () {
    const { pageSize, incrementalVacuum } = yield* readLayout;
    const pages = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`;
    const free = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
    return {
      databaseBytes: (pages[0]?.page_count ?? 0) * pageSize,
      reclaimableBytes: (free[0]?.freelist_count ?? 0) * pageSize,
      incrementalVacuum,
    };
  });
  const publishStatus = Effect.gen(function* () {
    if (!doctorTargetsThisDatabase) return;
    yield* loadReclaimFailure;
    const [compactCommand, { databaseBytes, reclaimableBytes, incrementalVacuum }] =
      yield* Effect.all([getCompactCommand, readPages], { concurrency: "unbounded" });
    const next: DatabaseStorageStatus = {
      databaseBytes,
      reclaimableBytes,
      incrementalVacuumEnabled: incrementalVacuum,
      compactCommand,
      canReclaim: restart !== null,
      ...(reclaimFailure === undefined ? {} : { reclaimFailure }),
    };
    // Every set reaches each open Storage page; most passes change nothing.
    if (!Equal.equals(yield* SubscriptionRef.get(statusRef), next)) {
      yield* SubscriptionRef.set(statusRef, next);
    }
  }).pipe(
    Effect.catch((cause) => Effect.logWarning("Database storage inspection failed", { cause })),
  );

  const reclaim = Effect.suspend(() => {
    let page = 0;
    return Effect.gen(function* () {
      if (!(yield* readLayout).incrementalVacuum) return;
      const initial = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
      const target = Math.min(RECLAIM_PAGES_PER_PASS, initial[0]?.freelist_count ?? 0);
      if (target === 0) return;
      // The driver steps once per statement; incremental_vacuum frees one page per step. Yield between pages.
      for (; page < target; page++) {
        if (page > 0 && page % RECLAIM_FREELIST_CHECK_STRIDE === 0) {
          const free = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
          if ((free[0]?.freelist_count ?? 0) === 0) break;
        }
        yield* sql`PRAGMA incremental_vacuum(1)`;
        yield* Effect.yieldNow;
      }
    }).pipe(
      Effect.ensuring(Effect.suspend(() => Effect.annotateCurrentSpan("db.reclaimed_pages", page))),
      Effect.catch((cause) => Effect.logWarning("Database space reclamation failed", { cause })),
      // The pass owns the span; tracing each page's two PRAGMAs floods the server trace.
      Effect.withTracerEnabled(false),
      Effect.withSpan("DatabaseStorage.reclaim"),
    );
  });

  // Even a pass that deletes nothing scans the event store. Persist completion
  // so restarting does not trigger another scan before the six-hour interval.
  // Versioned: a stamp from before passes purged deleted threads must not delay the first purge.
  const compactedAtPath = path.join(path.dirname(config.dbPath), "compacted-at-v2");
  const compact = Effect.gen(function* () {
    let sliceStarted = yield* Clock.monotonicTimeNanos;
    const betweenPages = Effect.gen(function* () {
      const elapsed = (yield* Clock.monotonicTimeNanos) - sliceStarted;
      if (elapsed < 25_000_000n) return;
      // Keep background maintenance at 10% duty, including pages that exceed the budget.
      yield* Effect.sleep((Number(elapsed) / 1_000_000) * 9);
      sliceStarted = yield* Clock.monotonicTimeNanos;
    });
    const result = yield* maintenance.pruneEventStore(betweenPages);
    const completedAt = yield* Clock.currentTimeMillis;
    yield* fs.writeFileString(compactedAtPath, String(completedAt)).pipe(Effect.ignore);
    if (
      result.deletedEventCount > 0 ||
      result.deletedReceiptCount > 0 ||
      result.purgedRowCount > 0
    ) {
      yield* Effect.logInfo("Compacted orchestration history", result);
    }
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Orchestration history compaction failed", { cause }),
    ),
  );
  yield* forkParked(
    Effect.gen(function* () {
      const lastCompactedAt = yield* fs.readFileString(compactedAtPath).pipe(
        Effect.map(Number),
        Effect.orElseSucceed(() => Number.NaN),
      );
      const intervalMs = Duration.toMillis(COMPACTION_INTERVAL);
      const nowMs = yield* Clock.currentTimeMillis;
      const untilDueMs = Number.isFinite(lastCompactedAt)
        ? lastCompactedAt + intervalMs - nowMs
        : 0;
      const firstCompactionDelayMs = Math.min(
        intervalMs,
        Math.max(Duration.toMillis(FIRST_COMPACTION_MIN_DELAY), untilDueMs),
      );
      const compactV8HeapIfIdle = Effect.sync(compactV8HeapWhenQuiet);
      const postStartupCompactDelayMs = Duration.toMillis(POST_STARTUP_HEAP_COMPACT_DELAY);
      if (
        nowMs >= REAL_CLOCK_EPOCH_THRESHOLD_MS &&
        firstCompactionDelayMs > postStartupCompactDelayMs
      ) {
        yield* Effect.sleep(POST_STARTUP_HEAP_COMPACT_DELAY);
        yield* compactV8HeapIfIdle;
        yield* Effect.sleep(Duration.millis(firstCompactionDelayMs - postStartupCompactDelayMs));
      } else {
        yield* Effect.sleep(Duration.millis(firstCompactionDelayMs));
      }
      yield* compact.pipe(
        Effect.tap(() => compactV8HeapIfIdle),
        Effect.andThen(Effect.suspend(() => (statusSubscribers > 0 ? publishStatus : Effect.void))),
        Effect.andThen(Queue.offer(reclaimWake, undefined)),
        Effect.repeat(Schedule.spaced(COMPACTION_INTERVAL)),
      );
    }),
  );
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      registerPostWriteCompactListener(() => {
        Queue.offerUnsafe(reclaimWake, undefined);
      }),
    ),
    (unregister) => Effect.sync(unregister),
  );
  yield* forkParked(
    Effect.gen(function* () {
      let activeReclaim = false;
      while (true) {
        const { incrementalVacuum } = yield* readLayout.pipe(
          Effect.orElseSucceed(() => ({ pageSize: 0, autoVacuum: 0, incrementalVacuum: false })),
        );
        if (!incrementalVacuum) {
          // Databases without incremental auto_vacuum cannot shrink online; wait for compaction.
          yield* Queue.take(reclaimWake);
          if (statusSubscribers > 0) {
            yield* publishStatus;
          }
          continue;
        }
        if (activeReclaim) {
          yield* Queue.take(reclaimWake).pipe(Effect.timeoutOption(RECLAIM_ACTIVE_INTERVAL));
        } else {
          // Park completely at 0 wakeups/s once free pages drain; compaction and write bursts wake it.
          yield* Queue.take(reclaimWake);
        }
        if (isProviderBusyTurnsActive()) {
          activeReclaim = false;
          continue;
        }
        const freePages = yield* sql<{
          readonly freelist_count: number;
        }>`PRAGMA freelist_count`.pipe(
          Effect.map((rows) => rows[0]?.freelist_count ?? 0),
          Effect.withTracerEnabled(false),
          Effect.orElseSucceed(() => 0),
        );
        if (freePages > 0) {
          yield* reclaim;
          if (statusSubscribers > 0) {
            yield* publishStatus;
          }
          activeReclaim = freePages > RECLAIM_PAGES_PER_PASS;
          if (!activeReclaim) {
            yield* sql`PRAGMA shrink_memory`.pipe(Effect.withTracerEnabled(false), Effect.ignore);
            yield* Effect.sync(compactV8HeapWhenQuiet);
          }
        } else {
          if (statusSubscribers > 0) {
            yield* publishStatus;
          }
          // Release SQLite page caches after write-only bursts even when no freelist pages exist.
          yield* sql`PRAGMA shrink_memory`.pipe(Effect.withTracerEnabled(false), Effect.ignore);
          activeReclaim = false;
        }
      }
    }),
  );

  const requestReclaim = Effect.gen(function* () {
    if (restart === null || !doctorTargetsThisDatabase) {
      const compactCommand = yield* getCompactCommand;
      return yield* new DatabaseReclaimError({
        reason: `Stop T3 Code on this machine, then run: ${compactCommand}`,
      });
    }
    // Only databases without automatic shrinking need it; a stale dialog can ask after another client's repair.
    if ((yield* readLayout).autoVacuum !== 0) {
      return yield* new DatabaseReclaimError({
        reason: "This database already shrinks on its own. Nothing to reclaim.",
      });
    }
    const { databaseBytes, reclaimableBytes } = yield* readPages;
    const shortfall = yield* DatabaseMaintenance.reclaimSpaceShortfall(
      config.dbPath,
      databaseBytes - reclaimableBytes,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    if (shortfall !== null) {
      return yield* new DatabaseReclaimError({
        reason: `Reclaiming needs ${formatGiB(shortfall.neededBytes)} of free disk space on this machine. ${formatGiB(shortfall.freeBytes)} is free.`,
      });
    }
    yield* fs.remove(reclaimFiles.failure, { force: true });
    reclaimFailureLoaded = true;
    reclaimFailure = undefined;
    yield* publishStatus;
    const requestedAt = yield* Clock.currentTimeMillis;
    // One step: a request interrupted between them would repair on some unrelated later exit.
    yield* Effect.uninterruptible(
      fs.writeFileString(reclaimFiles.request, String(requestedAt)).pipe(
        // Reply before stopping: the restart closes this connection.
        Effect.andThen(restart.pipe(Effect.delay("500 millis"), Effect.forkDetach)),
      ),
    );
    yield* Effect.logInfo("Restarting to reclaim database space");
  }).pipe(
    Effect.mapError((cause) =>
      cause._tag === "DatabaseReclaimError"
        ? cause
        : new DatabaseReclaimError({ reason: "Could not prepare the repair. Try again." }),
    ),
    Effect.withSpan("DatabaseStorage.requestReclaim"),
  );

  const status = Stream.unwrap(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          statusSubscribers += 1;
        }),
        () =>
          Effect.sync(() => {
            statusSubscribers = Math.max(0, statusSubscribers - 1);
          }),
      );
      yield* publishStatus;
      return SubscriptionRef.changes(statusRef);
    }),
  );

  return DatabaseStorage.of({
    reclaim,
    status,
    requestReclaim,
  });
});

export const layer = Layer.effect(DatabaseStorage, make);
