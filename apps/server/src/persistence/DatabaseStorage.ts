import { DatabaseReclaimError, type DatabaseStorageStatus } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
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
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveHostCliCommand } from "../cli/invocation.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import { forkParked } from "../serverActivation.ts";

const RECLAIM_PAGES_PER_PASS = 1024;
const RECLAIM_BATCH_SIZE = 64;
// Leave a pass of churn for inserts to reuse instead of shrinking and extending the file.
const RECLAIM_RESERVE_PAGES = RECLAIM_PAGES_PER_PASS;
const COMPACTION_INTERVAL = Duration.hours(6);
// Below this, old steps cost too little to delete.
const MIN_BYTES_TO_PRUNE_STEPS = 1024 ** 3;
const NO_STEPS_PRUNED = { deletedStepCount: 0, expiredOutputCount: 0, deletedNodeCount: 0 };

export class DatabaseStorage extends Context.Service<
  DatabaseStorage,
  {
    /** Return free pages beyond the reserve to the filesystem on databases with incremental auto_vacuum. */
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
  const readPages = sql<{
    readonly page_size: number;
    readonly page_count: number;
    readonly freelist_count: number;
    readonly auto_vacuum: number;
  }>`
    SELECT page_size, page_count, freelist_count, auto_vacuum
    FROM pragma_page_size, pragma_page_count, pragma_freelist_count, pragma_auto_vacuum
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0]!),
  );

  const publishStatus = Effect.fnUntraced(
    function* (snapshot: Effect.Success<typeof readPages> | undefined) {
      if (!doctorTargetsThisDatabase) return;
      const pages = snapshot ?? (yield* readPages);
      const next: DatabaseStorageStatus = {
        databaseBytes: pages.page_count * pages.page_size,
        reclaimableBytes: pages.freelist_count * pages.page_size,
        incrementalVacuumEnabled: pages.auto_vacuum === 2,
        compactCommand,
        canReclaim: openedFile !== null,
        ...(reclaimFailure === undefined ? {} : { reclaimFailure }),
      };
      // Every set reaches each open Storage page; most passes change nothing.
      if (!Equal.equals(yield* SubscriptionRef.get(statusRef), next)) {
        yield* SubscriptionRef.set(statusRef, next);
      }
    },
    Effect.catch((cause) => Effect.logWarning("Database storage inspection failed", { cause })),
  );

  const refreshStatus = publishStatus(undefined);

  const reclaim = Effect.suspend(() => {
    let reclaimed = 0;
    // Waiting for the writer is interruptible. Once posted, count the completed write before stopping.
    const reclaimBatch = Effect.fnUntraced(function* (pages: number) {
      const writer = yield* sql.reserve;
      // Foreground writes can reuse pages before we acquire the writer for each batch.
      const [current] = yield* writer.execute("PRAGMA freelist_count", [], undefined);
      const allowed = Math.min(pages, current.freelist_count - RECLAIM_RESERVE_PAGES);
      if (allowed <= 0) return 0;
      return yield* writer.execute(`PRAGMA incremental_vacuum(${allowed})`, [], undefined).pipe(
        Effect.map((rows) => {
          reclaimed += rows.length;
          return rows.length;
        }),
        Effect.uninterruptible,
      );
    }, Effect.scoped);
    return Effect.gen(function* () {
      const pages = yield* readPages;
      const limit = Math.min(pages.freelist_count - RECLAIM_RESERVE_PAGES, RECLAIM_PAGES_PER_PASS);
      if (pages.auto_vacuum !== 2 || limit <= 0) return pages;
      while (reclaimed < limit) {
        // Immediately rejoining the writer queue increases foreground write latency.
        if (reclaimed > 0) yield* Effect.sleep(2);
        const batch = Math.min(RECLAIM_BATCH_SIZE, limit - reclaimed);
        if ((yield* reclaimBatch(batch)) < batch) break;
      }
      return undefined;
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => Effect.annotateCurrentSpan("db.reclaimed_pages", reclaimed)),
      ),
      Effect.catch((cause) => Effect.logWarning("Database space reclamation failed", { cause })),
      // The pass owns the span; tracing each batch floods the server trace.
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
  const untilDueMs = Number.isFinite(lastCompactedAt)
    ? lastCompactedAt + intervalMs - (yield* Clock.currentTimeMillis)
    : 0;
  const firstCompactionDelay = Duration.millis(
    Math.min(intervalMs, Math.max(Duration.toMillis(Duration.minutes(1)), untilDueMs)),
  );

  yield* forkParked(
    Effect.sleep(firstCompactionDelay).pipe(
      Effect.andThen(
        compact.pipe(
          Effect.andThen(refreshStatus),
          Effect.repeat(Schedule.spaced(COMPACTION_INTERVAL)),
        ),
      ),
    ),
  );
  yield* forkParked(
    Effect.gen(function* () {
      yield* refreshStatus;
      yield* Effect.sleep("1 minute");
      while (true) {
        // An idle pass can publish the same snapshot. After a write, refresh it and check again sooner.
        const unchanged = yield* reclaim;
        yield* unchanged ? publishStatus(unchanged) : refreshStatus;
        yield* Effect.sleep(unchanged ? "5 minutes" : "1 minute");
      }
    }),
  );

  const requestReclaim = Effect.gen(function* () {
    if (restart === null || pending === null || openedFile === null) {
      return yield* new DatabaseReclaimError({
        reason: `Stop T3 Code on this machine, then run: ${compactCommand}`,
      });
    }
    // Only databases without automatic shrinking need it; a stale dialog can ask after another client's repair.
    const pages = yield* readPages;
    if (pages.auto_vacuum !== 0) {
      return yield* new DatabaseReclaimError({
        reason: "This database already shrinks on its own. Nothing to reclaim.",
      });
    }
    yield* DatabaseMaintenance.checkReclaimSpace(
      config.dbPath,
      (pages.page_count - pages.freelist_count) * pages.page_size,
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
    yield* refreshStatus;
    const requestedAt = yield* Clock.currentTimeMillis;
    yield* Deferred.succeed(pending, { file: openedFile, requestedAt, restart });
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
    reclaim: Effect.asVoid(reclaim),
    status: SubscriptionRef.changes(statusRef),
    requestReclaim,
  });
});

export const layer = Layer.effect(DatabaseStorage, make);
