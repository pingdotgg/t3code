import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no free-space query.
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";
import type * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { checkMigrations, checkDatabaseFile, isDatabaseBusy } from "./Migrations.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import { rebuildMessageSearch } from "../orchestration-v2/messageSearchIndex.ts";

export class DatabaseMissingError extends Schema.TaggedError<
  DatabaseMissingError,
  { readonly brand: unique symbol }
>()("DatabaseMissingError", { path: Schema.String }) {
  override get message() {
    return "No existing T3 Code database was found in this data directory.";
  }
}

export class DatabaseInUseError extends Schema.TaggedError<
  DatabaseInUseError,
  { readonly brand: unique symbol }
>()("DatabaseInUseError", {
  path: Schema.String,
  cause: Schema.Defect(),
  pid: Schema.optional(Schema.Int),
  serviceManaged: Schema.optional(Schema.Boolean),
}) {
  override get message() {
    if (this.pid !== undefined) {
      return `Stop T3 Code server process ${this.pid}${this.serviceManaged ? "" : ", which the background service did not start,"} before repairing the database.`;
    }
    return "Stop the T3 Code server and desktop app, including any version before 0.1.0, before repairing the database.";
  }
}

export class DatabaseInspectError extends Schema.TaggedError<
  DatabaseInspectError,
  { readonly brand: unique symbol }
>()("DatabaseInspectError", { path: Schema.String, cause: Schema.Defect() }) {
  override get message() {
    return "Could not read the database. Check that this user can open it.";
  }
}

export class DatabaseCompactError extends Schema.TaggedError<
  DatabaseCompactError,
  { readonly brand: unique symbol }
>()("DatabaseCompactError", { path: Schema.String, cause: Schema.Defect() }) {
  override get message() {
    return "Database compaction failed. Check that no other process has the database open and enough disk space is available.";
  }
}

export class LegacyDatabaseRemoveError extends Schema.TaggedError<
  LegacyDatabaseRemoveError,
  { readonly brand: unique symbol }
>()("LegacyDatabaseRemoveError", { path: Schema.String, cause: Schema.Defect() }) {
  override get message() {
    return "Could not delete the database from before 0.1.0. Check that both databases are readable and the data directory is writable.";
  }
}

export class LegacyDatabaseHasUnmigratedRecordsError extends Schema.TaggedError<LegacyDatabaseHasUnmigratedRecordsError>()(
  "LegacyDatabaseHasUnmigratedRecordsError",
  { projects: Schema.Int, threads: Schema.Int, messages: Schema.Int },
) {
  override get message() {
    return `The current database is missing legacy records. Projects missing: ${this.projects}. Threads missing: ${this.threads}. Messages missing: ${this.messages}. Keep the old database for recovery.`;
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
    return "Could not check free disk space.";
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
    return `Reclaiming needs ${formatDatabaseBytes(this.neededBytes)} of free disk space in ${this.directory}. ${formatDatabaseBytes(this.freeBytes)} is free.`;
  }
}

type LegacyOnlyRecords = {
  readonly projects: number;
  readonly threads: number;
  readonly messages: number;
};

export type DatabaseCompactStep = "prune-events" | "vacuum" | "rebuild-search" | "checkpoint";

export class DatabaseMaintenance extends Context.Service<
  DatabaseMaintenance,
  {
    readonly inspect: (databasePath: string) => Effect.Effect<
      {
        readonly databaseBytes: number;
        readonly reclaimableBytes: number;
        readonly incrementalVacuumEnabled: boolean;
        /** Size of the database from before 0.1.0 still kept beside it, or null. */
        readonly legacyDatabaseBytes: number | null;
        readonly legacyOnlyRecords: LegacyOnlyRecords | null;
      },
      DatabaseMissingError | DatabaseInspectError
    >;
    /**
     * Compacts history, then VACUUMs into incremental auto_vacuum. Refuses while a server has it open.
     * Calls `onStep` as each step starts; VACUUM time grows with the whole database size.
     */
    readonly compact: (
      databasePath: string,
      onStep?: (step: DatabaseCompactStep) => Effect.Effect<void>,
    ) => Effect.Effect<
      {
        readonly beforeBytes: number;
        readonly afterBytes: number;
        readonly deletedEventCount: number;
        readonly deletedReceiptCount: number;
      },
      DatabaseMissingError | DatabaseInUseError | DatabaseCompactError | Migrator.MigrationError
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

const isDomainError = Schema.is(Schema.Union([DatabaseMissingError, DatabaseInUseError]));

const readStorage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pages = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`;
  const free = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
  const size = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
  const mode = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
  const pageSize = size[0]?.page_size ?? 0;
  return {
    databaseBytes: (pages[0]?.page_count ?? 0) * pageSize,
    reclaimableBytes: (free[0]?.freelist_count ?? 0) * pageSize,
    incrementalVacuumEnabled: mode[0]?.auto_vacuum === 2,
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

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const legacyPath = (databasePath: string) =>
    path.join(path.dirname(databasePath), "state.sqlite");

  const locate = Effect.fn("DatabaseMaintenance.locate")(function* (databasePath: string) {
    if (!(yield* fs.exists(databasePath))) {
      return yield* new DatabaseMissingError({ path: databasePath });
    }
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
          )) AS threads,
        (SELECT COUNT(*) FROM main.projection_thread_messages legacy
          INNER JOIN main.projection_threads thread ON thread.thread_id = legacy.thread_id
          WHERE thread.deleted_at IS NULL AND NOT EXISTS (
            SELECT 1 FROM current_v2.orchestration_v2_projection_messages current
            WHERE current.thread_id = legacy.thread_id AND current.message_id = legacy.message_id
          )) AS messages
    `;
    if (!counts) return yield* Effect.die(new Error("Missing result from legacy database counts"));
    return counts;
  });

  const inspect = Effect.fn("DatabaseMaintenance.inspect")(
    function* (databasePath: string) {
      yield* locate(databasePath);
      const storage = yield* readStorage.pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: databasePath, readonly: true })),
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
      return { ...storage, legacyDatabaseBytes, legacyOnlyRecords };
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
      onStep: (step: DatabaseCompactStep) => Effect.Effect<void> = () => Effect.void,
    ) {
      yield* locate(databasePath);
      yield* checkBeforeMaintenance(databasePath);
      const beforeBytes = Number((yield* fs.stat(databasePath)).size);
      const result = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* lockExclusively(databasePath);
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        yield* onStep("prune-events");
        const summary = yield* maintenance.pruneEventStore();
        yield* onStep("vacuum");
        // VACUUM is required to enable incremental auto_vacuum on existing databases.
        yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
        yield* sql`VACUUM`;
        yield* onStep("rebuild-search");
        yield* rebuildMessageSearch(sql);
        yield* onStep("checkpoint");
        yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
        return summary;
      }).pipe(
        Effect.provide(
          ProjectionMaintenance.layer.pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: databasePath })),
          ),
        ),
      );
      const afterBytes = Number((yield* fs.stat(databasePath)).size);
      return {
        beforeBytes,
        afterBytes,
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
          counts.projects > 0 || counts.threads > 0 || counts.messages > 0
            ? new LegacyDatabaseHasUnmigratedRecordsError(counts)
            : Effect.void,
        ),
      );
      yield* check.pipe(Effect.andThen(removeFiles), Effect.provide(connection));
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

/** Settings' Reclaim writes the request; the failure stays for Settings until the next request. */
export const reclaimFiles = (path: Path.Path, databasePath: string) => ({
  request: path.join(path.dirname(databasePath), "reclaim-requested"),
  failure: path.join(path.dirname(databasePath), "reclaim-failed"),
});

/** Runs a repair that Settings requested. The server calls this on exit, once its database is closed. */
export const runRequestedReclaim = Effect.fn("DatabaseMaintenance.runRequestedReclaim")(
  function* (databasePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const files = reclaimFiles(yield* Path.Path, databasePath);
    if (!(yield* fs.exists(files.request))) return;
    // One attempt per request, so a repair killed midway (it rolls back) cannot delay later exits.
    yield* fs.remove(files.request, { force: true });
    yield* Effect.logInfo("Reclaiming database space before the restart. This can take minutes.");
    const maintenance = yield* DatabaseMaintenance;
    yield* maintenance.compact(databasePath).pipe(
      // Worker threads and agent processes can hold the file for a moment after the server stops.
      Effect.retry({
        times: 10,
        while: (error) => error._tag === "DatabaseInUseError",
        schedule: Schedule.spaced("1 second"),
      }),
      Effect.matchEffect({
        onSuccess: (result) =>
          fs
            .remove(files.failure, { force: true })
            .pipe(Effect.andThen(Effect.logInfo("Reclaimed database space", result))),
        onFailure: (error) =>
          fs
            .writeFileString(
              files.failure,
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

// SQLite's search order for its temporary files (unixTempFileDir in os_unix.c).
const sqliteTempDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const env = yield* HostProcess.Environment;
  for (const directory of [env.SQLITE_TMPDIR, env.TMPDIR, "/var/tmp", "/usr/tmp", "/tmp"]) {
    if (directory === undefined || directory === "") continue;
    const info = yield* fs.stat(directory).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "Directory") continue;
    // SQLite skips directories it cannot write to and search: osAccess(zDir, 03).
    const usable = yield* Effect.tryPromise({
      try: () => NodeFSP.access(directory, NodeFSP.constants.W_OK | NodeFSP.constants.X_OK),
      catch: (cause) => new DiskSpaceCheckError({ path: directory, cause }),
    }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (usable) return directory;
  }
  return ".";
});

const freeBytes = (directory: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.statfs(directory),
    catch: (cause) => new DiskSpaceCheckError({ path: directory, cause }),
  }).pipe(Effect.map((stats) => stats.bavail * stats.bsize));

/**
 * VACUUM copies the live pages to a temporary file, then writes them again to the WAL.
 * Returns the free space the repair needs when either file system has less, else null.
 */
export const reclaimSpaceShortfall = Effect.fn("DatabaseMaintenance.reclaimSpaceShortfall")(
  function* (databasePath: string, liveBytes: number) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // SQLite keeps the VACUUM copy and WAL beside the resolved file, not beside a symlink to it.
    const resolvedPath = yield* fs
      .realPath(databasePath)
      .pipe(Effect.orElseSucceed(() => databasePath));
    const databaseDirectory = path.dirname(resolvedPath);
    const tempDirectory = yield* sqliteTempDirectory;
    const copyBytes = Math.ceil(liveBytes * 1.1);
    const [databaseFree, tempFree, databaseDevice, tempDevice] = yield* Effect.all([
      freeBytes(databaseDirectory),
      freeBytes(tempDirectory),
      fs.stat(databaseDirectory).pipe(Effect.map((info) => info.dev)),
      fs.stat(tempDirectory).pipe(Effect.map((info) => info.dev)),
    ]);
    if (databaseDevice === tempDevice) {
      return databaseFree < 2 * copyBytes
        ? { neededBytes: 2 * copyBytes, freeBytes: databaseFree, directory: databaseDirectory }
        : null;
    }
    if (databaseFree < copyBytes) {
      return { neededBytes: copyBytes, freeBytes: databaseFree, directory: databaseDirectory };
    }
    return tempFree < copyBytes
      ? { neededBytes: copyBytes, freeBytes: tempFree, directory: tempDirectory }
      : null;
  },
);
