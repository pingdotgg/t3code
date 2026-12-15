import * as HostProcess from "@t3tools/shared/HostProcess";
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
import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no free-space query, nlink, or fsync.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import type * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { checkMigrations, checkDatabaseFile, isDatabaseBusy } from "./Migrations.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import { rebuildMessageSearch } from "../orchestration-v2/messageSearchIndex.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";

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
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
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
    return `Reclaiming needs ${formatDatabaseBytes(this.neededBytes)} of free disk space in ${this.directory}. ${formatDatabaseBytes(this.freeBytes)} is free.`;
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
        readonly databaseBytes: number;
        readonly reclaimableBytes: number;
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
    DatabaseRepairExpiredError,
    DiskSpaceCheckError,
    DatabaseInsufficientSpaceError,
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

const OFFLINE_CACHE_MIN_KIB = 64 * 1024;
const OFFLINE_CACHE_MAX_KIB = 512 * 1024;
const OFFLINE_MMAP_BYTES = 2 * 1024 * 1024 * 1024;

const offlineCacheKiB = () =>
  Math.min(
    OFFLINE_CACHE_MAX_KIB,
    Math.max(OFFLINE_CACHE_MIN_KIB, Math.floor(NodeOS.totalmem() / 1024 / 8)),
  );

const offlineThreads = () => Math.min(8, Math.max(1, NodeOS.availableParallelism()));

const applyOfflinePragmas = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  options: {
    readonly synchronous: "OFF" | "NORMAL";
    readonly mmap: boolean;
    readonly journalOff?: boolean;
  },
) {
  if (options.journalOff) yield* sql`PRAGMA main.journal_mode = OFF`;
  yield* sql.unsafe(`PRAGMA synchronous = ${options.synchronous}`);
  yield* sql.unsafe(`PRAGMA cache_size = -${offlineCacheKiB()}`);
  yield* sql`PRAGMA temp_store = MEMORY`;
  yield* sql.unsafe(`PRAGMA threads = ${offlineThreads()}`);
  const arch = yield* HostProcess.Architecture;
  if (options.mmap && arch !== "ia32" && arch !== "arm") {
    yield* sql.unsafe(`PRAGMA mmap_size = ${OFFLINE_MMAP_BYTES}`);
  }
});

const removeAbandonedCompactions = Effect.fn("DatabaseMaintenance.removeAbandonedCompactions")(
  function* (directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entries = yield* fs.readDirectory(directory).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([]),
      ),
    );
    for (const entry of entries) {
      const match = /^\.v2-compact-(\d+)-[A-Za-z0-9]{6}$/.exec(entry);
      if (match === null || isProcessAlive(Number(match[1]))) continue;
      yield* fs.remove(path.join(directory, entry), { recursive: true, force: true });
    }
  },
);

const syncFile = Effect.fnUntraced(function* (filePath: string, databasePath: string) {
  yield* Effect.tryPromise({
    try: async () => {
      const handle = await NodeFSP.open(filePath, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
    catch: (cause) => new DatabaseCompactError({ path: databasePath, cause }),
  });
});

const syncDirectory = Effect.fnUntraced(function* (directoryPath: string) {
  if ((yield* HostProcess.Platform) === "win32") return;
  yield* Effect.tryPromise({
    try: async () => {
      const handle = await NodeFSP.open(directoryPath, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
    catch: (cause) => new DiskSpaceCheckError({ path: directoryPath, cause }),
  }).pipe(Effect.ignore);
});

const readLinkInfo = Effect.fnUntraced(function* (resolvedPath: string, databasePath: string) {
  return yield* Effect.tryPromise({
    try: () => NodeFSP.lstat(resolvedPath),
    catch: (cause) => new DatabaseCompactError({ path: databasePath, cause }),
  });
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
      const resolvedDirectory = path.dirname(resolved);
      yield* removeAbandonedCompactions(resolvedDirectory).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.ignore({ log: true }),
      );
      yield* checkBeforeMaintenance(resolved);
      const linkInfo = yield* readLinkInfo(resolved, databasePath);
      const platform = yield* HostProcess.Platform;
      // Windows refuses to rename over an open handle, and renaming a hard-linked file breaks its other link.
      const useStaged = platform !== "win32" && linkInfo.nlink <= 1;
      // Never create an empty database if the inspected file disappears before open.
      const filename = `${NodeURL.pathToFileURL(resolved).href}?mode=rw`;
      const onExit = "requestedAt" in target;
      const preflight = Effect.fnUntraced(function* () {
        yield* lockExclusively(databasePath);
        const storage = yield* readStorage;
        // Doctor can deliberately repair an incremental database. Settings only upgrades NONE.
        const expectedMode = onExit ? 0 : target.autoVacuum;
        if (storage.autoVacuum !== expectedMode) {
          return yield* new DatabaseRepairChangedError({ path: databasePath });
        }
        yield* checkReclaimSpace(databasePath, storage.databaseBytes - storage.reclaimableBytes);
        if (!sameDatabase(target.file, yield* fs.stat(databasePath))) {
          return yield* new DatabaseRepairChangedError({ path: databasePath });
        }
        if (onExit) {
          const age = (yield* Clock.currentTimeMillis) - target.requestedAt;
          if (age < 0 || age > Duration.toMillis(Duration.minutes(5))) {
            return yield* new DatabaseRepairExpiredError({ path: databasePath });
          }
        }
        return storage;
      });

      const result = useStaged
        ? yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              let workDir: string | undefined;
              return yield* Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                const storage = yield* restore(preflight());
                const runBuild = Effect.gen(function* () {
                  workDir = yield* fs.makeTempDirectory({
                    directory: resolvedDirectory,
                    prefix: `.v2-compact-${process.pid}-`,
                  });
                  const stagedPath = path.join(workDir, "compact.sqlite");
                  yield* onStep("vacuum");
                  // Keep NORMAL durability on the source so an aborted compaction still checkpoints its WAL safely.
                  yield* applyOfflinePragmas(sql, { synchronous: "NORMAL", mmap: true });
                  if (storage.autoVacuum === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
                  yield* sql`VACUUM INTO ${stagedPath}`;

                  const stagedSummary = yield* Effect.gen(function* () {
                    const stagedSql = yield* SqlClient.SqlClient;
                    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
                    yield* applyOfflinePragmas(stagedSql, {
                      synchronous: "OFF",
                      mmap: false,
                      journalOff: true,
                    });
                    if (storage.autoVacuum === 1) {
                      yield* stagedSql`PRAGMA auto_vacuum = INCREMENTAL`;
                    }
                    yield* onStep("prune-events");
                    const pruned = yield* maintenance.pruneEventStore(Effect.void, {
                      offline: true,
                    });
                    yield* onStep("rebuild-search");
                    yield* rebuildMessageSearch(stagedSql);
                    // Reclaim pages freed by pruning and the FTS5 rebuild while journal_mode is OFF.
                    // NodeSqliteClient only drains bounded PRAGMA incremental_vacuum(1..9999) batches.
                    while ((yield* stagedSql`PRAGMA incremental_vacuum(4096)`).length > 0) {
                      yield* Effect.yieldNow;
                    }
                    yield* onStep("checkpoint");
                    yield* stagedSql`PRAGMA main.journal_mode = WAL`;
                    yield* stagedSql`PRAGMA synchronous = FULL`;
                    yield* stagedSql`PRAGMA checkpoint_fullfsync = ON`;
                    yield* stagedSql`PRAGMA main.wal_checkpoint(TRUNCATE)`;
                    return pruned;
                  }).pipe(
                    Effect.provide(
                      Layer.fresh(ProjectionMaintenance.layer).pipe(
                        Layer.provideMerge(NodeSqliteClient.layer({ filename: stagedPath })),
                      ),
                    ),
                  );

                  const stagedInfo = yield* readLinkInfo(stagedPath, databasePath);
                  if (stagedInfo.uid !== linkInfo.uid || stagedInfo.gid !== linkInfo.gid) {
                    yield* Effect.tryPromise({
                      try: () => NodeFSP.chown(stagedPath, linkInfo.uid, linkInfo.gid),
                      catch: (cause) => new DatabaseCompactError({ path: databasePath, cause }),
                    });
                  }
                  yield* Effect.tryPromise({
                    try: () => NodeFSP.chmod(stagedPath, linkInfo.mode & 0o777),
                    catch: (cause) => new DatabaseCompactError({ path: databasePath, cause }),
                  });
                  yield* syncFile(stagedPath, databasePath);
                  if (!sameDatabase(target.file, yield* fs.stat(resolved))) {
                    return yield* new DatabaseRepairChangedError({ path: databasePath });
                  }

                  // Checkpoint and drop the source WAL under the EXCLUSIVE lock so the rename happens
                  // without releasing exclusion and closing the unlinked source touches no sidecars.
                  yield* sql`PRAGMA mmap_size = 0`;
                  yield* sql`PRAGMA checkpoint_fullfsync = ON`;
                  const [mode] = yield* sql<{
                    readonly journal_mode: string;
                  }>`PRAGMA main.journal_mode = DELETE`;
                  if (mode?.journal_mode.toLowerCase() !== "delete") {
                    return yield* new DatabaseCompactError({
                      path: databasePath,
                      cause: new Error(
                        `Unexpected journal_mode before swap: ${mode?.journal_mode}`,
                      ),
                    });
                  }
                  yield* fs.rename(stagedPath, resolved);
                  yield* syncDirectory(resolvedDirectory);
                  return stagedSummary;
                });
                return yield* onExit ? runBuild : restore(runBuild);
              }).pipe(
                Effect.provide(NodeSqliteClient.layer({ filename })),
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
                Effect.ensuring(
                  Effect.suspend(() =>
                    workDir !== undefined
                      ? fs.remove(workDir, { recursive: true, force: true }).pipe(Effect.ignore)
                      : Effect.void,
                  ),
                ),
              );
            }),
          )
        : yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* preflight();
            const rewrite = Effect.gen(function* () {
              const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
              yield* applyOfflinePragmas(sql, { synchronous: "NORMAL", mmap: false });
              yield* onStep("prune-events");
              const summary = yield* maintenance.pruneEventStore(Effect.void, { offline: true });
              yield* onStep("vacuum");
              // VACUUM is required to enable incremental auto_vacuum on existing databases.
              yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
              yield* sql`VACUUM`;
              yield* onStep("rebuild-search");
              yield* rebuildMessageSearch(sql);
              while ((yield* sql`PRAGMA incremental_vacuum(4096)`).length > 0) {
                yield* Effect.yieldNow;
              }
              yield* onStep("checkpoint");
              yield* sql`PRAGMA main.wal_checkpoint(TRUNCATE)`;
              return summary;
            });
            // A stop can cancel the checks. Once shutdown starts writing, finish through search and checkpoint.
            return yield* onExit ? Effect.uninterruptible(rewrite) : rewrite;
          }).pipe(
            Effect.provide(
              ProjectionMaintenance.layer.pipe(
                Layer.provideMerge(NodeSqliteClient.layer({ filename })),
              ),
            ),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          );
      const afterBytes = Number((yield* fs.stat(databasePath)).size);
      return {
        beforeBytes: Number(file.size),
        afterBytes,
        deletedEventCount: result.deletedEventCount,
        deletedReceiptCount: result.deletedReceiptCount,
      };
    },
    (effect, databasePath) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isDomainError(cause) ||
          cause._tag === "MigrationError" ||
          cause._tag === "DatabaseCompactError"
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

const readVolume = Effect.fn("DatabaseMaintenance.readVolume")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const checkError = (cause: unknown) => new DiskSpaceCheckError({ path: directory, cause });
  const { dev } = yield* fs.stat(directory).pipe(Effect.mapError(checkError));
  const stats = yield* Effect.tryPromise({
    try: () => NodeFSP.statfs(directory),
    catch: checkError,
  });
  return { dev, freeBytes: stats.bavail * stats.bsize };
});

/**
 * Staged VACUUM INTO writes one live copy beside the resolved file; hard-linked files fall back
 * to in-place VACUUM, which writes a temp copy plus a full WAL.
 */
export const checkReclaimSpace = Effect.fn("DatabaseMaintenance.checkReclaimSpace")(function* (
  databasePath: string,
  liveBytes: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // SQLite keeps the VACUUM copy and WAL beside the resolved file, not beside a symlink to it.
  const resolvedPath = yield* fs
    .realPath(databasePath)
    .pipe(Effect.mapError((cause) => new DiskSpaceCheckError({ path: databasePath, cause })));
  const databaseDirectory = path.dirname(resolvedPath);
  yield* removeAbandonedCompactions(databaseDirectory).pipe(Effect.ignore({ log: true }));
  const linkInfo = yield* readLinkInfo(resolvedPath, databasePath).pipe(
    Effect.mapError((error) => new DiskSpaceCheckError({ path: databasePath, cause: error.cause })),
  );
  const copyBytes = Math.ceil(liveBytes * 1.1);
  const database = yield* readVolume(databaseDirectory);
  if ((yield* HostProcess.Platform) !== "win32" && linkInfo.nlink <= 1) {
    if (database.freeBytes < copyBytes) {
      return yield* new DatabaseInsufficientSpaceError({
        path: databasePath,
        directory: databaseDirectory,
        neededBytes: copyBytes,
        freeBytes: database.freeBytes,
      });
    }
    return;
  }
  const tempDirectory = yield* sqliteTempDirectory;
  const temp = yield* readVolume(tempDirectory);
  const neededBytes = database.dev === temp.dev ? 2 * copyBytes : copyBytes;
  if (database.freeBytes < neededBytes) {
    return yield* new DatabaseInsufficientSpaceError({
      path: databasePath,
      directory: databaseDirectory,
      neededBytes,
      freeBytes: database.freeBytes,
    });
  }
  if (database.dev !== temp.dev && temp.freeBytes < copyBytes) {
    return yield* new DatabaseInsufficientSpaceError({
      path: databasePath,
      directory: tempDirectory,
      neededBytes: copyBytes,
      freeBytes: temp.freeBytes,
    });
  }
});
