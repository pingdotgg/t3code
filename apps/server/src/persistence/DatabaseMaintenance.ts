import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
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
import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no free-space query.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import type * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { checkMigrations, checkDatabaseFile, isDatabaseBusy } from "./Migrations.ts";
import { makeRepairDirectory, removeAbandonedRepairs } from "./repairDirectory.ts";
import {
  checkRepairFiles,
  eligibleRepairFile,
  makeRepairWal,
  publishRepairWal,
  RepairWalState,
  repairWalSpace,
  syncDirectory,
} from "./repairWal.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import { rebuildMessageSearch } from "../orchestration-v2/messageSearchIndex.ts";
import * as ServerOwnership from "../serverOwnership.ts";

export class DatabaseMissingError extends Schema.TaggedError<DatabaseMissingError>()(
  "DatabaseMissingError",
  { path: Schema.String },
) {
  override get message() {
    return "No existing T3 Code database was found in this data directory.";
  }
}

export class DatabaseInUseError extends Schema.TaggedError<DatabaseInUseError>()(
  "DatabaseInUseError",
  {
    path: Schema.String,
    cause: Schema.Defect(),
    pid: Schema.optional(Schema.Int),
    serviceManaged: Schema.optional(Schema.Boolean),
  },
) {
  override get message() {
    if (this.pid !== undefined) {
      return `Stop T3 Code server process ${this.pid}${this.serviceManaged ? "" : ", which the background service did not start,"} before repairing the database.`;
    }
    return "Stop the T3 Code server and desktop app, including any version before 0.1.0, before repairing the database.";
  }
}

export class DatabaseInspectError extends Schema.TaggedError<DatabaseInspectError>()(
  "DatabaseInspectError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return "Could not read the database. Check that this user can open it.";
  }
}

export class DatabaseCompactError extends Schema.TaggedError<DatabaseCompactError>()(
  "DatabaseCompactError",
  {
    path: Schema.String,
    cause: Schema.Defect(),
    repairState: Schema.optional(Schema.Union([RepairWalState, Schema.Literal("vacuumed")])),
  },
) {
  override get message() {
    if (this.repairState === "vacuumed") {
      return "SQLite compacted the database, but rebuilding the search index failed. Keep the database and its log together. Check free disk space and test search after restarting. Another repair may skip this database.";
    }
    if (this.repairState === "committed") {
      return "SQLite committed the repair, but the final checks or checkpoint failed. Keep the database and its write-ahead log together. Close other apps using the database and check free disk space before restarting.";
    }
    if (this.repairState === "unconfirmed") {
      return "The repair could not sync the write-ahead log. The commit is unconfirmed. Keep the database and its log together. Check the disk and start the T3 Code server normally so SQLite can recover.";
    }
    if (this.repairState === "linked") {
      return "Repair stopped before commit. An incomplete write-ahead log may still take up disk space. Keep it with the database. Start the T3 Code server normally so SQLite can recover before you retry.";
    }
    return "Database compaction failed. Check that no other process has the database open and enough disk space is available.";
  }
}

class DatabaseRepairChangedError extends Schema.TaggedError<DatabaseRepairChangedError>()(
  "DatabaseRepairChangedError",
  { path: Schema.String },
) {
  override get message() {
    return "The database changed. Check storage and try again.";
  }
}

class DatabaseRepairExpiredError extends Schema.TaggedError<DatabaseRepairExpiredError>()(
  "DatabaseRepairExpiredError",
  { path: Schema.String },
) {
  override get message() {
    return "The repair request expired. Request a new repair in Settings.";
  }
}

export class LegacyDatabaseRemoveError extends Schema.TaggedError<LegacyDatabaseRemoveError>()(
  "LegacyDatabaseRemoveError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return "Could not delete the database from before 0.1.0. Check that both databases are readable and the data directory is writable.";
  }
}

export class LegacyDatabaseHasUnmigratedRecordsError extends Schema.TaggedError<LegacyDatabaseHasUnmigratedRecordsError>()(
  "LegacyDatabaseHasUnmigratedRecordsError",
  { projects: Schema.Int, threads: Schema.Int },
) {
  override get message() {
    return `The current database is missing legacy records. Projects missing: ${this.projects}. Threads missing: ${this.threads}. Keep the old database for recovery.`;
  }
}

// Pick the unit after rounding, so a size just under 1 GiB reads "1.00 GiB", not "1024.0 MiB".
export const formatDatabaseBytes = (bytes: number) => {
  const mebibytes = (bytes / 1024 ** 2).toFixed(1);
  const kibibytes = Math.ceil(bytes / 1024);
  return Number(mebibytes) >= 1024
    ? `${(bytes / 1024 ** 3).toFixed(2)} GiB`
    : kibibytes >= 1024
      ? `${mebibytes} MiB`
      : `${kibibytes} KiB`;
};

export class DiskSpaceCheckError extends Schema.TaggedError<DiskSpaceCheckError>()(
  "DiskSpaceCheckError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return `Could not check free disk space at ${this.path}. Check access and try again.`;
  }
}

export class DatabaseInsufficientSpaceError extends Schema.TaggedError<DatabaseInsufficientSpaceError>()(
  "DatabaseInsufficientSpaceError",
  {
    path: Schema.String,
    directory: Schema.String,
    neededBytes: Schema.Number,
    freeBytes: Schema.Number,
  },
) {
  override get message() {
    return this.messageFor(`in ${this.directory}`);
  }

  messageFor(location: string) {
    const needed = formatDatabaseBytes(this.neededBytes);
    const free = formatDatabaseBytes(this.freeBytes);
    const detail =
      needed === free
        ? `Free at least ${Math.ceil((this.neededBytes - this.freeBytes) / 1024)} KiB more.`
        : `${free} is free.`;
    return `Reclaiming needs ${needed} of free disk space ${location}. ${detail}`;
  }
}

class DatabaseInsufficientInodesError extends Schema.TaggedError<DatabaseInsufficientInodesError>()(
  "DatabaseInsufficientInodesError",
  { directory: Schema.String, needed: Schema.Number, free: Schema.Number },
) {
  override get message() {
    return this.messageFor(`in ${this.directory}`);
  }

  messageFor(location: string) {
    return `Only ${this.free} of the ${this.needed} file entries (inodes) needed for repair are free ${location}.`;
  }
}

type LegacyOnlyRecords = { readonly projects: number; readonly threads: number };

type RepairTarget = {
  readonly file: FileSystem.File.Info;
  readonly autoVacuum: number;
};

type ReclaimRequest = {
  readonly file: FileSystem.File.Info;
  readonly requestedAt: number;
  readonly restart: Effect.Effect<void>;
};

// Only the server run that accepted the request may act on it. A crash drops the request.
export const ReclaimOnExit = Context.Reference<Deferred.Deferred<ReclaimRequest> | null>(
  "t3/persistence/DatabaseMaintenance/ReclaimOnExit",
  { defaultValue: () => null },
);

export type DatabaseCompactStep = "prune-events" | "vacuum" | "rebuild-search" | "checkpoint";

export class DatabaseMaintenance extends Context.Service<
  DatabaseMaintenance,
  {
    readonly inspect: (databasePath: string) => Effect.Effect<
      RepairTarget & {
        readonly pageSize: number;
        readonly databaseBytes: number;
        readonly reclaimableBytes: number;
        /** Size of the database from before 0.1.0 still kept beside it, or null. */
        readonly legacyDatabaseBytes: number | null;
        readonly legacyOnlyRecords: LegacyOnlyRecords | null;
      },
      DatabaseMissingError | DatabaseInspectError
    >;
    /**
     * Compacts history and VACUUMs into incremental auto_vacuum. Refuses while a server has it open.
     * Calls `onStep` as each step starts; VACUUM time grows with the whole database size.
     */
    readonly compact: (
      databasePath: string,
      target: RepairTarget | ReclaimRequest,
      onStep?: (step: DatabaseCompactStep) => Effect.Effect<void>,
    ) => Effect.Effect<
      {
        readonly beforeBytes: number;
        readonly afterBytes: number;
        readonly deletedEventCount: number;
        readonly deletedReceiptCount: number;
      },
      | DatabaseMissingError
      | DatabaseInUseError
      | DatabaseRepairChangedError
      | DatabaseRepairExpiredError
      | DiskSpaceCheckError
      | DatabaseInsufficientSpaceError
      | DatabaseInsufficientInodesError
      | DatabaseCompactError
      | Migrator.MigrationError
    >;
    /** Deletes only the pre-0.1.0 database; earlier versions still use it. */
    readonly removeLegacyDatabase: (
      databasePath: string,
    ) => Effect.Effect<
      void,
      | Migrator.MigrationError
      | DatabaseInUseError
      | LegacyDatabaseRemoveError
      | LegacyDatabaseHasUnmigratedRecordsError
    >;
  }
>()("t3/persistence/DatabaseMaintenance") {}

const isDomainError = Schema.is(
  Schema.Union([
    DatabaseMissingError,
    DatabaseInUseError,
    DatabaseRepairChangedError,
    DatabaseCompactError,
    DatabaseRepairExpiredError,
    DiskSpaceCheckError,
    DatabaseInsufficientSpaceError,
    DatabaseInsufficientInodesError,
  ]),
);

export const readStorage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pages = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`;
  const free = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
  const size = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
  const mode = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
  if (!pages[0] || !free[0] || !size[0] || !mode[0]) {
    return yield* Effect.die(new Error("Missing SQLite storage information"));
  }
  const pageSize = size[0].page_size;
  return {
    pageSize,
    databaseBytes: pages[0].page_count * pageSize,
    reclaimableBytes: free[0].freelist_count * pageSize,
    autoVacuum: mode[0].auto_vacuum,
  };
});

const lockError =
  (path: string) =>
  <E>(cause: E) =>
    isDatabaseBusy(cause) ? new DatabaseInUseError({ path, cause }) : cause;

const checkBeforeMaintenance = Effect.fn("DatabaseMaintenance.checkBeforeMaintenance")(function* (
  path: string,
) {
  yield* checkDatabaseFile(path).pipe(Effect.mapError(lockError(path)));
});

// Node can report ctime as birthtime, so a checkpoint can change it on the same inode.
export const sameDatabase = (a: FileSystem.File.Info, b: FileSystem.File.Info) =>
  a.type === "File" &&
  b.type === "File" &&
  a.dev === b.dev &&
  Option.isSome(a.ino) &&
  Equal.equals(a.ino, b.ino) &&
  Equal.equals(a.uid, b.uid);

/**
 * Holds an exclusive lock on the connection's database. In WAL mode this is
 * refused while any other connection has the file open, even an idle one,
 * which is how a running server or desktop app is detected.
 */
const lockExclusively = Effect.fn("DatabaseMaintenance.lockExclusively")(function* (
  databasePath: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA busy_timeout = 0`;
  yield* sql`PRAGMA main.locking_mode = EXCLUSIVE`;
  yield* sql`BEGIN EXCLUSIVE`.pipe(Effect.mapError(lockError(databasePath)));
  yield* sql`COMMIT`;
  yield* checkMigrations();
});

const checkpoint = Effect.fn("DatabaseMaintenance.checkpoint")(function* (
  path: string,
  requireWal = false,
) {
  const sql = yield* SqlClient.SqlClient;
  const [result] = yield* sql<{ busy: number; log: number }>`PRAGMA wal_checkpoint(TRUNCATE)`;
  if (!result || result.busy !== 0 || (requireWal ? result.log !== 0 : result.log > 0)) {
    return yield* new DatabaseCompactError({ path, cause: result });
  }
});

const stageRepairWal = Effect.fn("DatabaseMaintenance.stageRepairWal")(function* (
  databasePath: string,
  resolved: string,
  target: FileSystem.File.Info,
  { pageSize, autoVacuum }: Effect.Success<typeof readStorage>,
  onStep: (step: DatabaseCompactStep) => Effect.Effect<void>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(resolved);
  const work = yield* makeRepairDirectory(directory);
  const shadow = path.join(work, "verify");
  const wal = shadow + "-wal";
  const failed = (cause: unknown) => new DatabaseCompactError({ path: databasePath, cause });
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.gen(function* () {
    const empty = yield* SqlClient.SqlClient;
    yield* empty.unsafe(`PRAGMA page_size = ${pageSize}`);
    yield* empty`PRAGMA journal_mode = WAL`;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: shadow })));
  yield* checkpoint(databasePath);
  const source = yield* Effect.try({ try: () => checkRepairFiles(resolved), catch: failed });
  yield* onStep("vacuum");
  if (autoVacuum === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
  yield* sql`VACUUM INTO ${wal}`;
  const { summary, size } = yield* Effect.gen(function* () {
    const copy = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    // Even one pruning batch can exceed the free space left after VACUUM INTO.
    // Journal each edit in memory only on the disposable copy.
    yield* copy`PRAGMA journal_mode = MEMORY`;
    if (autoVacuum === 1) yield* copy`PRAGMA auto_vacuum = INCREMENTAL`;
    yield* onStep("prune-events");
    const summary = yield* maintenance.pruneEventStore();
    yield* onStep("rebuild-search");
    yield* rebuildMessageSearch(copy, "scratch");
    while ((yield* copy`PRAGMA incremental_vacuum(64)`).length > 0) {
      yield* Effect.yieldNow;
    }
    yield* copy`PRAGMA journal_mode = WAL`;
    yield* checkpoint(databasePath, true);
    return { summary, size: (yield* readStorage).databaseBytes };
  }).pipe(
    Effect.provide(
      Layer.fresh(ProjectionMaintenance.layer).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: wal })),
      ),
    ),
  );

  yield* onStep("checkpoint");
  const staged = yield* Effect.try({
    try: () => makeRepairWal(wal, pageSize, size),
    catch: failed,
  });
  yield* Effect.gen(function* () {
    const probe = yield* SqlClient.SqlClient;
    const storage = yield* readStorage;
    const [check] = yield* probe<{ integrity_check: string }>`PRAGMA integrity_check(1)`;
    if (
      storage.databaseBytes !== size ||
      storage.pageSize !== pageSize ||
      storage.autoVacuum !== 2 ||
      check?.integrity_check !== "ok" ||
      (yield* probe`SELECT 1 FROM pragma_foreign_key_check LIMIT 1`).length > 0
    ) {
      return yield* failed("Invalid repair WAL");
    }
    yield* checkMigrations();
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: shadow, readonly: true })));

  const current = yield* Effect.try({ try: () => checkRepairFiles(resolved), catch: failed });
  if (current.ctimeNs !== source.ctimeNs || !sameDatabase(target, yield* fs.stat(databasePath))) {
    return yield* new DatabaseRepairChangedError({ path: databasePath });
  }
  return { work, wal, source, staged, summary };
});

const repairWithWal = Effect.fn("DatabaseMaintenance.repairWithWal")(function* (
  databasePath: string,
  resolved: string,
  target: FileSystem.File.Info,
  storage: Effect.Success<typeof readStorage>,
  onStep: (step: DatabaseCompactStep) => Effect.Effect<void>,
) {
  // Until we switch journals the copy is disposable. The scope keeps its owner
  // locked through publication and removes the copy on cancellation.
  const { work, wal, source, staged, summary } = yield* Effect.interruptible(
    stageRepairWal(databasePath, resolved, target, storage, onStep),
  );
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const failed = (cause: unknown) => new DatabaseCompactError({ path: databasePath, cause });
  // Close the old WAL only after verification. The rollback pager retains the
  // EXCLUSIVE lock and will leave the new WAL for the next opener to recover.
  yield* sql`PRAGMA journal_size_limit = 0`;
  const [mode] = yield* sql<{ journal_mode: string }>`PRAGMA journal_mode = DELETE`;
  if (mode?.journal_mode !== "delete") return yield* failed("Could not close the previous WAL");
  let walState: typeof RepairWalState.Type | undefined;
  yield* Effect.try({
    try: () =>
      publishRepairWal(databasePath, resolved, source, wal, staged, (state) => {
        walState = state;
      }),
    catch: (cause) =>
      new DatabaseCompactError({ path: databasePath, cause, repairState: walState }),
  });
  yield* fs
    .remove(wal)
    .pipe(
      Effect.andThen(Effect.try({ try: () => syncDirectory(work), catch: failed })),
      Effect.ignore({ log: true }),
    );
  return summary;
}, Effect.scoped);

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const legacyPath = (databasePath: string) =>
    path.join(path.dirname(databasePath), "state.sqlite");

  const locate = Effect.fn("DatabaseMaintenance.locate")(function* (databasePath: string) {
    if (!(yield* fs.exists(databasePath))) {
      return yield* new DatabaseMissingError({ path: databasePath });
    }
    const resolved = yield* fs.realPath(databasePath);
    return { resolved, file: yield* fs.stat(resolved) };
  });

  const readLegacyOnlyRecords = Effect.fn("DatabaseMaintenance.readLegacyOnlyRecords")(function* (
    databasePath: string,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const currentUri = `${NodeURL.pathToFileURL(databasePath).href}?mode=ro`;
    yield* sql`ATTACH DATABASE ${currentUri} AS current_v2`;
    const [counts] = yield* sql<LegacyOnlyRecords>`
      SELECT
        (SELECT COUNT(*) FROM main.projection_projects legacy
          WHERE legacy.deleted_at IS NULL AND NOT EXISTS (
            SELECT 1 FROM current_v2.projection_projects current
            WHERE current.project_id = legacy.project_id
          )) AS projects,
        (SELECT COUNT(*) FROM main.projection_threads legacy
          WHERE legacy.deleted_at IS NULL AND NOT EXISTS (
            SELECT 1 FROM current_v2.orchestration_v2_projection_threads current
            WHERE current.thread_id = legacy.thread_id
          )) AS threads
    `;
    if (!counts) return yield* Effect.die(new Error("Missing result from legacy database counts"));
    return counts;
  });

  const inspect = Effect.fn("DatabaseMaintenance.inspect")(
    function* (databasePath: string) {
      const { resolved, file } = yield* locate(databasePath);
      const storage = yield* readStorage.pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: resolved, readonly: true })),
      );
      const legacy = legacyPath(databasePath);
      const legacyDatabaseBytes = (yield* fs.exists(legacy))
        ? Number((yield* fs.stat(legacy)).size)
        : null;
      const legacyOnlyRecords =
        legacyDatabaseBytes === null
          ? null
          : yield* readLegacyOnlyRecords(databasePath).pipe(
              Effect.provide(NodeSqliteClient.layer({ filename: legacy, readonly: true })),
              Effect.orElseSucceed(() => null),
            );
      return { ...storage, file, legacyDatabaseBytes, legacyOnlyRecords };
    },
    (effect, databasePath) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isDomainError(cause) ? cause : new DatabaseInspectError({ path: databasePath, cause }),
        ),
      ),
  );

  const compact = Effect.fn("DatabaseMaintenance.compact")(
    function* (
      databasePath: string,
      target: RepairTarget | ReclaimRequest,
      onStep: (step: DatabaseCompactStep) => Effect.Effect<void> = () => Effect.void,
    ) {
      const { resolved, file } = yield* locate(databasePath);
      if (!sameDatabase(target.file, file)) {
        return yield* new DatabaseRepairChangedError({ path: databasePath });
      }
      yield* checkBeforeMaintenance(resolved);
      // Never create an empty database if the inspected file disappears before open.
      const filename = `${NodeURL.pathToFileURL(resolved).href}?mode=rw`;
      const onExit = "requestedAt" in target;
      const prepare = Effect.gen(function* () {
        yield* lockExclusively(databasePath);
        const storage = yield* readStorage;
        // Doctor can deliberately repair an incremental database. Settings only upgrades NONE.
        const expectedMode = onExit ? 0 : target.autoVacuum;
        if (storage.autoVacuum !== expectedMode) {
          return yield* new DatabaseRepairChangedError({ path: databasePath });
        }
        const useWal = yield* checkReclaimSpace(
          resolved,
          storage.databaseBytes - storage.reclaimableBytes,
          storage.pageSize,
        );
        if (!sameDatabase(target.file, yield* fs.stat(databasePath))) {
          return yield* new DatabaseRepairChangedError({ path: databasePath });
        }
        if (onExit) {
          const age = (yield* Clock.currentTimeMillis) - target.requestedAt;
          if (age < 0 || age > Duration.toMillis(Duration.minutes(5))) {
            return yield* new DatabaseRepairExpiredError({ path: databasePath });
          }
        }
        return { storage, useWal };
      });
      const committedFailure = (cause: unknown) =>
        new DatabaseCompactError({ path: databasePath, cause, repairState: "committed" });
      const result = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { storage, useWal } = yield* Effect.interruptible(prepare);
        if (useWal) {
          const summary = yield* repairWithWal(
            databasePath,
            resolved,
            target.file,
            storage,
            onStep,
          );
          return { ...summary, useWal };
        }
        const prune = Effect.gen(function* () {
          const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
          yield* onStep("prune-events");
          const summary = yield* maintenance.pruneEventStore();
          yield* onStep("vacuum");
          return summary;
        });
        const summary = yield* onExit ? prune : Effect.interruptible(prune);
        // VACUUM commits before search is rebuilt. Finish both under the lock.
        yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
        yield* sql`VACUUM`;
        yield* onStep("rebuild-search");
        yield* rebuildMessageSearch(sql).pipe(
          Effect.mapError(
            (cause) =>
              new DatabaseCompactError({ path: databasePath, cause, repairState: "vacuumed" }),
          ),
        );
        yield* onStep("checkpoint");
        yield* checkpoint(databasePath).pipe(Effect.mapError(committedFailure));
        return { ...summary, useWal };
      }).pipe(
        Effect.provide(
          ProjectionMaintenance.layer.pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename })),
          ),
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        // Once committed, finish through close and checkpoint even if shutdown is interrupted.
        Effect.flatMap(({ useWal, ...summary }) => {
          const finish = Effect.gen(function* () {
            if (!sameDatabase(target.file, yield* fs.stat(databasePath))) {
              return yield* new DatabaseRepairChangedError({ path: databasePath });
            }
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA busy_timeout = 5000`;
            yield* checkMigrations();
            yield* checkpoint(databasePath, true);
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
          return (useWal ? finish : Effect.void).pipe(
            Effect.andThen(fs.stat(databasePath)),
            Effect.map((after) => ({ ...summary, afterBytes: Number(after.size) })),
            Effect.mapError(committedFailure),
          );
        }),
        // A pending stop replaces the outcome when the mask lifts. Report it
        // before propagating the interrupt so a failed sync cannot look cancelled.
        (work) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.flatMap(Effect.result(work), (outcome) =>
              restore(Effect.fromResult(outcome)).pipe(
                Effect.onInterrupt(() => {
                  const message =
                    outcome._tag === "Success"
                      ? "The database repair completed despite the stop request."
                      : outcome.failure._tag === "DatabaseCompactError"
                        ? outcome.failure.message
                        : "Database repair failed. Start T3 Code normally before retrying.";
                  return onExit ? Effect.logWarning(message) : Console.error(message);
                }),
              ),
            ),
          ),
      );
      return {
        beforeBytes: Number(file.size),
        afterBytes: result.afterBytes,
        deletedEventCount: result.deletedEventCount,
        deletedReceiptCount: result.deletedReceiptCount,
      };
    },
    (effect, databasePath) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isDomainError(cause) || cause._tag === "MigrationError"
            ? cause
            : new DatabaseCompactError({ path: databasePath, cause }),
        ),
      ),
  );

  const removeLegacyDatabase = Effect.fn("DatabaseMaintenance.removeLegacyDatabase")(
    function* (databasePath: string) {
      const legacy = legacyPath(databasePath);
      if (!(yield* fs.exists(legacy))) return;
      yield* checkBeforeMaintenance(databasePath);
      yield* checkBeforeMaintenance(legacy);
      // Delete the database before WAL to preserve commits if unlink fails.
      const removeFiles = Effect.forEach(
        ["", "-wal", "-shm"],
        (suffix) => fs.remove(legacy + suffix, { force: true }),
        { discard: true },
      );
      const connection = NodeSqliteClient.layer({ filename: legacy });
      const check = lockExclusively(legacy).pipe(
        Effect.andThen(readLegacyOnlyRecords(databasePath)),
        Effect.flatMap((counts) =>
          counts.projects > 0 || counts.threads > 0
            ? new LegacyDatabaseHasUnmigratedRecordsError(counts)
            : Effect.void,
        ),
      );
      if ((yield* HostProcess.Platform) === "win32") {
        // Windows blocks unlink while any SQLite handle is open, including our own.
        yield* check.pipe(Effect.provide(connection));
        yield* removeFiles;
      } else {
        yield* check.pipe(Effect.andThen(removeFiles), Effect.provide(connection));
      }
    },
    (effect, databasePath) =>
      effect.pipe(
        Effect.mapError((cause) =>
          cause._tag === "MigrationError" ||
          cause._tag === "DatabaseInUseError" ||
          cause._tag === "LegacyDatabaseHasUnmigratedRecordsError"
            ? cause
            : new LegacyDatabaseRemoveError({ path: legacyPath(databasePath), cause }),
        ),
      ),
  );

  return DatabaseMaintenance.of({ inspect, compact, removeLegacyDatabase });
});

export const layer = Layer.effect(DatabaseMaintenance, make);

export const reclaimFailurePath = (path: Path.Path, databasePath: string) =>
  path.join(path.dirname(databasePath), "reclaim-failed");

type RepairPaths = { readonly dbPath: string; readonly serverRuntimeStatePath: string };

const runRequestedReclaim = Effect.fn("DatabaseMaintenance.runRequestedReclaim")(
  function* (paths: RepairPaths, request: ReclaimRequest) {
    const fs = yield* FileSystem.FileSystem;
    const failure = reclaimFailurePath(yield* Path.Path, paths.dbPath);
    yield* Effect.logInfo("Reclaiming database space before the restart. This can take minutes.");
    const maintenance = yield* DatabaseMaintenance;
    yield* ServerOwnership.holdServerOwnershipLock(paths.serverRuntimeStatePath).pipe(
      Effect.catchTags({
        ServerAlreadyRunningError: (cause) =>
          Effect.fail(new DatabaseInUseError({ path: paths.dbPath, cause })),
      }),
      Effect.andThen(maintenance.compact(paths.dbPath, request)),
      Effect.scoped,
      // Worker threads and agent processes can hold the file for a moment after the server stops.
      Effect.retry({
        times: 10,
        while: (error) => error._tag === "DatabaseInUseError",
        schedule: Schedule.spaced("1 second"),
      }),
      Effect.matchEffect({
        onSuccess: (result) =>
          fs
            .remove(failure, { force: true })
            .pipe(Effect.andThen(Effect.logInfo("Reclaimed database space", result))),
        onFailure: (error) =>
          fs
            .writeFileString(
              failure,
              error._tag === "DatabaseInUseError"
                ? "Another program kept the database open. Close other T3 Code apps and t3 commands on this machine, then try again."
                : error.message,
            )
            .pipe(
              Effect.andThen(Effect.logWarning("Database space reclamation failed", { error })),
            ),
      }),
    );
  },
  Effect.catchCause((cause) => Effect.logWarning("Database space reclamation failed", { cause })),
);

// Untraced like runServerCommand. Only a Settings restart can win this race with a request.
export const withReclaimOnExit = Effect.fnUntraced(function* <E, R>(
  paths: RepairPaths,
  server: Effect.Effect<never, E, R>,
) {
  const pending = yield* Deferred.make<ReclaimRequest>();
  const request = yield* Effect.raceFirst(
    server.pipe(Effect.provideService(ReclaimOnExit, pending)),
    // Give the RPC time to reply before the race interrupts the server and closes its database.
    Deferred.await(pending).pipe(Effect.tap(() => Effect.sleep("500 millis"))),
  );
  yield* runRequestedReclaim(paths, request).pipe(Effect.provide(layer));
  yield* request.restart;
});

// SQLite's search order for its temporary files (unixTempFileDir in os_unix.c).
const sqliteTempDirectory = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) === "win32") return NodeOS.tmpdir();
  const fs = yield* FileSystem.FileSystem;
  const env = yield* HostProcess.Environment;
  for (const directory of [env.SQLITE_TMPDIR, env.TMPDIR, "/var/tmp", "/usr/tmp", "/tmp"]) {
    if (directory === undefined || directory === "") continue;
    const info = yield* fs.stat(directory).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "Directory") continue;
    // SQLite skips directories it cannot write to and search: osAccess(zDir, 03).
    const usable = yield* Effect.tryPromise({
      try: () => NodeFS.promises.access(directory, NodeFS.constants.W_OK | NodeFS.constants.X_OK),
      catch: (cause) => new DiskSpaceCheckError({ path: directory, cause }),
    }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (usable) return directory;
  }
  return ".";
});

const EXT_SUPER_MAGIC = 0xef53;
const EXT_MAX_CLUSTER_BYTES = 2 ** 28; // Linux EXT4_MAX_CLUSTER_LOG_SIZE

// ext4 bigalloc reports logical blocks in statfs. A directory occupies whole
// power-of-two clusters. The largest power of two dividing its 512-byte sector
// count bounds the cluster size from above. An inline directory can report zero.
const extAllocationBound = (info: FileSystem.File.Info) => {
  const sectors = Option.getOrElse(info.blocks, () => 0n);
  return Number(sectors & -sectors) * 512;
};

const readVolume = Effect.fn("DatabaseMaintenance.readVolume")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const checkError = (cause: unknown) => new DiskSpaceCheckError({ path: directory, cause });
  const info = yield* fs.stat(directory).pipe(Effect.mapError(checkError));
  const stats = yield* Effect.tryPromise({
    try: () => NodeFS.promises.statfs(directory),
    catch: checkError,
  });
  if (!Number.isSafeInteger(stats.bsize) || stats.bsize <= 0) {
    return yield* checkError(new Error("Invalid filesystem block size"));
  }
  let allocationSize = stats.bsize;
  let singleBlock = true;
  if (stats.type === EXT_SUPER_MAGIC && info.type === "Directory") {
    allocationSize = extAllocationBound(info);
    singleBlock = allocationSize === stats.bsize;
    // For an inline directory, size ordinary VACUUM from a same-device ancestor.
    // A bind mount can hide them all. Never infer the cluster size from free space.
    if (!allocationSize) {
      const path = yield* Path.Path;
      let current = yield* fs.realPath(directory).pipe(Effect.mapError(checkError));
      while (!allocationSize && path.dirname(current) !== current) {
        current = path.dirname(current);
        const parent = yield* fs.stat(current).pipe(Effect.mapError(checkError));
        if (parent.dev !== info.dev) break;
        allocationSize = extAllocationBound(parent);
      }
    }
  }
  return {
    directory,
    dev: info.dev,
    type: stats.type,
    allocationSize,
    singleBlock,
    freeBytes: stats.bavail * stats.bsize,
    // Unlimited tmpfs reports both inode counts as zero.
    freeInodes: stats.files > 0 ? stats.ffree : Infinity,
  };
});

/**
 * VACUUM copies the live pages to a temporary file, then writes them again to the WAL.
 * Check the volumes before stopping the server and again under the exclusive lock.
 */
export const checkReclaimSpace = Effect.fn("DatabaseMaintenance.checkReclaimSpace")(function* (
  databasePath: string,
  liveBytes: number,
  pageSize: number,
  serverRuntimeStatePath?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // SQLite keeps the WAL beside the resolved file, including for a symlink.
  const resolvedPath = yield* fs
    .realPath(databasePath)
    .pipe(Effect.mapError((cause) => new DiskSpaceCheckError({ path: databasePath, cause })));
  const databaseDirectory = path.dirname(resolvedPath);
  yield* removeAbandonedRepairs(databaseDirectory);
  const tempDirectory = yield* sqliteTempDirectory;
  const copyBytes = Math.ceil(liveBytes * 1.1);
  const database = yield* readVolume(databaseDirectory);
  const temp = yield* readVolume(tempDirectory);
  const shared = database.dev === temp.dev;
  // Before shutdown, reserve space where the server ownership lock will create
  // its journal. A database symlink can put that on a different volume.
  const lock =
    serverRuntimeStatePath === undefined
      ? undefined
      : yield* readVolume(path.dirname(serverRuntimeStatePath));
  // An inline bind mount can hide every ancestor. Only use a directory
  // available both before shutdown and under lock to size ordinary repair.
  const allocation = (volume: typeof database) => {
    if (volume.allocationSize || volume.type !== EXT_SUPER_MAGIC) return volume.allocationSize;
    const sample = [database, temp].find(
      (other) => other.dev === volume.dev && other.type === volume.type && other.allocationSize > 0,
    );
    return sample?.allocationSize ?? EXT_MAX_CLUSTER_BYTES;
  };
  const lockBytes = (volume: typeof database) =>
    lock && volume.dev === lock.dev ? allocation(lock) : 0;
  const copy = (volume: typeof database) => {
    const unit = allocation(volume);
    return Math.ceil(copyBytes / unit) * unit;
  };
  // Copy-on-write filesystems can need another copy at checkpoint. On ext,
  // a directory with an even block count cannot rule out bigalloc, so keep
  // ordinary VACUUM unless single-block allocation is certain.
  const ordinaryBytes = copy(database) * (shared ? 2 : 1) + lockBytes(database);
  let neededBytes = ordinaryBytes;
  if (
    shared &&
    database.freeBytes < ordinaryBytes &&
    (yield* HostProcess.Platform) === "linux" &&
    [EXT_SUPER_MAGIC, 0x01021994].includes(database.type) &&
    database.singleBlock &&
    (!lock || lock.singleBlock)
  ) {
    // A single-file bind mount can put the database on a different filesystem.
    const file = yield* readVolume(resolvedPath);
    if (
      file.dev === database.dev &&
      file.type === database.type &&
      (yield* Effect.try({
        try: () => eligibleRepairFile(resolvedPath),
        catch: (cause) => new DiskSpaceCheckError({ path: databasePath, cause }),
      }))
    ) {
      // tmpfs charges only file data. ext also allocates the scratch directory.
      const unit = database.allocationSize;
      const directoryBytes = database.type === EXT_SUPER_MAGIC ? unit : 0;
      const stagedBytes = repairWalSpace(liveBytes, pageSize, unit) + directoryBytes;
      neededBytes = Math.min(
        ordinaryBytes,
        Math.max(copy(database), stagedBytes) + lockBytes(database),
      );
    }
  }
  const check = ({ directory, freeBytes }: typeof database, required: number) =>
    freeBytes < required
      ? Effect.fail(
          new DatabaseInsufficientSpaceError({
            path: databasePath,
            directory,
            neededBytes: required,
            freeBytes,
          }),
        )
      : Effect.void;
  yield* check(database, neededBytes);
  if (!shared) yield* check(temp, copy(temp) + lockBytes(temp));
  if (lock && lock.dev !== database.dev && lock.dev !== temp.dev) {
    yield* check(lock, allocation(lock));
  }
  if (neededBytes === ordinaryBytes) return false;

  // Staging needs the directory, owner, verifier, copy and two SQLite sidecars.
  // Before shutdown, also allow for the server lock and its journal on their volume.
  const checkInodes = ({ directory, freeInodes }: typeof database, needed: number) =>
    freeInodes < needed
      ? Effect.fail(new DatabaseInsufficientInodesError({ directory, needed, free: freeInodes }))
      : Effect.void;
  yield* checkInodes(database, lock?.dev === database.dev ? 8 : 6);
  if (lock && lock.dev !== database.dev) yield* checkInodes(lock, 2);
  return true;
});
