import {
  DATABASE_COMPACTION_RECOMMENDED_BYTES,
  DatabaseReclaimError,
  type DatabaseStorageStatus,
} from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveHostCliCommand } from "../cli/invocation.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import { WAL_SIZE_LIMIT_BYTES } from "./Sqlite.ts";
import { forkParked } from "../serverActivation.ts";

// Without a backlog, new writes soon reuse free pages, so return only a few each minute.
const RECLAIM_PAGES_PER_PASS = 1024;
// Returning a page from the end of the file can walk the whole freelist, and a backlog's list does not fit
// SQLite's default 2 MB cache, so every batch would read it again. This much holds the list of about 16 GiB free.
const BACKLOG_CACHE_KIB = 16 * 1024;
// Every batch is a commit and a rest, and Windows rounds a short rest up to about 15 ms. Freeing a page can
// take 0.02 ms or over 1 ms, so batches grow only while they hold the writer briefly.
const RECLAIM_MIN_BATCH_SIZE = 4;
const RECLAIM_MAX_BATCH_SIZE = 64;
const RECLAIM_BATCH_TARGET_MS = 4;
// Bounds a pass on a slow disk. A backlog has no bound: it has to drain.
const RECLAIM_PASS_BUDGET_NANOS = 1_000_000_000n;
// Passes that keep reaching the page limit are chasing churn that new writes would reuse.
const RECLAIM_MAX_INTERVAL_MINUTES = 4;
// Resting 3x as long as a batch took holds the writer 25% of the time.
const RECLAIM_REST_FACTOR = 3;
const COMPACTION_INTERVAL = Duration.hours(6);
// Below this, old steps cost too little to delete.
const MIN_BYTES_TO_PRUNE_STEPS = 1024 ** 3;
const NO_STEPS_PRUNED = { deletedStepCount: 0, expiredOutputCount: 0, deletedNodeCount: 0 };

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
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const statusRef = yield* SubscriptionRef.make<DatabaseStorageStatus | null>(null);
  const restart = yield* ServerRestart;
  const pending = yield* DatabaseMaintenance.ReclaimOnExit;
  const failure = DatabaseMaintenance.reclaimFailurePath(path, config.dbPath);
  let reclaimFailure = Option.getOrUndefined(yield* fs.readFileString(failure).pipe(Effect.option));

  // The notice shows host-shell quoting verbatim; desktop needs its launcher because t3 is absent from PATH.
  const { command: compactCommand } = yield* resolveHostCliCommand("doctor", [
    "--base-dir",
    config.baseDir,
  ]);
  // doctor --base-dir targets userdata, not implicit dev homes; suppress status to avoid touching the live install.
  const doctorTargetsThisDatabase =
    path.resolve(config.dbPath) ===
    path.resolve(config.baseDir, "userdata", path.basename(config.dbPath));
  const openedFile =
    restart && pending && doctorTargetsThisDatabase
      ? yield* fs.stat(config.dbPath).pipe(Effect.orElseSucceed(() => null))
      : null;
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
    const { databaseBytes, reclaimableBytes, incrementalVacuum } = yield* readPages;
    const next: DatabaseStorageStatus = {
      databaseBytes,
      reclaimableBytes,
      incrementalVacuumEnabled: incrementalVacuum,
      compactCommand,
      canReclaim: openedFile !== null,
      canReclaimIncremental: openedFile !== null,
      ...(reclaimFailure === undefined ? {} : { reclaimFailure }),
    };
    // Every set reaches each open Storage page; most passes change nothing.
    if (!Equal.equals(yield* SubscriptionRef.get(statusRef), next)) {
      yield* SubscriptionRef.set(statusRef, next);
    }
  }).pipe(
    Effect.catch((cause) => Effect.logWarning("Database storage inspection failed", { cause })),
  );

  // SQLite keeps the WAL beside the resolved file, not beside a symlink to it.
  const walPath = `${yield* fs.realPath(config.dbPath).pipe(Effect.orElseSucceed(() => config.dbPath))}-wal`;
  const walOverLimit = fs.stat(walPath).pipe(
    Effect.map((wal) => Number(wal.size) > WAL_SIZE_LIMIT_BYTES),
    Effect.orElseSucceed(() => false),
  );

  // Succeeds with whether the pass stopped at the page limit.
  const reclaimPass = Effect.suspend(() => {
    let reclaimed = 0;
    let heldMs = 0;
    let batchSize = RECLAIM_MIN_BATCH_SIZE;
    // Untraced like the rest of the pass, which owns the span.
    const growWriterCache = Effect.fnUntraced(function* (pageSize: number) {
      const passScope = yield* Effect.scope;
      yield* Effect.gen(function* () {
        const writer = yield* sql.reserve;
        const [row] = yield* writer.execute("PRAGMA cache_size", [], undefined);
        const previous = Number(row?.cache_size);
        if (!Number.isSafeInteger(previous)) return;
        // SQLite reports KiB as a negative number and pages as a positive one.
        const bytes = previous < 0 ? -previous * 1024 : previous * pageSize;
        if (bytes >= BACKLOG_CACHE_KIB * 1024) return;
        // Added before the change: a writer that dies while applying it hands the setting to its replacement.
        yield* Scope.addFinalizer(
          passScope,
          sql
            .unsafe(`PRAGMA cache_size = ${previous}`)
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Could not restore the writer cache size", { cause }),
              ),
            ),
        );
        yield* writer.execute(`PRAGMA cache_size = -${BACKLOG_CACHE_KIB}`, [], undefined);
      }).pipe(Effect.scoped);
    });
    // Waiting for the writer is interruptible. Once posted, count the completed write before stopping.
    const reclaimBatch = Effect.fnUntraced(function* (pages: number) {
      const writer = yield* sql.reserve;
      const startedAt = yield* Clock.monotonicTimeNanos;
      const freed = yield* writer
        .execute(`PRAGMA incremental_vacuum(${pages})`, [], undefined)
        .pipe(
          Effect.map((rows) => {
            reclaimed += rows.length;
            return rows.length;
          }),
          Effect.uninterruptible,
        );
      heldMs = Number((yield* Clock.monotonicTimeNanos) - startedAt) / 1_000_000;
      return freed;
    }, Effect.scoped);
    return Effect.gen(function* () {
      const { incrementalVacuum, pageSize } = yield* readLayout;
      if (!incrementalVacuum) return false;
      const pages = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
      const free = pages[0]?.freelist_count ?? 0;
      const backlog = free * pageSize >= DATABASE_COMPACTION_RECOMMENDED_BYTES;
      if (backlog) yield* growWriterCache(pageSize);
      const limit = backlog ? free : Math.min(free, RECLAIM_PAGES_PER_PASS);
      const startedAt = yield* Clock.monotonicTimeNanos;
      let publishedAt = startedAt;
      let walCheckedAt: bigint | undefined;
      while (reclaimed < limit) {
        // Immediately rejoining the writer queue increases foreground write latency.
        if (reclaimed > 0) yield* Effect.sleep(Math.max(2, heldMs * RECLAIM_REST_FACTOR));
        const now = yield* Clock.monotonicTimeNanos;
        if (!backlog && now - startedAt >= RECLAIM_PASS_BUDGET_NANOS) break;
        // Giving back a backlog can take hours. Settings shows it shrink.
        if (now - publishedAt >= 60_000_000_000n) {
          yield* publishStatus;
          publishedAt = now;
        }
        const batch = Math.min(batchSize, limit - reclaimed);
        // A foreground write can reuse free pages between batches.
        if ((yield* reclaimBatch(batch)) < batch) break;
        // Draining a backlog faster hands one checkpoint more pages, and writes can wait seconds for its sync.
        // Doubling a batch about doubles its hold, so grow only from under half the target.
        if (!backlog && heldMs < RECLAIM_BATCH_TARGET_MS / 2) {
          batchSize = Math.min(RECLAIM_MAX_BATCH_SIZE, batchSize * 2);
        } else if (heldMs > RECLAIM_BATCH_TARGET_MS) {
          batchSize = Math.max(RECLAIM_MIN_BATCH_SIZE, batchSize / 2);
        }
        // While a reader holds a snapshot, as the launcher's backup before an update does, the WAL only
        // grows. Checked after a batch, because it takes a commit to shrink the file once the reader ends.
        if (walCheckedAt === undefined || now - walCheckedAt >= 1_000_000_000n) {
          walCheckedAt = now;
          if (yield* walOverLimit) break;
        }
      }
      return !backlog && reclaimed >= RECLAIM_PAGES_PER_PASS;
    }).pipe(
      Effect.scoped,
      Effect.ensuring(
        Effect.suspend(() => Effect.annotateCurrentSpan("db.reclaimed_pages", reclaimed)),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Database space reclamation failed", { cause }).pipe(Effect.as(false)),
      ),
      // The pass owns the span; tracing each batch floods the server trace.
      Effect.withTracerEnabled(false),
      Effect.withSpan("DatabaseStorage.reclaim"),
    );
  });

  let intervalMinutes = 1;
  let minutesUntilDue = 1;
  // Runs every minute, so the published status stays current between passes.
  const reclaimWhenDue = Effect.gen(function* () {
    minutesUntilDue -= 1;
    if (minutesUntilDue > 0) return;
    const reachedLimit = yield* reclaimPass;
    intervalMinutes = reachedLimit
      ? Math.min(RECLAIM_MAX_INTERVAL_MINUTES, intervalMinutes * 2)
      : 1;
    minutesUntilDue = intervalMinutes;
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
    const events = yield* maintenance.pruneEventStore(betweenPages);
    const { databaseBytes, reclaimableBytes } = yield* readPages;
    const steps = yield* Effect.scoped(
      Effect.gen(function* () {
        // Subscribed before the read, so a change between the two is not missed.
        const changes = yield* settings.subscribeChanges;
        const { deleteOldToolCalls } = yield* settings.getSettings;
        if (!deleteOldToolCalls || databaseBytes - reclaimableBytes < MIN_BYTES_TO_PRUNE_STEPS)
          return NO_STEPS_PRUNED;
        // A pass can take hours at this pace, so turning the setting off ends it.
        return yield* maintenance.pruneSteps({ betweenPages }).pipe(
          Effect.raceFirst(
            changes.pipe(
              Stream.filter((next) => !next.deleteOldToolCalls),
              Stream.concat(Stream.never),
              Stream.runHead,
              Effect.as(NO_STEPS_PRUNED),
            ),
          ),
        );
      }),
    );
    const result = { ...events, ...steps };
    const completedAt = yield* Clock.currentTimeMillis;
    yield* fs.writeFileString(compactedAtPath, String(completedAt)).pipe(Effect.ignore);
    if (
      result.deletedEventCount > 0 ||
      result.deletedReceiptCount > 0 ||
      result.purgedRowCount > 0 ||
      result.deletedStepCount > 0 ||
      result.expiredOutputCount > 0 ||
      result.deletedNodeCount > 0
    ) {
      yield* Effect.logInfo("Compacted orchestration history", result);
    }
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Orchestration history compaction failed", { cause }),
    ),
  );
  const lastCompactedAt = yield* fs.readFileString(compactedAtPath).pipe(
    Effect.map(Number),
    Effect.orElseSucceed(() => Number.NaN),
  );
  const intervalMs = Duration.toMillis(COMPACTION_INTERVAL);
  const startedAt = yield* Clock.currentTimeMillis;
  const untilDueMs = Number.isFinite(lastCompactedAt)
    ? lastCompactedAt + intervalMs - startedAt
    : 0;
  const firstCompactionDelay = Duration.millis(
    Math.min(intervalMs, Math.max(Duration.toMillis(Duration.minutes(1)), untilDueMs)),
  );
  // Left by a clock that ran ahead. Kept, it would make every start wait the full interval until
  // that date, so an app that is always quit sooner would never get a pass.
  const replaceFutureStamp =
    lastCompactedAt > startedAt
      ? fs.writeFileString(compactedAtPath, String(startedAt)).pipe(Effect.ignore)
      : Effect.void;

  yield* forkParked(
    replaceFutureStamp.pipe(
      Effect.andThen(Effect.sleep(firstCompactionDelay)),
      Effect.andThen(
        compact.pipe(
          Effect.andThen(publishStatus),
          Effect.repeat(Schedule.spaced(COMPACTION_INTERVAL)),
        ),
      ),
    ),
  );
  yield* forkParked(
    publishStatus.pipe(
      Effect.andThen(Effect.sleep("1 minute")),
      Effect.andThen(
        reclaimWhenDue.pipe(
          Effect.andThen(publishStatus),
          Effect.repeat(Schedule.spaced("1 minute")),
        ),
      ),
    ),
  );

  const requestReclaim = Effect.gen(function* () {
    if (restart === null || pending === null || openedFile === null) {
      return yield* new DatabaseReclaimError({
        reason: `Stop T3 Code on this machine, then run: ${compactCommand}`,
      });
    }
    const { autoVacuum, databaseBytes, reclaimableBytes } =
      yield* DatabaseMaintenance.readStorage.pipe(Effect.provideService(SqlClient.SqlClient, sql));
    // A stale dialog can ask after another client's repair, or after automatic shrinking caught up.
    if (autoVacuum !== 0 && reclaimableBytes < DATABASE_COMPACTION_RECOMMENDED_BYTES) {
      return yield* new DatabaseReclaimError({
        reason: "Less than 1 GiB is left to reclaim. This database shrinks on its own.",
      });
    }
    yield* DatabaseMaintenance.checkReclaimSpace(
      config.dbPath,
      databaseBytes - reclaimableBytes,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    if (!DatabaseMaintenance.sameDatabase(openedFile, yield* fs.stat(config.dbPath))) {
      return yield* new DatabaseReclaimError({
        reason: "The database changed. Restart T3 Code and try again.",
      });
    }
    yield* fs.remove(failure, { force: true });
    reclaimFailure = undefined;
    yield* publishStatus;
    const requestedAt = yield* Clock.currentTimeMillis;
    yield* Deferred.succeed(pending, { file: openedFile, autoVacuum, requestedAt, restart });
    yield* Effect.logInfo("Restarting to reclaim database space");
  }).pipe(
    Effect.mapError((cause) => {
      if (cause._tag === "DatabaseReclaimError") return cause;
      if (cause._tag === "DiskSpaceCheckError") {
        return new DatabaseReclaimError({ reason: cause.message });
      }
      if (cause._tag === "DatabaseInsufficientSpaceError") {
        return new DatabaseReclaimError({
          reason: `Reclaiming needs ${formatGiB(cause.neededBytes)} of free disk space on this machine. ${formatGiB(cause.freeBytes)} is free.`,
        });
      }
      return new DatabaseReclaimError({ reason: "Could not prepare the repair. Try again." });
    }),
    Effect.withSpan("DatabaseStorage.requestReclaim"),
  );

  return DatabaseStorage.of({
    reclaim: Effect.asVoid(reclaimPass),
    status: SubscriptionRef.changes(statusRef),
    requestReclaim,
  });
});

export const layer = Layer.effect(DatabaseStorage, make);
